import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  NODE_GROUPS,
  NODE_STATUSES,
  NODE_TYPES,
  RUN_STATUSES,
  createAsset,
  createAuditEntry,
  createDefinition,
  createDraft,
  createNodeRun,
  createRun,
  createTestReport,
  createVersion,
  normalizeDefinition,
} from "../../src/main/chains/models";
import { evaluateCondition, getPath } from "../../src/main/chains/conditions";
import { validateDefinition, validateSchemaValue } from "../../src/main/chains/validation";
import { ChainStore } from "../../src/main/chains/store";

const tempDirs = [];

afterEach(() => {
  for (const directory of tempDirs.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function errorCode(action) {
  try {
    action();
  } catch (error) {
    return error.code;
  }
  throw new Error("expected action to throw");
}

function tempStore(name = "chains.json") {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "chain-domain-"));
  tempDirs.push(directory);
  return new ChainStore({ filePath: path.join(directory, name), logger: { error() {} } });
}

function node(id, dependsOn = [], overrides = {}) {
  return {
    id,
    name: id,
    type: "processor",
    config: {},
    inputSchema: { type: "object" },
    outputSchema: { type: "object" },
    dependsOn,
    timeout: 1_000,
    retries: 0,
    permissions: [],
    position: { x: 0, y: 0 },
    ...overrides,
  };
}

function definition(nodes, edges = [], overrides = {}) {
  return createDefinition({ name: "测试链路", description: "领域测试", nodes, edges, ...overrides });
}

function serialDefinition() {
  return definition([node("root"), node("next", ["root"])]);
}

describe("chain models", () => {
  it("exports the complete node, group and state vocabularies", () => {
    expect(NODE_TYPES).toEqual(["agent", "script", "processor", "tool", "retrieval", "map", "input", "human", "subchain", "validator"]);
    expect(new Set(Object.values(NODE_GROUPS).flat())).toEqual(new Set(NODE_TYPES));
    expect(RUN_STATUSES).toContain("blocked");
    expect(NODE_STATUSES).toContain("waiting_input");
  });

  it("keeps assets, drafts, versions and runs as separate records", () => {
    const asset = createAsset({ name: "资产" });
    const draft = createDraft({ chainId: asset.id, definition: serialDefinition() });
    const version = createVersion({ chainId: asset.id, draftId: draft.id, definition: draft.definition, versionNo: 1 });
    const run = createRun({ chainId: asset.id, chainVersionId: version.id, definitionSnapshot: version.definition });
    expect(new Set([asset.id, draft.id, version.id, run.id]).size).toBe(4);
    expect(draft.definition.nodes).toHaveLength(2);
    expect(version.definition).not.toBe(draft.definition);
    expect(run.nodeRuns.root.nodeId).toBe("root");
    expect(run.edgeRuns[Object.keys(run.edgeRuns)[0]].status).toBe("pending");
    expect(createNodeRun({ nodeId: "root" }).status).toBe("pending");
    expect(createTestReport({ chainId: asset.id }).status).toBe("pending");
    expect(createAuditEntry({ chainId: asset.id, action: "tested" }).actor).toBe("system");
  });

  it("normalizes defaults and infers only missing dependency edges", () => {
    const normalized = normalizeDefinition({
      name: "归一化",
      nodes: [node("a"), node("b", ["a"])],
      edges: [{ id: "explicit", from: "a", to: "b", kind: "condition", condition: { field: "ok", op: "truthy" } }],
    });
    expect(normalized.maxParallel).toBe(4);
    expect(normalized.nodes[0].position).toEqual({ x: 0, y: 0 });
    expect(normalized.edges).toHaveLength(1);
    expect(normalized.edges[0].kind).toBe("condition");
  });
});

describe("structured conditions", () => {
  const data = { score: 8, approved: true, tags: ["a", "b"], nested: { value: null } };

  it("supports every declared operator without expression execution", () => {
    expect(evaluateCondition({ field: "score", op: "eq", value: 8 }, data)).toBe(true);
    expect(evaluateCondition({ field: "score", op: "neq", value: 7 }, data)).toBe(true);
    expect(evaluateCondition({ field: "score", op: "gt", value: 7 }, data)).toBe(true);
    expect(evaluateCondition({ field: "score", op: "gte", value: 8 }, data)).toBe(true);
    expect(evaluateCondition({ field: "score", op: "lt", value: 9 }, data)).toBe(true);
    expect(evaluateCondition({ field: "score", op: "lte", value: 8 }, data)).toBe(true);
    expect(evaluateCondition({ field: "tags", op: "in", value: "b" }, data)).toBe(true);
    expect(evaluateCondition({ field: "tags", op: "not_in", value: "c" }, data)).toBe(true);
    expect(evaluateCondition({ field: "nested.value", op: "exists" }, data)).toBe(true);
    expect(evaluateCondition({ field: "approved", op: "truthy" }, data)).toBe(true);
    expect(evaluateCondition({ field: "missing", op: "exists" }, data)).toBe(false);
    expect(evaluateCondition({ field: "score", op: "contains", value: "8" }, data)).toBe(false);
  });

  it("reads only own properties and blocks prototype or expression paths", () => {
    expect(getPath(data, "nested.value")).toBeNull();
    expect(getPath(data, "__proto__.constructor")).toBeUndefined();
    expect(getPath(data, "constructor.prototype")).toBeUndefined();
    expect(getPath(data, "tags[0]")).toBeUndefined();
    expect(evaluateCondition({ field: "toString", op: "exists" }, data)).toBe(false);
    expect(evaluateCondition({ field: "score", op: "eq", value: 8, expression: "globalThis.process.exit()" }, data)).toBe(true);
  });
});

describe("definition validation", () => {
  it("accepts serial and parallel graphs and reports counts", () => {
    const report = validateDefinition(definition([
      node("root"),
      node("a", ["root"]),
      node("b", ["root"]),
      node("merge", ["a", "b"]),
    ]), { executors: new Map([["processor", { execute() {} }]]) });
    expect(report.valid).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.nodeCount).toBe(4);
    expect(report.typeCounts).toEqual({ processor: 4 });
  });

  it("rejects ordinary cycles but accepts a bounded Loop back edge", () => {
    const cyclic = definition([node("a", ["b"]), node("b", ["a"])]);
    expect(validateDefinition(cyclic).errors.map((error) => error.code)).toContain("CYCLE");

    const loop = definition([
      node("plan"),
      node("review", ["plan"]),
    ], [
      { id: "advance", from: "plan", to: "review", kind: "depends" },
      { id: "repeat", from: "review", to: "plan", kind: "loop", condition: { field: "approved", op: "neq", value: true }, maxIterations: 3 },
    ]);
    expect(validateDefinition(loop).valid).toBe(true);
  });

  it("locates invalid Loop, duplicate edge, self dependency and missing executor errors", () => {
    const invalidLoop = definition([node("a"), node("b", ["a"])], [
      { id: "back", from: "b", to: "a", kind: "loop", condition: { field: "again", op: "truthy" }, maxIterations: 0 },
    ]);
    const loopError = validateDefinition(invalidLoop).errors.find((error) => error.code === "INVALID_LOOP_ITERATIONS");
    expect(loopError).toMatchObject({ edgeId: "back", nodeId: "b", field: "edges[0].maxIterations" });

    const duplicate = definition([node("a"), node("b", ["a"])], [
      { id: "one", from: "a", to: "b", kind: "depends" },
      { id: "two", from: "a", to: "b", kind: "depends" },
    ]);
    expect(validateDefinition(duplicate).errors.some((error) => error.code === "DUPLICATE_EDGE" && error.edgeId === "two")).toBe(true);

    const self = definition([node("a", ["a"])]);
    expect(validateDefinition(self).errors.find((error) => error.code === "SELF_DEPENDENCY").nodeId).toBe("a");

    const missing = validateDefinition(serialDefinition(), { executors: new Map() });
    expect(missing.errors.find((error) => error.code === "MISSING_EXECUTOR")).toMatchObject({ nodeId: "root", field: "nodes[0].type" });
  });

  it("validates schemas, names, IDs, entry/exit and parallel limits", () => {
    const invalid = definition([
      node("bad id", [], { name: "", outputSchema: { type: "not-a-type" } }),
      node("second", ["missing"]),
    ], [], { maxParallel: 17, inputSchema: { $async: true } });
    const codes = validateDefinition(invalid).errors.map((error) => error.code);
    expect(codes).toEqual(expect.arrayContaining(["INVALID_NODE_ID", "INVALID_NODE_NAME", "INVALID_SCHEMA", "MISSING_DEPENDENCY", "INVALID_MAX_PARALLEL"]));

    const noExit = definition([node("a"), node("b")], [{ id: "ab", from: "a", to: "b", kind: "depends" }, { id: "ba", from: "b", to: "a", kind: "loop", condition: { field: "go", op: "truthy" }, maxIterations: 2 }]);
    expect(validateDefinition(noExit).valid).toBe(true);
  });

  it("enforces the permission whitelist and declared chain grants", () => {
    const unknown = definition([node("a", [], { permissions: ["root.all"] })]);
    expect(validateDefinition(unknown).errors.map((error) => error.code)).toContain("UNKNOWN_PERMISSION");
    const escalated = definition([node("a", [], { permissions: ["fs.read"] })]);
    expect(validateDefinition(escalated).errors.map((error) => error.code)).toContain("PERMISSION_NOT_GRANTED");
    expect(validateDefinition(definition([node("a", [], { permissions: ["fs.read"] })], [], { permissions: ["fs.read"] })).valid).toBe(true);
  });

  it("validates Map bounds and required controlled configuration", () => {
    const map = (config) => definition([node("map", [], { type: "map", config })]);
    expect(validateDefinition(map({ concurrency: 2, timeout: 500, failureStrategy: "continue" })).valid).toBe(true);
    for (const config of [
      { maxItems: 0, concurrency: 2, timeout: 500, failureStrategy: "continue" },
      { maxItems: 101, concurrency: 2, timeout: 500, failureStrategy: "continue" },
      { maxItems: 20, concurrency: 17, timeout: 500, failureStrategy: "continue" },
      { maxItems: 20, concurrency: 2, timeout: 0, failureStrategy: "continue" },
      { maxItems: 20, concurrency: 2, timeout: 500, failureStrategy: "anything" },
    ]) {
      expect(validateDefinition(map(config)).valid).toBe(false);
    }
  });

  it("returns data validation errors with stable codes and paths", () => {
    const report = validateSchemaValue({ type: "object", required: ["value"] }, {}, { field: "output" });
    expect(report.valid).toBe(false);
    expect(report.errors[0]).toMatchObject({ code: "SCHEMA_VALIDATION_FAILED" });
    expect(report.errors[0].field).toContain("output");
  });
});

