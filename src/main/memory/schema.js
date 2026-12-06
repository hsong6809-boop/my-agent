const { AppError } = require("../lib/errors");
const { SCOPES } = require("./constants");
const { hashContent, hashScope } = require("./hash");
const { tokenizeForFts } = require("./tokenize-cjk");

const SCHEMA_VERSION = 2;
const TOKEN_BACKFILL_BATCH = 500;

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
      content_tokens TEXT NOT NULL DEFAULT '',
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
    content_tokens: "TEXT NOT NULL DEFAULT ''",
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

// 外部内容表的索引值必须能由 chunks 列还原，rebuild 才能和触发器写出的索引一致。
// content_tokens 为空说明该行不是经 MemoryStore 写入的（历史 raw SQL），退回 content 索引，
// 保证这类行仍然可被英文检索，并在下次打开时由 backfillChunkTokens 补齐 tokens。
function indexedTokens(alias) {
  return `CASE WHEN ${alias}.content_tokens = '' THEN ${alias}.content ELSE ${alias}.content_tokens END`;
}

const FTS_TABLE_DEFINITION = `
  CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
    content_tokens,
    memory_id UNINDEXED,
    source_id UNINDEXED,
    content='chunks',
    tokenize='unicode61'
  )
`;

const FTS_TRIGGER_DEFINITION = `
  CREATE TRIGGER IF NOT EXISTS chunks_fts_ai AFTER INSERT ON chunks BEGIN
    INSERT INTO chunks_fts(rowid, content_tokens, memory_id, source_id)
    VALUES (new.rowid, ${indexedTokens("new")}, new.memory_id, new.source_id);
  END;
  CREATE TRIGGER IF NOT EXISTS chunks_fts_ad AFTER DELETE ON chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts, rowid, content_tokens)
    VALUES ('delete', old.rowid, ${indexedTokens("old")});
  END;
  CREATE TRIGGER IF NOT EXISTS chunks_fts_au AFTER UPDATE ON chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts, rowid, content_tokens)
    VALUES ('delete', old.rowid, ${indexedTokens("old")});
    INSERT INTO chunks_fts(rowid, content_tokens, memory_id, source_id)
    VALUES (new.rowid, ${indexedTokens("new")}, new.memory_id, new.source_id);
  END;
`;

function dropFtsTriggers(db) {
  db.exec(`
    DROP TRIGGER IF EXISTS chunks_fts_ai;
    DROP TRIGGER IF EXISTS chunks_fts_ad;
    DROP TRIGGER IF EXISTS chunks_fts_au;
  `);
}

function dropFts(db) {
  dropFtsTriggers(db);
  db.exec("DROP TABLE IF EXISTS chunks_fts");
}

/**
 * 回填 content_tokens：迁移时补齐全部历史行，日常打开时只补 raw SQL 漏掉的行。
 * 分批的意义在于不把整表内容一次性读进内存。
 */
function backfillChunkTokens(db, { onlyMissing = true } = {}) {
  const where = onlyMissing ? "rowid > ? AND content_tokens = ''" : "rowid > ?";
  const select = db.prepare(`SELECT rowid, content FROM chunks WHERE ${where} ORDER BY rowid LIMIT ?`);
  const update = db.prepare("UPDATE chunks SET content_tokens = ? WHERE rowid = ?");
  let cursor = 0;
  let updated = 0;
  for (;;) {
    const rows = select.all(cursor, TOKEN_BACKFILL_BATCH);
    if (!rows.length) break;
    for (const row of rows) {
      cursor = row.rowid;
      const tokens = tokenizeForFts(row.content);
      update.run(tokens, row.rowid);
      if (tokens) updated += 1;
    }
    if (rows.length < TOKEN_BACKFILL_BATCH) break;
  }
  return updated;
}

function setupFts(db) {
  try {
    db.exec(FTS_TABLE_DEFINITION);
  } catch (error) {
    throw new AppError("MEMORY_FTS_UNAVAILABLE", "SQLite FTS5 不可用", { status: 503, details: error });
  }
  db.exec(FTS_TRIGGER_DEFINITION);
}

function migrateSchema(db, { now = Date.now() } = {}) {
  if (!db || typeof db.transaction !== "function") throw new TypeError("migrateSchema 需要 better-sqlite3 数据库实例");
  const existingVersion = db.pragma("user_version", { simple: true });
  if (existingVersion > SCHEMA_VERSION) {
    throw new AppError("MEMORY_SCHEMA_TOO_NEW", `数据库 schema 版本 ${existingVersion} 高于支持的 ${SCHEMA_VERSION}`, { status: 500 });
  }
  const needsTokenRebuild = existingVersion < 2;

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

    // v1 的 chunks_fts 索引的是未分词的 content，必须整表重建才能换成 tokens。
    // v2 库里只补漏 tokens 的行（触发器会增量维护索引），不再每次启动整表 rebuild。
    if (needsTokenRebuild) {
      dropFts(db);
      backfillChunkTokens(db, { onlyMissing: false });
      setupFts(db);
      db.prepare("INSERT INTO chunks_fts(chunks_fts) VALUES('rebuild')").run();
    } else {
      backfillChunkTokens(db);
      setupFts(db);
    }
    db.prepare("INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(SCHEMA_VERSION, now);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  })();

  return { version: SCHEMA_VERSION, fts: true, migrated: needsTokenRebuild };
}

module.exports = {
  SCHEMA_VERSION,
  TABLE_DEFINITIONS,
  migrateSchema,
  initializeSchema: migrateSchema,
  setupFts,
};

