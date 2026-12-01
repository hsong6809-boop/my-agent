const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { RuntimeService } = require("../../src/main/runtime");

const silentLogger = { child() { return this; }, info() {}, warn() {}, error() {}, debug() {} };
const tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-service-"));
  tempDirs.push(dir);
  return dir;
}

function response(data, { ok = true, status = ok ? 200 : 500 } = {}) {
  return { ok, status, data };
}

async function waitFor(predicate, label) {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function engineFixture({ holdMessages = false } = {}) {
  const eventSource = new EventEmitter();
  const calls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const request = async (method, path, body) => {
    calls.push({ method, path, body });
    if (method === "POST" && path === "/session") return response({ id: `session-${calls.length}` });
    if (method === "GET" && path.startsWith("/session/")) return response({ id: path.split("/").at(-1) });
    if (method === "POST" && path.endsWith("/message")) {
      const sessionId = path.split("/")[2];
      if (holdMessages) await gate;
      eventSource.emit("event", {
        type: "message.updated",
        properties: {
          sessionID: sessionId,
          info: { id: `message-${calls.length}`, sessionID: sessionId, role: "assistant", tokens: { input: 5, output: 2 }, cost: 0.01 },
        },
      });
      eventSource.emit("event", {
        type: "message.part.updated",
        properties: { sessionID: sessionId, part: { id: `part-${calls.length}`, messageID: `message-${calls.length}`, type: "text", text: "done" } },
      });
      eventSource.emit("event", { type: "session.idle", properties: { sessionID: sessionId } });
      return response({ info: { id: `message-${calls.length}` }, parts: [{ type: "text", text: "done" }] });
    }
    return response({});
  };
  return { request, eventSource, calls, release };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("RuntimeService", () => {
  it("composes store, adapter, runner, and scheduler and forwards domain events", async () => {
    const dataDir = tempDir();
    const fixture = engineFixture();
    const service = new RuntimeService({
      dataDir,
      request: fixture.request,
      eventSource: fixture.eventSource,
      logger: silentLogger,
      defaultModel: { providerID: "p", modelID: "m" },
      globalConcurrency: 2,
      projectConcurrency: 1,
    });
    const events = [];
    service.on("task.succeeded", (event) => events.push(event));
    service.start();
    const task = service.createTask({
      projectId: "project-1",
      goal: "composed runtime",
      steps: [
        { id: "a", instructions: "first" },
        { id: "b", instructions: "second", dependsOn: ["a"] },
      ],
    });
    await waitFor(() => service.getTask(task.id)?.status === "succeeded", "task completion");
    const completed = service.getTask(task.id);
    expect(completed.plan.steps.map((step) => step.status)).toEqual(["succeeded", "succeeded"]);
    expect(completed.budget.usage.inputTokens).toBe(14);
    expect(completed.checkpoint.usage.inputTokens).toBe(14);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "task.succeeded", taskId: task.id });
    expect(fixture.calls.filter((call) => call.path.endsWith("/message"))).toHaveLength(2);
    expect(service.listTasks({ projectId: "project-1" })).toHaveLength(1);
    await service.shutdown();
  });

  it("rejects pre-completed state in submitted task plans", () => {
    const dataDir = tempDir();
    const service = new RuntimeService({ dataDir, request: async () => response({}), logger: silentLogger });
    expect(() => service.createTask({
      projectId: "project-1",
      goal: "forged completion",
      plan: { steps: [{ id: "one", instructions: "work", status: "succeeded", result: "done" }] },
    }, { autoStart: false })).toThrowError(expect.objectContaining({ code: "INVALID_PLAN" }));
    service.shutdown();
  });

  it("preserves task execution config and deduplicates persisted launch keys", async () => {
    const dataDir = tempDir();
    const service = new RuntimeService({ dataDir, request: async () => response({}), logger: silentLogger });
    const input = {
      projectId: "project-1",
      goal: "configured task",
      acceptanceCriteria: ["artifact exists"],
      maxReplans: 2,
      plan: { steps: [{ id: "one", instructions: "work" }] },
      agent: "build",
      model: { providerID: "p", modelID: "primary" },
      stepTimeoutMs: 1234,
      fallbackModels: [{ providerID: "p", modelID: "backup" }],
      launchKey: "workflow-run:node:1",
      executionKey: "workflow-execution-1",
    };
    const first = service.createTask(input, { autoStart: false });
    const duplicate = service.createTask(input, { autoStart: false });
    expect(duplicate.id).toBe(first.id);
    expect(service.listTasks()).toHaveLength(1);
    expect(first).toMatchObject({
      launchKey: input.launchKey,
      executionKey: input.executionKey,
      agent: "build",
      model: input.model,
      stepTimeoutMs: 1234,
      fallbackModels: input.fallbackModels,
      acceptanceCriteria: input.acceptanceCriteria,
      maxReplans: input.maxReplans,
    });
    expect(first.plan.steps).toHaveLength(1);
    expect(() => service.createTask({ ...input, goal: "different" }, { autoStart: false })).toThrow(/launchKey/);
    expect(() => service.createTask({ projectId: "project-1", goal: "empty", steps: [] }, { autoStart: false })).toThrow(/不能为空/);
    expect(() => service.updatePlan(first.id, [])).toThrow(/不能为空/);
    expect(() => service.createTask({ projectId: "project-1", goal: "bad timeout", stepTimeoutMs: 0 }, { autoStart: false })).toThrow(/stepTimeoutMs/);
    expect(() => service.createTask({ projectId: "project-1", goal: "bad acceptance", acceptanceCriteria: [""] }, { autoStart: false })).toThrow(/acceptanceCriteria/);
    expect(() => service.createTask({ projectId: "project-1", goal: "bad replan", maxReplans: 4 }, { autoStart: false })).toThrow(/maxReplans/);
    await service.shutdown();
    const restored = new RuntimeService({ dataDir, request: async () => response({}), logger: silentLogger });
    expect(restored.createTask(input, { autoStart: false }).id).toBe(first.id);
    expect(restored.listTasks()).toHaveLength(1);
    await restored.shutdown();
  });

  it("versions plan edits and creates tasks from persisted event schedules", async () => {
    const dataDir = tempDir();
    const fixture = engineFixture();
    const service = new RuntimeService({
      dataDir,
      request: fixture.request,
      eventSource: fixture.eventSource,
      logger: silentLogger,
      defaultModel: { providerID: "p", modelID: "m" },
    });
    const task = service.createTask({
      projectId: "project-1",
      goal: "planned",
      steps: [{ id: "a", instructions: "old" }],
    }, { autoStart: false });
    const revised = service.updatePlan(task.id, [{ id: "a", instructions: "new" }], { reason: "clarify" });
    expect(revised.plan.version).toBe(2);
    expect(revised.plan.history[0].steps[0].instructions).toBe("old");
    expect(revised.checkpoint.planVersion).toBe(2);
    const schedule = service.registerSchedule({
      name: "file-event",
      projectId: "project-1",
      trigger: { type: "event", event: "file.changed" },
      task: { goal: "handle file", steps: [{ id: "work" }] },
    });
    service.start();
    const triggered = service.dispatchEvent("file.changed", { file: "a.js" }, { eventId: "change-1" });
    expect(triggered).toHaveLength(1);
    expect(triggered[0].trigger.scheduleId).toBe(schedule.id);
    expect(service.dispatchEvent("file.changed", {}, { eventId: "change-1" })).toEqual([]);
    await waitFor(() => service.getTask(triggered[0].id)?.status === "succeeded", "scheduled task");
    await service.shutdown();
  });

  it("saves an in-flight checkpoint before closing listeners", async () => {
    const dataDir = tempDir();
    const fixture = engineFixture({ holdMessages: true });
    const service = new RuntimeService({
      dataDir,
      request: fixture.request,
      eventSource: fixture.eventSource,
      logger: silentLogger,
      defaultModel: { providerID: "p", modelID: "m" },
    });
    service.start();
    const task = service.createTask({ projectId: "project-1", goal: "long running", steps: [{ id: "work" }] });
    await waitFor(() => fixture.calls.some((call) => call.path.endsWith("/message")), "in-flight message");
    await service.shutdown();
    const saved = service.getTask(task.id);
    expect(saved.status).toBe("running");
    expect(saved.checkpoint.pendingStepId).toBe("work");
    expect(saved.checkpoint.planVersion).toBe(1);
    expect(fixture.eventSource.listenerCount("event")).toBe(0);
    fixture.release();
    await new Promise((resolve) => setImmediate(resolve));
  });
});
