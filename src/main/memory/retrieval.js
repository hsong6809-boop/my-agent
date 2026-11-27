const { AppError } = require("../lib/errors");
const { DEFAULT_RETRIEVAL, SCOPES } = require("./constants");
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

function toFtsQuery(query) {
  const terms = String(query ?? "").match(/[\p{L}\p{N}_]+/gu) ?? [];
  return [...new Set(terms)].slice(0, 32).map((term) => `"${term.replace(/"/g, '""')}"`).join(" OR ");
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
  if (candidate.lexical > current.lexical) {
    current.lexical = candidate.lexical;
    current.snippet = candidate.snippet;
  }
  if (candidate.vector > current.vector) {
    current.vector = candidate.vector;
    if (!current.lexical) current.snippet = candidate.snippet;
  }
}

function normalizeChannel(candidates, key) {
  let maximum = 0;
  for (const candidate of candidates.values()) maximum = Math.max(maximum, candidate[key]);
  if (!maximum) return;
  for (const candidate of candidates.values()) candidate[key] /= maximum;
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
    try {
      if (this.embedding === this.store.embedding) return await this.store.embedText(query);
      if (!this.embedding) return null;
      const vector = normalizeQueryEmbedding(await this.embedding(query));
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

  _ftsCandidates(query, ftsQuery, access, limit) {
    if (!ftsQuery) return new Map();
    const rows = this.store.db.prepare(`
      SELECT c.id AS chunk_id, c.memory_id, c.content AS chunk_content,
        snippet(chunks_fts, 0, '[', ']', '…', 24) AS fts_snippet,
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
      const rank = Number(row.fts_rank) || 0;
      addCandidate(candidates, {
        memory: rowToMemory(row),
        snippet: row.fts_snippet || makeSnippet(row.chunk_content, query),
        source: sourceFromJoinedRow(row),
        lexical: 1 / (1 + Math.max(0, -rank)),
        vector: 0,
      });
    }
    return candidates;
  }

  async _vectorCandidates(query, queryEmbedding, access, allowedIds, limit, identity) {
    if (!queryEmbedding || !this.store.vector.available || !this.store.hasVectorTable()) return new Map();
    if (allowedIds.size <= 5000) {
      const ids = [...allowedIds];
      const placeholders = ids.map(() => "?").join(", ");
      const rows = this.store.db.prepare(`
        SELECT c.id AS chunk_id, c.memory_id, c.content AS chunk_content, c.embedding,
          m.*, ${sourceSelect("s")}
        FROM chunks c
        JOIN memories m ON m.id = c.memory_id
        LEFT JOIN sources s ON s.id = m.source_id
        WHERE c.memory_id IN (${placeholders}) AND c.embedding IS NOT NULL AND ${access.sql}
      `).all(...ids, ...access.params);
      const scored = rows.map((row) => {
        const vector = row.embedding instanceof Uint8Array
          ? new Float32Array(row.embedding.buffer.slice(row.embedding.byteOffset, row.embedding.byteOffset + row.embedding.byteLength))
          : new Float32Array(row.embedding);
        let dot = 0;
        let left = 0;
        let right = 0;
        if (vector.length !== queryEmbedding.length) return { row, similarity: 0 };
        for (let i = 0; i < queryEmbedding.length; i++) {
          dot += queryEmbedding[i] * vector[i];
          left += queryEmbedding[i] * queryEmbedding[i];
          right += vector[i] * vector[i];
        }
        const similarity = left && right ? dot / (Math.sqrt(left) * Math.sqrt(right)) : 0;
        return { row, similarity };
      }).sort((a, b) => b.similarity - a.similarity).slice(0, limit);
      const candidates = new Map();
      for (const { row, similarity } of scored) {
        addCandidate(candidates, {
          memory: rowToMemory(row),
          snippet: makeSnippet(row.chunk_content, query),
          source: sourceFromJoinedRow(row),
          lexical: 0,
          vector: 1 / (1 + Math.max(0, 1 - similarity)),
        });
      }
      return candidates;
    }
    const conditions = ["embedding MATCH ?", "owner_id = ?", "tenant_id = ?"];
    const params = [Buffer.from(queryEmbedding.buffer), identity.ownerId, identity.tenantId];
    if (identity.agentId) {
      conditions.push("(agent_id = '' OR agent_id = ?)");
      params.push(identity.agentId);
    }
    let rows;
    try {
      rows = this.store.db.prepare(`
        SELECT chunk_id, memory_id, distance
        FROM ${this.store.vector.table}
        WHERE ${conditions.join(" AND ")}
        ORDER BY distance ASC
        LIMIT ?
      `).all(...params, limit);
    } catch (error) {
      this.store.vector.available = false;
      this.store.vector.error = String(error?.message ?? error);
      return new Map();
    }

    const authorized = rows.filter((row) => allowedIds.has(row.memory_id));
    if (!authorized.length) return new Map();
    const ids = [...new Set(authorized.map((row) => row.memory_id))];
    const placeholders = ids.map(() => "?").join(", ");
    const memories = this.store.db.prepare(`
      SELECT m.*, ${sourceSelect("s")}
      FROM memories m LEFT JOIN sources s ON s.id = m.source_id
      WHERE m.id IN (${placeholders}) AND ${access.sql}
    `).all(...ids, ...access.params);
    const memoryRows = new Map(memories.map((row) => [row.id, row]));
    const chunkIds = [...new Set(authorized.map((row) => row.chunk_id))];
    const chunkPlaceholders = chunkIds.map(() => "?").join(", ");
    const chunks = this.store.db.prepare(`SELECT id, memory_id, content FROM chunks WHERE id IN (${chunkPlaceholders})`)
      .all(...chunkIds);
    const chunkRows = new Map(chunks.map((row) => [row.id, row]));

    const candidates = new Map();
    for (const row of authorized) {
      const memoryRow = memoryRows.get(row.memory_id);
      if (!memoryRow) continue;
      const distance = Math.max(0, Number(row.distance) || 0);
      addCandidate(candidates, {
        memory: rowToMemory(memoryRow),
        snippet: makeSnippet(chunkRows.get(row.chunk_id)?.content ?? memoryRow.content, query),
        source: sourceFromJoinedRow(memoryRow),
        lexical: 0,
        vector: 1 / (1 + distance),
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
    const lexical = this._ftsCandidates(options.query, ftsQuery, access, candidateLimit);
    const queryEmbedding = await this._queryEmbedding(options.query);
    const vector = await this._vectorCandidates(options.query, queryEmbedding, access, allowedIds, candidateLimit, identity);
    for (const candidate of vector.values()) addCandidate(lexical, candidate);

    normalizeChannel(lexical, "lexical");
    normalizeChannel(lexical, "vector");
    const useVector = Boolean(queryEmbedding && vector.size);
    const totalWeight = this.lexicalWeight + this.vectorWeight;
    const results = [];
    for (const candidate of lexical.values()) {
      const score = useVector
        ? (this.lexicalWeight * candidate.lexical + this.vectorWeight * candidate.vector) / totalWeight
        : candidate.lexical;
      if (score < (options.minScore ?? this.minScore)) continue;
      results.push({
        memory: candidate.memory,
        snippet: candidate.snippet,
        source: candidate.source,
        score: Math.round(score * 1_000_000) / 1_000_000,
      });
    }
    results.sort((left, right) => right.score - left.score || right.memory.updatedAt - left.memory.updatedAt || left.memory.id.localeCompare(right.memory.id));
    return results.slice(0, topK);
  }
}

function createRetriever(store, options) {
  return new MemoryRetrieval(store, options);
}

module.exports = {
  MemoryRetrieval,
  createRetriever,
  toFtsQuery,
  makeSnippet,
};
