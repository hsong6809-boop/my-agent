import { describe, expect, it, vi } from "vitest";
import {
  ChainDefinition,
  ChainEdge,
  ChainNode,
  NODE_TYPES,
  createChainNode,
} from "../../prototypes/chain-workspace/src/core/chain-model.js";
import {
  evaluateCondition,
  validateChainDefinition,
  validateValue,
} from "../../prototypes/chain-workspace/src/core/chain-validation.js";
import { ChainRegistry } from "../../prototypes/chain-workspace/src/runtime/chain-registry";
import { ChainEngine } from "../../prototypes/chain-workspace/src/runtime/chain-engine.js";
import { MockExecutor, TestRunner } from "../../prototypes/chain-workspace/src/runtime/test-runner.js";

function node(id, type = "processor", dependsOn = [], config = {}) {
  return createChainNode({
    id,
    name: id,
    type,
    dependsOn,
    config: { model: "mock", ...config },
    timeout: 1000,
    retries: 0,
  });
}

function definition(nodes, edges = [], input = {}) {
  return new ChainDefinition({
    name: "测试链路",
    description: "领域内核测试",
    nodes,
    edges,
    tests: [{ id: "standard", name: "标准用例", input: {}, expected: null, repeatRuns: 1, minPassRate: 1 }],
    ...input,
  });
}

function createEngine(definition, executors = {}, options = {}) {
  const registry = options.registry ?? new ChainRegistry();
  const engine = new ChainEngine({ registry, ...options });
  for (const [type, executor] of Object.entries(executors)) engine.registerExecutor(type, executor);
  return { registry, engine };
}

async function waitForStatus(engine, runId, status) {
  await vi.waitFor(() => {
    expect(engine.getRun(runId)?.status).toBe(status);
  }, { timeout: 2000, interval: 2 });
}

describe("chain domain validation", () => {
  it("models every supported node and edge type", () => {
    expect(NODE_TYPES).toEqual([
      "agent", "script", "processor", "tool", "retrieval", "map", "input", "human", "subchain", "validator",
    ]);
    const edge = new ChainEdge({ id: "e", from: "a", to: "b", kind: "condition", condition: { field: "ok", equals: true } });
    expect(edge.kind).toBe("condition");
    expect(evaluateCondition(edge.condition, { output: { ok: true } })).toBe(true);
    expect(new ChainNode({ id: "a", name: "a", type: "agent", config: {} }).type).toBe("agent");
  });

  it("returns valid/errors/warnings and accepts serial and parallel graphs", () => {
    const chain = definition([
      node("root"),
      node("a", "processor", ["root"]),
      node("b", "processor", ["root"]),
      node("merge", "processor", ["a", "b"]),
    ]);
    const report = validateChainDefinition(chain, { maxParallel: 2 });
    expect(report.valid).toBe(true);
    expect(report.errors).toEqual([]);
    expect(Array.isArray(report.warnings)).toBe(true);
  });

  it("rejects ordinary cycles, missing nodes and arbitrary expressions with locations", () => {
    const cyclic = definition([node("a", "processor", ["b"]), node("b", "processor", ["a"])]);
    const cycleReport = validateChainDefinition(cyclic);
    expect(cycleReport.valid).toBe(false);
    expect(cycleReport.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "CYCLE", nodeId: expect.any(String) }),
    ]));

    const invalid = definition(
      [node("root"), node("branch")],
      [
        { id: "missing", from: "root", to: "ghost", kind: "dependency" },
        { id: "unsafe", from: "root", to: "branch", kind: "condition", condition: { expression: "process.exit()" } },
      ],
    );
    const invalidReport = validateChainDefinition(invalid);
    expect(invalidReport.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "MISSING_EDGE_TARGET", edgeId: "missing" }),
      expect.objectContaining({ code: "INVALID_CONDITION", edgeId: "unsafe", nodeId: "branch" }),
    ]));
  });

  it("requires a structured exit condition and maxIterations on Loop edges", () => {
    const nodes = [node("work"), node("review", "validator", ["work"])];
    const validLoop = { id: "again", from: "review", to: "work", kind: "loop", condition: { field: "approved", equals: true }, maxIterations: 3 };
    expect(validateChainDefinition(definition(nodes, [validLoop])).valid).toBe(true);

    const invalidLoop = { id: "again", from: "review", to: "work", kind: "loop" };
    const report = validateChainDefinition(definition(nodes, [invalidLoop]));
    expect(report.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "LOOP_CONDITION_REQUIRED", edgeId: "again" }),
      expect.objectContaining({ code: "LOOP_MAX_ITERATIONS", edgeId: "again" }),
    ]));
  });

  it("enforces bounded Map configuration and subflow references", () => {
    const map = node("map", "map", [], {
      items: [1, 2],
      maxItems: 2,
      concurrency: 2,
      timeout: 100,
      failurePolicy: "continue",
      mergeRule: "array",
      subflow: [node("item")],
    });
    map.outputSchema = { type: "array" };
    expect(validateChainDefinition(definition([map])).valid).toBe(true);

    const invalid = node("map", "map", [], {
      items: [1],
      maxItems: 21,
      concurrency: 21,
      timeout: 0,
      failurePolicy: "unknown",
      mergeRule: "unknown",
      subflow: ["missing"],
    });
    const report = validateChainDefinition(definition([invalid]));
    expect(report.errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "MAP_MAX_ITEMS", nodeId: "map" }),
      expect.objectContaining({ code: "MAP_CONCURRENCY", nodeId: "map" }),
      expect.objectContaining({ code: "MAP_TIMEOUT", nodeId: "map" }),
      expect.objectContaining({ code: "MAP_SUBFLOW_NODE", nodeId: "map" }),
    ]));
  });

  it("keeps Script sandbox defaults safe and validates output contracts", () => {
    const safe = definition([node("script", "script")]);
    expect(validateChainDefinition(safe).valid).toBe(true);
    const elevated = node("script", "script", [], { sandbox: { network: true } });
    expect(validateChainDefinition(definition([elevated])).errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "SCRIPT_PERMISSION_REQUIRED", nodeId: "script" }),
    ]));
    elevated.permissions = ["script.network"];
    expect(validateChainDefinition(definition([elevated])).warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "SCRIPT_PRIVILEGE_REVIEW", nodeId: "script" }),
    ]));

    const schema = { type: "object", required: ["score"], properties: { score: { type: "number", minimum: 0 } } };
    expect(validateValue({ score: 1 }, schema)).toEqual([]);
    expect(validateValue({}, schema)[0]).toMatchObject({ code: "OUTPUT_SCHEMA_MISMATCH", path: "$.score" });
  });
});

