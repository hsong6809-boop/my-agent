/* global describe, it, expect, afterEach */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { TaskRunner, TaskStore, createTask } = require("../../src/main/runtime");
const { createDefaultConfig, validateConfig } = require("../../src/main/config-store");

const silentLogger = { child() { return this; }, info() {}, warn() {}, error() {}, debug() {} };
const tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-parallel-"));
  tempDirs.push(dir);
  return dir;
}

function abortError() {
  const error = new Error("aborted");
  error.name = "AbortError";
  error.code = "ABORTED";
  return error;
}

function stepTitle(body) {
  const match = /# Step\n(.+)/.exec(String(body?.text ?? ""));
  return match ? match[1].trim() : "unknown";
}

/** 记录每个步骤的起止时间与是否被 abort，用来观测真实并发度 */
class TimedEngine extends EventEmitter {
  constructor({ delayMs = 100, delays = {}, failures = [] } = {}) {
    super();
    this.delayMs = delayMs;
    this.delays = delays;
    this.failures = new Set(failures);
    this.records = [];
    this.active = 0;
    this.maxActive = 0;
  }

  async createSession() {
    return { id: "session-1" };
  }

  async sessionExists() {
    return true;
  }

  async abortSession() {}

  _wait(ms, signal, record) {
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        record.aborted = true;
        clearTimeout(timer);
        reject(abortError());
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      return undefined;
    });
  }

  async sendMessage(sessionId, body, { signal } = {}) {
    const title = stepTitle(body);
    const record = { title, readOnly: body.readOnly === true, startedAt: Date.now(), endedAt: null, aborted: false };
    this.records.push(record);
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      await this._wait(this.delays[title] ?? this.delayMs, signal, record);
      if (this.failures.has(title)) throw new Error(`step ${title} failed`);
      return { text: `result-${title}` };
    } finally {
      this.active -= 1;
      record.endedAt = Date.now();
    }
  }
}

function setup({ steps, engine, runner: runnerOptions = {} }) {
  const store = new TaskStore({ filePath: path.join(tempDir(), "tasks.json"), logger: silentLogger });
  const timed = engine ?? new TimedEngine();
  const runner = new TaskRunner({
    store,
    engine: timed,
    logger: silentLogger,
    sleep: async () => {},
    defaultModel: { providerID: "primary", modelID: "model-a" },
    ...runnerOptions,
  });
  store.create(createTask({
    id: "task-1",
    projectId: "project-1",
    goal: "Complete the task",
    model: { providerID: "primary", modelID: "model-a" },
    steps,
  }));
  return { store, engine: timed, runner };
}

