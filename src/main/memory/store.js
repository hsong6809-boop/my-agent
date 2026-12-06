const { randomUUID } = require("node:crypto");
const Database = require("better-sqlite3");
const { AppError } = require("../lib/errors");
const { DEFAULT_RETRIEVAL, SCOPES, SENSITIVITIES, SOURCE_TYPES } = require("./constants");
const { normalizeText, hashContent, hashScope, chunkText } = require("./hash");
const { tokenizeForFts } = require("./tokenize-cjk");
const { migrateSchema } = require("./schema");
const {
  normalizeActor,
  normalizeScope,
  normalizeAcl,
  parseAcl,
  registerAccessFunctions,
} = require("./scope");

function invalid(message, details) {
  return new AppError("MEMORY_INVALID_INPUT", message, { status: 400, details });
}

function notFound(message = "记忆不存在") {
  return new AppError("MEMORY_NOT_FOUND", message, { status: 404 });
}

function revisionConflict(message = "记忆版本已变化，请刷新后重试") {
  return new AppError("MEMORY_REVISION_CONFLICT", message, { status: 409 });
}

function jsonText(value, label) {
  try {
    return JSON.stringify(value ?? {}) ?? "{}";
  } catch (error) {
    throw invalid(`${label} 必须是可序列化的 JSON 值`, error);
  }
}

function jsonValue(value, fallback) {
  try {
    return JSON.parse(value || "null") ?? fallback;
  } catch {
    return fallback;
  }
}

function optionalString(value, label) {
  if (value == null || value === "") return null;
  if (typeof value !== "string") throw invalid(`${label} 必须是字符串`);
  return value;
}

function timestamp(value, label, { nullable = false } = {}) {
  if (value == null && nullable) return null;
  const normalized = value instanceof Date ? value.getTime() : value;
  if (!Number.isFinite(normalized) || !Number.isInteger(normalized)) throw invalid(`${label} 必须是毫秒时间戳`);
  return normalized;
}

function principalMatches(pattern, principal) {
  return pattern === "*" || pattern === principal || (
    pattern.endsWith(":*") && principal.startsWith(pattern.slice(0, -1))
  );
}

function aclPrincipals(identity) {
  const principals = [`user:${identity.ownerId}`, `tenant:${identity.tenantId}`];
  if (identity.projectId) principals.push(`project:${identity.projectId}`);
  if (identity.agentId) principals.push(`agent:${identity.agentId}`);
  return principals;
}

function fullAclAllows(row, identity) {
  const acl = parseAcl(row.acl_json ?? row.aclJson);
  const principals = aclPrincipals(identity);
  const matches = (pattern) => principals.some((principal) => principalMatches(pattern, principal));
  if (acl.deny.some(matches)) return false;
  if (acl.allow.length && !acl.allow.some(matches)) return false;
  if (identity.agentId && row.sensitivity && row.sensitivity !== "normal") {
    return acl.allow.some((pattern) => principalMatches(pattern, `agent:${identity.agentId}`));
  }
  return true;
}

function canAccessFull(row, identity, { now = Date.now(), includeExpired = false } = {}) {
  if (!row || row.owner_id !== identity.ownerId || row.tenant_id !== identity.tenantId) return false;
  if (row.deleted_at != null) return false;
  if (!includeExpired && row.expires_at != null && row.expires_at <= now) return false;
  if (identity.agentId && row.agent_id && row.agent_id !== identity.agentId) return false;
  if (row.scope === "project") {
    if (!identity.projectId || row.project_id !== identity.projectId) return false;
  } else if (row.scope === "agent") {
    if (!identity.agentId || row.agent_id !== identity.agentId) return false;
    if (row.project_id && row.project_id !== identity.projectId) return false;
  } else if (row.scope !== "user") {
    return false;
  }
  return fullAclAllows(row, identity);
}

function registerFullAccessFunction(db) {
  db.function("memory_acl_allowed_full", { deterministic: true }, (
    acl,
    sensitivity,
    actorOwnerId,
    actorTenantId,
    actorProjectId,
    actorAgentId,
  ) => {
    const identity = normalizeActor({
      ownerId: actorOwnerId,
      tenantId: actorTenantId,
      projectId: actorProjectId,
      agentId: actorAgentId,
    });
    return fullAclAllows({ acl_json: acl, sensitivity: sensitivity || "normal" }, identity) ? 1 : 0;
  });
}

/**
 * @param {string} alias
 * @param {*} actor
 * @param {{ now?: number, includeExpired?: boolean, scope?: string, projectId?: string | null, agentId?: string | null }} [options]
 */
function buildAccessFilter(alias, actor, { now = Date.now(), includeExpired = false, scope, projectId, agentId } = {}) {
  const identity = normalizeActor(actor);
  const parts = [];
  const params = [];
  const add = (sql, ...values) => {
    parts.push(sql);
    params.push(...values);
  };

  add(`${alias}.owner_id = ?`, identity.ownerId);
  add(`${alias}.tenant_id = ?`, identity.tenantId);
  add(`${alias}.deleted_at IS NULL`);
  add(`memory_acl_allowed_full(${alias}.acl_json, ${alias}.sensitivity, ?, ?, ?, ?) = 1`,
    identity.ownerId, identity.tenantId, identity.projectId, identity.agentId);
  if (!includeExpired) add(`(${alias}.expires_at IS NULL OR ${alias}.expires_at > ?)`, now);
  if (scope !== undefined) add(`${alias}.scope = ?`, scope);
  if (projectId !== undefined) add(`${alias}.project_id = ?`, projectId);
  if (agentId !== undefined) add(`${alias}.agent_id = ?`, agentId);

  if (identity.agentId) {
    add(`(${alias}.agent_id IS NULL OR ${alias}.agent_id = ?)`, identity.agentId);
    add(`(${alias}.scope = 'user' OR (${alias}.scope = 'project' AND ${alias}.project_id = ?) OR (${alias}.scope = 'agent' AND ${alias}.agent_id = ? AND (${alias}.project_id IS NULL OR ${alias}.project_id = ?)))`,
      identity.projectId, identity.agentId, identity.projectId);
  } else {
    add(`(${alias}.scope = 'user' OR (${alias}.scope = 'project' AND ${alias}.project_id = ?))`, identity.projectId);
  }

  return { sql: `(${parts.join(" AND ")})`, params };
}