describe("ChainRegistry", () => {
  it("fixes immutable versions and keeps run snapshots isolated from later drafts", () => {
    const registry = new ChainRegistry();
    const asset = registry.createAsset({ name: "资产" });
    const original = definition([node("work")]);
    const draft = registry.createDraft(asset.id, { definition: original });
    const version = registry.fixDraft(draft.id, { fixedBy: "user", confirmed: true });
    expect(Object.isFrozen(version)).toBe(true);
    expect(Object.isFrozen(version.definition.nodes[0].config)).toBe(true);
    expect(() => { version.definition.nodes[0].name = "mutated"; }).toThrow();

    const run = registry.createRun(asset.id, { value: 1 });
    expect(run.chainVersionId).toBe(version.id);
    expect(Object.isFrozen(run.definition)).toBe(true);
    registry.updateDraft(draft.id, { definition: definition([node("replacement")]) });
    const version2 = registry.fixDraft(draft.id, { fixedBy: "user", confirmed: true });
    expect(version2.versionNo).toBe(2);
    expect(version2.parentVersionId).toBe(version.id);
    expect(registry.getVersion(version.id).definition.nodes[0].id).toBe("work");
    expect(registry.getRun(run.id).definition.nodes[0].id).toBe("work");
  });

  it("exports and restores localStorage-compatible state atomically", () => {
    const registry = new ChainRegistry();
    const asset = registry.createAsset({ name: "持久化" });
    const draft = registry.createDraft(asset.id, { definition: definition([node("work")]) });
    registry.fixDraft(draft.id, { fixedBy: "user" });
    registry.createRun(asset.id, { value: 1 });
    const state = JSON.parse(JSON.stringify(registry.exportState()));
    expect(state.schemaVersion).toBe(1);
    expect(Object.keys(state)).toEqual(["schemaVersion", "assets", "drafts", "versions", "runs", "auditLog"]);

    const restored = new ChainRegistry().loadState(state);
    expect(restored.exportState()).toEqual(state);
    expect(Object.isFrozen(restored.getVersion(state.versions[0].id).definition)).toBe(true);
    const before = restored.exportState();
    const invalid = structuredClone(state);
    invalid.assets.push(structuredClone(invalid.assets[0]));
    expect(() => restored.loadState(invalid)).toThrow(/重复 ID/);
    expect(restored.exportState()).toEqual(before);
  });

  it("creates unversioned test runs and refuses Mock-only acceptance reports", () => {
    const registry = new ChainRegistry();
    const chain = definition([node("work")]);
    const run = registry.createDefinitionRun(chain, { value: 1 });
    expect(run.chainVersionId).toBeNull();
    expect(run.executionMode).toBe("test");
    expect(Object.isFrozen(run.definition)).toBe(true);
    const restored = new ChainRegistry().loadState(JSON.parse(JSON.stringify(registry.exportState())));
    expect(restored.getRun(run.id).chainVersionId).toBeNull();

    const asset = registry.createAsset({ name: "Mock 不能固定" });
    const draft = registry.createDraft(asset.id, { definition: chain });
    expect(() => registry.fixDraft(draft.id, {
      fixedBy: "architect",
      testReports: [{ passed: true, canFix: false, executionMode: "test" }],
    })).toThrow(/Mock/);
  });
});

