const { AppError } = require("../lib/errors");
const { SCOPES } = require("./constants");
const { hashContent, hashScope } = require("./hash");

const SCHEMA_VERSION = 1;

const TABLE_DEFINITIONS = {
  sources: `
    CREATE TABLE IF NOT EXISTS sources (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      project_id TEXT,
      agent_id TEXT,
      source_type TEXT NOT NULL DEFAULT 'manual',
      uri TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      content_hash TEXT,
      mime_type TEXT,
      size_bytes INTEGER,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER
    )
  `,
  memories: `
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      project_id TEXT,
      agent_id TEXT,
      scope TEXT NOT NULL DEFAULT 'user' CHECK (scope IN ('user', 'project', 'agent')),
      type TEXT NOT NULL DEFAULT 'fact',
      content TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
      expires_at INTEGER,
      confidence REAL NOT NULL DEFAULT 1.0 CHECK (confidence >= 0 AND confidence <= 1),
      revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
      sensitivity TEXT NOT NULL DEFAULT 'normal' CHECK (sensitivity IN ('normal', 'high', 'secret')),
      acl_json TEXT NOT NULL DEFAULT '{"allow":[],"deny":[]}',
      memory_key TEXT,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      dedupe_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER
    )
  `,
  chunks: `
    CREATE TABLE IF NOT EXISTS chunks (
      id TEXT PRIMARY KEY,
      memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
      source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
      ordinal INTEGER NOT NULL,
      content TEXT NOT NULL,
      start_offset INTEGER NOT NULL,
      end_offset INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      embedding_model TEXT,
      embedding_dimensions INTEGER,
      embedding BLOB,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE (memory_id, ordinal)
    )
  `,
  relations: `
    CREATE TABLE IF NOT EXISTS relations (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      from_type TEXT NOT NULL,
      from_id TEXT NOT NULL,
      relation_type TEXT NOT NULL,
      to_type TEXT NOT NULL,
      to_id TEXT NOT NULL,
      memory_id TEXT REFERENCES memories(id) ON DELETE CASCADE,
      source_id TEXT REFERENCES sources(id) ON DELETE SET NULL,
      properties_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      deleted_at INTEGER,
      UNIQUE (owner_id, tenant_id, from_type, from_id, relation_type, to_type, to_id)
    )
  `,
  memory_revisions: `
    CREATE TABLE IF NOT EXISTS memory_revisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      operation TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      source_id TEXT,
      reason TEXT,
      actor_owner_id TEXT,
      actor_agent_id TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE (memory_id, revision)
    )
  `,
};

const LEGACY_COLUMNS = {
  sources: {
    project_id: "TEXT",
    agent_id: "TEXT",
    source_type: "TEXT NOT NULL DEFAULT 'manual'",
    uri: "TEXT NOT NULL DEFAULT ''",
    title: "TEXT NOT NULL DEFAULT ''",
    content_hash: "TEXT",
    mime_type: "TEXT",
    size_bytes: "INTEGER",
    metadata_json: "TEXT NOT NULL DEFAULT '{}'",
    created_at: "INTEGER NOT NULL DEFAULT 0",
    updated_at: "INTEGER NOT NULL DEFAULT 0",
    deleted_at: "INTEGER",
  },
  memories: {
    project_id: "TEXT",
    agent_id: "TEXT",
    scope: "TEXT NOT NULL DEFAULT 'user'",
    type: "TEXT NOT NULL DEFAULT 'fact'",
    content_hash: "TEXT",
    source_id: "TEXT",
    expires_at: "INTEGER",
    confidence: "REAL NOT NULL DEFAULT 1.0",
    revision: "INTEGER NOT NULL DEFAULT 1",
    sensitivity: "TEXT NOT NULL DEFAULT 'normal'",
    acl_json: `TEXT NOT NULL DEFAULT '{"allow":[],"deny":[]}'`,
    memory_key: "TEXT",
    metadata_json: "TEXT NOT NULL DEFAULT '{}'",
    dedupe_key: "TEXT",
    created_at: "INTEGER NOT NULL DEFAULT 0",
    updated_at: "INTEGER NOT NULL DEFAULT 0",
    deleted_at: "INTEGER",
  },
  chunks: {
    source_id: "TEXT",
    start_offset: "INTEGER NOT NULL DEFAULT 0",
    end_offset: "INTEGER NOT NULL DEFAULT 0",
    content_hash: "TEXT",
    embedding_model: "TEXT",
    embedding_dimensions: "INTEGER",
    embedding: "BLOB",
    created_at: "INTEGER NOT NULL DEFAULT 0",
    updated_at: "INTEGER NOT NULL DEFAULT 0",
  },
  relations: {
    memory_id: "TEXT",
    source_id: "TEXT",
    properties_json: "TEXT NOT NULL DEFAULT '{}'",
    created_at: "INTEGER NOT NULL DEFAULT 0",
    deleted_at: "INTEGER",
  },
  memory_revisions: {
    source_id: "TEXT",
    reason: "TEXT",
    actor_owner_id: "TEXT",
    actor_agent_id: "TEXT",
    created_at: "INTEGER NOT NULL DEFAULT 0",
  },
};

