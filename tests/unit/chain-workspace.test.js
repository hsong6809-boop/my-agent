import { describe, expect, it } from "vitest";
import { compilePrompt, parseNodeOutput, validateNodeOutput } from "../../prototypes/chain-workspace/src/core/prompt";
import { downstreamNodeIds, topologicalLayers, validateChain } from "../../prototypes/chain-workspace/src/core/validation";
import { createChainDefinition, createRunSnapshot } from "../../prototypes/chain-workspace/src/core/models";
import { ChainRuntime } from "../../prototypes/chain-workspace/src/runtime/chain-runtime";
import { MockExecutor } from "../../prototypes/chain-workspace/src/runtime/mock-executor";
import { LocalStorageStorage, MemoryStorage } from "../../prototypes/chain-workspace/src/runtime/storage";

const ROLES = new Set(["planner", "worker", "reviewer"]);

function node(id, dependsOn = [], role = "worker") {
  return {
    id,
    stage: "custom",
    role,
    title: id,
    prompt: dependsOn.length
      ? `完成 {{input.goal}}；上游 {{upstream.${dependsOn[0]}.output}}`
      : "完成 {{input.goal}}",
    dependsOn,
    outputSchema: JSON.stringify(role === "reviewer"
      ? { type: "object", required: ["passed", "issues"], properties: { passed: { type: "boolean" }, issues: { type: "array", items: { type: "string" } } } }
      : { type: "object", required: ["summary"], properties: { summary: { type: "string" } } }),
    model: "mock",
    tools: [],
    timeout: 30,
    retries: 0,
  };
}

function chain(nodes) {
  return createChainDefinition({ title: "测试链路", goal: "测试目标", nodes });
}

async function waitForStatus(runtime, runId, status, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const current = runtime.getRun(runId)?.status;
    if (current === status) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`等待状态 ${status} 超时，当前为 ${runtime.getRun(runId)?.status}`);
}

describe("chain graph validation", () => {
  it("accepts a valid serial and parallel graph", () => {
    const definition = chain([node("root", [], "planner"), node("a", ["root"]), node("b", ["root"]), node("merge", ["a", "b"])]);
    expect(validateChain(definition, { knownRoles: ROLES })).toEqual({ valid: true, errors: [] });
    expect(topologicalLayers(definition)).toEqual([["root"], ["a", "b"], ["merge"]]);
  });

  it("rejects cycles, missing dependencies, unknown roles and excessive parallel width", () => {
    const cyclic = chain([node("a", ["b"]), node("b", ["a"])]);
    expect(validateChain(cyclic, { knownRoles: ROLES }).errors.map((error) => error.code)).toContain("CYCLE");

    const missing = chain([node("a", ["missing"])]);
    expect(validateChain(missing, { knownRoles: ROLES }).errors.map((error) => error.code)).toContain("MISSING_DEPENDENCY");

    const unknown = chain([node("a", [], "ghost")]);
    expect(validateChain(unknown, { knownRoles: ROLES }).errors.map((error) => error.code)).toContain("UNKNOWN_ROLE");

    const wide = chain([node("root", [], "planner"), node("a", ["root"]), node("b", ["root"]), node("c", ["root"])]);
    expect(validateChain(wide, { knownRoles: ROLES, maxParallel: 2 }).errors.map((error) => error.code)).toContain("PARALLEL_LIMIT");
  });

  it("computes downstream nodes for retry", () => {
    const definition = chain([node("root", [], "planner"), node("a", ["root"]), node("b", ["root"]), node("merge", ["a", "b"])]);
    expect([...downstreamNodeIds(definition, "a")]).toEqual(["a", "merge"]);
  });

  it("rejects malformed node shapes without throwing", () => {
    const definition = { title: "坏链路", goal: "目标", version: 1, nodes: [null, { id: "a", role: "worker", prompt: "任务", dependsOn: null }] };
    expect(() => validateChain(definition, { knownRoles: ROLES })).not.toThrow();
    expect(validateChain(definition, { knownRoles: ROLES }).errors.map((error) => error.code)).toEqual(expect.arrayContaining(["INVALID_NODE", "INVALID_DEPENDENCIES", "INVALID_OUTPUT_SCHEMA"]));
  });

  it("rejects empty output contracts, async schemas and unknown stages", () => {
    const definition = chain([{ ...node("root", [], "planner"), stage: "unknown", outputSchema: "" }]);
    const errors = validateChain(definition, { knownRoles: ROLES }).errors.map((error) => error.code);
    expect(errors).toEqual(expect.arrayContaining(["INVALID_STAGE", "INVALID_OUTPUT_SCHEMA"]));
    const asyncSchema = JSON.stringify({ $async: true, type: "object" });
    expect(validateChain(chain([{ ...node("root", [], "planner"), outputSchema: asyncSchema }]), { knownRoles: ROLES }).errors.map((error) => error.code)).toContain("INVALID_OUTPUT_SCHEMA");
    expect(() => validateNodeOutput({}, asyncSchema)).toThrow(/合法 JSON Schema/);
  });
});

