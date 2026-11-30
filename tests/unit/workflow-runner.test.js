const fs = require("fs");
const os = require("os");
const path = require("path");
const { hashJson } = require("../../src/main/workflows/models");
const { WorkflowStore } = require("../../src/main/workflows/store");
const { WorkflowRunner } = require("../../src/main/workflows/runner");

const tempDirs = [];
const NOW = "2026-01-02T03:04:05.000Z";

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-runner-"));
  tempDirs.push(dir);
  return dir;
}

function node(id, dependsOn = [], extra = {}) {
  return {
    id,
    title: id,
    agentName: "reviewer",
    prompt: `Run ${id}`,
    dependsOn,
    inputFrom: [],
    retry: { maxAttempts: 1, backoffMs: 1, maxBackoffMs: 5 },
    timeoutMs: 5_000,
    budget: { maxSteps: 5, maxTokens: 500, maxCostUsd: 5 },
    idempotencyKey: `${id}-key`,
    ...extra,
  };
}

function definitionInput(nodes, extra = {}) {
  return {
    id: "workflow-1",
    projectId: "project-1",
    name: "Runner workflow",
    description: "runner",
    version: 1,
    status: "active",
    nodes,
    budget: { maxSteps: 40, maxDurationMs: 60_000, maxTokens: 4000, maxCostUsd: 40, maxParallel: 2 },
    maxInputBytes: 64 * 1024,
    failFast: true,
    createdAt: NOW,
    updatedAt: NOW,
    ...extra,
  };
}