const INDEX_DEFINITIONS = [
  "CREATE INDEX IF NOT EXISTS idx_memories_access ON memories(owner_id, tenant_id, scope, project_id, agent_id, deleted_at)",
  "CREATE INDEX IF NOT EXISTS idx_memories_key ON memories(owner_id, tenant_id, scope, memory_key, deleted_at)",
  "CREATE INDEX IF NOT EXISTS idx_memories_source ON memories(source_id)",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_memories_dedupe ON memories(dedupe_key) WHERE deleted_at IS NULL",
  "CREATE INDEX IF NOT EXISTS idx_chunks_memory ON chunks(memory_id, ordinal)",
  "CREATE INDEX IF NOT EXISTS idx_chunks_source ON chunks(source_id)",
  "CREATE INDEX IF NOT EXISTS idx_sources_lookup ON sources(owner_id, tenant_id, source_type, uri, content_hash, deleted_at)",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_sources_dedupe ON sources(owner_id, tenant_id, source_type, uri, content_hash) WHERE deleted_at IS NULL AND content_hash IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS idx_relations_memory ON relations(memory_id, deleted_at)",
  "CREATE INDEX IF NOT EXISTS idx_relations_entities ON relations(owner_id, tenant_id, from_type, from_id, deleted_at)",
  "CREATE INDEX IF NOT EXISTS idx_revisions_memory ON memory_revisions(memory_id, revision DESC)",
];

function tableColumns(db, table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name));
}

function ensureColumns(db, table, definitions) {
  const existing = tableColumns(db, table);
  for (const [name, definition] of Object.entries(definitions)) {
    if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
}

function backfillMemories(db, now) {
  const rows = db.prepare("SELECT * FROM memories").all();
  const update = db.prepare(`
    UPDATE memories
    SET scope = ?, content_hash = ?, dedupe_key = ?, revision = ?,
        sensitivity = ?, acl_json = ?, metadata_json = ?, created_at = ?, updated_at = ?
    WHERE id = ?
  `);

  for (const row of rows) {
    const scope = SCOPES.has(row.scope) ? row.scope : "user";
    const contentHash = row.content_hash || hashContent(row.content);
    const dedupeKey = row.dedupe_key || `${hashScope({
      ownerId: row.owner_id,
      tenantId: row.tenant_id,
      scope,
      projectId: row.project_id,
      agentId: row.agent_id,
    })}:${contentHash}`;
    const revision = Number.isInteger(row.revision) && row.revision >= 1 ? row.revision : 1;
    const sensitivity = ["normal", "high", "secret"].includes(row.sensitivity) ? row.sensitivity : "normal";
    const aclJson = row.acl_json || '{"allow":[],"deny":[]}';
    const metadataJson = row.metadata_json || "{}";
    const createdAt = Number.isFinite(row.created_at) && row.created_at > 0 ? row.created_at : now;
    const updatedAt = Number.isFinite(row.updated_at) && row.updated_at > 0 ? row.updated_at : createdAt;
    update.run(scope, contentHash, dedupeKey, revision, sensitivity, aclJson, metadataJson, createdAt, updatedAt, row.id);
  }
}

function backfillTimestamps(db, table, now) {
  const columns = tableColumns(db, table);
  if (columns.has("created_at")) {
    db.prepare(`UPDATE ${table} SET created_at = ? WHERE created_at = 0 OR created_at IS NULL`).run(now);
  }
  if (columns.has("updated_at")) {
    db.prepare(`UPDATE ${table} SET updated_at = ? WHERE updated_at = 0 OR updated_at IS NULL`).run(now);
  }
}

function setupFts(db) {
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        content,
        memory_id UNINDEXED,
        source_id UNINDEXED,
        content='chunks',
        tokenize='unicode61'
      )
    `);
  } catch (error) {
    throw new AppError("MEMORY_FTS_UNAVAILABLE", "SQLite FTS5 不可用", { status: 503, details: error });
  }

  db.exec(`
    CREATE TRIGGER IF NOT EXISTS chunks_fts_ai AFTER INSERT ON chunks BEGIN
      INSERT INTO chunks_fts(rowid, content, memory_id, source_id)
      VALUES (new.rowid, new.content, new.memory_id, new.source_id);
    END;
    CREATE TRIGGER IF NOT EXISTS chunks_fts_ad AFTER DELETE ON chunks BEGIN
      INSERT INTO chunks_fts(chunks_fts, rowid, content)
      VALUES ('delete', old.rowid, old.content);
    END;
    CREATE TRIGGER IF NOT EXISTS chunks_fts_au AFTER UPDATE ON chunks BEGIN
      INSERT INTO chunks_fts(chunks_fts, rowid, content)
      VALUES ('delete', old.rowid, old.content);
      INSERT INTO chunks_fts(rowid, content, memory_id, source_id)
      VALUES (new.rowid, new.content, new.memory_id, new.source_id);
    END;
  `);
}

function migrateSchema(db, { now = Date.now() } = {}) {
  if (!db || typeof db.transaction !== "function") throw new TypeError("migrateSchema 需要 better-sqlite3 数据库实例");
  const existingVersion = db.pragma("user_version", { simple: true });
  if (existingVersion > SCHEMA_VERSION) {
    throw new AppError("MEMORY_SCHEMA_TOO_NEW", `数据库 schema 版本 ${existingVersion} 高于支持的 ${SCHEMA_VERSION}`, { status: 500 });
  }

  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at INTEGER NOT NULL
      )
    `);
    for (const definition of Object.values(TABLE_DEFINITIONS)) db.exec(definition);
    for (const [table, definitions] of Object.entries(LEGACY_COLUMNS)) ensureColumns(db, table, definitions);

    backfillMemories(db, now);
    for (const table of ["sources", "chunks", "relations", "memory_revisions"]) backfillTimestamps(db, table, now);
    for (const definition of INDEX_DEFINITIONS) db.exec(definition);

    setupFts(db);
    db.prepare("INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')").run();
    db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(SCHEMA_VERSION, now);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  })();

  return { version: SCHEMA_VERSION, fts: true };
}

module.exports = {
  SCHEMA_VERSION,
  TABLE_DEFINITIONS,
  migrateSchema,
  initializeSchema: migrateSchema,
  setupFts,
};