describe("prompt compiler", () => {
  it("replaces only whitelisted variables", () => {
    const result = compilePrompt("目标 {{input.goal}}；结果 {{upstream.research.output}}", {
      goal: "发布产品",
      upstream: { research: { summary: "完成" } },
    });
    expect(result).toContain("发布产品");
    expect(result).toContain('{"summary":"完成"}');
  });

  it("rejects unknown variables and invalid output", () => {
    expect(() => compilePrompt("{{system.secret}}")).toThrow(/未知变量/);
    expect(() => parseNodeOutput("not-json")).toThrow(/JSON/);
  });

  it("enforces the node output schema", () => {
    const schema = JSON.stringify({ type: "object", required: ["summary"], properties: { summary: { type: "string" } } });
    expect(validateNodeOutput({ summary: "ok" }, schema)).toEqual({ summary: "ok" });
    expect(() => validateNodeOutput({}, schema)).toThrow(/输出不符合契约/);
    expect(() => validateNodeOutput([], schema)).toThrow(/JSON 对象/);
    expect(() => validateNodeOutput({ summary: "ok" }, "")).toThrow(/合法 JSON Schema/);
  });
});

describe("ChainRuntime", () => {
  it("executes serial and parallel nodes in dependency order", async () => {
    const definition = chain([node("root", [], "planner"), node("a", ["root"]), node("b", ["root"]), node("merge", ["a", "b"])]);
    const runtime = new ChainRuntime({ storage: new MemoryStorage(), executor: new MockExecutor({ stepDelayMs: 5 }), knownRoles: ROLES, maxParallel: 2 });
    runtime.saveChain(definition);
    const run = runtime.startRun(definition.id);
    await waitForStatus(runtime, run.id, "succeeded");
    const finished = runtime.getRun(run.id);
    expect(Object.values(finished.nodes).every((item) => item.status === "succeeded")).toBe(true);
    expect(finished.nodes.merge.output.summary).toContain("merge");
  });

  it("pauses, resumes and cancels without losing the run snapshot", async () => {
    const definition = chain([node("root", [], "planner"), node("next", ["root"])]);
    const runtime = new ChainRuntime({ storage: new MemoryStorage(), executor: new MockExecutor({ stepDelayMs: 40 }), knownRoles: ROLES });
    runtime.saveChain(definition);
    const run = runtime.startRun(definition.id);
    await new Promise((resolve) => setTimeout(resolve, 10));
    runtime.pauseRun(run.id);
    await waitForStatus(runtime, run.id, "paused");
    expect(runtime.getRun(run.id).chainVersion).toBe(definition.version);
    runtime.resumeRun(run.id);
    await waitForStatus(runtime, run.id, "succeeded");

    const second = runtime.startRun(definition.id);
    runtime.cancelRun(second.id);
    await waitForStatus(runtime, second.id, "cancelled");
  });

  it("waits for review rework and supports manual confirmation", async () => {
    const definition = chain([node("plan", [], "planner"), node("review", ["plan"], "reviewer"), node("deliver", ["review"])]);
    const executor = new MockExecutor({ stepDelayMs: 5, failNodes: ["review"] });
    const runtime = new ChainRuntime({ storage: new MemoryStorage(), executor, knownRoles: ROLES });
    runtime.saveChain(definition);
    const run = runtime.startRun(definition.id);
    await waitForStatus(runtime, run.id, "waiting");
    expect(runtime.getRun(run.id).waitingNodeId).toBe("review");
    runtime.confirmReview(run.id);
    await waitForStatus(runtime, run.id, "succeeded");
  });

  it("treats a reviewer passed:false result as waiting for rework", async () => {
    const definition = chain([node("plan", [], "planner"), node("review", ["plan"], "reviewer"), node("deliver", ["review"])]);
    const executor = {
      execute: async ({ node }) => node.role === "reviewer"
        ? { passed: false, issues: ["缺少验证证据"] }
        : { summary: "ok" },
    };
    const runtime = new ChainRuntime({ storage: new MemoryStorage(), executor, knownRoles: ROLES });
    runtime.saveChain(definition);
    const run = runtime.startRun(definition.id);
    await waitForStatus(runtime, run.id, "waiting");
    expect(runtime.getRun(run.id).nodes.review.error.code).toBe("REVIEW_REJECTED");
  });

  it("rejects retrying a node while the run is active", async () => {
    const definition = chain([node("root", [], "planner")]);
    const runtime = new ChainRuntime({ storage: new MemoryStorage(), executor: new MockExecutor({ stepDelayMs: 100 }), knownRoles: ROLES });
    runtime.saveChain(definition);
    const run = runtime.startRun(definition.id);
    expect(() => runtime.retryNode(run.id, "root")).toThrow(/仍在运行/);
    runtime.cancelRun(run.id);
    await waitForStatus(runtime, run.id, "cancelled");
  });

  it("invalidates in-flight siblings before retrying a failed run", async () => {
    let failA = true;
    const executor = {
      execute: async ({ node }) => {
        if (node.id === "a" && failA) {
          failA = false;
          throw Object.assign(new Error("a 失败"), { code: "FAILED_A" });
        }
        if (node.id === "b") await new Promise((resolve) => setTimeout(resolve, 80));
        return { summary: "ok" };
      },
    };
    const definition = chain([node("a"), node("b")]);
    const runtime = new ChainRuntime({ storage: new MemoryStorage(), executor, knownRoles: ROLES, maxParallel: 2 });
    runtime.saveChain(definition);
    const run = runtime.startRun(definition.id);
    await waitForStatus(runtime, run.id, "failed");
    runtime.retryNode(run.id, "a");
    await waitForStatus(runtime, run.id, "succeeded");
    expect(runtime.getRun(run.id).nodes.b.status).toBe("succeeded");
  });

  it("restarts cancelled sibling branches instead of reporting a false success", async () => {
    const definition = chain([node("root", [], "planner"), node("a", ["root"]), node("b", ["root"]), node("merge", ["a", "b"])]);
    const runtime = new ChainRuntime({ storage: new MemoryStorage(), executor: new MockExecutor({ stepDelayMs: 5 }), knownRoles: ROLES, maxParallel: 2 });
    runtime.saveChain(definition);
    const run = runtime.startRun(definition.id);
    await new Promise((resolve) => setTimeout(resolve, 40));
    runtime.cancelRun(run.id);
    await waitForStatus(runtime, run.id, "cancelled");
    runtime.retryNode(run.id, "a");
    await waitForStatus(runtime, run.id, "succeeded");
    const finished = runtime.getRun(run.id);
    expect(finished.nodes.b.status).toBe("succeeded");
    expect(Object.values(finished.nodes).some((node) => node.status === "cancelled")).toBe(false);
  });

  it("honors automatic retry and timeout settings", async () => {
    let attempts = 0;
    const retryExecutor = {
      execute: async () => {
        attempts += 1;
        if (attempts === 1) throw Object.assign(new Error("临时失败"), { code: "TRANSIENT" });
        return { summary: "ok" };
      },
    };
    const retryRuntime = new ChainRuntime({ storage: new MemoryStorage(), executor: retryExecutor, knownRoles: ROLES });
    const retryChain = chain([{ ...node("root", [], "planner"), retries: 1 }]);
    retryRuntime.saveChain(retryChain);
    const retryRun = retryRuntime.startRun(retryChain.id);
    await waitForStatus(retryRuntime, retryRun.id, "succeeded");
    expect(retryRuntime.getRun(retryRun.id).nodes.root.attempt).toBe(2);

    const timeoutRuntime = new ChainRuntime({ storage: new MemoryStorage(), executor: { execute: () => new Promise(() => {}) }, knownRoles: ROLES });
    const timeoutChain = chain([{ ...node("root", [], "planner"), timeout: 1, retries: 0 }]);
    timeoutRuntime.saveChain(timeoutChain);
    const timeoutRun = timeoutRuntime.startRun(timeoutChain.id);
    await waitForStatus(timeoutRuntime, timeoutRun.id, "failed");
    expect(timeoutRuntime.getRun(timeoutRun.id).nodes.root.error.code).toBe("NODE_TIMEOUT");
  });

  it("retries a failed node and resets only its downstream branch", async () => {
    const definition = chain([node("root", [], "planner"), node("a", ["root"]), node("b", ["root"]), node("merge", ["a", "b"])]);
    const executor = new MockExecutor({ stepDelayMs: 5, failNodes: ["a"] });
    const runtime = new ChainRuntime({ storage: new MemoryStorage(), executor, knownRoles: ROLES, maxParallel: 2 });
    runtime.saveChain(definition);
    const run = runtime.startRun(definition.id);
    await waitForStatus(runtime, run.id, "failed");
    expect(runtime.getRun(run.id).nodes.b.status).toBe("succeeded");
    runtime.setFailNodes([]);
    runtime.retryNode(run.id, "a");
    await waitForStatus(runtime, run.id, "succeeded");
    expect(runtime.getRun(run.id).nodes.a.attempt).toBe(2);
  });

  it("persists chain definitions and run history", () => {
    const storage = new MemoryStorage();
    const runtime = new ChainRuntime({ storage, executor: new MockExecutor(), knownRoles: ROLES });
    const definition = chain([node("root", [], "planner")]);
    runtime.saveChain(definition);
    const restored = new ChainRuntime({ storage, executor: new MockExecutor(), knownRoles: ROLES });
    expect(restored.listChains()).toHaveLength(1);
    expect(restored.getChain(definition.id).nodes[0].id).toBe("root");
  });

  it("recovers interrupted running snapshots as paused", () => {
    const definition = chain([node("root", [], "planner")]);
    const snapshot = createRunSnapshot(definition);
    snapshot.status = "running";
    snapshot.nodes.root.status = "running";
    const storage = new MemoryStorage({ schemaVersion: 1, chains: [definition], runs: [snapshot] });
    const runtime = new ChainRuntime({ storage, executor: new MockExecutor(), knownRoles: ROLES });
    runtime.recoverInterruptedRuns();
    expect(runtime.getRun(snapshot.id).status).toBe("paused");
    expect(runtime.getRun(snapshot.id).nodes.root.status).toBe("paused");
  });

  it("rejects nested corrupt chain and run records", () => {
    expect(() => new MemoryStorage({ schemaVersion: 1, chains: [{ id: "bad", title: "坏链路", goal: "目标", version: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), nodes: [null] }], runs: [] })).toThrow(/无效: 1 个节点不是有效对象/);
    const definition = chain([node("root", [], "planner")]);
    const snapshot = createRunSnapshot(definition);
    snapshot.status = "running";
    snapshot.nodes.root.status = "running";
    snapshot.nodes.root.logs = null;
    expect(() => new MemoryStorage({ schemaVersion: 1, chains: [definition], runs: [snapshot] })).toThrow(/日志格式无效/);
    const missingTime = createRunSnapshot(definition);
    missingTime.status = "running";
    missingTime.createdAt = null;
    expect(() => new MemoryStorage({ schemaVersion: 1, chains: [definition], runs: [missingTime] })).toThrow(/创建时间无效/);
  });

  it("reports corrupted local storage instead of overwriting it", () => {
    const storage = {
      getItem: () => "{broken",
      setItem: () => {},
    };
    expect(() => new LocalStorageStorage(storage).load()).toThrow(/无法读取/);
  });
});
