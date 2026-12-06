const { AppError } = require("../lib/errors");
const { DEFAULT_RETRIEVAL, SCOPES } = require("./constants");
const { tokenizeForFts } = require("./tokenize-cjk");
const { normalizeActor } = require("./scope");
const {
  buildAccessFilter,
  rowToMemory,
  sourceSelect,
  sourceFromJoinedRow,
} = require("./store");

function invalid(message) {
  return new AppError("MEMORY_INVALID_INPUT", message, { status: 400 });
}

/** 词条：tokenizeForFts 输出再按非词字符切开，查询与候选两侧共用同一套切法。 */
function tokenizeTerms(text) {
  return tokenizeForFts(text).split(/[^\p{L}\p{N}_]+/u).filter((term) => /[\p{L}\p{N}]/u.test(term));
}

/** 查询的去重词条，同时是 FTS 查询与覆盖率分母的来源。 */
function queryTokens(query) {
  return [...new Set(tokenizeTerms(query))].slice(0, 64);
}

/** CJK 走 tokenizeForFts 产出的 2-gram，英文仍按词切分后 OR，行为与改造前一致。 */
function toFtsQuery(query) {
  return queryTokens(query).map((term) => `"${term.replace(/"/g, '""')}"`).join(" OR ");
}

/**
 * 查询词覆盖率 = 候选命中的去重词条数 / 查询去重词条总数。
 * 0–1 绝对值，与库大小、本轮其他候选无关，因此可以直接用于 minScore 阈值。
 */
function queryCoverage(tokens, content) {
  if (!tokens.length) return 0;
  const haystack = new Set(tokenizeTerms(content));
  let matched = 0;
  for (const token of tokens) if (haystack.has(token)) matched += 1;
  return matched / tokens.length;
}

