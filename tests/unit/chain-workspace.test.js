import { describe, expect, it } from "vitest";
import { compilePrompt, parseNodeOutput } from "../../prototypes/chain-workspace/src/core/prompt";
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
    outputSchema: '{"summary":"..."}',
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

  it("reports corrupted local storage instead of overwriting it", () => {
    const storage = {
      getItem: () => "{broken",
      setItem: () => {},
    };
    expect(() => new LocalStorageStorage(storage).load()).toThrow(/无法读取/);
  });
});
