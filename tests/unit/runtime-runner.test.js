const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const {
  EngineError,
  TaskRunner,
  TaskStore,
  createTask,
} = require("../../src/main/runtime");

const silentLogger = { child() { return this; }, info() {}, warn() {}, error() {}, debug() {} };
const tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-runner-"));
  tempDirs.push(dir);
  return dir;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function abortError() {
  const error = new Error("aborted");
  error.name = "AbortError";
  error.code = "ABORTED";
  return error;
}

class FakeEngine extends EventEmitter {
  constructor({ script = [], sessions = [] } = {}) {
    super();
    this.script = script;
    this.sessions = new Set(sessions);
    this.calls = [];
    this.created = [];
    this.aborted = [];
    this.summarized = [];
    this.replies = [];
    this.nextSession = 1;
  }

  async createSession(options) {
    const id = `session-${this.nextSession++}`;
    this.created.push({ id, options });
    this.sessions.add(id);
    return { id };
  }

  async sessionExists(id) {
    return this.sessions.has(id);
  }

  async sendMessage(sessionId, body, { signal } = {}) {
    const index = this.calls.length;
    this.calls.push({ sessionId, ...body });
    const handler = this.script[index] ?? (() => ({ text: `result-${index}` }));
    if (typeof handler !== "function") return handler;
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(abortError());
      if (signal?.aborted) return reject(abortError());
      signal?.addEventListener("abort", onAbort, { once: true });
      Promise.resolve(handler({ engine: this, sessionId, body, signal })).then(
        (value) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (error) => {
          signal?.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
    });
  }

  async abortSession(sessionId) {
    this.aborted.push(sessionId);
  }

  async summarize(sessionId, model) {
    this.summarized.push({ sessionId, model });
    return { summary: "compacted context" };
  }

  async replyPermission(sessionId, permissionId, response) {
    this.replies.push({ sessionId, permissionId, response });
  }

  emitUsage(sessionId, inputTokens, contextTokens = inputTokens, costUsd = 0) {
    this.emit("usage", { sessionID: sessionId, messageId: `message-${this.calls.length}`, inputTokens, outputTokens: 0, costUsd, contextTokens });
  }
}

function setup({ script = [], sessions = [], task: taskInput = {}, runner: runnerOptions = {} } = {}) {
  const dir = tempDir();
  const store = new TaskStore({ filePath: path.join(dir, "tasks.json"), logger: silentLogger });
  const engine = new FakeEngine({ script, sessions });
  const runner = new TaskRunner({
    store,
    engine,
    logger: silentLogger,
    sleep: async () => {},
    defaultModel: { providerID: "primary", modelID: "model-a" },
    ...runnerOptions,
  });
  const input = {
    id: "task-1",
    projectId: "project-1",
    goal: "Complete the task",
    model: { providerID: "primary", modelID: "model-a" },
    steps: [{ id: "one", title: "One", instructions: "execute one" }],
    ...taskInput,
  };
  const task = store.create(createTask(input));
  return { dir, store, engine, runner, task };
}