describe("ChainStore", () => {
  it("persists atomically, isolates versions and returns deep copies", () => {
    const store = tempStore();
    const draft = store.createDraft({ name: "隔离链路", definition: serialDefinition() });
    const version = store.createVersion(draft.id, { fixedBy: "tester" });
    store.updateDraft(draft.id, { definition: definition([node("replacement")]) });
    expect(store.getVersion(version.id).definition.nodes.map((item) => item.id)).toEqual(["root", "next"]);
    expect(store.getDraft(draft.id).definition.nodes.map((item) => item.id)).toEqual(["replacement"]);
    expect(store.getAsset(draft.chainId).defaultVersionId).toBe(version.id);

    const copy = store.getDraft(draft.id);
    copy.definition.nodes[0].name = "mutated";
    expect(store.getDraft(draft.id).definition.nodes[0].name).toBe("replacement");

    const filePath = store.filePath;
    const restored = new ChainStore({ filePath, logger: { error() {} } });
    expect(restored.getVersion(version.id).definition).toEqual(store.getVersion(version.id).definition);
    expect(restored.listVersions(draft.chainId)).toHaveLength(1);
  });

  it("rejects corrupt storage without resetting or overwriting it", () => {
    const store = tempStore();
    fs.writeFileSync(store.filePath, "{broken", "utf8");
    expect(errorCode(() => new ChainStore({ filePath: store.filePath, logger: { error() {} } }))).toBe("CORRUPT_CHAIN_STORE");
    expect(fs.readFileSync(store.filePath, "utf8")).toBe("{broken");
  });

  it("recovers a corrupt main file from the atomic backup", () => {
    const store = tempStore();
    store.createDraft({ name: "第一版", definition: serialDefinition() });
    store.createDraft({ name: "第二版", definition: serialDefinition() });
    expect(fs.existsSync(`${store.filePath}.bak.1`)).toBe(true);

    fs.writeFileSync(store.filePath, "{broken", "utf8");
    const recovered = new ChainStore({ filePath: store.filePath, logger: { error() {}, warn() {} } });

    expect(recovered.listLibrary({})).toHaveLength(1);
    expect(fs.readFileSync(store.filePath, "utf8")).toBe("{broken");
  });

  it("refuses unsupported storage versions without touching the file", () => {
    const store = tempStore();
    fs.writeFileSync(store.filePath, JSON.stringify({ schemaVersion: 1, assets: [], drafts: [], versions: [], runs: [], auditLog: [] }), "utf8");
    const before = fs.readFileSync(store.filePath, "utf8");

    expect(errorCode(() => new ChainStore({ filePath: store.filePath, logger: { error() {} } }))).toBe("CORRUPT_CHAIN_STORE");
    expect(fs.readFileSync(store.filePath, "utf8")).toBe(before);
  });

  it("rejects malformed writes and keeps the previous document", () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: serialDefinition() });
    expect(errorCode(() => store.updateDraft(draft.id, { definition: { name: "bad", nodes: null, edges: [] } }))).toBe("INVALID_CHAIN_DEFINITION");
    expect(store.getDraft(draft.id).definition.nodes).toHaveLength(2);
  });

  it("exports/imports chains, archives assets and preserves runs after deletion", () => {
    const store = tempStore();
    const draft = store.createDraft({ definition: serialDefinition() });
    const version = store.createVersion(draft.id);
    const run = store.createRun({ versionId: version.id, input: { value: 1 } });
    const bundle = store.exportChain(draft.chainId);
    const importedStore = tempStore("imported.json");
    const imported = importedStore.importChain(JSON.stringify(bundle));
    expect(importedStore.getVersion(version.id).chainId).toBe(imported.id);
    expect(importedStore.getDraft(draft.id).chainId).toBe(imported.id);

    expect(store.archiveAsset(draft.chainId).status).toBe("archived");
    expect(store.deleteAsset(draft.chainId)).toBe(true);
    expect(store.getAsset(draft.chainId)).toBeNull();
    expect(store.getVersion(version.id)).toBeNull();
    expect(store.getRun(run.id).definitionSnapshot.nodes).toHaveLength(2);
    expect(store.audit(draft.chainId).some((entry) => entry.action === "asset.deleted")).toBe(true);
  });
});