function rowToMemory(row) {
  if (!row) return null;
  return {
    id: row.id,
    ownerId: row.owner_id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    agentId: row.agent_id,
    scope: row.scope,
    type: row.type,
    content: row.content,
    contentHash: row.content_hash,
    sourceId: row.source_id,
    expiresAt: row.expires_at,
    confidence: row.confidence,
    revision: row.revision,
    sensitivity: row.sensitivity,
    acl: parseAcl(row.acl_json),
    memoryKey: row.memory_key,
    metadata: jsonValue(row.metadata_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

function rowToSource(row) {
  if (!row) return null;
  return {
    id: row.id,
    ownerId: row.owner_id,
    tenantId: row.tenant_id,
    projectId: row.project_id,
    agentId: row.agent_id,
    type: row.source_type,
    sourceType: row.source_type,
    uri: row.uri,
    title: row.title,
    contentHash: row.content_hash,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    metadata: jsonValue(row.metadata_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

function sourceSelect(alias = "s") {
  return `${alias}.id AS source_row_id, ${alias}.owner_id AS source_owner_id, ${alias}.tenant_id AS source_tenant_id,
    ${alias}.project_id AS source_project_id, ${alias}.agent_id AS source_agent_id, ${alias}.source_type AS source_type,
    ${alias}.uri AS source_uri, ${alias}.title AS source_title, ${alias}.content_hash AS source_content_hash,
    ${alias}.mime_type AS source_mime_type, ${alias}.size_bytes AS source_size_bytes, ${alias}.metadata_json AS source_metadata_json,
    ${alias}.created_at AS source_created_at, ${alias}.updated_at AS source_updated_at, ${alias}.deleted_at AS source_deleted_at`;
}

function sourceFromJoinedRow(row) {
  if (!row?.source_row_id) return null;
  return rowToSource({
    id: row.source_row_id,
    owner_id: row.source_owner_id,
    tenant_id: row.source_tenant_id,
    project_id: row.source_project_id,
    agent_id: row.source_agent_id,
    source_type: row.source_type,
    uri: row.source_uri,
    title: row.source_title,
    content_hash: row.source_content_hash,
    mime_type: row.source_mime_type,
    size_bytes: row.source_size_bytes,
    metadata_json: row.source_metadata_json,
    created_at: row.source_created_at,
    updated_at: row.source_updated_at,
    deleted_at: row.source_deleted_at,
  });
}

function rowToRelation(row) {
  if (!row) return null;
  return {
    id: row.id,
    ownerId: row.owner_id,
    tenantId: row.tenant_id,
    fromType: row.from_type,
    fromId: row.from_id,
    relationType: row.relation_type,
    toType: row.to_type,
    toId: row.to_id,
    memoryId: row.memory_id,
    sourceId: row.source_id,
    properties: jsonValue(row.properties_json, {}),
    createdAt: row.created_at,
    deletedAt: row.deleted_at,
  };
}

function duplicateMemory(row) {
  return { ...rowToMemory(row), deduplicated: true };
}

function vectorBlob(vector) {
  return Buffer.from(new Float32Array(vector).buffer);
}

/** @param {*} value @returns {Float32Array | null} */
function normalizeEmbedding(value) {
  if (value == null) return null;
  const vector = ArrayBuffer.isView(value) ? Array.from(/** @type {ArrayLike<number>} */ (/** @type {unknown} */ (value))) : value;
  if (!Array.isArray(vector) || !vector.length || vector.some((item) => !Number.isFinite(item))) return null;
  return new Float32Array(vector);
}

class MemoryStore {
  /** @param {*} db @param {Record<string, *>} [options] */
  constructor(db, options = {}) {
    if (!db || typeof db.prepare !== "function") throw new TypeError("MemoryStore 需要 better-sqlite3 数据库实例");
    this.db = db;
    this.options = options;
    this.ownsDb = false;
    this.defaultActor = options.actor ?? null;
    this.embedding = typeof options.embedding === "function" ? options.embedding : null;
    this.embeddingModel = optionalString(options.embeddingModel ?? options.modelId, "embeddingModel");
    this.embeddingError = null;
    this.retrieval = null;
    this.vector = { available: false, dimensions: null, error: null, table: "memory_vectors" };

    db.pragma("foreign_keys = ON");
    db.pragma("busy_timeout = 5000");
    registerAccessFunctions(db);
    registerFullAccessFunction(db);
    migrateSchema(db);
    this._loadVectorExtension();
  }

  static open(filename, options = {}) {
    const store = new MemoryStore(new Database(filename), options);
    store.ownsDb = true;
    return store;
  }

  _loadVectorExtension() {
    if (this.options.vector === false || this.options.enableVector === false || this.options.sqliteVec === false) {
      this.vector.error = "向量扩展已禁用";
      return;
    }
    try {
      if (typeof this.options.loadVectorExtension === "function") {
        if (this.options.loadVectorExtension(this.db) === false) throw new Error("向量扩展加载器返回 false");
      } else if (this.options.vectorExtensionPath) {
        this.db.loadExtension(this.options.vectorExtensionPath);
      } else {
        const extension = this.options.vectorExtension ?? this.options.sqliteVecModule;
        if (extension && typeof extension.load === "function") extension.load(this.db);
        else require("sqlite-vec").load(this.db);
      }
      const table = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(this.vector.table);
      const match = table?.sql?.match(/float\s*\[\s*(\d+)\s*\]/i);
      this.vector.dimensions = match ? Number(match[1]) : null;
      this.vector.available = true;
      this.vector.error = null;
    } catch (error) {
      this.vector.available = false;
      this.vector.dimensions = null;
      this.vector.error = String(error?.message ?? error);
    }
  }

  _findById(id) {
    return this.db.prepare("SELECT * FROM memories WHERE id = ?").get(id) ?? null;
  }

  _findByDedupe(dedupeKey) {
    return this.db.prepare("SELECT * FROM memories WHERE dedupe_key = ? AND deleted_at IS NULL").get(dedupeKey) ?? null;
  }

  _findByKey(identity, scope, memoryKey) {
    return this.db.prepare(`
      SELECT * FROM memories
      WHERE owner_id = ? AND tenant_id = ? AND scope = ? AND memory_key = ? AND deleted_at IS NULL
    `).get(identity.ownerId, identity.tenantId, scope, memoryKey) ?? null;
  }

  _assertMutable(row, identity, { allowDeleted = false } = {}) {
    if (!row) throw notFound();
    if (row.owner_id !== identity.ownerId || row.tenant_id !== identity.tenantId) {
      throw new AppError("MEMORY_FORBIDDEN", "无权访问该记忆", { status: 403 });
    }
    const visible = allowDeleted && row.deleted_at != null ? { ...row, deleted_at: null } : row;
    if (!canAccessFull(visible, identity, { includeExpired: true })) {
      throw new AppError("MEMORY_FORBIDDEN", "无权修改该记忆", { status: 403 });
    }
  }

  _sourceById(id, identity, { includeDeleted = false } = {}) {
    const row = this.db.prepare("SELECT * FROM sources WHERE id = ?").get(id) ?? null;
    if (!row) throw notFound("来源不存在");
    if (row.owner_id !== identity.ownerId || row.tenant_id !== identity.tenantId) {
      throw new AppError("MEMORY_FORBIDDEN", "无权访问该来源", { status: 403 });
    }
    if (row.deleted_at != null && !includeDeleted) throw notFound("来源不存在");
    return row;
  }

  _upsertSourceRow(input, identity, scope, now = Date.now()) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid("source 必须是对象");
    if ((input.ownerId != null && input.ownerId !== identity.ownerId) || (input.tenantId != null && input.tenantId !== identity.tenantId)) {
      throw new AppError("MEMORY_FORBIDDEN", "不能跨 owner 或 tenant 写入来源", { status: 403 });
    }
    const id = optionalString(input.id, "source.id") ?? randomUUID();
    const sourceType = input.sourceType ?? input.type ?? "manual";
    if (!SOURCE_TYPES.has(sourceType)) throw invalid("来源类型不支持");
    const contentHash = optionalString(input.contentHash ?? input.hash, "source.contentHash")
      ?? (input.content != null ? hashContent(input.content) : null);
    const uri = input.uri ?? input.path ?? input.url ?? "";
    const title = input.title ?? "";
    if (typeof uri !== "string" || typeof title !== "string") throw invalid("来源 uri 和 title 必须是字符串");
    const sizeBytes = input.sizeBytes ?? input.size ?? null;
    if (sizeBytes != null && (!Number.isInteger(sizeBytes) || sizeBytes < 0)) throw invalid("来源 sizeBytes 必须是非负整数");
    const metadataJson = jsonText(input.metadata, "source.metadata");

    const existing = this.db.prepare("SELECT * FROM sources WHERE id = ?").get(id);
    if (existing && (existing.owner_id !== identity.ownerId || existing.tenant_id !== identity.tenantId)) {
      throw new AppError("MEMORY_FORBIDDEN", "无权访问该来源", { status: 403 });
    }
    if (!existing && contentHash) {
      const duplicate = this.db.prepare(`
        SELECT * FROM sources
        WHERE owner_id = ? AND tenant_id = ? AND source_type = ? AND uri = ? AND content_hash = ? AND deleted_at IS NULL
      `).get(identity.ownerId, identity.tenantId, sourceType, uri, contentHash);
      if (duplicate) return duplicate;
    }

    const values = {
      projectId: scope.projectId,
      agentId: scope.agentId,
      sourceType,
      uri,
      title,
      contentHash,
      mimeType: input.mimeType ?? null,
      sizeBytes,
      metadataJson,
      now,
    };
    if (existing) {
      this.db.prepare(`
        UPDATE sources SET project_id = ?, agent_id = ?, source_type = ?, uri = ?, title = ?, content_hash = ?,
          mime_type = ?, size_bytes = ?, metadata_json = ?, updated_at = ?, deleted_at = NULL WHERE id = ?
      `).run(values.projectId, values.agentId, values.sourceType, values.uri, values.title, values.contentHash,
        values.mimeType, values.sizeBytes, values.metadataJson, now, id);
    } else {
      this.db.prepare(`
        INSERT INTO sources(id, owner_id, tenant_id, project_id, agent_id, source_type, uri, title, content_hash,
          mime_type, size_bytes, metadata_json, created_at, updated_at, deleted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      `).run(id, identity.ownerId, identity.tenantId, values.projectId, values.agentId, values.sourceType,
        values.uri, values.title, values.contentHash, values.mimeType, values.sizeBytes, values.metadataJson, now, now);
    }
    return this._sourceById(id, identity);
  }

  /**
   * @param {{ source?: Record<string, *>, sourceId?: string, sourceUri?: string, sourceTitle?: string, sourceType?: string, reason?: string, contentHash: string, previousSource?: Record<string, *> | null, identity: *, scope: * }} input
   * @param {number} now
   */
  _resolveSource({ source, sourceId, sourceUri, sourceTitle, sourceType, reason, contentHash, previousSource, identity, scope }, now) {
    if (source && typeof source === "object" && !Array.isArray(source)) {
      return this._upsertSourceRow({ ...source, contentHash: source.contentHash ?? source.hash ?? contentHash }, identity, scope, now);
    }
    if (sourceId) return this._sourceById(sourceId, identity);
    if (previousSource && previousSource.content_hash === contentHash) return previousSource;
    if (previousSource) {
      return this._upsertSourceRow({
        sourceType: previousSource.source_type === "manual" ? "memory" : previousSource.source_type,
        uri: previousSource.uri,
        title: previousSource.title,
        contentHash,
        mimeType: previousSource.mime_type,
        sizeBytes: previousSource.size_bytes,
        metadata: { ...jsonValue(previousSource.metadata_json, {}), ...(reason ? { reason } : {}) },
      }, identity, scope, now);
    }
    return this._upsertSourceRow({
      sourceType: sourceType ?? "manual",
      uri: sourceUri ?? "",
      title: sourceTitle ?? "Manual memory",
      contentHash,
      metadata: reason ? { reason } : {},
    }, identity, scope, now);
  }

  hasVectorTable() {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(this.vector.table));
  }

  _ensureVectorTable(dimension) {
    if (!this.vector.available) return false;
    if (!Number.isInteger(dimension) || dimension < 1 || dimension > 8192) throw invalid("embedding 维度必须在 1–8192 之间");
    try {
      if (this.hasVectorTable()) {
        if (this.vector.dimensions && this.vector.dimensions !== dimension) throw new Error("embedding 维度与现有向量索引不一致");
        this.vector.dimensions = dimension;
        return true;
      }
      this.db.exec(`
        CREATE VIRTUAL TABLE ${this.vector.table} USING vec0(
          chunk_id TEXT PRIMARY KEY,
          embedding FLOAT[${dimension}],
          owner_id TEXT,
          tenant_id TEXT,
          scope TEXT,
          project_id TEXT,
          agent_id TEXT,
          +memory_id TEXT,
          +source_id TEXT
        )
      `);
      this.vector.dimensions = dimension;
      this.vector.error = null;
      return true;
    } catch (error) {
      this.vector.available = false;
      this.vector.error = String(error?.message ?? error);
      return false;
    }
  }

  recordEmbeddingError(error) {
    this.embeddingError = String(error?.message ?? error);
  }

  async embedText(text) {
    if (!this.vector.available || !this.embedding) return null;
    try {
      const value = await this.embedding(text, { model: this.embeddingModel, dimensions: this.vector.dimensions });
      const vector = normalizeEmbedding(value);
      if (value != null && !vector) throw new Error("embedding 函数返回了无效向量");
      this.embeddingError = null;
      return vector;
    } catch (error) {
      this.recordEmbeddingError(error);
      return null;
    }
  }

  async _prepareChunks(content) {
    const chunks = chunkText(content, this.options.chunking).map((chunk) => ({
      ...chunk,
      id: randomUUID(),
      embedding: null,
      embeddingModel: null,
      embeddingDimensions: null,
    }));
    if (!this.vector.available || !this.embedding || !chunks.length) return chunks;

    const vectors = await Promise.all(chunks.map((chunk) => this.embedText(chunk.content)));
    const first = vectors.find(Boolean);
    if (!first) return chunks;
    if (!this._ensureVectorTable(first.length)) return chunks;
    for (let index = 0; index < chunks.length; index += 1) {
      const vector = vectors[index];
      if (vector && vector.length === first.length) {
        chunks[index].embedding = vector;
        chunks[index].embeddingModel = this.embeddingModel;
        chunks[index].embeddingDimensions = first.length;
      }
    }
    return chunks;
  }

  _deleteVectors(memoryId) {
    if (!this.hasVectorTable()) return;
    const chunks = this.db.prepare("SELECT id FROM chunks WHERE memory_id = ?").all(memoryId);
    const remove = this.db.prepare(`DELETE FROM ${this.vector.table} WHERE chunk_id = ?`);
    for (const chunk of chunks) remove.run(chunk.id);
  }

  _insertVectors(memory, chunks) {
    if (!this.hasVectorTable()) return;
    const insert = this.db.prepare(`
      INSERT INTO ${this.vector.table}(chunk_id, embedding, owner_id, tenant_id, scope, project_id, agent_id, memory_id, source_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const chunk of chunks) {
      if (!chunk.embedding) continue;
      insert.run(chunk.id, vectorBlob(chunk.embedding), memory.owner_id, memory.tenant_id, memory.scope,
        memory.project_id ?? "", memory.agent_id ?? "", memory.id, memory.source_id ?? "");
    }
  }

  _insertChunks(memory, chunks, now) {
    const insert = this.db.prepare(`
      INSERT INTO chunks(id, memory_id, source_id, ordinal, content, content_tokens, start_offset, end_offset, content_hash,
        embedding_model, embedding_dimensions, embedding, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const chunk of chunks) {
      insert.run(chunk.id, memory.id, memory.source_id, chunk.ordinal, chunk.content, tokenizeForFts(chunk.content),
        chunk.startOffset, chunk.endOffset, chunk.contentHash, chunk.embeddingModel, chunk.embeddingDimensions,
        chunk.embedding ? vectorBlob(chunk.embedding) : null, now, now);
    }
    this._insertVectors(memory, chunks);
  }

  _recordRevision(memory, operation, identity, now, reason) {
    this.db.prepare(`
      INSERT INTO memory_revisions(memory_id, revision, operation, snapshot_json, source_id, reason,
        actor_owner_id, actor_agent_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(memory.id, memory.revision, operation, jsonText(rowToMemory(memory), "revision"), memory.source_id,
      reason ?? null, identity.ownerId, identity.agentId, now);
  }

  async upsert(input, actor, options = {}) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid("记忆必须是对象");
    const identity = normalizeActor(actor ?? this.defaultActor);
    const content = normalizeText(input.content);
    if (!content) throw invalid("记忆内容不能为空");
    const scope = normalizeScope(input, identity);
    const contentHash = hashContent(content);
    const dedupeKey = `${hashScope(scope)}:${contentHash}`;
    const memoryKey = optionalString(input.memoryKey ?? input.key, "memoryKey");
    const id = optionalString(input.id, "memory.id") ?? randomUUID();
    const now = timestamp(options.now ?? Date.now(), "now");

    const byId = this._findById(id);
    if (byId) return this.update(id, input, identity, options);
    if (memoryKey) {
      const byKey = this._findByKey(identity, scope, memoryKey);
      if (byKey) return this.update(byKey.id, { ...input, id: byKey.id, memoryKey }, identity, options);
    }
    const duplicate = this._findByDedupe(dedupeKey);
    if (duplicate) return duplicateMemory(duplicate);
    if (input.sourceId) this._sourceById(input.sourceId, identity);

    const chunks = await this._prepareChunks(content);
    try {
      return this.db.transaction(() => {
        const raced = this._findById(id);
        if (raced) return duplicateMemory(raced);
        const racedDuplicate = this._findByDedupe(dedupeKey);
        if (racedDuplicate) return duplicateMemory(racedDuplicate);
        const source = this._resolveSource({
          source: input.source,
          sourceId: input.sourceId,
          sourceUri: input.sourceUri,
          sourceTitle: input.sourceTitle,
          sourceType: input.sourceType,
          reason: options.reason,
          contentHash,
          identity,
          scope,
        }, now);
        const confidence = input.confidence ?? 1;
        if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw invalid("confidence 必须在 0–1 之间");
        const sensitivity = input.sensitivity ?? "normal";
        if (!SENSITIVITIES.has(sensitivity)) throw invalid("sensitivity 不支持");
        const acl = normalizeAcl(input.acl);
        const memory = {
          id,
          owner_id: identity.ownerId,
          tenant_id: identity.tenantId,
          project_id: scope.projectId,
          agent_id: scope.agentId,
          scope: scope.scope,
          type: input.type ?? "fact",
          content,
          content_hash: contentHash,
          source_id: source.id,
          expires_at: timestamp(input.expiresAt, "expiresAt", { nullable: true }),
          confidence,
          revision: 1,
          sensitivity,
          acl_json: JSON.stringify(acl),
          memory_key: memoryKey,
          metadata_json: jsonText(input.metadata, "metadata"),
          dedupe_key: dedupeKey,
          created_at: now,
          updated_at: now,
          deleted_at: null,
        };
        this.db.prepare(`
          INSERT INTO memories(id, owner_id, tenant_id, project_id, agent_id, scope, type, content, content_hash,
            source_id, expires_at, confidence, revision, sensitivity, acl_json, memory_key, metadata_json,
            dedupe_key, created_at, updated_at, deleted_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        `).run(memory.id, memory.owner_id, memory.tenant_id, memory.project_id, memory.agent_id, memory.scope,
          memory.type, memory.content, memory.content_hash, memory.source_id, memory.expires_at, memory.confidence,
          memory.revision, memory.sensitivity, memory.acl_json, memory.memory_key, memory.metadata_json,
          memory.dedupe_key, memory.created_at, memory.updated_at);
        this._insertChunks(memory, chunks, now);
        this._recordRevision(memory, "create", identity, now, options.reason);
        return rowToMemory(this._findById(id));
      })();
    } catch (error) {
      if (error?.code === "SQLITE_CONSTRAINT_UNIQUE") {
        const raced = this._findByDedupe(dedupeKey);
        if (raced) return duplicateMemory(raced);
        const existingId = this._findById(id);
        if (existingId) throw new AppError("MEMORY_FORBIDDEN", "记忆 ID 已存在", { status: 403 });
      }
      throw error;
    }
  }

  async update(id, patch, actor, options = {}) {
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw invalid("更新内容必须是对象");
    const identity = normalizeActor(actor ?? this.defaultActor);
    const current = this._findById(id);
    if (!current) throw notFound();
    this._assertMutable(current, identity);
    const expectedRevision = options.expectedRevision ?? patch.expectedRevision ?? current.revision;
    if (expectedRevision !== current.revision) throw revisionConflict();

    const base = rowToMemory(current);
    const merged = { ...base, ...patch };
    const content = normalizeText(merged.content);
    if (!content) throw invalid("记忆内容不能为空");
    const scope = normalizeScope(merged, identity);
    const contentHash = hashContent(content);
    const dedupeKey = `${hashScope(scope)}:${contentHash}`;
    const memoryKey = optionalString(merged.memoryKey ?? merged.key, "memoryKey");
    const confidence = merged.confidence ?? 1;
    if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) throw invalid("confidence 必须在 0–1 之间");
    const sensitivity = merged.sensitivity ?? "normal";
    if (!SENSITIVITIES.has(sensitivity)) throw invalid("sensitivity 不支持");
    const acl = normalizeAcl(merged.acl);
    const expiresAt = timestamp(merged.expiresAt, "expiresAt", { nullable: true });
    const metadataJson = jsonText(merged.metadata, "metadata");
    const explicitSource = patch.source && typeof patch.source === "object";
    const explicitSourceId = patch.sourceId != null;
    const unchanged = contentHash === current.content_hash
      && scope.scope === current.scope
      && scope.projectId === current.project_id
      && scope.agentId === current.agent_id
      && (merged.type ?? "fact") === current.type
      && expiresAt === current.expires_at
      && confidence === current.confidence
      && sensitivity === current.sensitivity
      && JSON.stringify(acl) === current.acl_json
      && memoryKey === current.memory_key
      && metadataJson === current.metadata_json
      && (!explicitSourceId || patch.sourceId === current.source_id)
      && !explicitSource;
    if (unchanged) return duplicateMemory(current);

    const duplicate = this._findByDedupe(dedupeKey);
    if (duplicate && duplicate.id !== id) throw revisionConflict("相同内容已存在");
    const chunks = await this._prepareChunks(content);
    const now = timestamp(options.now ?? Date.now(), "now");

    return this.db.transaction(() => {
      const latest = this._findById(id);
      if (!latest) throw notFound();
      this._assertMutable(latest, identity);
      if (expectedRevision !== latest.revision) throw revisionConflict();
      const previousSource = latest.source_id ? this._sourceById(latest.source_id, identity, { includeDeleted: true }) : null;
      const source = this._resolveSource({
        source: patch.source,
        sourceId: patch.sourceId,
        reason: options.reason ?? patch.reason,
        contentHash,
        previousSource,
        identity,
        scope,
      }, now);
      const memory = {
        ...latest,
        project_id: scope.projectId,
        agent_id: scope.agentId,
        scope: scope.scope,
        type: merged.type ?? "fact",
        content,
        content_hash: contentHash,
        source_id: source.id,
        expires_at: expiresAt,
        confidence,
        revision: latest.revision + 1,
        sensitivity,
        acl_json: JSON.stringify(acl),
        memory_key: memoryKey,
        metadata_json: metadataJson,
        dedupe_key: dedupeKey,
        updated_at: now,
      };
      this._deleteVectors(id);
      this.db.prepare("DELETE FROM chunks WHERE memory_id = ?").run(id);
      this.db.prepare(`
        UPDATE memories SET project_id = ?, agent_id = ?, scope = ?, type = ?, content = ?, content_hash = ?,
          source_id = ?, expires_at = ?, confidence = ?, revision = ?, sensitivity = ?, acl_json = ?,
          memory_key = ?, metadata_json = ?, dedupe_key = ?, updated_at = ? WHERE id = ?
      `).run(memory.project_id, memory.agent_id, memory.scope, memory.type, memory.content, memory.content_hash,
        memory.source_id, memory.expires_at, memory.confidence, memory.revision, memory.sensitivity, memory.acl_json,
        memory.memory_key, memory.metadata_json, memory.dedupe_key, now, id);
      this._insertChunks(memory, chunks, now);
      this._recordRevision(memory, "update", identity, now, options.reason ?? patch.reason);
      return rowToMemory(this._findById(id));
    })();
  }

  remove(id, actor, options = {}) {
    const identity = normalizeActor(actor ?? this.defaultActor);
    const current = this._findById(id);
    if (!current) throw notFound();
    this._assertMutable(current, identity);
    const expectedRevision = options.expectedRevision ?? current.revision;
    if (expectedRevision !== current.revision) throw revisionConflict();
    const now = timestamp(options.now ?? Date.now(), "now");
    return this.db.transaction(() => {
      const latest = this._findById(id);
      if (!latest) throw notFound();
      this._assertMutable(latest, identity);
      if (expectedRevision !== latest.revision) throw revisionConflict();
      this._deleteVectors(id);
      this.db.prepare("UPDATE memories SET deleted_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?")
        .run(now, now, id);
      const memory = this._findById(id);
      this._recordRevision(memory, "delete", identity, now, options.reason);
      return rowToMemory(memory);
    })();
  }

  purge(id, actor) {
    const identity = normalizeActor(actor ?? this.defaultActor);
    const current = this._findById(id);
    if (!current) throw notFound();
    this._assertMutable(current, identity, { allowDeleted: true });
    return this.db.transaction(() => {
      this._deleteVectors(id);
      this.db.prepare("DELETE FROM chunks WHERE memory_id = ?").run(id);
      this.db.prepare("DELETE FROM memory_revisions WHERE memory_id = ?").run(id);
      this.db.prepare("DELETE FROM relations WHERE memory_id = ?").run(id);
      this.db.prepare("DELETE FROM memories WHERE id = ?").run(id);
      return { ok: true, id };
    })();
  }

  async undo(id, actor, options = {}) {
    const identity = normalizeActor(actor ?? this.defaultActor);
    const current = this._findById(id);
    if (!current) throw notFound();
    this._assertMutable(current, identity, { allowDeleted: true });
    const expectedRevision = options.expectedRevision ?? current.revision;
    if (expectedRevision !== current.revision) throw revisionConflict();
    const targetRevision = options.revision ?? current.revision - 1;
    if (!Number.isInteger(targetRevision) || targetRevision < 1 || targetRevision >= current.revision) throw invalid("撤销目标 revision 无效");
    const history = this.db.prepare("SELECT * FROM memory_revisions WHERE memory_id = ? AND revision = ?").get(id, targetRevision);
    if (!history) throw notFound("指定 revision 不存在");
    const snapshot = jsonValue(history.snapshot_json, null);
    if (!snapshot || snapshot.id !== id) throw new AppError("MEMORY_REVISION_CORRUPT", "revision 快照损坏", { status: 500 });

    const chunks = await this._prepareChunks(snapshot.content);
    const now = timestamp(options.now ?? Date.now(), "now");
    return this.db.transaction(() => {
      const latest = this._findById(id);
      if (!latest) throw notFound();
      this._assertMutable(latest, identity, { allowDeleted: true });
      if (expectedRevision !== latest.revision) throw revisionConflict();
      const source = snapshot.sourceId
        ? this._sourceById(snapshot.sourceId, identity, { includeDeleted: true })
        : this._resolveSource({ contentHash: snapshot.contentHash, identity, scope: snapshot }, now);
      this._deleteVectors(id);
      this.db.prepare("DELETE FROM chunks WHERE memory_id = ?").run(id);
      this.db.prepare(`
        UPDATE memories SET project_id = ?, agent_id = ?, scope = ?, type = ?, content = ?, content_hash = ?,
          source_id = ?, expires_at = ?, confidence = ?, revision = ?, sensitivity = ?, acl_json = ?,
          memory_key = ?, metadata_json = ?, dedupe_key = ?, deleted_at = ?, updated_at = ? WHERE id = ?
      `).run(snapshot.projectId, snapshot.agentId, snapshot.scope, snapshot.type, snapshot.content, snapshot.contentHash,
        source.id, snapshot.expiresAt, snapshot.confidence, latest.revision + 1, snapshot.sensitivity, JSON.stringify(snapshot.acl),
        snapshot.memoryKey, jsonText(snapshot.metadata, "metadata"), `${hashScope(snapshot)}:${snapshot.contentHash}`,
        snapshot.deletedAt, now, id);
      const memory = this._findById(id);
      this._insertChunks(memory, chunks, now);
      this._recordRevision(memory, "undo", identity, now, options.reason ?? `restore:${targetRevision}`);
      return rowToMemory(memory);
    })();
  }

  get(id, actor, options = {}) {
    const identity = normalizeActor(actor ?? this.defaultActor);
    const access = buildAccessFilter("m", identity, { now: options.now ?? Date.now(), includeExpired: options.includeExpired ?? false });
    const row = this.db.prepare(`
      SELECT m.*, ${sourceSelect("s")}
      FROM memories m LEFT JOIN sources s ON s.id = m.source_id
      WHERE m.id = ? AND ${access.sql}
    `).get(id, ...access.params);
    return row ? { ...rowToMemory(row), source: sourceFromJoinedRow(row) } : null;
  }

  list(filters = {}, actor, options = {}) {
    const identity = normalizeActor(actor ?? this.defaultActor);
    if (filters.scope !== undefined && !SCOPES.has(filters.scope)) throw invalid("scope 不支持");
    const access = buildAccessFilter("m", identity, {
      now: options.now ?? Date.now(),
      includeExpired: options.includeExpired ?? false,
      scope: filters.scope,
      projectId: filters.projectId,
      agentId: filters.agentId,
    });
    const limit = filters.limit ?? 100;
    const offset = filters.offset ?? 0;
    if (!Number.isInteger(limit) || limit < 0 || limit > 500 || !Number.isInteger(offset) || offset < 0) {
      throw invalid("limit 或 offset 无效");
    }
    const rows = this.db.prepare(`
      SELECT m.*, ${sourceSelect("s")}
      FROM memories m LEFT JOIN sources s ON s.id = m.source_id
      WHERE ${access.sql} ORDER BY m.updated_at DESC, m.id ASC LIMIT ? OFFSET ?
    `).all(...access.params, limit, offset);
    return rows.map((row) => ({ ...rowToMemory(row), source: sourceFromJoinedRow(row) }));
  }

  count(actor, options = {}) {
    const identity = normalizeActor(actor ?? this.defaultActor);
    const access = buildAccessFilter("m", identity, { now: options.now ?? Date.now(), includeExpired: options.includeExpired ?? false });
    return this.db.prepare(`SELECT COUNT(*) AS count FROM memories m WHERE ${access.sql}`).get(...access.params).count;
  }

  addSource(input, actor) {
    const identity = normalizeActor(actor ?? this.defaultActor);
    const scope = normalizeScope(input, identity);
    const now = timestamp(input.now ?? Date.now(), "now");
    return rowToSource(this.db.transaction(() => this._upsertSourceRow(input, identity, scope, now))());
  }

  getSource(id, actor, options = {}) {
    const identity = normalizeActor(actor ?? this.defaultActor);
    const row = this._sourceById(id, identity, { includeDeleted: options.includeDeleted ?? false });
    return rowToSource(row);
  }

  listSources(filters = {}, actor) {
    const identity = normalizeActor(actor ?? this.defaultActor);
    const limit = filters.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 0 || limit > 500) throw invalid("limit 无效");
    const rows = this.db.prepare(`
      SELECT * FROM sources WHERE owner_id = ? AND tenant_id = ? AND deleted_at IS NULL
      ORDER BY updated_at DESC, id ASC LIMIT ?
    `).all(identity.ownerId, identity.tenantId, limit);
    return rows.map(rowToSource);
  }

  addRelation(input, actor) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid("relation 必须是对象");
    const identity = normalizeActor(actor ?? this.defaultActor);
    if ((input.ownerId != null && input.ownerId !== identity.ownerId) || (input.tenantId != null && input.tenantId !== identity.tenantId)) {
      throw new AppError("MEMORY_FORBIDDEN", "不能跨 owner 或 tenant 写入关系", { status: 403 });
    }
    const fromType = input.fromType ?? "entity";
    const fromId = input.fromId ?? input.from;
    const relationType = input.relationType ?? input.type ?? input.relation;
    const toType = input.toType ?? "entity";
    const toId = input.toId ?? input.to;
    for (const [label, value] of Object.entries({ fromType, fromId, relationType, toType, toId })) {
      if (typeof value !== "string" || !value) throw invalid(`relation.${label} 不能为空`);
    }
    const memoryId = optionalString(input.memoryId, "relation.memoryId");
    const sourceId = optionalString(input.sourceId, "relation.sourceId");
    if (memoryId) {
      const row = this._findById(memoryId);
      this._assertMutable(row, identity);
    }
    if (sourceId) this._sourceById(sourceId, identity);
    const id = optionalString(input.id, "relation.id") ?? randomUUID();
    const now = timestamp(input.now ?? Date.now(), "now");
    return this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO relations(id, owner_id, tenant_id, from_type, from_id, relation_type, to_type, to_id,
          memory_id, source_id, properties_json, created_at, deleted_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
        ON CONFLICT(owner_id, tenant_id, from_type, from_id, relation_type, to_type, to_id) DO UPDATE SET
          id = excluded.id, memory_id = excluded.memory_id, source_id = excluded.source_id,
          properties_json = excluded.properties_json, deleted_at = NULL
      `).run(id, identity.ownerId, identity.tenantId, fromType, fromId, relationType, toType, toId,
        memoryId, sourceId, jsonText(input.properties ?? input.metadata, "relation.properties"), now);
      return rowToRelation(this.db.prepare("SELECT * FROM relations WHERE owner_id = ? AND tenant_id = ? AND from_type = ? AND from_id = ? AND relation_type = ? AND to_type = ? AND to_id = ?")
        .get(identity.ownerId, identity.tenantId, fromType, fromId, relationType, toType, toId));
    })();
  }

  listRelations(filters = {}, actor) {
    const identity = normalizeActor(actor ?? this.defaultActor);
    const limit = filters.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 0 || limit > 500) throw invalid("limit 无效");
    if (filters.memoryId) {
      const memory = this._findById(filters.memoryId);
      this._assertMutable(memory, identity);
    }
    const rows = filters.memoryId
      ? this.db.prepare("SELECT * FROM relations WHERE owner_id = ? AND tenant_id = ? AND memory_id = ? AND deleted_at IS NULL LIMIT ?")
        .all(identity.ownerId, identity.tenantId, filters.memoryId, limit)
      : this.db.prepare("SELECT * FROM relations WHERE owner_id = ? AND tenant_id = ? AND deleted_at IS NULL LIMIT ?")
        .all(identity.ownerId, identity.tenantId, limit);
    return rows.map(rowToRelation);
  }

  getRevision(id, revision, actor) {
    const identity = normalizeActor(actor ?? this.defaultActor);
    const current = this._findById(id);
    this._assertMutable(current, identity, { allowDeleted: true });
    const row = this.db.prepare("SELECT * FROM memory_revisions WHERE memory_id = ? AND revision = ?").get(id, revision);
    if (!row) throw notFound("指定 revision 不存在");
    return jsonValue(row.snapshot_json, null);
  }

  status() {
    const memories = this.db.prepare("SELECT COUNT(*) AS count FROM memories WHERE deleted_at IS NULL").get().count;
    const sources = this.db.prepare("SELECT COUNT(*) AS count FROM sources WHERE deleted_at IS NULL").get().count;
    const mode = !this.vector.available ? "degraded" : this.embedding ? "hybrid" : "lexical";
    return {
      available: true,
      mode,
      fts: true,
      vector: this.vector.available,
      model: this.embeddingModel,
      dimensions: this.vector.dimensions,
      memories,
      sources,
      lexicalCjk: true,
      scoring: "absolute",
      error: this.vector.error ?? this.embeddingError,
    };
  }

  search(options, actor) {
    const { MemoryRetrieval } = require("./retrieval");
    this.retrieval ??= new MemoryRetrieval(this, {
      ...this.options.retrieval,
      actor: this.defaultActor,
      embedding: this.embedding,
    });
    return this.retrieval.search(options, actor);
  }

  close() {
    if (this.ownsDb) this.db.close();
  }
}

function createMemoryStore(db, options) {
  return new MemoryStore(db, options);
}

module.exports = {
  MemoryStore,
  createMemoryStore,
  buildAccessFilter,
  fullAclAllows,
  canAccessFull,
  rowToMemory,
  rowToSource,
  sourceSelect,
  sourceFromJoinedRow,
  DEFAULT_RETRIEVAL,
};