async function waitFor(predicate, label = "condition") {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("TaskRunner", () => {
  it("executes dependencies in order and checkpoints completed results", async () => {
    const order = [];
    const { store, engine, runner } = setup({
      script: [
        () => { order.push("a"); return { text: "artifact-a" }; },
        () => { order.push("b"); return { text: "artifact-b" }; },
        () => { order.push("c"); return { text: "artifact-c" }; },
      ],
      task: {
        steps: [
          { id: "c", instructions: "execute c", dependsOn: ["b"] },
          { id: "b", instructions: "execute b", dependsOn: ["a"] },
          { id: "a", instructions: "execute a" },
        ],
      },
    });
    const events = [];
    for (const type of ["task.planning", "task.running", "step.succeeded", "task.succeeded"]) {
      runner.on(type, (event) => events.push(event.type));
    }
    const result = await runner.run("task-1");
    expect(result.status).toBe("succeeded");
    expect(order).toEqual(["a", "b", "c"]);
    expect(engine.calls[1].text).toContain("artifact-a");
    expect(result.checkpoint.completedResults).toEqual({ c: "artifact-c", b: "artifact-b", a: "artifact-a" });
    expect(store.get("task-1")).toEqual(result);
    expect(events[0]).toBe("task.planning");
    expect(events.at(-1)).toBe("task.succeeded");
    runner.close();
  });

  it("retries failed steps with persisted attempts and route history", async () => {
    let attempt = 0;
    const { engine, runner } = setup({
      script: [
        () => { attempt += 1; throw new EngineError("temporary model failure"); },
        () => { attempt += 1; return { text: "recovered" }; },
      ],
      task: { steps: [{ id: "one", retry: { maxAttempts: 2, backoffMs: 10 } }] },
    });
    const result = await runner.run("task-1");
    expect(result.status).toBe("succeeded");
    expect(result.plan.steps[0].attempts).toBe(2);
    expect(attempt).toBe(2);
    expect(result.routes.map((route) => route.outcome)).toEqual(["started", "failed", "started", "succeeded"]);
    expect(result.checkpoint.sideEffects.map((effect) => effect.status)).toEqual(["failed", "completed"]);
    expect(engine.calls).toHaveLength(2);
    runner.close();
  });

  it("falls back to the configured model and records every route", async () => {
    const { engine, runner } = setup({
      script: [
        () => { throw new EngineError("primary unavailable"); },
        () => ({ text: "fallback result" }),
      ],
      task: { fallbackModels: [{ providerID: "backup", modelID: "model-b" }] },
    });
    const result = await runner.run("task-1");
    expect(result.status).toBe("succeeded");
    expect(engine.calls.map((call) => call.model)).toEqual([
      { providerID: "primary", modelID: "model-a" },
      { providerID: "backup", modelID: "model-b" },
    ]);
    expect(result.routes.filter((route) => route.outcome === "failed")).toHaveLength(1);
    expect(result.routes.filter((route) => route.outcome === "succeeded")).toHaveLength(1);
    runner.close();
  });

  it("stops before another step when maxSteps is exhausted", async () => {
    const { engine, runner } = setup({
      task: {
        budget: { maxSteps: 1 },
        steps: [{ id: "one" }, { id: "two" }],
      },
    });
    const result = await runner.run("task-1");
    expect(result.status).toBe("failed");
    expect(result.error.code).toBe("BUDGET_EXCEEDED");
    expect(result.error.details.reasons).toContain("maxSteps");
    expect(engine.calls).toHaveLength(1);
    expect(result.plan.steps[1].status).toBe("pending");
    runner.close();
  });

  it("stops an in-flight step when token usage exceeds the budget", async () => {
    const { engine, runner } = setup({
      script: [({ sessionId }) => { engine.emitUsage(sessionId, 101); return { text: "too late" }; }],
      task: { budget: { maxTokens: 100 } },
    });
    const result = await runner.run("task-1");
    expect(result.status).toBe("failed");
    expect(result.error.details.reasons).toContain("maxTokens");
    expect(result.budget.usage.inputTokens).toBe(101);
    expect(result.checkpoint.usage.inputTokens).toBe(101);
    expect(engine.aborted).toContain(result.sessionId);
    runner.close();
  });

  it("pauses an in-flight step and resumes it without losing the plan", async () => {
    const gate = deferred();
    const { store, engine, runner } = setup({ script: [() => gate.promise, () => ({ text: "finished" })] });
    const running = runner.run("task-1");
    await waitFor(() => engine.calls.length === 1, "first engine call");
    const paused = await runner.pause("task-1");
    expect(paused.status).toBe("paused");
    expect(paused.plan.steps[0].status).toBe("pending");
    expect(paused.plan.steps[0].attempts).toBe(0);
    expect((await running).status).toBe("paused");
    expect(engine.aborted).toHaveLength(1);
    gate.reject(abortError());
    const result = await runner.resume("task-1");
    expect(result.status).toBe("succeeded");
    expect(store.get("task-1").plan.steps[0].result).toBe("finished");
    expect(engine.calls).toHaveLength(2);
    runner.close();
  });

  it("cancels the task and aborts the bound session", async () => {
    const gate = deferred();
    const { engine, runner } = setup({ script: [() => gate.promise] });
    const running = runner.run("task-1");
    await waitFor(() => engine.calls.length === 1, "engine call");
    const cancelled = await runner.cancel("task-1");
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.plan.steps[0].status).toBe("cancelled");
    expect(engine.aborted).toEqual([cancelled.sessionId]);
    expect((await running).status).toBe("cancelled");
    gate.reject(abortError());
    runner.close();
  });

  it("waits for permission replies without dropping the active step", async () => {
    const gate = deferred();
    const { store, engine, runner } = setup({
      script: [({ engine: emitter, sessionId }) => {
        emitter.emit("event", { type: "permission.asked", properties: { id: "permission-1", sessionID: sessionId } });
        return gate.promise;
      }],
    });
    const running = runner.run("task-1");
    await waitFor(() => store.get("task-1").status === "waiting_permission", "permission state");
    expect(store.get("task-1").plan.steps[0].status).toBe("waiting_permission");
    await runner.replyPermission("task-1", "permission-1", "once");
    expect(engine.replies).toEqual([{ sessionId: "session-1", permissionId: "permission-1", response: "once" }]);
    gate.resolve({ text: "permission granted" });
    expect((await running).status).toBe("succeeded");
    runner.close();
  });

  it("tolerates duplicate permission requests without leaving the waiting state", async () => {
    const gate = deferred();
    const { store, runner } = setup({
      script: [({ engine: emitter, sessionId }) => {
        emitter.emit("event", { type: "permission.asked", properties: { id: "permission-1", sessionID: sessionId } });
        emitter.emit("event", { type: "permission.asked", properties: { id: "permission-2", sessionID: sessionId } });
        emitter.emit("event", { type: "permission.asked", properties: { id: "permission-2", sessionID: sessionId } });
        return gate.promise;
      }],
    });
    const running = runner.run("task-1");
    await waitFor(() => store.get("task-1").status === "waiting_permission", "permission state");
    await waitFor(() => store.get("task-1").checkpoint.pendingPermission?.id === "permission-2", "latest permission");
    expect(store.get("task-1").status).toBe("waiting_permission");
    await runner.replyPermission("task-1", "permission-2", "once");
    gate.resolve({ text: "granted" });
    expect((await running).status).toBe("succeeded");
    runner.close();
  });

  it("requires confirmation before replaying a non-idempotent interrupted step", async () => {
    const { store, engine, runner } = setup({
      sessions: ["existing-session"],
      script: [() => ({ text: "safe replay" })],
      task: {
        status: "running",
        sessionId: "existing-session",
        steps: [{ id: "one", status: "running", attempts: 1 }],
        checkpoint: { pendingStepId: "one", summary: "prior work" },
      },
    });
    const waiting = await runner.run("task-1");
    expect(waiting.status).toBe("waiting_permission");
    expect(waiting.checkpoint.recoveryConfirmation.stepId).toBe("one");
    expect(engine.calls).toHaveLength(0);
    await expect(runner.resume("task-1")).rejects.toThrow(/确认/);
    const result = await runner.resume("task-1", { confirmRecovery: true });
    expect(result.status).toBe("succeeded");
    expect(result.plan.steps[0].attempts).toBe(2);
    expect(store.get("task-1").checkpoint.recoveryConfirmation).toBeNull();
    runner.close();
  });

  it("recreates a missing session from the checkpoint and replays idempotent work", async () => {
    const { engine, runner } = setup({
      script: [() => ({ text: "context restored" }), () => ({ text: "step restored" })],
      task: {
        status: "running",
        sessionId: "missing-session",
        steps: [{ id: "one", status: "running", attempts: 1, idempotencyKey: "effect-1" }],
        checkpoint: { pendingStepId: "one", summary: "completed artifact" },
      },
    });
    const result = await runner.run("task-1");
    expect(result.status).toBe("succeeded");
    expect(result.sessionId).toBe("session-1");
    expect(engine.created).toHaveLength(1);
    expect(engine.calls[0].text).toContain("completed artifact");
    expect(engine.calls[1].idempotencyKey).toBe("effect-1");
    expect(result.routes.some((route) => route.purpose === "recovery")).toBe(true);
    runner.close();
  });

  it("summarizes at 70 percent and force-compacts at 90 percent", async () => {
    const { engine, runner } = setup({
      script: [
        ({ sessionId }) => { engine.emitUsage(sessionId, 95, 95); return { text: "first" }; },
        () => ({ text: "second" }),
      ],
      task: { contextLimit: 100, steps: [{ id: "one" }, { id: "two" }] },
    });
    const result = await runner.run("task-1");
    expect(result.status).toBe("succeeded");
    expect(engine.summarized).toHaveLength(1);
    expect(result.routes.some((route) => route.purpose === "compact" && route.outcome === "succeeded")).toBe(true);
    expect(result.checkpoint.summary).toBe("compacted context");
    expect(result.checkpoint.contextTokens).toBe(0);
    runner.close();
  });

  it("pauses when context compression fails", async () => {
    const { store, engine, runner } = setup({
      script: [({ sessionId }) => { engine.emitUsage(sessionId, 70, 70); return { text: "first" }; }],
      task: { contextLimit: 100, steps: [{ id: "one" }, { id: "two" }] },
    });
    engine.summarize = async () => { throw new EngineError("compaction failed"); };
    const result = await runner.run("task-1");
    expect(result.status).toBe("paused");
    expect(result.error.message).toContain("compaction failed");
    expect(store.get("task-1").plan.steps[1].status).toBe("pending");
    runner.close();
  });

  it("creates a versioned plan when the task has no steps", async () => {
    const { runner } = setup({
      script: [
        () => ({ text: '```json\n{"steps":[{"id":"generated","instructions":"do generated work"}]}\n```' }),
        () => ({ text: "generated result" }),
      ],
      task: { steps: [] },
    });
    const result = await runner.run("task-1");
    expect(result.status).toBe("succeeded");
    expect(result.plan.version).toBe(1);
    expect(result.plan.steps[0].id).toBe("generated");
    expect(result.routes[0].purpose).toBe("planning");
    runner.close();
  });

  it("records compensation without rewriting the failed attempt", async () => {
    const { runner } = setup({
      script: [() => { throw new EngineError("failed"); }],
      task: { steps: [{ id: "one", retry: { maxAttempts: 1 }, compensation: "delete artifact" }] },
    });
    await runner.run("task-1");
    const result = runner.recordCompensation("task-1", "one", { status: "ok", action: "delete artifact" });
    expect(result.checkpoint.sideEffects[0].status).toBe("compensated");
    expect(result.checkpoint.compensationLog).toHaveLength(1);
    expect(result.plan.steps[0].status).toBe("failed");
    runner.close();
  });
});
