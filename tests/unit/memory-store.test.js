/* global afterEach, describe, expect, it */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");
const { MemoryStore } = require("../../src/main/memory/store");
const { migrateSchema, SCHEMA_VERSION } = require("../../src/main/memory/schema");
const { hashContent } = require("../../src/main/memory/hash");

const databases = [];
const stores = [];
const directories = [];
const actor = {
  ownerId: "owner-a",
  tenantId: "tenant-a",
  projectId: "project-a",
  agentId: "agent-a",
};

function createStore(options = {}) {
  const db = new Database(":memory:");
  databases.push(db);
  const store = new MemoryStore(db, options);
  stores.push(store);
  return store;
}

function tempDirectory(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

afterEach(() => {
  while (stores.length) stores.pop().close();
  while (databases.length) databases.pop().close();
  while (directories.length) fs.rmSync(directories.pop(), { recursive: true, force: true });
});

describe("memory schema and migrations", () => {
  it("migrates a legacy memories table without losing content", () => {
    const db = new Database(":memory:");
    databases.push(db);
    db.exec(`
      CREATE TABLE memories(
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    db.prepare("INSERT INTO memories VALUES (?, ?, ?, ?, ?, ?)")
      .run("legacy-1", actor.ownerId, actor.tenantId, "legacy memory", 50, 60);

    expect(migrateSchema(db, { now: 1000 })).toEqual({ version: SCHEMA_VERSION, fts: true, migrated: true });
    // 已迁移过的库再次打开不得整表 rebuild FTS
    expect(migrateSchema(db, { now: 1001 })).toEqual({ version: SCHEMA_VERSION, fts: true, migrated: false });
    expect(db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
    const row = db.prepare("SELECT * FROM memories WHERE id = 'legacy-1'").get();
    expect(row.content).toBe("legacy memory");
    expect(row.scope).toBe("user");
    expect(row.content_hash).toBe(hashContent("legacy memory"));
    expect(row.revision).toBe(1);
    expect(row.dedupe_key).toContain(row.content_hash);
    expect(row.created_at).toBe(50);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'chunks_fts'").get()).toBeTruthy();
    expect(db.prepare("SELECT version FROM schema_migrations").get().version).toBe(SCHEMA_VERSION);
    db.prepare(`
      INSERT INTO chunks(id, memory_id, source_id, ordinal, content, start_offset, end_offset, content_hash, created_at, updated_at)
      VALUES ('legacy-chunk', 'legacy-1', NULL, 0, 'legacy searchable chunk', 0, 24, ?, 1000, 1000)
    `).run(hashContent("legacy searchable chunk"));
    expect(db.prepare("SELECT COUNT(*) AS count FROM chunks_fts WHERE chunks_fts MATCH 'searchable'").get().count).toBe(1);
  });
});

describe("MemoryStore writes and provenance", () => {
  it("deduplicates normalized content by scope and tracks sources, chunks, and relations", async () => {
    const store = createStore({ vector: false });
    const input = {
      content: "  Alpha\r\nmemory  ",
      scope: "user",
      source: { type: "manual", uri: "note://alpha", title: "Alpha note" },
    };
    const first = await store.upsert(input, actor);
    const second = await store.upsert({ ...input, content: "Alpha\nmemory" }, actor);

    expect(second.id).toBe(first.id);
    expect(second.deduplicated).toBe(true);
    expect(store.db.prepare("SELECT COUNT(*) AS count FROM memories").get().count).toBe(1);
    expect(store.db.prepare("SELECT COUNT(*) AS count FROM chunks").get().count).toBe(1);
    expect(store.db.prepare("SELECT COUNT(*) AS count FROM sources").get().count).toBe(1);
    expect(store.db.prepare("SELECT COUNT(*) AS count FROM memory_revisions").get().count).toBe(1);
    expect(first.sourceId).toBeTruthy();
    expect(store.getSource(first.sourceId, actor)).toMatchObject({
      uri: "note://alpha",
      title: "Alpha note",
      contentHash: hashContent("Alpha\nmemory"),
    });

    const projectMemory = await store.upsert({ ...input, scope: "project" }, actor);
    expect(projectMemory.id).not.toBe(first.id);
    const relation = store.addRelation({
      fromType: "entity",
      fromId: "alpha",
      relationType: "stored_in",
      toType: "memory",
      toId: first.id,
      memoryId: first.id,
      sourceId: first.sourceId,
      properties: { confidence: 1 },
    }, actor);
    expect(relation).toMatchObject({ fromId: "alpha", toId: first.id, memoryId: first.id });
    expect(store.listRelations({ memoryId: first.id }, actor)).toHaveLength(1);
  });

  it("persists memories and sources across reopen", async () => {
    const dir = tempDirectory("my-agent-memory-store-");
    const filename = path.join(dir, "memory.sqlite");
    const firstStore = MemoryStore.open(filename, { vector: false });
    stores.push(firstStore);
    const created = await firstStore.upsert({
      content: "persistent sqlite memory",
      scope: "user",
      source: { type: "file", uri: "file:///note.md", title: "Note" },
    }, actor);
    firstStore.close();
    stores.pop();

    const reopened = MemoryStore.open(filename, { vector: false });
    stores.push(reopened);
    expect(reopened.get(created.id, actor)).toMatchObject({
      content: "persistent sqlite memory",
      source: { uri: "file:///note.md" },
    });
    expect(reopened.status()).toMatchObject({ mode: "degraded", fts: true, memories: 1, sources: 1 });
  });
});

describe("memory ACL and lifecycle filtering", () => {
  it("enforces owner, tenant, project, agent, ACL, and sensitivity before retrieval", async () => {
    const store = createStore({ vector: false });
    const write = async (content, extra = {}, writeActor = actor) => {
      const memory = await store.upsert({ content: `visibility ${content}`, scope: "user", ...extra }, writeActor);
      return memory.id;
    };
    const publicId = await write("public");
    const allowedId = await write("allowed", { acl: { allow: ["agent:agent-a"] } });
    const tenantWildcardId = await write("tenant wildcard", { acl: { allow: ["tenant:*"] } });
    const deniedId = await write("denied", { acl: { deny: ["agent:agent-a"] } });
    const otherAgentId = await write("other agent allow", { acl: { allow: ["agent:agent-b"] } });
    const highAllowedId = await write("high allowed", { sensitivity: "high", acl: { allow: ["agent:agent-a"] } });
    const highDeniedId = await write("high denied", { sensitivity: "high" });
    const projectAId = await write("project a", { scope: "project" });
    const projectBId = await write("project b", { scope: "project" }, { ...actor, projectId: "project-b" });
    const agentAId = await write("agent a memory", { scope: "agent", agentId: "agent-a" });
    const agentBId = await write("agent b memory", { scope: "agent", agentId: "agent-b" }, { ...actor, agentId: "agent-b" });
    const otherOwnerId = await write("other owner", {}, { ...actor, ownerId: "owner-b" });
    const otherTenantId = await write("other tenant", {}, { ...actor, tenantId: "tenant-b" });

    const results = await store.search({ query: "visibility", topK: 100 }, actor);
    const ids = results.map((result) => result.memory.id);
    expect(ids).toEqual(expect.arrayContaining([publicId, allowedId, tenantWildcardId, highAllowedId, projectAId, agentAId]));
    expect(ids).not.toContain(deniedId);
    expect(ids).not.toContain(otherAgentId);
    expect(ids).not.toContain(highDeniedId);
    expect(ids).not.toContain(projectBId);
    expect(ids).not.toContain(agentBId);
    expect(ids).not.toContain(otherOwnerId);
    expect(ids).not.toContain(otherTenantId);

    const ownerResults = await store.search({ query: "visibility", topK: 100 }, { ...actor, agentId: null });
    expect(ownerResults.map((result) => result.memory.id)).not.toContain(agentAId);
    await expect(store.upsert({ content: "visibility cross owner", scope: "user", ownerId: actor.ownerId }, { ...actor, ownerId: "owner-b" }))
      .rejects.toMatchObject({ code: "MEMORY_FORBIDDEN" });
    await expect(store.upsert({ content: "visibility cross tenant", scope: "user", tenantId: actor.tenantId }, { ...actor, tenantId: "tenant-b" }))
      .rejects.toMatchObject({ code: "MEMORY_FORBIDDEN" });
  });

  it("filters expired memories unless explicitly requested", async () => {
    const store = createStore({ vector: false });
    const now = 2_000_000;
    const expired = await store.upsert({ content: "expiry expired record", expiresAt: now }, actor, { now: now - 10 });
    const active = await store.upsert({ content: "expiry active record", expiresAt: now + 1 }, actor, { now: now - 10 });

    const results = await store.search({ query: "expiry", topK: 10, now }, actor);
    expect(results.map((result) => result.memory.id)).toEqual([active.id]);
    expect(store.get(expired.id, actor, { now })).toBeNull();
    expect(store.get(expired.id, actor, { now, includeExpired: true }).id).toBe(expired.id);
    expect(store.list({}, actor, { now, includeExpired: true })).toHaveLength(2);
  });
});

describe("memory revisions", () => {
  it("updates with optimistic locking and undo creates an auditable new revision", async () => {
    const store = createStore({ vector: false });
    const first = await store.upsert({
      content: "revision original fact",
      scope: "user",
      source: { type: "manual", uri: "note://revision-1", title: "Revision one" },
    }, actor, { now: 100 });
    const updated = await store.update(first.id, {
      content: "revision changed fact",
      source: { type: "manual", uri: "note://revision-2", title: "Revision two" },
    }, actor, { expectedRevision: 1, now: 200 });

    expect(updated).toMatchObject({ revision: 2, content: "revision changed fact" });
    expect(updated.sourceId).not.toBe(first.sourceId);
    await expect(store.update(first.id, { content: "stale write" }, actor, { expectedRevision: 1 }))
      .rejects.toMatchObject({ code: "MEMORY_REVISION_CONFLICT" });

    const restored = await store.undo(first.id, actor, { revision: 1, expectedRevision: 2, now: 300 });
    expect(restored).toMatchObject({ revision: 3, content: "revision original fact", sourceId: first.sourceId });
    expect(store.getRevision(first.id, 1, actor).content).toBe("revision original fact");
    expect(store.db.prepare("SELECT operation FROM memory_revisions WHERE memory_id = ? AND revision = 3").get(first.id).operation)
      .toBe("undo");
    expect((await store.search({ query: "changed", topK: 10 }, actor)).map((result) => result.memory.id)).not.toContain(first.id);
    expect((await store.search({ query: "original", topK: 10 }, actor)).map((result) => result.memory.id)).toContain(first.id);

    const removed = await store.remove(first.id, actor, { expectedRevision: 3, now: 400 });
    expect(removed.deletedAt).toBe(400);
    expect(store.get(first.id, actor)).toBeNull();
    const undeleted = await store.undo(first.id, actor, { revision: 3, expectedRevision: 4, now: 500 });
    expect(undeleted).toMatchObject({ revision: 5, content: "revision original fact", deletedAt: null });
  });

  it("purges memory content, chunks, and revisions", async () => {
    const store = createStore({ vector: false });
    const memory = await store.upsert({ content: "sensitive content to purge", scope: "user" }, actor);
    store.purge(memory.id, actor);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE id = ?").get(memory.id).n).toBe(0);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM chunks WHERE memory_id = ?").get(memory.id).n).toBe(0);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM memory_revisions WHERE memory_id = ?").get(memory.id).n).toBe(0);
  });
});

describe("FTS5 and optional vector retrieval", () => {
  it("degrades to FTS5 when extension loading fails and returns memory, snippet, source, and score", async () => {
    const store = createStore({
      loadVectorExtension: () => {
        throw new Error("simulated missing sqlite-vec extension");
      },
    });
    const memory = await store.upsert({
      content: "The quick brown fox jumps over the lazy dog",
      scope: "user",
      source: { type: "file", uri: "file:///fox.md", title: "Fox note" },
    }, actor);

    expect(store.status()).toMatchObject({
      available: true,
      mode: "degraded",
      fts: true,
      vector: false,
      error: "simulated missing sqlite-vec extension",
    });
    const results = await store.search({ query: "brown fox", topK: 5 }, actor);
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      memory: { id: memory.id, revision: 1 },
      source: { id: memory.sourceId, uri: "file:///fox.md" },
    });
    expect(results[0].snippet).toContain("brown");
    expect(results[0].score).toBeGreaterThan(0);
    await expect(store.search({ query: '"); DROP TABLE memories; --', topK: 5 }, actor)).resolves.toEqual([]);
    expect(store.db.prepare("SELECT COUNT(*) AS count FROM memories").get().count).toBe(1);
    await expect(store.search({ query: "", topK: 5 }, actor)).resolves.toEqual([]);
  });

  it("ranks stronger BM25 matches first", async () => {
    const store = createStore({ vector: false });
    await store.upsert({ content: "alpha alpha alpha exact repeated", scope: "user" }, actor);
    await store.upsert({ content: "alpha only once plus many many other words here", scope: "user" }, actor);
    const results = await store.search({ query: "alpha", topK: 2 }, actor);
    expect(results.map((result) => result.memory.content)).toEqual([
      "alpha alpha alpha exact repeated",
      "alpha only once plus many many other words here",
    ]);
  });

  it("accepts a null embedding function and remains lexical", async () => {
    const store = createStore({ embedding: null });
    const memory = await store.upsert({ content: "lexical fallback without embeddings", scope: "user" }, actor);
    expect(store.embedding).toBeNull();
    expect(["lexical", "degraded"]).toContain(store.status().mode);
    const results = await store.search({ query: "fallback", topK: 2 }, actor);
    expect(results.map((result) => result.memory.id)).toContain(memory.id);
  });

  it("filters vector candidates by project ACL before scoring", async () => {
    const embedding = (text) => {
      if (/secret/i.test(text)) return [1, 0, 0];
      if (/public/i.test(text)) return [0.6, 0.8, 0];
      return [1, 0, 0];
    };
    const store = createStore({ embedding, embeddingModel: "test-vector" });
    await store.upsert({ content: "orbit secret closer", scope: "project", projectId: "project-b" }, { ...actor, projectId: "project-b" });
    const allowed = await store.upsert({ content: "orbit public farther", scope: "project", projectId: "project-a" }, actor);
    if (!store.vector.available) return;
    const results = await store.search({ query: "orbit", topK: 1 }, actor);
    expect(results.map((result) => result.memory.id)).toEqual([allowed.id]);
  });

  it("uses injected embeddings for vector-only matches when sqlite-vec is available", async () => {
    const embedding = (text) => {
      if (/astronomy|orbit|lunar|moon/i.test(text)) return [1, 0, 0];
      if (/culinary|recipe|kitchen/i.test(text)) return [0, 1, 0];
      return [0, 0, 1];
    };
    const store = createStore({ embedding, embeddingModel: "test-vector" });
    await store.upsert({ content: "astronomy moon observation", scope: "user" }, actor);
    await store.upsert({ content: "culinary recipe notes", scope: "user" }, actor);

    if (!store.vector.available) {
      expect(store.status().mode).toBe("degraded");
      return;
    }
    expect(store.status()).toMatchObject({ mode: "hybrid", vector: true, dimensions: 3 });
    const results = await store.search({ query: "orbit", topK: 2 }, actor);
    expect(results[0].memory.content).toBe("astronomy moon observation");
    expect(results[0].score).toBeGreaterThan(0);
  });
});