describe("ChainEngine", () => {
  it("executes serial and parallel nodes with explicit upstream data and events", async () => {
    let active = 0;
    let maxActive = 0;
    const starts = [];
    const finishes = [];
    const executor = async (current, input) => {
      starts.push(current.id);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 10));
      active -= 1;
      finishes.push(current.id);
      if (current.id === "root") return { output: { value: 2 } };
      if (current.id === "left") return { output: { value: input.root.value + 1 } };
      if (current.id === "right") return { output: { value: input.root.value + 2 } };
      return { output: { sum: input.left.value + input.right.value } };
    };
    const chain = definition([
      node("root"), node("left", "processor", ["root"]), node("right", "processor", ["root"]), node("merge", "processor", ["left", "right"]),
    ], [], { maxParallel: 2 });
    const { engine } = createEngine(chain, { processor: executor });
    const events = [];
    engine.subscribe((event) => events.push(event.type));
    const run = await engine.executeDefinition(chain);
    expect(run.status).toBe("succeeded");
    expect(run.output).toEqual({ sum: 7 });
    expect(maxActive).toBe(2);
    expect(starts[0]).toBe("root");
    expect(starts.indexOf("merge")).toBeGreaterThan(starts.indexOf("left"));
    expect(starts.indexOf("merge")).toBeGreaterThan(starts.indexOf("right"));
    expect(finishes.indexOf("merge")).toBeGreaterThan(finishes.indexOf("left"));
    expect(events).toEqual(expect.arrayContaining(["run.started", "node.started", "node.succeeded", "run.succeeded"]));
  });

  it("evaluates structured conditions and skips inactive branches", async () => {
    const calls = [];
    const executor = async (current, input) => {
      calls.push(current.id);
      if (current.id === "router") return { output: { route: "yes" } };
      if (current.id === "join") return { output: { yes: input.yes, no: input.no } };
      return { output: { selected: true } };
    };
    const chain = definition(
      [node("router"), node("yes"), node("no"), node("join", "processor", ["yes", "no"])],
      [
        { id: "yes-edge", from: "router", to: "yes", kind: "condition", condition: { field: "route", equals: "yes" } },
        { id: "no-edge", from: "router", to: "no", kind: "condition", condition: { field: "route", equals: "no" } },
      ],
    );
    const { engine } = createEngine(chain, { processor: executor });
    const run = await engine.executeDefinition(chain);
    expect(run.status).toBe("succeeded");
    expect(calls).toContain("yes");
    expect(calls).not.toContain("no");
    expect(run.nodeRuns.no.status).toBe("skipped");
    expect(run.output).toEqual({ yes: { selected: true }, no: null });
  });

  it("executes controlled Loop iterations and stops at maxIterations", async () => {
    let workCalls = 0;
    const executor = async (current, input, context) => {
      if (current.id === "work") {
        workCalls += 1;
        return { output: { count: context.attempt } };
      }
      return { output: { approved: input.work.count >= 3 } };
    };
    const loop = { id: "again", from: "review", to: "work", kind: "loop", condition: { field: "approved", equals: true }, maxIterations: 3 };
    const chain = definition([node("work"), node("review", "validator", ["work"])], [loop]);
    const { engine } = createEngine(chain, { processor: executor, validator: executor });
    const run = await engine.executeDefinition(chain);
    expect(run.status).toBe("succeeded");
    expect(workCalls).toBe(3);
    expect(run.nodeRuns.work.attempt).toBe(3);
    expect(run.loopIterations.again).toBe(2);
    expect(run.output).toEqual({ approved: true });

    const limited = definition(
      [node("work"), node("review", "validator", ["work"])],
      [{ ...loop, maxIterations: 2 }],
    );
    const second = createEngine(limited, { processor: executor, validator: async () => ({ output: { approved: false } }) });
    const failed = await second.engine.executeDefinition(limited);
    expect(failed.status).toBe("failed");
    expect(failed.error.code).toBe("LOOP_LIMIT_EXCEEDED");
  });

  it("runs Map subflows with bounded concurrency and merges ordered results", async () => {
    let active = 0;
    let maxActive = 0;
    let itemCalls = 0;
    const executor = async (current, input) => {
      if (current.id === "source") return { output: { items: [1, 2, 3] }, usage: { costUsd: 0.1 } };
      itemCalls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return { output: { doubled: input.item * 2 }, usage: { costUsd: 0.25, tokens: 5 } };
    };
    const worker = node("item");
    const map = node("map", "map", ["source"], {
      listSource: { nodeId: "source", path: "items" },
      maxItems: 3,
      concurrency: 2,
      timeout: 500,
      failurePolicy: "continue",
      mergeRule: "array",
      subflow: [worker],
    });
    map.outputSchema = { type: "array", items: { type: "object" } };
    const chain = definition([node("source"), map], [], { outputSchema: map.outputSchema });
    const { engine } = createEngine(chain, { processor: executor });
    const run = await engine.executeDefinition(chain);
    expect(run.status).toBe("succeeded");
    expect(run.output).toEqual([{ doubled: 2 }, { doubled: 4 }, { doubled: 6 }]);
    expect(itemCalls).toBe(3);
    expect(maxActive).toBe(2);
    expect(run.nodeRuns.map.details).toMatchObject({ total: 3, succeeded: 3, failed: 0 });
    expect(run.usage.costUsd).toBeCloseTo(0.85);
  });

  it("enforces Map item limits, failure policy and per-item timeout", async () => {
    const source = node("source");
    const map = node("map", "map", ["source"], {
      listSource: { nodeId: "source", path: "items" },
      maxItems: 20,
      concurrency: 2,
      timeout: 100,
      failurePolicy: "fail-fast",
      mergeRule: "array",
      subflow: [node("item")],
    });
    map.outputSchema = { type: "array" };
    const chain = definition([source, map], [], { outputSchema: { type: "array" } });
    const limited = createEngine(chain, {
      processor: async (current) => current.id === "source"
        ? { output: { items: Array.from({ length: 21 }, (_, index) => index) } }
        : { output: { ok: true } },
    });
    const failed = await limited.engine.executeDefinition(chain);
    expect(failed.error.code).toBe("MAP_LIMIT_EXCEEDED");

    const continuing = createEngine(chain, {
      processor: async (current, input) => {
        if (current.id === "source") return { output: { items: [1, 2, 3] } };
        if (input.item === 2) throw new Error("bad item");
        return { output: { value: input.item } };
      },
    });
    const continuedChain = definition([source, { ...map, config: { ...map.config, failurePolicy: "continue" } }], [], { outputSchema: { type: "array" } });
    const partial = await continuing.engine.executeDefinition(continuedChain);
    expect(partial.status).toBe("succeeded");
    expect(partial.output).toEqual([{ value: 1 }, { value: 3 }]);
    expect(partial.nodeRuns.map.details.failed).toBe(1);

    const timingOut = createEngine(chain, {
      processor: async (current) => current.id === "source"
        ? { output: { items: [1] } }
        : new Promise(() => {}),
    });
    const timeoutChain = definition([source, { ...map, config: { ...map.config, timeout: 20, maxItems: 1, concurrency: 1 } }], [], { outputSchema: { type: "array" } });
    const timedOut = await timingOut.engine.executeDefinition(timeoutChain);
    expect(timedOut.status).toBe("failed");
    expect(timedOut.error.code).toBe("MAP_ITEM_TIMEOUT");
  });

  it("uses executionId to discard stale pause/resume completions", async () => {
    const calls = [];
    const executor = (current, input, context) => new Promise((resolve) => {
      calls.push({ executionId: context.executionId, resolve });
    });
    const chain = definition([node("work", "agent")]);
    const { engine } = createEngine(chain, { agent: executor });
    const started = engine.startDefinition(chain);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    const oldExecutionId = calls[0].executionId;
    engine.pauseRun(started.id);
    engine.resumeRun(started.id);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].executionId).not.toBe(oldExecutionId);

    calls[0].resolve({ output: { stale: true } });
    await Promise.resolve();
    expect(engine.getRun(started.id).status).toBe("running");
    expect(engine.getRun(started.id).nodeRuns.work.output).toBeNull();
    expect(engine.getRun(started.id).nodeRuns.work.executionId).toBe(calls[1].executionId);
    calls[1].resolve({ output: { fresh: true } });
    const finished = await engine.waitForRun(started.id);
    expect(finished.status).toBe("succeeded");
    expect(finished.output).toEqual({ fresh: true });
    expect(finished.nodeRuns.work.attempt).toBe(2);
  });

  it("cancels and immediately retries without stale success or cancelled nodes", async () => {
    const calls = [];
    const executor = (current, input, context) => new Promise((resolve) => {
      calls.push({ executionId: context.executionId, resolve });
    });
    const chain = definition([node("work", "agent")]);
    const { engine } = createEngine(chain, { agent: executor });
    const started = engine.startDefinition(chain);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    engine.cancelRun(started.id);
    engine.retryNode(started.id, "work");
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    calls[0].resolve({ output: { stale: true } });
    await Promise.resolve();
    expect(engine.getRun(started.id).status).toBe("running");
    calls[1].resolve({ output: { fresh: true } });
    const finished = await engine.waitForRun(started.id);
    expect(finished.status).toBe("succeeded");
    expect(finished.output).toEqual({ fresh: true });
    expect(Object.values(finished.nodeRuns).some((item) => item.status === "cancelled")).toBe(false);
    expect(finished.nodeRuns.work.attempt).toBe(2);
  });

  it("waits for structured input and rejects stale submissions", async () => {
    const chain = definition([
      node("question", "input"),
      node("answer", "agent", ["question"]),
    ]);
    const { engine } = createEngine(chain, {
      agent: async (current, input) => ({ output: { seen: input.question.answer } }),
    });
    const started = engine.startDefinition(chain);
    await waitForStatus(engine, started.id, "waiting_input");
    const waiting = engine.getRun(started.id);
    expect(waiting.nodeRuns.question.status).toBe("waiting_input");
    expect(() => engine.submitInput(started.id, "question", { answer: 42 }, { executionId: "stale" })).toThrow(/executionId/);
    engine.submitInput(started.id, "question", { answer: 42 }, { executionId: waiting.nodeRuns.question.executionId });
    const finished = await engine.waitForRun(started.id);
    expect(finished.status).toBe("succeeded");
    expect(finished.output).toEqual({ seen: 42 });
  });

  it("automatically retries transient failures and manually retries downstream branches", async () => {
    let attempts = 0;
    const transientNode = node("work", "agent");
    transientNode.retries = 1;
    const transient = definition([transientNode]);
    const automatic = createEngine(transient, {
      agent: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("transient");
        return { output: { ok: true } };
      },
    });
    expect((await automatic.engine.executeDefinition(transient)).nodeRuns.work.attempt).toBe(2);

    const mock = new MockExecutor({ delayMs: 5, failNodes: ["a"] });
    const chain = definition([
      node("root"), node("a", "processor", ["root"]), node("b", "processor", ["root"]), node("merge", "processor", ["a", "b"]),
    ]);
    const { engine } = createEngine(chain, { processor: mock }, { maxParallel: 2 });
    const started = engine.startDefinition(chain);
    await waitForStatus(engine, started.id, "failed");
    mock.setFailNodes([]);
    engine.retryNode(started.id, "a");
    const finished = await engine.waitForRun(started.id);
    expect(finished.status).toBe("succeeded");
    expect(finished.nodeRuns.a.attempt).toBe(2);
    expect(Object.values(finished.nodeRuns).some((item) => item.status === "cancelled")).toBe(false);
  });

  it("runs pinned subchain versions with input and output mappings", async () => {
    const registry = new ChainRegistry();
    const childAsset = registry.createAsset({ name: "子链路" });
    const childDraft = registry.createDraft(childAsset.id, { definition: definition([node("child")]) });
    const childVersion = registry.fixDraft(childDraft.id, { fixedBy: "user" });
    const child = node("subchain", "subchain", [], {
      chainVersionId: childVersion.id,
      inputMapping: { value: "payload" },
      outputMapping: { result: "value" },
    });
    const parent = definition([child]);
    const { engine } = createEngine(parent, {
      processor: async (current, input) => ({ output: { value: input.value * 2 } }),
    }, { registry });
    const run = await engine.executeDefinition(parent, { payload: 21 });
    expect(run.status).toBe("succeeded");
    expect(run.output).toEqual({ result: 42 });
    expect(run.nodeRuns.subchain.details.childVersionId).toBe(childVersion.id);
  });
});

