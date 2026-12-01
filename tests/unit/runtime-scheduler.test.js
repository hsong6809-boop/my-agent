const fs = require("fs");
const os = require("os");
const path = require("path");
const { EventEmitter } = require("events");
const { Scheduler, TaskStore, createTask, nextCronRun, parseCron } = require("../../src/main/runtime");

const silentLogger = { child() { return this; }, info() {}, warn() {}, error() {}, debug() {} };
const tempDirs = [];

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-scheduler-"));
  tempDirs.push(dir);
  return dir;
}

function makeTask(id, projectId = "p1", status = "queued") {
  return createTask({
    id,
    projectId,
    title: id,
    goal: `Goal ${id}`,
    status,
    steps: [{ id: "step", instructions: "work" }],
  });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

class FakeRunner extends EventEmitter {
  constructor() {
    super();
    this.calls = [];
    this.gates = [];
  }
  run(id) {
    this.calls.push(id);
    const gate = deferred();
    this.gates.push(gate);
    return gate.promise;
  }
}

function setup(now = () => Date.parse("2026-01-01T00:00:00Z")) {
  const dir = tempDir();
  const store = new TaskStore({ filePath: path.join(dir, "tasks.json"), logger: silentLogger });
  const runner = new FakeRunner();
  const scheduler = new Scheduler({
    store,
    runner,
    filePath: path.join(dir, "schedules.json"),
    logger: silentLogger,
    now,
    globalConcurrency: 2,
    projectConcurrency: 1,
  });
  return { store, runner, scheduler };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("cron parser", () => {
  it("supports wildcards, steps, ranges, lists, and UTC weekday matching", () => {
    const parsed = parseCron("*/15 9-17 * * 1-5");
    expect(nextCronRun(parsed, new Date("2026-01-02T09:14:59Z")).toISOString()).toBe("2026-01-02T09:15:00.000Z");
    expect(nextCronRun(parsed, new Date("2026-01-05T09:00:00Z")).toISOString()).toBe("2026-01-05T09:15:00.000Z");
    expect(nextCronRun("0 0 1 * *", new Date("2026-01-01T00:00:00Z")).toISOString()).toBe("2026-02-01T00:00:00.000Z");
  });

  it("rejects malformed expressions", () => {
    expect(() => parseCron("* * *")).toThrowError(/5 字段/);
    expect(() => parseCron("60 * * * *")).toThrowError(/非法/);
    expect(() => parseCron("*/0 * * * *")).toThrowError(/步长/);
  });
});

describe("Scheduler", () => {
  it("recovers queued/running tasks and isolates project concurrency", async () => {
    const { store, runner, scheduler } = setup();
    store.create(makeTask("p1-a"));
    store.create(makeTask("p1-b"));
    store.create(makeTask("p2-a", "p2"));
    store.create(makeTask("paused", "p2", "paused"));
    scheduler.start();
    await new Promise((resolve) => setImmediate(resolve));
    expect(runner.calls).toEqual(["p1-a", "p2-a"]);
    expect(scheduler.snapshot().projects).toEqual({
      p1: { queued: 1, active: 1 },
      p2: { queued: 0, active: 1 },
    });
    runner.gates[0].resolve();
    await runner.gates[0].promise;
    await new Promise((resolve) => setImmediate(resolve));
    expect(runner.calls).toEqual(["p1-a", "p2-a", "p1-b"]);
    expect(runner.calls).not.toContain("paused");
    runner.gates[1].resolve();
    runner.gates[2].resolve();
    await scheduler.stop({ drain: true });
  });

  it("exposes completion promises without bypassing project concurrency", async () => {
    const { store, runner, scheduler } = setup();
    store.create(makeTask("p1-a"));
    store.create(makeTask("p1-b"));
    scheduler.start();
    scheduler.enqueue("p1-a");
    scheduler.enqueue("p1-b");
    const first = scheduler.waitFor("p1-a");
    const second = scheduler.waitFor("p1-b");
    await new Promise((resolve) => setImmediate(resolve));
    expect(runner.calls).toEqual(["p1-a"]);
    runner.gates[0].resolve({ id: "p1-a" });
    await expect(first).resolves.toEqual({ id: "p1-a" });
    await new Promise((resolve) => setImmediate(resolve));
    expect(runner.calls).toEqual(["p1-a", "p1-b"]);
    runner.gates[1].resolve({ id: "p1-b" });
    await expect(second).resolves.toEqual({ id: "p1-b" });
    await scheduler.stop({ drain: true });
  });

  it("fires a due cron schedule once and persists it across restart", async () => {
    let now = Date.parse("2026-01-01T00:00:00Z");
    const { store, runner, scheduler } = setup(() => now);
    const schedule = scheduler.register({
      name: "daily",
      projectId: "p1",
      trigger: { type: "cron", cron: "0 9 * * *" },
      task: { goal: "daily work", steps: [{ id: "step" }] },
    });
    expect(schedule.nextRunAt).toBe("2026-01-01T09:00:00.000Z");
    scheduler.start();
    now = Date.parse("2026-01-01T09:00:00Z");
    scheduler._tick();
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0].trigger.triggerKey).toBe(`${schedule.id}:cron:${schedule.nextRunAt}`);
    scheduler._tick();
    expect(store.list()).toHaveLength(1);
    runner.gates[0].resolve();
    await runner.gates[0].promise;
    await new Promise((resolve) => setImmediate(resolve));
    now = Date.parse("2026-01-02T09:00:00Z");
    scheduler._tick();
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.list()).toHaveLength(2);
    expect(runner.calls).toHaveLength(2);
    expect(store.list().map((task) => task.trigger.triggerKey)).toContain(`${schedule.id}:cron:2026-01-02T09:00:00.000Z`);
    runner.gates[1].resolve();
    await runner.gates[1].promise;
    await scheduler.stop({ drain: true });

    const restarted = new Scheduler({
      store,
      runner,
      filePath: scheduler.storage.filePath,
      logger: silentLogger,
      now: () => now,
    });
    restarted.start();
    restarted._tick();
    expect(store.list()).toHaveLength(2);
    expect(restarted.list()[0].nextRunAt).toBe("2026-01-03T09:00:00.000Z");
    expect(restarted.runner.calls).toHaveLength(2);
    await restarted.stop();
  });

  it("deduplicates event IDs, forwards payloads, and supports manual triggers", async () => {
    const { store, runner, scheduler } = setup();
    const eventSchedule = scheduler.register({
      name: "on-change",
      projectId: "p1",
      trigger: { type: "event", event: "file.changed" },
      task: { goal: "react to change" },
    });
    const manualSchedule = scheduler.register({
      name: "manual",
      projectId: "p1",
      trigger: { type: "manual" },
      task: { goal: "manual work" },
    });
    scheduler.start();
    const first = scheduler.dispatchEvent("file.changed", { file: "a.js" }, { eventId: "event-1" });
    expect(first).toHaveLength(1);
    expect(store.get(first[0].id).triggerPayload).toEqual({ file: "a.js" });
    expect(scheduler.dispatchEvent("file.changed", {}, { eventId: "event-1" })).toEqual([]);
    expect(scheduler.dispatchEvent("other.event", {}, { eventId: "event-1" })).toEqual([]);
    const manual = scheduler.trigger(manualSchedule.id);
    expect(manual.id).toContain(manualSchedule.id);
    expect(store.list()).toHaveLength(2);
    expect(scheduler.list()[0].id).toBe(eventSchedule.id);
    await new Promise((resolve) => setImmediate(resolve));
    for (const gate of runner.gates) gate.resolve();
    await scheduler.stop({ drain: true });
  });

  it("updates and removes persisted schedule configuration", () => {
    const { scheduler } = setup();
    const schedule = scheduler.register({ name: "job", projectId: "p1", trigger: { type: "manual" } });
    const updated = scheduler.update(schedule.id, { enabled: false });
    expect(updated.enabled).toBe(false);
    expect(scheduler.list()[0].enabled).toBe(false);
    scheduler.remove(schedule.id);
    expect(scheduler.list()).toEqual([]);
  });
});