/** bm25 越小越强；纯向量候选没有 bm25，用 Infinity 排在后面。 */
function compareRank(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function makeSnippet(content, query, limit = 280) {
  const text = String(content ?? "");
  if (text.length <= limit) return text;
  const terms = String(query ?? "").toLocaleLowerCase().split(/\s+/).filter(Boolean);
  let index = -1;
  for (const term of terms) {
    index = text.toLocaleLowerCase().indexOf(term);
    if (index >= 0) break;
  }
  const start = index >= 0 ? Math.max(0, index - Math.floor(limit / 3)) : 0;
  const end = Math.min(text.length, start + limit);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

function addCandidate(candidates, candidate) {
  const current = candidates.get(candidate.memory.id);
  if (!current) {
    candidates.set(candidate.memory.id, candidate);
    return;
  }
  if (candidate.rank < current.rank) current.rank = candidate.rank;
  if (candidate.lexical > current.lexical) {
    current.lexical = candidate.lexical;
    current.snippet = candidate.snippet;
  }
  if (candidate.vector > current.vector) {
    current.vector = candidate.vector;
    if (!current.lexical) current.snippet = candidate.snippet;
  }
}

/** @param {*} value @returns {Float32Array | null} */
function normalizeQueryEmbedding(value) {
  if (value == null) return null;
  const vector = ArrayBuffer.isView(value) ? Array.from(/** @type {ArrayLike<number>} */ (/** @type {unknown} */ (value))) : value;
  if (!Array.isArray(vector) || !vector.length || vector.some((item) => !Number.isFinite(item))) return null;
  return new Float32Array(vector);
}

class MemoryRetrieval {
  /**
   * @param {*} store
   * @param {{ actor?: *, embedding?: ((query: string) => Promise<*>), topK?: number, minScore?: number, lexicalWeight?: number, vectorWeight?: number, candidateMultiplier?: number }} [options]
   */
  constructor(store, options = {}) {
    if (!store?.db) throw new TypeError("MemoryRetrieval 需要 MemoryStore");
    this.store = store;
    this.defaultActor = options.actor ?? store.defaultActor ?? null;
    this.embedding = typeof options.embedding === "function" ? options.embedding : null;
    this.topK = options.topK ?? DEFAULT_RETRIEVAL.topK;
    this.minScore = options.minScore ?? DEFAULT_RETRIEVAL.minScore;
    // 合并分改为 max(两通道绝对相似度) 后权重不再参与打分，只为兼容既有配置继续校验。
    this.lexicalWeight = options.lexicalWeight ?? DEFAULT_RETRIEVAL.lexicalWeight;
    this.vectorWeight = options.vectorWeight ?? DEFAULT_RETRIEVAL.vectorWeight;
    this.candidateMultiplier = options.candidateMultiplier ?? DEFAULT_RETRIEVAL.candidateMultiplier;
    if (!Number.isInteger(this.topK) || this.topK < 1 || this.topK > 100) throw invalid("topK 必须是 1–100 的整数");
    if (!Number.isFinite(this.minScore) || this.minScore < 0) throw invalid("minScore 无效");
    if (!Number.isFinite(this.lexicalWeight) || !Number.isFinite(this.vectorWeight)
      || this.lexicalWeight < 0 || this.vectorWeight < 0 || this.lexicalWeight + this.vectorWeight <= 0) {
      throw invalid("检索权重无效");
    }
    if (!Number.isInteger(this.candidateMultiplier) || this.candidateMultiplier < 1) throw invalid("candidateMultiplier 无效");
  }

  async _queryEmbedding(query) {
    if (!this.store.vector.available || !this.store.hasVectorTable()) return null;
    const embed = this.embedding ?? this.store.embedding;
    if (!embed) return null;
    try {
      if (embed === this.store.embedding) return await this.store.embedText(query);
      const vector = normalizeQueryEmbedding(await embed(query));
      if (vector) return vector;
      this.store.recordEmbeddingError("embedding 函数返回了无效向量");
      return null;
    } catch (error) {
      this.store.recordEmbeddingError(error);
      return null;
    }
  }

  _allowedMemoryIds(access) {
    return new Set(this.store.db.prepare(`SELECT m.id FROM memories m WHERE ${access.sql}`).all(...access.params).map((row) => row.id));
  }

  _ftsCandidates(query, queryTerms, ftsQuery, access, limit) {
    if (!ftsQuery) return new Map();
    const rows = this.store.db.prepare(`
      SELECT c.id AS chunk_id, c.memory_id, c.content AS chunk_content,
        bm25(chunks_fts) AS fts_rank,
        m.*, ${sourceSelect("s")}
      FROM chunks_fts
      JOIN chunks c ON c.rowid = chunks_fts.rowid
      JOIN memories m ON m.id = c.memory_id
      LEFT JOIN sources s ON s.id = m.source_id
      WHERE chunks_fts MATCH ? AND ${access.sql}
      ORDER BY fts_rank ASC, m.updated_at DESC
      LIMIT ?
    `).all(ftsQuery, ...access.params, limit);
    const candidates = new Map();
    for (const row of rows) {
      // bm25 只用于候选排序（SQL ORDER BY + 同分次序键）；分数用绝对覆盖率，避免唯一命中被归一化成 1.0。
      addCandidate(candidates, {
        memory: rowToMemory(row),
        snippet: makeSnippet(row.chunk_content, query),
        source: sourceFromJoinedRow(row),
        lexical: queryCoverage(queryTerms, row.chunk_content),
        vector: 0,
        rank: Number(row.fts_rank) || 0,
      });
    }
    return candidates;
  }

  async _vectorCandidates(query, queryEmbedding, access, allowedIds, limit) {
    if (!queryEmbedding || !this.store.vector.available || !this.store.hasVectorTable()) return new Map();
    const ids = [...allowedIds];
    const scored = [];
    for (let offset = 0; offset < ids.length; offset += 500) {
      const batch = ids.slice(offset, offset + 500);
      const placeholders = batch.map(() => "?").join(", ");
      const rows = this.store.db.prepare(`
        SELECT c.id AS chunk_id, c.memory_id, c.content AS chunk_content, c.embedding,
          m.*, ${sourceSelect("s")}
        FROM chunks c
        JOIN memories m ON m.id = c.memory_id
        LEFT JOIN sources s ON s.id = m.source_id
        WHERE c.memory_id IN (${placeholders}) AND c.embedding IS NOT NULL AND ${access.sql}
      `).all(...batch, ...access.params);
      for (const row of rows) {
        const vector = row.embedding instanceof Uint8Array
          ? new Float32Array(row.embedding.buffer.slice(row.embedding.byteOffset, row.embedding.byteOffset + row.embedding.byteLength))
          : new Float32Array(row.embedding);
        if (vector.length !== queryEmbedding.length) continue;
        let dot = 0;
        let left = 0;
        let right = 0;
        for (let i = 0; i < queryEmbedding.length; i++) {
          dot += queryEmbedding[i] * vector[i];
          left += queryEmbedding[i] * queryEmbedding[i];
          right += vector[i] * vector[i];
        }
        const similarity = left && right ? dot / (Math.sqrt(left) * Math.sqrt(right)) : 0;
        scored.push({ row, similarity });
      }
    }
    scored.sort((a, b) => b.similarity - a.similarity);
    const candidates = new Map();
    for (const { row, similarity } of scored.slice(0, limit)) {
      addCandidate(candidates, {
        memory: rowToMemory(row),
        snippet: makeSnippet(row.chunk_content, query),
        source: sourceFromJoinedRow(row),
        lexical: 0,
        // 余弦相似度本身即 0–1 绝对值；负相关按不相关处理。
        vector: Math.max(0, similarity),
        rank: Number.POSITIVE_INFINITY,
      });
    }
    return candidates;
  }

  /**
   * @param {{ query?: string, actor?: *, ownerId?: string, tenantId?: string, topK?: number, scope?: string, projectId?: string | null, agentId?: string | null, now?: number, minScore?: number }} [options]
   * @param {*} [actor]
   */
  async search(options = {}, actor) {
    if (!options || typeof options !== "object" || Array.isArray(options)) throw invalid("检索参数必须是对象");
    if (typeof options.query !== "string") throw invalid("query 必须是字符串");
    const identity = normalizeActor(options.actor ?? actor ?? this.defaultActor
      ?? (options.ownerId && options.tenantId ? options : null));
    const topK = options.topK ?? this.topK;
    if (!Number.isInteger(topK) || topK < 1 || topK > 100) throw invalid("topK 必须是 1–100 的整数");
    const scope = options.scope;
    if (scope !== undefined && !SCOPES.has(scope)) throw invalid("scope 不支持");
    const projectId = options.projectId;
    const agentId = options.agentId;
    for (const [label, value] of Object.entries({ projectId, agentId })) {
      if (value !== undefined && value !== null && typeof value !== "string") throw invalid(`${label} 必须是字符串`);
    }
    const queryTerms = queryTokens(options.query);
    const ftsQuery = toFtsQuery(options.query);
    if (!ftsQuery || !topK) return [];

    const access = buildAccessFilter("m", identity, {
      now: options.now ?? Date.now(),
      scope,
      projectId,
      agentId,
    });
    const allowedIds = this._allowedMemoryIds(access);
    if (!allowedIds.size) return [];
    const candidateLimit = Math.min(1000, Math.max(50, topK * this.candidateMultiplier * 10));
    const lexical = this._ftsCandidates(options.query, queryTerms, ftsQuery, access, candidateLimit);
    const queryEmbedding = await this._queryEmbedding(options.query);
    const vector = await this._vectorCandidates(options.query, queryEmbedding, access, allowedIds, candidateLimit);
    for (const candidate of vector.values()) addCandidate(lexical, candidate);

    const passed = [];
    for (const candidate of lexical.values()) {
      // 两个通道都是绝对相似度，取最大值即可；minScore 直接与合并分比较。
      const score = Math.max(candidate.lexical, candidate.vector);
      if (score < (options.minScore ?? this.minScore)) continue;
      passed.push({ candidate, score });
    }
    passed.sort((left, right) => right.score - left.score
      || compareRank(left.candidate.rank, right.candidate.rank)
      || right.candidate.memory.updatedAt - left.candidate.memory.updatedAt
      || left.candidate.memory.id.localeCompare(right.candidate.memory.id));
    return passed.slice(0, topK).map(({ candidate, score }) => ({
      memory: candidate.memory,
      snippet: candidate.snippet,
      source: candidate.source,
      score: Math.round(score * 1_000_000) / 1_000_000,
    }));
  }
}

function createRetriever(store, options) {
  return new MemoryRetrieval(store, options);
}

module.exports = {
  MemoryRetrieval,
  createRetriever,
  toFtsQuery,
  queryTokens,
  queryCoverage,
  makeSnippet,
};
