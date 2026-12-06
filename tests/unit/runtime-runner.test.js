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
    this.messageOptions = [];
    this.created = [];
    this.aborted = [];
    this.summarized = [];
    this.replies = [];
    this.sessionMessages = new Map();
    this.messageScripts = new Map();
    this.fixedSessionMessages = new Set();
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

  async sendMessage(sessionId, body, { signal, timeoutMs, projectId } = {}) {
    const index = this.calls.length;
    this.calls.push({ sessionId, ...body });
    this.messageOptions.push({ signal, timeoutMs, projectId });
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

  async getSessionMessages(sessionId) {
    const script = this.messageScripts.get(sessionId);
    if (script?.length) return script.shift();
    if (this.fixedSessionMessages.has(sessionId)) return this.sessionMessages.get(sessionId) ?? [];
    const messages = this.sessionMessages.get(sessionId) ?? [];
    const sequence = messages.length + 1;
    messages.push({
      info: { id: `assistant-${sessionId}-${sequence}`, role: "assistant" },
      parts: [{
        type: "tool",
        callID: `read-${sessionId}-${sequence}`,
        tool: "read",
        state: { status: "completed", input: { filePath: "artifact.txt" }, output: "artifact evidence" },
      }],
    });
    this.sessionMessages.set(sessionId, messages);
    return messages;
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

  it("verifies acceptance criteria before marking a task succeeded", async () => {
    const { engine, runner } = setup({
      script: [
        () => ({ text: "artifact created" }),
        () => ({ text: JSON.stringify({ passed: true, issues: [], evidence: ["artifact inspected"], checks: [{ criterion: "artifact is created", passed: true, evidence: "artifact inspected", toolCallIds: ["read-session-2-2"] }], summary: "acceptance evidence is present" }) }),
      ],
      task: {
        acceptanceCriteria: ["artifact is created"],
        steps: [{ id: "one", instructions: "create artifact" }],
      },
    });
    const result = await runner.run("task-1");
    expect(result.status).toBe("succeeded");
    expect(result.checkpoint.verification).toMatchObject({ status: "passed", passed: true, attempt: 1 });
    expect(result.checkpoint.verification.toolEvidence).toHaveLength(1);
    expect(result.checkpoint.verification.checks).toEqual([{ criterion: "artifact is created", passed: true, evidence: "artifact inspected", toolCallIds: ["read-session-2-2"] }]);
    expect(engine.calls).toHaveLength(2);
    expect(engine.calls[1].text).toContain("acceptance criteria");
    expect(engine.calls[1].readOnly).toBe(true);
    expect(engine.calls[1].sessionId).not.toBe(result.sessionId);
    runner.close();
  });

  it("adds corrective steps once when acceptance fails and then re-verifies", async () => {
    const { engine, runner } = setup({
      script: [
        () => ({ text: "first draft" }),
        () => ({ text: JSON.stringify({ passed: false, issues: ["missing tests"], evidence: [], checks: [{ criterion: "tests exist", passed: false, evidence: "tests missing", toolCallIds: [] }], summary: "tests are missing" }) }),
        () => ({ text: JSON.stringify({ steps: [{ id: "add-tests", title: "Add tests", instructions: "write tests", dependsOn: ["one"], retry: { maxAttempts: 1, backoffMs: 0 } }] }) }),
        () => ({ text: "tests added" }),
        () => ({ text: JSON.stringify({ passed: true, issues: [], evidence: ["tests inspected"], checks: [{ criterion: "tests exist", passed: true, evidence: "tests inspected", toolCallIds: ["read-session-2-4"] }], summary: "tests now exist" }) }),
      ],
      task: {
        acceptanceCriteria: ["tests exist"],
        maxReplans: 1,
        steps: [{ id: "one", instructions: "create draft" }],
      },
    });
    const result = await runner.run("task-1");
    expect(result.error).toBeNull();
    expect(result.status).toBe("succeeded");
    expect(result.plan.version).toBe(2);
    expect(result.plan.steps.map((step) => step.id)).toEqual(["one", "add-tests"]);
    expect(result.checkpoint.replanCount).toBe(1);
    expect(result.checkpoint.verification).toMatchObject({ status: "passed", attempt: 2 });
    expect(engine.calls).toHaveLength(5);
    runner.close();
  });

  it("resumes an interrupted verification in the same read-only session", async () => {
    const gate = deferred();
    const { engine, runner } = setup({
      script: [
        () => ({ text: "artifact created" }),
        () => gate.promise,
        () => ({ text: JSON.stringify({ passed: true, issues: [], evidence: ["artifact inspected"], checks: [{ criterion: "artifact is created", passed: true, evidence: "artifact inspected", toolCallIds: ["read-session-2-3"] }], summary: "verified after resume" }) }),
      ],
      task: {
        acceptanceCriteria: ["artifact is created"],
        steps: [{ id: "one", instructions: "create artifact" }],
      },
    });
    const running = runner.run("task-1");
    await waitFor(() => engine.calls.length === 2, "verification call");
    await runner.pause("task-1");
    expect((await running).status).toBe("paused");
    expect(engine.aborted).toEqual(expect.arrayContaining(["session-1", "session-2"]));
    const result = await runner.resume("task-1");
    expect(result.status).toBe("succeeded");
    expect(result.checkpoint.verification).toMatchObject({ status: "passed", attempt: 2 });
    expect(engine.created).toHaveLength(2);
    expect(engine.calls[1].sessionId).toBe(engine.calls[2].sessionId);
    runner.close();
  });

  it("routes verification permission replies to the verification session", async () => {
    const gate = deferred();
    const { engine, runner, store } = setup({
      script: [
        () => ({ text: "artifact created" }),
        ({ engine: emitter, sessionId }) => {
          emitter.emit("event", { type: "permission.asked", properties: { id: "permission-verify", sessionID: sessionId, permission: "read" } });
          return gate.promise;
        },
        () => ({ text: JSON.stringify({ passed: true, issues: [], evidence: ["artifact inspected"], checks: [{ criterion: "artifact is created", passed: true, evidence: "artifact inspected", toolCallIds: ["read-session-2-2"] }], summary: "verified" }) }),
      ],
      task: {
        acceptanceCriteria: ["artifact is created"],
        steps: [{ id: "one", instructions: "create artifact" }],
      },
    });
    const running = runner.run("task-1");
    await waitFor(() => store.get("task-1").status === "waiting_permission", "verification permission");
    expect(store.get("task-1").checkpoint.permissionSessionId).toBe("session-2");
    await runner.replyPermission("task-1", "permission-verify", "once");
    expect(engine.replies[0].sessionId).toBe("session-2");
    gate.resolve({ text: JSON.stringify({ passed: true, issues: [], evidence: ["artifact inspected"], checks: [{ criterion: "artifact is created", passed: true, evidence: "artifact inspected", toolCallIds: ["read-session-2-2"] }], summary: "verified" }) });
    expect((await running).status).toBe("succeeded");
    runner.close();
  });

  it("rejects a passing verification claim when no read-only tool evidence exists", async () => {
    const { engine, runner } = setup({
      script: [
        () => ({ text: "artifact created" }),
        () => ({ text: JSON.stringify({ passed: true, issues: [], evidence: ["claimed artifact"], checks: [{ criterion: "artifact is created", passed: true, evidence: "claimed artifact", toolCallIds: ["read-session-2-2"] }], summary: "claimed" }) }),
      ],
      task: {
        acceptanceCriteria: ["artifact is created"],
        maxReplans: 0,
        steps: [{ id: "one", instructions: "create artifact" }],
      },
    });
    engine.sessionMessages.set("session-2", []);
    engine.fixedSessionMessages.add("session-2");
    const result = await runner.run("task-1");
    expect(result.status).toBe("failed");
    expect(result.error.code).toBe("ACCEPTANCE_FAILED");
    expect(result.error.details.issues.join(" ")).toContain("只读工具调用");
    runner.close();
  });

  it("rejects verification evidence from a non-read tool call", async () => {
    const { engine, runner } = setup({
      script: [
        () => ({ text: "artifact created" }),
        () => ({ text: JSON.stringify({ passed: true, issues: [], evidence: ["shell output"], checks: [{ criterion: "artifact is created", passed: true, evidence: "shell output", toolCallIds: ["bash-1"] }], summary: "claimed" }) }),
      ],
      task: {
        acceptanceCriteria: ["artifact is created"],
        maxReplans: 0,
        steps: [{ id: "one", instructions: "create artifact" }],
      },
    });
    engine.messageScripts.set("session-2", [
      [],
      [{ info: { id: "assistant-bash" }, parts: [{ type: "tool", callID: "bash-1", tool: "bash", state: { status: "completed", input: { command: "cat artifact.txt" }, output: "artifact evidence" } }] }],
    ]);
    const result = await runner.run("task-1");
    expect(result.status).toBe("failed");
    expect(result.error.details.issues.join(" ")).toContain("本次验收");
    runner.close();
  });

  it("does not reuse read evidence from an earlier verification attempt", async () => {
    const { engine, runner } = setup({
      script: [
        () => ({ text: "artifact created" }),
        () => ({ text: JSON.stringify({ passed: true, issues: [], evidence: ["old read"], checks: [{ criterion: "artifact is created", passed: true, evidence: "old read", toolCallIds: ["old-read"] }], summary: "claimed" }) }),
      ],
      task: {
        acceptanceCriteria: ["artifact is created"],
        maxReplans: 0,
        steps: [{ id: "one", instructions: "create artifact" }],
      },
    });
    const oldRead = [{ info: { id: "assistant-old" }, parts: [{ type: "tool", callID: "old-read", tool: "read", state: { status: "completed", input: { filePath: "artifact.txt" }, output: "artifact evidence" } }] }];
    engine.messageScripts.set("session-2", [oldRead, oldRead]);
    const result = await runner.run("task-1");
    expect(result.status).toBe("failed");
    expect(result.checkpoint.verification.toolEvidence).toEqual([]);
    runner.close();
  });

  it("rejects a completed read call with empty output as evidence", async () => {
    const { engine, runner } = setup({
      script: [
        () => ({ text: "artifact created" }),
        () => ({ text: JSON.stringify({ passed: true, issues: [], evidence: ["claimed"], checks: [{ criterion: "artifact is created", passed: true, evidence: "claimed", toolCallIds: ["empty-read"] }], summary: "claimed" }) }),
      ],
      task: {
        acceptanceCriteria: ["artifact is created"],
        maxReplans: 0,
        steps: [{ id: "one", instructions: "create artifact" }],
      },
    });
    engine.messageScripts.set("session-2", [
      [],
      [{ info: { id: "assistant-empty" }, parts: [{ type: "tool", callID: "empty-read", tool: "read", state: { status: "completed", input: { filePath: "artifact.txt" }, output: "" } }] }],
    ]);
    const result = await runner.run("task-1");
    expect(result.status).toBe("failed");
    expect(result.checkpoint.verification.toolEvidence).toEqual([]);
    runner.close();
  });

  it("does not mix historical and new tool calls from the same message", async () => {
    const { engine, runner } = setup({
      script: [
        () => ({ text: "artifact created" }),
        () => ({ text: JSON.stringify({ passed: true, issues: [], evidence: ["old read"], checks: [{ criterion: "artifact is created", passed: true, evidence: "old read", toolCallIds: ["old-read"] }], summary: "claimed" }) }),
      ],
      task: {
        acceptanceCriteria: ["artifact is created"],
        maxReplans: 0,
        steps: [{ id: "one", instructions: "create artifact" }],
      },
    });
    const oldPart = { type: "tool", callID: "old-read", tool: "read", state: { status: "completed", input: { filePath: "old.txt" }, output: "old evidence" } };
    const newPart = { type: "tool", callID: "new-read", tool: "read", state: { status: "completed", input: { filePath: "artifact.txt" }, output: "new evidence" } };
    engine.messageScripts.set("session-2", [
      [{ info: { id: "assistant-mixed" }, parts: [oldPart] }],
      [{ info: { id: "assistant-mixed" }, parts: [oldPart, newPart] }],
    ]);
    const result = await runner.run("task-1");
    expect(result.status).toBe("failed");
    expect(result.checkpoint.verification.toolEvidence.map((item) => item.id)).toEqual(["new-read"]);
    runner.close();
  });

  it("charges verification against maxSteps and fails before an unbudgeted model call", async () => {
    const { engine, runner } = setup({
      script: [() => ({ text: "artifact created" })],
      task: {
        acceptanceCriteria: ["artifact is created"],
        budget: { maxSteps: 1 },
        steps: [{ id: "one", instructions: "create artifact" }],
      },
    });
    const result = await runner.run("task-1");
    expect(result.status).toBe("failed");
    expect(result.error.code).toBe("BUDGET_EXCEEDED");
    expect(result.error.details.reasons).toContain("maxSteps");
    expect(engine.calls).toHaveLength(1);
    runner.close();
  });

  it("fails with acceptance details when no replan remains", async () => {
    const { runner } = setup({
      script: [
        () => ({ text: "incomplete result" }),
        () => ({ text: JSON.stringify({ passed: false, issues: ["required output missing"], evidence: [], checks: [{ criterion: "required output exists", passed: false, evidence: "output missing", toolCallIds: [] }], summary: "not complete" }) }),
      ],
      task: {
        acceptanceCriteria: ["required output exists"],
        maxReplans: 0,
        steps: [{ id: "one", instructions: "do work" }],
      },
    });
    const result = await runner.run("task-1");
    expect(result.status).toBe("failed");
    expect(result.error.code).toBe("ACCEPTANCE_FAILED");
    expect(result.error.details.issues).toEqual(["required output missing"]);
    runner.close();
  });

  it("retries failed steps with persisted attempts and route history", async () => {
    let attempt = 0;
    const { engine, runner } = setup({
      script: [
        () => { attempt += 1; throw new EngineError("temporary model failure"); },
        () => { attempt += 1; return { text: "recovered" }; },
      ],
      task: { steps: [{ id: "one", readOnly: true, retry: { maxAttempts: 2, backoffMs: 10 } }] },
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
      task: { steps: [{ id: "one", readOnly: true }], fallbackModels: [{ providerID: "backup", modelID: "model-b" }] },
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

  it("pauses and safely resumes an in-flight read-only step", async () => {
    const gate = deferred();
    const { store, engine, runner } = setup({
      script: [() => gate.promise, () => ({ text: "finished" })],
      task: { steps: [{ id: "one", readOnly: true }] },
    });
    const running = runner.run("task-1");
    await waitFor(() => engine.calls.length === 1, "first engine call");
    const paused = await runner.pause("task-1");
    expect(paused.status).toBe("paused");
    expect(paused.checkpoint.recoveryConfirmation).toBeUndefined();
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

  it("requires explicit confirmation before retrying a non-idempotent paused step", async () => {
    const gate = deferred();
    const { runner } = setup({
      script: [() => gate.promise, () => ({ text: "manually retried" })],
      task: { steps: [{ id: "one", sideEffect: true }] },
    });
    const running = runner.run("task-1");
    await waitFor(() => runner.engine.calls.length === 1, "first attempt");
    const paused = await runner.pause("task-1");
    expect(paused.plan.steps[0].attempts).toBe(1);
    expect(paused.checkpoint.recoveryConfirmation.stepId).toBe("one");
    expect((await running).status).toBe("paused");
    await expect(runner.resume("task-1")).rejects.toThrow(/确认/);
    const result = await runner.resume("task-1", { confirmRecovery: true });
    expect(result.status).toBe("succeeded");
    expect(result.plan.steps[0].attempts).toBe(2);
    expect(result.checkpoint.sideEffects.map((item) => item.executionKey)).toEqual([
      "task-1:launch:one:1",
      "task-1:launch:one:2",
    ]);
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
    expect(engine.messageOptions[0].signal.aborted).toBe(true);
    expect(engine.messageOptions[0].projectId).toBe("project-1");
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
    await expect(runner.replyPermission("task-1", "permission-other", "once")).rejects.toMatchObject({ code: "PERMISSION_MISMATCH" });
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

  it("resumes from permission.replied without a second reply request", async () => {
    const gate = deferred();
    const { store, engine, runner } = setup({
      script: [({ engine: emitter, sessionId }) => {
        emitter.emit("event", { type: "permission.asked", properties: { id: "permission-1", sessionID: sessionId } });
        return gate.promise;
      }],
    });
    const running = runner.run("task-1");
    await waitFor(() => store.get("task-1").status === "waiting_permission", "permission state");
    engine.emit("event", { type: "permission.replied", properties: { id: "permission-1", sessionID: "session-1" } });
    expect(store.get("task-1").status).toBe("running");
    expect(store.get("task-1").checkpoint.pendingPermission).toBeNull();
    gate.resolve({ text: "replied" });
    expect((await running).status).toBe("succeeded");
    expect(engine.replies).toHaveLength(0);
    runner.close();
  });

  it("pauses the duration timer while waiting for permission and resumes it afterwards", async () => {
    const gate = deferred();
    let now = 0;
    const { store, runner } = setup({
      script: [({ engine: emitter, sessionId }) => {
        emitter.emit("event", { type: "permission.asked", properties: { id: "permission-1", sessionID: sessionId } });
        return gate.promise;
      }],
      runner: { now: () => now },
      task: { budget: { maxDurationMs: 100 } },
    });
    const running = runner.run("task-1");
    await waitFor(() => store.get("task-1").status === "waiting_permission", "permission state");
    now = 200;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(store.get("task-1").status).toBe("waiting_permission");
    await runner.replyPermission("task-1", "permission-1", "once");
    expect(store.get("task-1").budget.usage.lastResumedAt).not.toBeNull();
    gate.resolve({ text: "done" });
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
        checkpoint: {
          pendingStepId: "one",
          summary: "prior work",
          sideEffects: [{ executionKey: "task-1:launch:one:1", stepId: "one", attempt: 1, status: "started" }],
        },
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
    expect(result.checkpoint.sideEffects.map((item) => item.executionKey)).toEqual([
      "task-1:launch:one:1",
      "task-1:launch:one:2",
    ]);
    expect(store.get("task-1").checkpoint.recoveryConfirmation).toBeNull();
    runner.close();
  });

  it("recreates a missing session from the checkpoint and replays read-only work", async () => {
    const { engine, runner } = setup({
      script: [() => ({ text: "context restored" }), () => ({ text: "step restored" })],
      task: {
        status: "running",
        sessionId: "missing-session",
        steps: [{ id: "one", status: "running", attempts: 1, readOnly: true }],
        checkpoint: { pendingStepId: "one", summary: "completed artifact" },
      },
    });
    const result = await runner.run("task-1");
    expect(result.status).toBe("succeeded");
    expect(result.sessionId).toBe("session-1");
    expect(engine.created).toHaveLength(1);
    expect(engine.calls[0].text).toContain("completed artifact");
    expect(engine.calls[1].readOnly).toBe(true);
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

  it("rejects an empty model plan", async () => {
    const { runner } = setup({ script: [() => ({ text: '{"steps":[]}' })], task: { steps: [] } });
    const result = await runner.run("task-1");
    expect(result.status).toBe("failed");
    expect(result.error.code).toBe("INVALID_MODEL_PLAN");
    runner.close();
  });

  it("does not automatically retry a non-idempotent side effect", async () => {
    const { engine, runner } = setup({
      script: [() => { throw new EngineError("temporary failure"); }],
      task: { steps: [{ id: "one", sideEffect: true, retry: { maxAttempts: 3, backoffMs: 0 } }] },
    });
    const result = await runner.run("task-1");
    expect(result.status).toBe("failed");
    expect(result.plan.steps[0].attempts).toBe(1);
    expect(engine.calls).toHaveLength(1);
    expect(result.checkpoint.sideEffects).toHaveLength(1);
    expect(result.checkpoint.sideEffects[0].idempotencyEnforced).toBe(false);
    runner.close();
  });

  it("requires confirmation before recovering a side effect despite an idempotency label", async () => {
    const { store, runner, engine } = setup({
      sessions: ["existing-session"],
      script: [() => ({ text: "context restored" }), () => ({ text: "step restored" })],
      task: {
        status: "running",
        sessionId: "existing-session",
        launchKey: "launch-1",
        executionKey: "execution-1",
        steps: [{ id: "one", status: "running", attempts: 1, idempotencyKey: "effect-1" }],
        checkpoint: {
          pendingStepId: "one",
          summary: "prior work",
          sideEffects: [{
            key: "effect-1",
            executionKey: "execution-1:one:1",
            launchKey: "launch-1",
            stepId: "one",
            attempt: 1,
            status: "started",
            idempotencyEnforced: false,
          }],
        },
      },
    });
    const waiting = await runner.run("task-1");
    expect(waiting.status).toBe("waiting_permission");
    expect(waiting.checkpoint.recoveryConfirmation.stepId).toBe("one");
    expect(engine.calls).toHaveLength(0);
    const result = await runner.resume("task-1", { confirmRecovery: true });
    expect(result.status).toBe("succeeded");
    expect(result.checkpoint.sideEffects).toHaveLength(2);
    expect(result.checkpoint.sideEffects[0]).toMatchObject({ status: "started", idempotencyEnforced: false });
    expect(result.checkpoint.sideEffects[1]).toMatchObject({
      executionKey: "execution-1:one:2",
      status: "completed",
      idempotencyEnforced: false,
    });
    expect(store.get("task-1").launchKey).toBe("launch-1");
    runner.close();
  });

  it("recovers an interrupted read-only execution from disk without a duplicate record", async () => {
    const gate = deferred();
    const initial = setup({
      script: [() => gate.promise],
      task: { steps: [{ id: "one", readOnly: true }] },
    });
    const running = initial.runner.run("task-1");
    await waitFor(() => initial.engine.calls.length === 1, "persisted execution");
    initial.runner.close();
    // 中间态（running + checkpoint）走防抖，落盘后才能模拟「崩溃后从磁盘恢复」
    initial.store.flushNow();
    expect((await running).status).toBe("running");
    const store = new TaskStore({ filePath: path.join(initial.dir, "tasks.json"), logger: silentLogger });
    const engine = new FakeEngine({ sessions: ["session-1"], script: [() => ({ text: "recovered" })] });
    const runner = new TaskRunner({ store, engine, logger: silentLogger, defaultModel: { providerID: "primary", modelID: "model-a" } });
    const result = await runner.run("task-1");
    expect(result.status).toBe("succeeded");
    expect(result.checkpoint.sideEffects).toHaveLength(1);
    expect(result.checkpoint.sideEffects[0]).toMatchObject({ status: "completed", recoveryCount: 1 });
    expect(engine.calls).toHaveLength(1);
    runner.close();
    store.close();
  });

  it("does not recreate a session when the previous creation outcome is unknown", async () => {
    const { engine, runner } = setup({
      task: {
        checkpoint: { sessionCreation: { executionKey: "execution-1:session:1", generation: 1, status: "started" } },
      },
    });
    const result = await runner.run("task-1");
    expect(result.status).toBe("failed");
    expect(result.error.code).toBe("EXECUTION_OUTCOME_UNKNOWN");
    expect(engine.created).toHaveLength(0);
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

  it("executes registered compensation through persisted states", async () => {
    const statuses = [];
    const { runner } = setup({
      script: [() => { throw new EngineError("failed"); }],
      runner: { compensationExecutors: { "delete artifact": async () => ({ ok: true }) } },
      task: { steps: [{ id: "one", retry: { maxAttempts: 1 }, compensation: "delete artifact" }] },
    });
    runner.on("compensation.updated", (event) => statuses.push(event.compensationStatus));
    await runner.run("task-1");
    const result = await runner.executeCompensation("task-1", "one");
    expect(statuses).toEqual(["pending", "running", "succeeded"]);
    expect(result.checkpoint.sideEffects[0].status).toBe("compensated");
    expect(result.checkpoint.sideEffects[0].compensationStatus).toBe("succeeded");
    expect(result.checkpoint.compensationLog).toHaveLength(1);
    expect(result.plan.steps[0].status).toBe("failed");
    runner.close();
  });

  it("persists compensation failure instead of claiming rollback", async () => {
    const { runner } = setup({
      script: [() => { throw new EngineError("failed"); }],
      runner: { compensationExecutors: { "delete artifact": async () => { throw new Error("delete failed"); } } },
      task: { steps: [{ id: "one", retry: { maxAttempts: 1 }, compensation: "delete artifact" }] },
    });
    await runner.run("task-1");
    await expect(runner.executeCompensation("task-1", "one")).rejects.toMatchObject({ code: "COMPENSATION_FAILED" });
    const task = runner.checkpoint("task-1");
    expect(task.checkpoint.sideEffects[0]).toMatchObject({ status: "failed", compensationStatus: "failed" });
    expect(task.checkpoint.compensationLog[0]).toMatchObject({ status: "failed", error: { message: "delete failed" } });
    runner.close();
  });

  it("rejects unexecutable compensation without marking it successful", async () => {
    const { runner } = setup({
      script: [() => { throw new EngineError("failed"); }],
      task: { steps: [{ id: "one", retry: { maxAttempts: 1 }, compensation: "delete artifact" }] },
    });
    await runner.run("task-1");
    expect(() => runner.recordCompensation("task-1", "one", { status: "ok", action: "delete artifact" }))
      .toThrow(/成功证据/);
    await expect(runner.executeCompensation("task-1", "one")).rejects.toMatchObject({ code: "COMPENSATION_NOT_EXECUTABLE" });
    expect(runner.checkpoint("task-1").checkpoint.sideEffects[0].status).toBe("failed");
    runner.close();
  });
});
