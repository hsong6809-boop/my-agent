/* global afterEach, describe, expect, it */
const Database = require("better-sqlite3");
const { MemoryStore } = require("../../src/main/memory/store");
const { queryCoverage, queryTokens } = require("../../src/main/memory/retrieval");

const databases = [];
const stores = [];
const actor = { ownerId: "owner-a", tenantId: "tenant-a", projectId: "project-a", agentId: "agent-a" };

function createStore() {
  const db = new Database(":memory:");
  databases.push(db);
  const store = new MemoryStore(db, { vector: false });
  stores.push(store);
  return store;
}

afterEach(() => {
  while (stores.length) stores.pop().close();
  while (databases.length) databases.pop().close();
});

describe("查询词覆盖率", () => {
  it("重复词条只计一次，分母是查询的去重词条数", () => {
    expect(queryTokens("Alpha alpha BETA")).toEqual(["alpha", "beta"]);
    expect(queryCoverage(queryTokens("Alpha alpha BETA"), "alpha only")).toBe(0.5);
    expect(queryCoverage(queryTokens("alpha beta"), "alpha and beta and beta")).toBe(1);
    expect(queryCoverage(queryTokens("alpha beta"), "")).toBe(0);
    expect(queryCoverage([], "alpha beta")).toBe(0);
  });

  it("中文按 tokenizeForFts 的 2-gram 计覆盖率", () => {
    const tokens = queryTokens("打包产物放哪了");
    expect(tokens).toEqual(["打包", "包产", "产物", "物放", "放哪", "哪了"]);
    expect(queryCoverage(tokens, "打包产物应该按版本放到独立目录")).toBe(0.5);
  });
});

describe("绝对评分", () => {
  it("单条弱命中不再被归一化为 1.0", async () => {
    const store = createStore();
    await store.upsert({ content: "alpha only", scope: "user" }, actor);

    const results = await store.search({ query: "alpha beta gamma delta", topK: 5 }, actor);
    expect(results).toHaveLength(1);
    expect(results[0].score).toBeCloseTo(0.25, 6);
    expect(results[0].score).toBeLessThan(1);
  });

  it("命中的查询词越多分越高，并按绝对覆盖率排序", async () => {
    const store = createStore();
    const weak = await store.upsert({ content: "alpha only", scope: "user" }, actor);
    const strong = await store.upsert({ content: "alpha beta gamma", scope: "user" }, actor);

    const results = await store.search({ query: "alpha beta gamma delta", topK: 5 }, actor);
    expect(results.map((result) => result.memory.id)).toEqual([strong.id, weak.id]);
    expect(results.map((result) => result.score)).toEqual([0.75, 0.25]);
  });

  it("命中全部查询词条时分数仍为 1", async () => {
    const store = createStore();
    await store.upsert({ content: "alpha beta gamma", scope: "user" }, actor);

    const [hit] = await store.search({ query: "beta gamma alpha", topK: 5 }, actor);
    expect(hit.score).toBe(1);
  });

  it("minScore 直接作用于合并分，弱命中被过滤", async () => {
    const store = createStore();
    await store.upsert({ content: "alpha only", scope: "user" }, actor);
    const strong = await store.upsert({ content: "alpha beta gamma", scope: "user" }, actor);

    const above = await store.search({ query: "alpha beta gamma delta", topK: 5, minScore: 0.5 }, actor);
    expect(above.map((result) => result.memory.id)).toEqual([strong.id]);

    const tooHigh = await store.search({ query: "alpha beta gamma delta", topK: 5, minScore: 0.8 }, actor);
    expect(tooHigh).toEqual([]);
  });

  it("默认注入阈值 0.15 能过滤掉 1/10 覆盖率的长查询弱命中", async () => {
    const store = createStore();
    await store.upsert({ content: "alpha only", scope: "user" }, actor);
    const query = "alpha beta gamma delta epsilon zeta eta theta iota kappa";

    expect((await store.search({ query, topK: 5, minScore: 0.05 }, actor)).map((result) => result.score))
      .toEqual([0.1]);
    expect(await store.search({ query, topK: 5, minScore: 0.15 }, actor)).toEqual([]);
  });

  it("status 标记为绝对评分", () => {
    const store = createStore();
    expect(store.status()).toMatchObject({ scoring: "absolute", fts: true, lexicalCjk: true });
  });
});
