const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  BudgetExceededError,
  BudgetManager,
  TaskStore,
  checkpointFromTask,
  createPlan,
  createTask,
  deserializeTask,
  readySteps,
  revisePlan,
  serializeTask,
  transitionTask,
} = require("../../src/main/runtime");

const silentLogger = { child() { return this; }, info() {}, warn() {}, error() {}, debug() {} };
const tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-core-"));
  tempDirs.push(dir);
  return dir;
}

function task(overrides = {}) {
  return createTask({
    id: "task-1",
    projectId: "project-1",
    title: "Runtime task",
    goal: "Ship the runtime",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("runtime models and state machine", () => {
  it("allows the documented lifecycle and rejects terminal or skipped transitions", () => {
    let current = task();
    current = transitionTask(current, "planning");
    current = transitionTask(current, "running");
    current = transitionTask(current, "waiting_permission");
    current = transitionTask(current, "running");
    current = transitionTask(current, "paused");
    current = transitionTask(current, "running");
    current = transitionTask(current, "succeeded");
    expect(current.status).toBe("succeeded");
    expect(() => transitionTask(current, "running")).toThrowError(/不能从 succeeded/);
    expect(() => transitionTask(task(), "succeeded")).toThrowError(/不能从 queued/);
  });

  it("rejects unknown, duplicate, and cyclic dependencies", () => {
    expect(() => createPlan([{ id: "a", dependsOn: ["missing"] }])).toThrowError(/不存在的步骤/);
    expect(() => createPlan([{ id: "a" }, { id: "a" }])).toThrowError(/id 重复/);
    expect(() =>
      createPlan([
        { id: "a", dependsOn: ["b"] },
        { id: "b", dependsOn: ["c"] },
        { id: "c", dependsOn: ["a"] },
      ]),
    ).toThrowError(/循环依赖/);
  });

  it("keeps plan history and round-trips tasks without losing state", () => {
    const initial = task({
      status: "paused",
      sessionId: "session-1",
      steps: [
        { id: "a", title: "A", instructions: "Do A", status: "succeeded", attempts: 1, result: { ok: true } },
        { id: "b", title: "B", instructions: "Do B", dependsOn: ["a"], idempotencyKey: "effect-b" },
      ],
      checkpoint: { summary: "A is done", contextTokens: 42, eventCursor: 9 },
    });
    const revised = revisePlan(initial.plan, initial.plan.steps, { reason: "clarify B", at: "2026-01-02T00:00:00Z" });
    initial.plan = revised;
    const restored = deserializeTask(JSON.parse(JSON.stringify(serializeTask(initial))));
    expect(restored).toEqual(initial);
    expect(restored.plan.version).toBe(2);
    expect(restored.plan.history).toHaveLength(1);
    expect(restored.plan.history[0].steps[0].result).toEqual({ ok: true });
    expect(restored.checkpoint.summary).toBe("A is done");
  });

  it("only exposes steps whose dependencies succeeded", () => {
    const current = task({
      steps: [
        { id: "a", status: "succeeded", result: "done" },
        { id: "b", dependsOn: ["a"] },
        { id: "c", dependsOn: ["b"] },
      ],
    });
    expect(readySteps(current).map((step) => step.id)).toEqual(["b"]);
  });

  it("captures completed results, usage, session, and plan version in checkpoints", () => {
    const current = task({
      sessionId: "session-1",
      steps: [
        { id: "a", status: "succeeded", result: "artifact" },
        { id: "b", status: "running" },
      ],
      plan: { version: 4, steps: [
        { id: "a", status: "succeeded", result: "artifact" },
        { id: "b", status: "running" },
      ] },
      budget: { usage: { steps: 2, inputTokens: 10, outputTokens: 5, costUsd: 0.25 } },
      checkpoint: { eventCursor: 12, summary: "summary" },
    });
    const checkpoint = checkpointFromTask(current, { at: "2026-01-03T00:00:00Z" });
    expect(checkpoint).toMatchObject({
      sessionId: "session-1",
      planVersion: 4,
      completedResults: { a: "artifact" },
      usage: { steps: 2, inputTokens: 10, outputTokens: 5, costUsd: 0.25 },
      eventCursor: 12,
      summary: "summary",
    });
  });
});

describe("TaskStore", () => {
  it("persists atomically, returns defensive copies, and updates existing tasks", () => {
    const filePath = path.join(tempDir(), "nested", "tasks.json");
    const store = new TaskStore({ filePath, logger: silentLogger });
    const created = store.create(task());
    created.title = "mutated outside store";
    expect(store.get("task-1").title).toBe("Runtime task");
    const updated = store.update("task-1", (current) => ({ ...current, title: "Updated" }));
    expect(updated.title).toBe("Updated");
    // 中间态走 200 ms 防抖，跨实例读盘前要先落盘（终态/暂停/退出会自动落盘）
    store.flushNow();
    expect(new TaskStore({ filePath, logger: silentLogger }).get("task-1").title).toBe("Updated");
    expect(fs.readdirSync(path.dirname(filePath)).some((name) => name.endsWith(".tmp"))).toBe(false);
  });

  it("falls back to the atomic backup when the primary document is corrupt", () => {
    const filePath = path.join(tempDir(), "tasks.json");
    const store = new TaskStore({ filePath, logger: silentLogger });
    store.create(task({ title: "backup-title" }));
    store.update("task-1", (current) => ({ ...current, status: "planning" }));
    fs.writeFileSync(filePath, "{broken", "utf8");
    expect(store.get("task-1").title).toBe("backup-title");
  });

  it("rejects duplicate IDs and missing updates", () => {
    const store = new TaskStore({ filePath: path.join(tempDir(), "tasks.json"), logger: silentLogger });
    store.create(task());
    expect(() => store.create(task())).toThrowError(/任务已存在/);
    expect(() => store.update("missing", () => {})).toThrowError(/任务不存在/);
  });
});

describe("BudgetManager", () => {
  it("tracks active duration without counting paused time or double-counting elapsed time", () => {
    const manager = new BudgetManager();
    let current = task();
    current.budget.usage = manager.start(current, 1000);
    current.budget.usage = manager.recordUsage(current, { inputTokens: 10 }, 2000);
    current.budget.usage = manager.recordUsage(current, { outputTokens: 5 }, 3000);
    expect(current.budget.usage.elapsedMs).toBe(2000);
    current.budget.usage = manager.pause(current, 4000);
    current.budget.usage = manager.resume(current, 10_000);
    current.budget.usage = manager.recordUsage(current, { costUsd: 0.5 }, 10_500);
    expect(current.budget.usage.elapsedMs).toBe(3500);
    expect(current.budget.usage.lastResumedAt).toBe(new Date(10_500).toISOString());
  });

  it("stops new steps at the step, token, cost, and duration limits", () => {
    const manager = new BudgetManager();
    let current = task({ budget: { maxSteps: 1, maxTokens: 100, maxCostUsd: 1, maxDurationMs: 1000 } });
    current.budget.usage = manager.start(current, 0);
    current.budget.usage = manager.reserveStep(current, 0);
    expect(() => manager.reserveStep(current, 1)).toThrowError(BudgetExceededError);
    current.budget.usage.steps = 0;
    current.budget.usage = manager.recordUsage(current, { inputTokens: 100 }, 1);
    expect(() => manager.reserveStep(current, 1)).toThrowError(/预算/);
    current.budget.usage.inputTokens = 0;
    current.budget.usage = manager.recordUsage(current, { costUsd: 1 }, 1);
    expect(() => manager.reserveStep(current, 1)).toThrowError(/预算/);
    current.budget.usage.costUsd = 0;
    expect(() => manager.reserveStep(current, 1000)).toThrowError(/预算/);
  });

  it("enforces tool and subagent concurrency with idempotent releases", () => {
    const manager = new BudgetManager();
    const current = task({ budget: { maxToolConcurrency: 1, maxSubagentConcurrency: 2 } });
    const release = manager.enter(current, "tool");
    expect(() => manager.enter(current, "tool")).toThrowError(/并发达到上限/);
    const releaseSubagent = manager.enter(current, "subagent");
    manager.enter(current, "subagent");
    expect(() => manager.enter(current, "subagent")).toThrowError(/并发达到上限/);
    release();
    release();
    expect(manager.concurrency(current.id).tool).toBe(0);
    releaseSubagent();
    expect(manager.concurrency(current.id).subagent).toBe(1);
  });
});
