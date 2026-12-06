/* global afterEach, describe, expect, it */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");
const { MemoryStore } = require("../../src/main/memory/store");
const { SCHEMA_VERSION } = require("../../src/main/memory/schema");
const { tokenizeForFts, isCjkChar } = require("../../src/main/memory/tokenize-cjk");
const { toFtsQuery } = require("../../src/main/memory/retrieval");
const { hashContent } = require("../../src/main/memory/hash");

const databases = [];
const stores = [];
const directories = [];
const actor = { ownerId: "owner-a", tenantId: "tenant-a", projectId: "project-a", agentId: "agent-a" };
const CHINESE_MEMORY = "打包产物应该按版本放到独立目录";
const ENGLISH_MEMORY = "release artifacts go to a versioned directory";

function createStore(options = {}) {
  const db = new Database(":memory:");
  databases.push(db);
  const store = new MemoryStore(db, { vector: false, ...options });
  stores.push(store);
  return store;
}

function tempFile(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "my-agent-memory-cjk-"));
  directories.push(dir);
  return path.join(dir, name);
}

afterEach(() => {
  while (stores.length) stores.pop().close();
  while (databases.length) databases.pop().close();
  while (directories.length) fs.rmSync(directories.pop(), { recursive: true, force: true });
});

/** 造一个 v1 库：chunks 无 content_tokens，chunks_fts 索引未分词的 content。 */
function createVersion1Database(filename) {
  const db = new Database(filename);
  db.exec(`
    CREATE TABLE memories(
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE chunks(
      id TEXT PRIMARY KEY,
      memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
      source_id TEXT,
      ordinal INTEGER NOT NULL,
      content TEXT NOT NULL,
      start_offset INTEGER NOT NULL DEFAULT 0,
      end_offset INTEGER NOT NULL DEFAULT 0,
      content_hash TEXT,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE VIRTUAL TABLE chunks_fts USING fts5(
      content,
      memory_id UNINDEXED,
      source_id UNINDEXED,
      content='chunks',
      tokenize='unicode61'
    );
    CREATE TRIGGER chunks_fts_ai AFTER INSERT ON chunks BEGIN
      INSERT INTO chunks_fts(rowid, content, memory_id, source_id)
      VALUES (new.rowid, new.content, new.memory_id, new.source_id);
    END;
    CREATE TRIGGER chunks_fts_ad AFTER DELETE ON chunks BEGIN
      INSERT INTO chunks_fts(chunks_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
    END;
    CREATE TRIGGER chunks_fts_au AFTER UPDATE ON chunks BEGIN
      INSERT INTO chunks_fts(chunks_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
      INSERT INTO chunks_fts(rowid, content, memory_id, source_id)
      VALUES (new.rowid, new.content, new.memory_id, new.source_id);
    END;
  `);
  const insertMemory = db.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)");
  const insertChunk = db.prepare(`
    INSERT INTO chunks(id, memory_id, source_id, ordinal, content, start_offset, end_offset, content_hash, created_at, updated_at)
    VALUES (?, ?, NULL, 0, ?, 0, ?, ?, 100, 100)
  `);
  const rows = [
    ["legacy-zh", CHINESE_MEMORY],
    ["legacy-en", ENGLISH_MEMORY],
  ];
  for (const [id, content] of rows) {
    insertMemory.run(id, actor.ownerId, actor.tenantId, content, 100, 100);
    insertChunk.run(`chunk-${id}`, id, content, content.length, hashContent(content));
  }
  db.pragma("user_version = 1");
  db.close();
}

describe("tokenizeForFts", () => {
  it("keeps non-CJK runs, splits CJK into bigrams, and handles mixed text", () => {
    expect(tokenizeForFts("Hello World")).toBe("hello world");
    expect(tokenizeForFts("v1.3.1")).toBe("v1.3.1");
    expect(tokenizeForFts("打")).toBe("打");
    expect(tokenizeForFts("打包")).toBe("打包");
    expect(tokenizeForFts("打包产物")).toBe("打包 包产 产物");
    expect(tokenizeForFts("用SQLite存打包产物")).toBe("用 sqlite 存打 打包 包产 产物");
    expect(tokenizeForFts("")).toBe("");
    expect(tokenizeForFts(null)).toBe("");
    expect(isCjkChar("打")).toBe(true);
    expect(isCjkChar("カ")).toBe(true);
    expect(isCjkChar("한")).toBe(true);
    expect(isCjkChar("a")).toBe(false);
  });

  it("builds an OR query of quoted tokens", () => {
    expect(toFtsQuery("brown fox")).toBe('"brown" OR "fox"');
    expect(toFtsQuery("打包产物放哪了")).toBe('"打包" OR "包产" OR "产物" OR "物放" OR "放哪" OR "哪了"');
    expect(toFtsQuery("打包 打包")).toBe('"打包"');
    expect(toFtsQuery('"); DROP TABLE memories; --')).toBe('"drop" OR "table" OR "memories"');
    expect(toFtsQuery("")).toBe("");
  });
});