function defer() {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

async function waitFor(predicate, { timeoutMs = 2_000, stepMs = 2 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error("waitFor 超时");
}

const EMPTY_SNAPSHOT = { workflowInput: {}, inputs: {}, sources: {}, dependencies: {} };

/**
 * @param {Array<*>} nodes
 * @param {{ definitionExtra?: object, launcher?: Function }} [options]
 */
function makeHarness(nodes, options = {}) {
  const store = new WorkflowStore({ filePath: path.join(tempDir(), "workflows.json") });
  const definition = store.createDefinition(definitionInput(nodes, options.definitionExtra ?? {}));
  const state = {
    store,
    definition,
    launches: [],
    queryCalls: [],
    cancels: [],
    queryInFlight: 0,
    maxQueryInFlight: 0,
    gates: new Map(),
    onQuery: async () => ({ status: "succeeded", rawResult: { value: "ok" }, usage: { steps: 1, totalTokens: 10 } }),
  };
  const runner = new WorkflowRunner({
    store,
    launcher: options.launcher ?? (async (request, context) => {
      state.launches.push({ request, context });
      return { taskId: `task-${request.nodeId}-${request.attempt}`, sessionId: `session-${request.nodeId}` };
    }),
    queryTask: async (taskId, context) => {
      state.queryCalls.push({ taskId, context });
      state.queryInFlight += 1;
      state.maxQueryInFlight = Math.max(state.maxQueryInFlight, state.queryInFlight);
      try {
        const gate = state.gates.get(context.nodeId);
        if (gate) await gate.promise;
        return await state.onQuery(taskId, context);
      } finally {
        state.queryInFlight -= 1;
      }
    },
    cancel: async (taskId, context) => {
      state.cancels.push({ taskId, context });
    },
    pollIntervalMs: 1,
  });
  return { runner, store, definition, state };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("WorkflowRunner", () => {
  it("runs independent nodes under the maxParallel bound and finishes succeeded", async () => {
    const { runner, state } = makeHarness([node("a"), node("b"), node("c")]);
    const run = runner.createRun(state.definition.id);
    state.gates.set("a", defer());
    state.gates.set("b", defer());

    const drive = runner.start(run.id);
    await waitFor(() => state.launches.length === 2 && state.queryInFlight === 2);
    expect(state.launches.length).toBe(2);
    expect(state.maxQueryInFlight).toBe(2);
    expect(state.launches.map((entry) => entry.request.nodeId).sort()).toEqual(["a", "b"]);

    state.gates.get("a").resolve();
    await waitFor(() => state.launches.length === 3);
    expect(state.launches[2].request.nodeId).toBe("c");
    state.gates.get("b").resolve();

    const finished = await drive;
    expect(finished.status).toBe("succeeded");
    expect(finished.nodes.every((item) => item.status === "succeeded")).toBe(true);
    for (const item of finished.nodes) {
      expect(item.launchKey).toBe(`${run.id}:${item.nodeId}:1`);
      expect(item.childTaskId).toBe(`task-${item.nodeId}-1`);
      expect(item.childSessionId).toBe(`session-${item.nodeId}`);
    }
    expect(state.cancels).toEqual([]);
  });

  it("enforces the dependency barrier and injects upstream snapshots into downstream input", async () => {
    const upstream = node("upstream", [], {
      outputSchema: { type: "object", required: ["value"], properties: { value: { type: "string" } } },
    });
    const downstream = node("downstream", ["upstream"], {
      inputFrom: [{ stepId: "upstream", path: "$.value", alias: "text" }],
    });
    const { runner, state } = makeHarness([upstream, downstream]);
    state.onQuery = async (taskId, context) => {
      if (context.nodeId === "upstream") {
        return { status: "succeeded", rawResult: { value: "ready" }, usage: { steps: 2, totalTokens: 30 } };
      }
      return { status: "succeeded", rawResult: { echoed: true }, usage: { steps: 1, totalTokens: 5 } };
    };

    const run = runner.createRun(state.definition.id);
    const finished = await runner.start(run.id);

    expect(finished.status).toBe("succeeded");
    expect(state.launches.length).toBe(2);
    expect(state.launches[0].request.nodeId).toBe("upstream");
    expect(state.launches[1].request.nodeId).toBe("downstream");

    const request = state.launches[1].request;
    expect(request.input.inputs).toEqual({ text: "ready" });
    expect(request.input.dependencies.upstream.rawResult).toEqual({ value: "ready" });
    expect(request.inputHash).toBe(hashJson(request.input));
    expect(request.launchKey).toBe(`${run.id}:downstream:1`);
    expect(request.deadlineAt).toBeTruthy();

    const upstreamNode = finished.nodes.find((item) => item.nodeId === "upstream");
    expect(upstreamNode.output).toEqual({ value: "ready" });
    expect(upstreamNode.validation).toMatchObject({ validated: true, valid: true });
    expect(finished.usage.steps).toBe(3);
    expect(finished.usage.totalTokens).toBe(35);
    const upstreamReservation = finished.reservations.find((item) => item.nodeId === "upstream");
    expect(upstreamReservation).toMatchObject({ status: "settled", maxTokens: 500, actualTokens: 30 });
    expect(upstreamReservation.releasedTokens).toBe(470);
  });

  it("retries transient failures with backoff and a new launchKey, then succeeds", async () => {
    const { runner, state } = makeHarness([node("a", [], { retry: { maxAttempts: 2, backoffMs: 1, maxBackoffMs: 2 } })]);
    let attempts = 0;
    state.onQuery = async () => {
      attempts += 1;
      if (attempts === 1) {
        return { status: "failed", error: { code: "TRANSIENT", message: "flaky", retryable: true }, usage: { steps: 1, totalTokens: 4 } };
      }
      return { status: "succeeded", rawResult: { ok: true }, usage: { steps: 1, totalTokens: 6 } };
    };

    const run = runner.createRun(state.definition.id);
    const finished = await runner.start(run.id);

    expect(finished.status).toBe("succeeded");
    expect(attempts).toBe(2);
    expect(state.launches.length).toBe(2);
    expect(state.launches[0].request.launchKey).toBe(`${run.id}:a:1`);
    expect(state.launches[1].request.launchKey).toBe(`${run.id}:a:2`);
    const nodeA = finished.nodes.find((item) => item.nodeId === "a");
    expect(nodeA.status).toBe("succeeded");
    expect(nodeA.attempt).toBe(2);
    expect(finished.usage.totalTokens).toBe(10);
    expect(finished.reservations).toHaveLength(2);
    expect(finished.reservations[0]).toMatchObject({ nodeId: "a", attempt: 1, status: "settled" });
    expect(finished.reservations[1]).toMatchObject({ nodeId: "a", attempt: 2, status: "settled" });
    const events = state.store.listEvents(run.id);
    expect(events.some((event) => event.type === "workflow.node.retrying")).toBe(true);
    expect(events.some((event) => event.type === "workflow.node.succeeded")).toBe(true);
  });

  it("does not auto-retry non-retryable failures and fails the run via fail-fast", async () => {
    const { runner, state } = makeHarness([node("a", [], { retry: { maxAttempts: 3, backoffMs: 1, maxBackoffMs: 2 } })]);
    state.onQuery = async () => ({ status: "failed", error: { code: "PERMANENT", message: "nope", retryable: false } });

    const run = runner.createRun(state.definition.id);
    const finished = await runner.start(run.id);

    expect(finished.status).toBe("failed");
    expect(finished.error).toMatchObject({ code: "PERMANENT", message: "nope" });
    expect(state.launches.length).toBe(1);
    expect(finished.nodes.find((item) => item.nodeId === "a").status).toBe("failed");
    expect(state.store.listEvents(run.id).some((event) => event.type === "workflow.node.retrying")).toBe(false);
  });

  it("blocks downstream nodes when upstream output fails its schema", async () => {
    const upstream = node("upstream", [], {
      outputSchema: { type: "object", required: ["value"], properties: { value: { type: "string" } } },
    });
    const downstream = node("downstream", ["upstream"]);
    const { runner, state } = makeHarness([upstream, downstream]);
    state.onQuery = async (taskId, context) => {
      if (context.nodeId === "upstream") {
        return { status: "succeeded", rawResult: { value: 42 }, usage: { steps: 1, totalTokens: 10 } };
      }
      throw new Error("downstream 不应被启动");
    };

    const run = runner.createRun(state.definition.id);
    const finished = await runner.start(run.id);

    expect(finished.status).toBe("failed");
    expect(finished.error).toMatchObject({ code: "WORKFLOW_OUTPUT_INVALID" });
    expect(state.launches.map((entry) => entry.request.nodeId)).toEqual(["upstream"]);
    expect(finished.nodes.find((item) => item.nodeId === "upstream").status).toBe("failed");
    expect(finished.nodes.find((item) => item.nodeId === "downstream").status).toBe("cancelled");
  });

  it("caps reservations to the remaining run budget and fails cleanly when the budget is exhausted", async () => {
    const nodes = [
      node("a", [], { budget: { maxSteps: 5, maxTokens: 400, maxCostUsd: 4 } }),
      node("b", [], { budget: { maxSteps: 5, maxTokens: 400, maxCostUsd: 4 } }),
    ];
    const { runner, state } = makeHarness(nodes, {
      definitionExtra: { budget: { maxSteps: 5, maxDurationMs: 60_000, maxTokens: 500, maxCostUsd: 50, maxParallel: 2 } },
    });

    const run = runner.createRun(state.definition.id);
    const finished = await runner.start(run.id);

    expect(finished.status).toBe("failed");
    expect(finished.error).toMatchObject({ code: "WORKFLOW_BUDGET_EXCEEDED" });
    expect(state.launches.map((entry) => entry.request.nodeId)).toEqual(["a"]);
    const nodeA = finished.nodes.find((item) => item.nodeId === "a");
    const nodeB = finished.nodes.find((item) => item.nodeId === "b");
    expect(nodeA.status).toBe("cancelled");
    expect(nodeB.status).toBe("failed");
    const reservation = finished.reservations.find((item) => item.nodeId === "a");
    expect(reservation).toMatchObject({ status: "released", maxSteps: 5, maxTokens: 400 });
  });

  it("propagates cancellation to active child tasks and releases reservations", async () => {
    const { runner, state } = makeHarness([node("a"), node("b")]);
    state.gates.set("a", defer());
    state.gates.set("b", defer());

    const run = runner.createRun(state.definition.id);
    const drive = runner.start(run.id);
    await waitFor(() => state.launches.length === 2);

    const finished = await runner.cancelRun(run.id);
    expect(finished.status).toBe("cancelled");
    expect(finished.error).toMatchObject({ code: "WORKFLOW_CANCELLED" });
    expect(finished.nodes.every((item) => item.status === "cancelled")).toBe(true);
    expect(finished.reservations.every((item) => item.status === "released")).toBe(true);
    const cancelledTaskIds = state.cancels.map((entry) => entry.taskId);
    expect(cancelledTaskIds).toContain("task-a-1");
    expect(cancelledTaskIds).toContain("task-b-1");
    await drive;
    expect(state.store.getRun(run.id).status).toBe("cancelled");
    expect(state.store.listRecoveryLog(run.id).some((entry) => entry.action === "cancelled")).toBe(true);
  });

  it("resumes a crashed run by re-attaching persisted child tasks without relaunching", async () => {
    const store = new WorkflowStore({ filePath: path.join(tempDir(), "workflows.json") });
    const definition = store.createDefinition(definitionInput([node("a"), node("b")]));
    const run = store.createRun({ id: "run-1", definitionId: definition.id });
    store.transitionRun(run.id, "running", { expectedStatus: "queued", at: NOW });
    store.updateRun(run.id, (current) => ({
      ...current,
      nodes: current.nodes.map((item) => {
        if (item.nodeId === "a") {
          return {
            ...item,
            status: "succeeded",
            attempt: 1,
            launchKey: "run-1:a:1",
            childTaskId: "task-a-1",
            childSessionId: "session-a",
            inputSnapshot: EMPTY_SNAPSHOT,
            inputHash: hashJson(EMPTY_SNAPSHOT),
            rawResult: { value: "a" },
            output: null,
            resultHash: hashJson({ value: "a" }),
            validation: { validated: false },
            usage: { steps: 1, inputTokens: 0, outputTokens: 0, totalTokens: 5, costUsd: 0, elapsedMs: 0, costKnown: false },
            startedAt: NOW,
            finishedAt: NOW,
          };
        }
        if (item.nodeId === "b") {
          return {
            ...item,
            status: "running",
            attempt: 1,
            launchKey: "run-1:b:1",
            childTaskId: "task-b-1",
            childSessionId: "session-b",
            inputSnapshot: EMPTY_SNAPSHOT,
            inputHash: hashJson(EMPTY_SNAPSHOT),
            startedAt: NOW,
          };
        }
        return item;
      }),
    }), { eventType: "workflow.test.seed" });

    const state = { launches: [], queryCalls: [] };
    const runner = new WorkflowRunner({
      store,
      launcher: async () => {
        state.launches.push("launched");
        throw new Error("恢复路径不允许重新 launch");
      },
      queryTask: async (taskId, context) => {
        state.queryCalls.push({ taskId, context });
        return { status: "succeeded", rawResult: { value: "b" }, usage: { steps: 1, totalTokens: 7 } };
      },
      cancel: async () => {},
      pollIntervalMs: 1,
    });

    const finished = await runner.resume(run.id);
    expect(state.launches).toEqual([]);
    expect(state.queryCalls.some((entry) => entry.taskId === "task-b-1")).toBe(true);
    expect(finished.status).toBe("succeeded");
    expect(finished.nodes.find((item) => item.nodeId === "b").status).toBe("succeeded");
    expect(finished.nodes.find((item) => item.nodeId === "a").status).toBe("succeeded");
    expect(store.listEvents(run.id).some((event) => event.type === "workflow.node.recovered")).toBe(true);
  });

  it("marks persisted launchKeys without child tasks as needs_confirmation for manual recovery", async () => {
    const store = new WorkflowStore({ filePath: path.join(tempDir(), "workflows.json") });
    const definition = store.createDefinition(definitionInput([node("a"), node("b")]));
    const run = store.createRun({ id: "run-1", definitionId: definition.id });
    store.transitionRun(run.id, "running", { expectedStatus: "queued", at: NOW });
    store.updateRun(run.id, (current) => ({
      ...current,
      nodes: current.nodes.map((item) => {
        if (item.nodeId === "a") {
          return {
            ...item,
            status: "succeeded",
            attempt: 1,
            launchKey: "run-1:a:1",
            childTaskId: "task-a-1",
            inputSnapshot: EMPTY_SNAPSHOT,
            inputHash: hashJson(EMPTY_SNAPSHOT),
            rawResult: { value: "a" },
            output: null,
            resultHash: hashJson({ value: "a" }),
            validation: { validated: false },
            usage: { steps: 1, inputTokens: 0, outputTokens: 0, totalTokens: 5, costUsd: 0, elapsedMs: 0, costKnown: false },
            startedAt: NOW,
            finishedAt: NOW,
          };
        }
        if (item.nodeId === "b") {
          return {
            ...item,
            status: "queued",
            attempt: 1,
            launchKey: "run-1:b:1",
            childTaskId: null,
            inputSnapshot: EMPTY_SNAPSHOT,
            inputHash: hashJson(EMPTY_SNAPSHOT),
            startedAt: NOW,
          };
        }
        return item;
      }),
    }), { eventType: "workflow.test.seed" });

    const launched = [];
    const runner = new WorkflowRunner({
      store,
      launcher: async () => {
        launched.push("launched");
        throw new Error("状态不明的 launchKey 不允许自动重试");
      },
      queryTask: async () => ({ status: "succeeded", rawResult: {} }),
      cancel: async () => {},
      pollIntervalMs: 1,
    });

    const finished = await runner.resume(run.id);
    expect(launched).toEqual([]);
    expect(finished.status).toBe("needs_confirmation");
    const nodeB = finished.nodes.find((item) => item.nodeId === "b");
    expect(nodeB.status).toBe("needs_confirmation");
    expect(nodeB.error).toMatchObject({ code: "WORKFLOW_LAUNCH_UNKNOWN" });
    expect(store.listRecoveryLog(run.id).some((entry) => entry.action === "launch_unknown" && entry.nodeId === "b")).toBe(true);
  });

  it("进入 needs_confirmation 时取消在飞子任务并阻止其后续状态写入", async () => {
    const store = new WorkflowStore({ filePath: path.join(tempDir(), "workflows.json") });
    const definition = store.createDefinition(definitionInput([node("r"), node("u")]));
    const run = store.createRun({ id: "run-1", definitionId: definition.id });
    store.transitionRun(run.id, "running", { expectedStatus: "queued", at: NOW });
    store.updateRun(run.id, (current) => ({
      ...current,
      nodes: current.nodes.map((item) => {
        if (item.nodeId === "r") {
          return { ...item, status: "running", attempt: 1, launchKey: "run-1:r:1", childTaskId: "task-r-1", inputSnapshot: EMPTY_SNAPSHOT, inputHash: hashJson(EMPTY_SNAPSHOT), startedAt: NOW };
        }
        if (item.nodeId === "u") {
          return { ...item, status: "queued", attempt: 1, launchKey: "run-1:u:1", childTaskId: null, inputSnapshot: EMPTY_SNAPSHOT, inputHash: hashJson(EMPTY_SNAPSHOT), startedAt: NOW };
        }
        return item;
      }),
    }), { eventType: "workflow.test.seed" });

    const cancels = [];
    const runner = new WorkflowRunner({
      store,
      launcher: async () => {
        throw new Error("不应重新 launch");
      },
      // 永远挂起：模拟崩溃前仍在运行的子任务
      queryTask: () => new Promise(() => {}),
      cancel: async (taskId) => { cancels.push(taskId); },
      pollIntervalMs: 1,
    });

    const finished = await runner.resume(run.id);
    expect(finished.status).toBe("needs_confirmation");
    expect(cancels).toContain("task-r-1");
    await new Promise((resolve) => setTimeout(resolve, 50));
    // 在飞 entry 被 abort + stoppingRuns 拦截，run 进入 needs_confirmation 后不得再有节点状态写入
    const after = store.getRun(run.id);
    expect(after.nodes.find((item) => item.nodeId === "r").status).toBe("running");
    const events = store.listEvents(run.id);
    expect(events.some((event) => event.type === "workflow.node.succeeded")).toBe(false);
    expect(events.filter((event) => event.type === "workflow.run.needs_confirmation")).toHaveLength(1);
  });

  it("取消发生在 launch 窗口时，晚到的子任务仍会被取消", async () => {
    const store = new WorkflowStore({ filePath: path.join(tempDir(), "workflows.json") });
    const definition = store.createDefinition(definitionInput([node("a")]));
    const run = store.createRun({ id: "run-1", definitionId: definition.id });
    const launchGate = defer();
    const launchStarted = defer();
    const cancels = [];
    const runner = new WorkflowRunner({
      store,
      launcher: async (request) => {
        launchStarted.resolve();
        await launchGate.promise;
        return { taskId: `late-${request.nodeId}` };
      },
      queryTask: async () => ({ status: "running" }),
      cancel: async (taskId) => { cancels.push(taskId); },
      pollIntervalMs: 1,
    });

    const drive = runner.start(run.id);
    await launchStarted.promise;
    const cancelled = await runner.cancelRun(run.id);
    expect(cancelled.status).toBe("cancelled");
    // launch 窗口内已产生副作用：晚到的 taskId 必须补取消
    launchGate.resolve();
    await waitFor(() => cancels.includes("late-a"));
    await drive;
  });

  it("fails the run when the overall deadline has passed", async () => {
    const { runner, state } = makeHarness([node("a")]);
    const run = state.store.createRun({
      id: "run-deadline",
      definitionId: state.definition.id,
      deadlineAt: new Date(Date.now() - 1_000).toISOString(),
    });

    const finished = await runner.start(run.id);
    expect(finished.status).toBe("failed");
    expect(finished.error).toMatchObject({ code: "WORKFLOW_DEADLINE_EXCEEDED" });
    expect(state.launches).toEqual([]);
    expect(finished.nodes.every((item) => item.status === "cancelled")).toBe(true);
  });
});