const readOnlyStep = (id) => ({ id, title: id, instructions: `execute ${id}`, readOnly: true });

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function waitFor(predicate, label = "condition") {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("TaskRunner parallel step scheduling", () => {
  it("runs a batch of read-only steps concurrently instead of one per round", async () => {
    const { engine, runner } = setup({
      steps: [readOnlyStep("a"), readOnlyStep("b"), readOnlyStep("c")],
      engine: new TimedEngine({ delayMs: 100 }),
      runner: { stepConcurrency: 3 },
    });
    const sequences = [];
    const started = [];
    const succeeded = [];
    for (const type of ["step.started", "step.succeeded"]) {
      runner.on(type, (event) => {
        sequences.push(event.sequence);
        if (type === "step.started") started.push(event.sequence);
        else succeeded.push(event.sequence);
      });
    }
    const began = Date.now();
    const task = await runner.run("task-1");
    const elapsed = Date.now() - began;

    expect(task.status).toBe("succeeded");
    expect(engine.maxActive).toBe(3);
    expect(elapsed).toBeLessThan(3 * 100);
    // 事件仍逐步发
    expect(started).toHaveLength(3);
    expect(succeeded).toHaveLength(3);
    // 结果按声明顺序合并，不按完成顺序
    expect(task.plan.steps.map((step) => step.id)).toEqual(["a", "b", "c"]);
    expect(task.plan.steps.map((step) => step.result)).toEqual(["result-a", "result-b", "result-c"]);
    // 状态写入串行化：eventSeq 不重复
    expect(new Set(sequences).size).toBe(sequences.length);
  });

  it("resumes every step of an interrupted batch after pause", async () => {
    const engine = new TimedEngine({ delayMs: 500 });
    const { store, runner } = setup({
      steps: [readOnlyStep("a"), readOnlyStep("b"), readOnlyStep("c")],
      engine,
      runner: { stepConcurrency: 3 },
    });
    const running = runner.run("task-1");
    await waitFor(() => engine.active === 3, "batch in flight");
    await runner.pause("task-1");
    expect((await running).status).toBe("paused");

    engine.delayMs = 1;
    const resumed = await runner.resume("task-1");
    expect(resumed.status).toBe("succeeded");
    expect(store.get("task-1").plan.steps.map((step) => step.status))
      .toEqual(["succeeded", "succeeded", "succeeded"]);
  });

  it("stays strictly serial when stepConcurrency is 1", async () => {
    const { engine, runner } = setup({
      steps: [readOnlyStep("a"), readOnlyStep("b"), readOnlyStep("c")],
      engine: new TimedEngine({ delayMs: 100 }),
      runner: { stepConcurrency: 1 },
    });
    const began = Date.now();
    const task = await runner.run("task-1");
    const elapsed = Date.now() - began;

    expect(task.status).toBe("succeeded");
    expect(engine.maxActive).toBe(1);
    expect(elapsed).toBeGreaterThanOrEqual(2.5 * 100);
    expect(engine.records.map((record) => record.title)).toEqual(["a", "b", "c"]);
    expect(task.plan.steps.map((step) => step.result)).toEqual(["result-a", "result-b", "result-c"]);
  });

  it("gives a non read-only step the whole round to itself", async () => {
    const { store, engine, runner } = setup({
      steps: [
        readOnlyStep("a"),
        { id: "b", title: "b", instructions: "execute b", sideEffect: true },
        readOnlyStep("c"),
      ],
      engine: new TimedEngine({ delayMs: 80 }),
      runner: { stepConcurrency: 3 },
    });
    const task = await runner.run("task-1");

    expect(task.status).toBe("succeeded");
    const write = engine.records.find((record) => record.title === "b");
    expect(write.readOnly).toBe(false);
    expect(engine.records[0].title).toBe("b");
    const overlaps = (left, right) => left.startedAt < right.endedAt && right.startedAt < left.endedAt;
    const alongside = engine.records.filter((record) => record !== write && overlaps(record, write));
    expect(alongside).toEqual([]);
    // 只读步骤之间仍然并发
    expect(engine.maxActive).toBe(2);
    expect(store.get("task-1").plan.steps.map((step) => step.id)).toEqual(["a", "b", "c"]);
  });

  it("aborts the rest of the batch when one step fails for good", async () => {
    const { store, engine, runner } = setup({
      steps: [readOnlyStep("a"), readOnlyStep("b"), readOnlyStep("c")],
      engine: new TimedEngine({ delayMs: 400, delays: { b: 20 }, failures: ["b"] }),
      runner: { stepConcurrency: 3 },
    });
    const began = Date.now();
    const task = await runner.run("task-1");
    const elapsed = Date.now() - began;

    expect(task.status).toBe("failed");
    expect(task.error.message).toContain("step b failed");
    expect(elapsed).toBeLessThan(400);
    const steps = store.get("task-1").plan.steps;
    expect(steps.find((step) => step.id === "b").status).toBe("failed");
    // 被中止的在飞步骤不再标记成功
    expect(steps.filter((step) => step.status === "succeeded")).toEqual([]);
    expect(engine.records.filter((record) => record.aborted).map((record) => record.title).sort()).toEqual(["a", "c"]);
  });

  it("clamps stepConcurrency to the supported range and defaults to 3", () => {
    const build = (stepConcurrency) => setup({ steps: [readOnlyStep("a")], runner: stepConcurrency === undefined ? {} : { stepConcurrency } }).runner;
    expect(build(undefined).stepConcurrency).toBe(3);
    expect(build(0).stepConcurrency).toBe(1);
    expect(build(2).stepConcurrency).toBe(2);
    expect(build(9).stepConcurrency).toBe(4);
    expect(build("3").stepConcurrency).toBe(3);

    expect(createDefaultConfig().runtime.stepConcurrency).toBe(3);
    const invalid = createDefaultConfig();
    invalid.runtime.stepConcurrency = 5;
    expect(() => validateConfig(invalid)).toThrowError(expect.objectContaining({ code: "INVALID_CONFIG" }));
  });
});