describe("TestRunner", () => {
  it("reports repeat pass rate, cost, worst duration, differences and executionMode", async () => {
    const outputs = [{ value: 1 }, { value: 2 }, { value: 1 }];
    const delays = [5, 15, 10];
    const costs = [0.1, 0.2, 0.3];
    let call = 0;
    const chain = definition([node("work", "agent")]);
    const { engine } = createEngine(chain, {
      agent: async () => {
        const index = call++;
        await new Promise((resolve) => setTimeout(resolve, delays[index]));
        return { output: outputs[index], usage: { costUsd: costs[index] } };
      },
    });
    const runner = new TestRunner({ engine });
    const report = await runner.runTestCase({
      id: "repeat",
      name: "重复验收",
      input: {},
      expected: { value: 1 },
      qualityRules: [],
      repeatRuns: 3,
      minPassRate: 2 / 3,
      requiresHumanReview: false,
      enabled: true,
    }, { definition: chain });
    expect(report.passed).toBe(true);
    expect(report.passRate).toBeCloseTo(2 / 3);
    expect(report.passedRuns).toBe(2);
    expect(report.totalCostUsd).toBeCloseTo(0.6);
    expect(report.averageCostUsd).toBeCloseTo(0.2);
    expect(report.worstDurationMs).toBe(Math.max(...report.runs.map((item) => item.durationMs)));
    expect(report.worstDurationMs).toBeGreaterThanOrEqual(10);
    expect(report.differences).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "variation", path: "$.value", actual: 2 }),
    ]));
    expect(report.executionMode).toBe("test");
    expect(report.canFix).toBe(true);
    expect(report.runs.every((item) => item.chainVersionId === null)).toBe(true);
  });

  it("applies quality thresholds, human review and Mock fixation gates", async () => {
    const chain = definition([node("work", "agent")]);
    const mock = new MockExecutor({ outputs: { work: { score: 0.7 } }, costPerRun: 0.2 });
    const { engine, registry } = createEngine(chain, { agent: mock });
    const runner = new TestRunner({ engine });
    const base = { id: "quality", name: "质量", input: {}, expected: null, repeatRuns: 1, minPassRate: 1, enabled: true };
    const quality = await runner.runTestCase({
      ...base,
      qualityRules: [{ type: "score", path: "score", minScore: 0.8 }],
      requiresHumanReview: false,
    }, { definition: chain });
    expect(quality.passed).toBe(false);
    expect(quality.runs[0].quality.issues[0].code).toBe("QUALITY_SCORE_FAILED");
    expect(quality.totalCostUsd).toBeCloseTo(0.2);

    const pending = await runner.runTestCase({ ...base, id: "human", qualityRules: [], requiresHumanReview: true }, { definition: chain });
    expect(pending.pendingHumanReview).toBe(true);
    expect(pending.passed).toBe(false);
    expect(pending.canFix).toBe(false);
    const approved = await runner.runTestCase({ ...base, id: "human", qualityRules: [], requiresHumanReview: true }, {
      definition: chain,
      reviewer: () => ({ approved: true, reviewer: "human" }),
    });
    expect(approved.passed).toBe(true);
    expect(approved.canFix).toBe(false);

    const asset = registry.createAsset({ name: "验收" });
    const draft = registry.createDraft(asset.id, { definition: chain });
    const accepted = await runner.runTestCase({ ...base, id: "mock", qualityRules: [], requiresHumanReview: false }, {
      definition: chain,
      draftId: draft.id,
    });
    expect(accepted.passed).toBe(true);
    expect(accepted.canFix).toBe(false);
    expect(registry.getDraft(draft.id).testReports).toHaveLength(1);
    expect(() => registry.fixDraft(draft.id, { fixedBy: "user" })).toThrow(/Mock/);
  });
});