describe("CJK lexical retrieval", () => {
  it("recalls Chinese memories with substring queries", async () => {
    const store = createStore();
    const chinese = await store.upsert({ content: CHINESE_MEMORY, scope: "user" }, actor);
    await store.upsert({ content: ENGLISH_MEMORY, scope: "user" }, actor);

    const howTo = await store.search({ query: "打包产物放哪了", topK: 5 }, actor);
    expect(howTo.map((result) => result.memory.id)).toEqual([chinese.id]);
    expect(howTo[0].snippet).toContain("打包产物");

    const check = await store.search({ query: "请帮我检查一下打包配置", topK: 5 }, actor);
    expect(check.map((result) => result.memory.id)).toEqual([chinese.id]);
    expect(store.status()).toMatchObject({ lexicalCjk: true, fts: true });
  });

  it("keeps English queries behaving as terms OR'd together", async () => {
    const store = createStore();
    const fox = await store.upsert({ content: "The quick brown fox jumps over the lazy dog", scope: "user" }, actor);
    const spread = await store.upsert({ content: "alpha gamma beta", scope: "user" }, actor);

    const phrase = await store.search({ query: "brown fox", topK: 5 }, actor);
    expect(phrase.map((result) => result.memory.id)).toEqual([fox.id]);
    expect(phrase[0].snippet).toContain("brown");

    const nonAdjacent = await store.search({ query: "alpha beta", topK: 5 }, actor);
    expect(nonAdjacent.map((result) => result.memory.id)).toContain(spread.id);
  });

  it("indexes content_tokens on create, update, and reindex paths", async () => {
    const store = createStore();
    const memory = await store.upsert({ content: CHINESE_MEMORY, scope: "user" }, actor);
    const tokensOf = (id) => store.db.prepare("SELECT content_tokens FROM chunks WHERE memory_id = ?").get(id).content_tokens;
    expect(tokensOf(memory.id)).toBe(tokenizeForFts(CHINESE_MEMORY));

    await store.update(memory.id, { content: "打包配置写在 vite 配置文件里" }, actor);
    expect(tokensOf(memory.id)).toBe(tokenizeForFts("打包配置写在 vite 配置文件里"));
    expect((await store.search({ query: "打包配置在哪", topK: 5 }, actor)).map((result) => result.memory.id))
      .toEqual([memory.id]);

    // app-services 的重建路径也走 _insertChunks，必须同样写 tokens。
    const chunks = await store._prepareChunks("打包产物应该按版本放到独立目录");
    store.db.prepare("DELETE FROM chunks WHERE memory_id = ?").run(memory.id);
    store._insertChunks(store._findById(memory.id), chunks, Date.now());
    for (const row of store.db.prepare("SELECT content_tokens FROM chunks").all()) expect(row.content_tokens).not.toBe("");
  });

  it("repairs content_tokens for chunks written outside the store", async () => {
    const filename = tempFile("memory-raw.sqlite");
    const first = MemoryStore.open(filename, { vector: false });
    const memory = await first.upsert({ content: CHINESE_MEMORY, scope: "user" }, actor);
    const raw = "手工写入的 raw chunk";
    first.db.prepare(`
      INSERT INTO chunks(id, memory_id, source_id, ordinal, content, start_offset, end_offset, content_hash, created_at, updated_at)
      VALUES ('raw-chunk', ?, NULL, 9, ?, 0, 0, ?, 1, 1)
    `).run(memory.id, raw, hashContent(raw));
    expect(first.db.prepare("SELECT content_tokens FROM chunks WHERE id = 'raw-chunk'").get().content_tokens).toBe("");
    first.close();

    const reopened = MemoryStore.open(filename, { vector: false });
    stores.push(reopened);
    expect(reopened.db.prepare("SELECT content_tokens FROM chunks WHERE id = 'raw-chunk'").get().content_tokens)
      .toBe(tokenizeForFts(raw));
    const results = await reopened.search({ query: "手工写入", topK: 5 }, actor);
    expect(results.map((result) => result.memory.id)).toContain(memory.id);
  });
});

describe("v1 to v2 migration", () => {
  it("backfills tokens so old rows are recalled by Chinese queries, and reopening is idempotent", async () => {
    const filename = tempFile("memory-v1.sqlite");
    createVersion1Database(filename);

    const store = MemoryStore.open(filename, { vector: false });
    expect(store.db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBe(2);
    for (const row of store.db.prepare("SELECT content, content_tokens FROM chunks").all()) {
      expect(row.content_tokens).toBe(tokenizeForFts(row.content));
    }
    const zhId = store.db.prepare("SELECT memory_id FROM chunks WHERE content = ?").get(CHINESE_MEMORY).memory_id;

    const chinese = await store.search({ query: "打包产物放哪了", topK: 5 }, actor);
    expect(chinese.map((result) => result.memory.id)).toEqual([zhId]);
    const english = await store.search({ query: "versioned directory", topK: 5 }, actor);
    expect(english).toHaveLength(1);
    expect(english[0].memory.content).toBe(ENGLISH_MEMORY);
    store.close();

    const reopened = MemoryStore.open(filename, { vector: false });
    stores.push(reopened);
    expect(reopened.db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    expect(reopened.db.prepare("SELECT COUNT(*) AS count FROM chunks").get().count).toBe(2);
    expect(reopened.db.prepare("SELECT content_tokens FROM chunks WHERE content = ?").get(CHINESE_MEMORY).content_tokens)
      .toBe(tokenizeForFts(CHINESE_MEMORY));
    expect((await reopened.search({ query: "打包产物放哪了", topK: 5 }, actor)).map((result) => result.memory.id))
      .toEqual([zhId]);
  });
});
