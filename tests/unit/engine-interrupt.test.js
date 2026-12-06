/* global describe, it, expect, vi */
const { EventEmitter } = require("events");
const { Sidecar } = require("../../src/main/sidecar");
const { SidecarPool } = require("../../src/main/sidecar-pool");
const { ProjectManager } = require("../../src/main/project-manager");
const { AppServices } = require("../../src/main/app-services");

class FakeChild extends EventEmitter {
  constructor(pid) {
    super();
    this.pid = pid;
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.killed = false;
    this.exitCode = null;
  }

  kill() {
    this.killed = true;
    queueMicrotask(() => {
      this.exitCode = 0;
      this.emit("exit", 0, null);
    });
    return true;
  }
}

function okResponse(data = {}) {
  return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
}

function fakeSidecar(sessionIds = []) {
  return {
    healthy: true,
    state: "running",
    port: 1,
    killed: false,
    start: async () => {},
    ensureRunning: async function () { this.healthy = true; },
    stop: async function () { this.healthy = false; this.state = "stopped"; },
    interruptedSessions: () => sessionIds,
    snapshot() { return { state: this.state, healthy: this.healthy }; },
  };
}

describe("引擎中断广播", () => {
  it("pool.stop 在停进程那一刻广播 interrupted，并带上在飞会话 id", async () => {
    const events = [];
    const pool = new SidecarPool({ max: 1, sidecarFactory: () => fakeSidecar(["ses_live"]) });
    pool.on("interrupted", (info) => events.push(info));
    const project = { id: "prj_a", name: "a", path: process.cwd() };
    await pool.getOrCreate(project);

    await pool.stop(project.id, { reason: "restart", sessionIds: ["ses_task"] });

    expect(events).toHaveLength(1);
    expect(events[0].projectId).toBe(project.id);
    expect(events[0].reason).toBe("restart");
    expect(events[0].sessionIds.sort()).toEqual(["ses_live", "ses_task"]);
  });

  it("即使池里没有该项目的进程也广播（无条件、不等新进程就绪）", async () => {
    const events = [];
    const pool = new SidecarPool({ max: 1, sidecarFactory: () => fakeSidecar() });
    pool.on("interrupted", (info) => events.push(info));
    await pool.stop("prj_missing", { reason: "restart", sessionIds: ["ses_task"] });
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({ projectId: "prj_missing", reason: "restart", sessionIds: ["ses_task"] });
  });

  it("payload 恒定带齐 projectId / reason / sessionIds 三个字段", async () => {
    const events = [];
    const pool = new SidecarPool({ max: 1, sidecarFactory: () => fakeSidecar() });
    pool.on("interrupted", (info) => events.push(info));
    await pool.stop("prj_default");
    expect(events).toEqual([{ projectId: "prj_default", reason: "stop", sessionIds: [] }]);
  });

  it("停掉真实 sidecar 时，正在跑的会话会进 sessionIds，请求随进程一起结束", async () => {
    const children = [];
    let markStarted;
    const started = new Promise((resolve) => { markStarted = resolve; });
    let finish;
    const gate = new Promise((resolve) => { finish = resolve; });
    const sidecar = new Sidecar({
      cwd: process.cwd(),
      projectId: "prj_live",
      logger: { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} },
      spawnImpl() {
        const child = new FakeChild(5000 + children.length);
        children.push(child);
        return child;
      },
      fetchImpl: async (url) => {
        if (url.endsWith("/provider")) return okResponse();
        markStarted();
        await gate;
        return okResponse({ ok: true });
      },
      sleepImpl: async () => {},
      killImpl(child) { child.kill(); },
      // 假的 fetchImpl 就是这里的「引擎」，长请求不该再走真实 undici 传输层
      longRequestTransport: null,
      config: { pollIntervalMs: 5, readyTimeoutMs: 500, requestTimeoutMs: 0, restartBaseMs: 5, restartMaxMs: 10 },
    });
    const pool = new SidecarPool({ max: 1, sidecarFactory: () => sidecar });
    const events = [];
    pool.on("interrupted", (info) => events.push(info));
    const project = { id: "prj_live", name: "live", path: process.cwd() };
    await pool.getOrCreate(project);

    const pending = sidecar.request("POST", "/session/ses_live/message", { parts: [] }, { timeoutMs: 0, sessionId: "ses_live" });
    await started;
    expect(sidecar.interruptedSessions()).toEqual(["ses_live"]);

    await pool.stop(project.id, { reason: "restart" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ projectId: project.id, reason: "restart" });
    expect(events[0].sessionIds).toEqual(["ses_live"]);
    expect(children[0].killed).toBe(true);

    finish();
    await pending;
  });

  it("restartActiveSidecar 走 stop 路径广播 restart，并带上任务持有的会话", async () => {
    const calls = [];
    const fake = {
      manager: {
        activeProject: { id: "prj_restart" },
        pool: { stop: async (projectId, options) => calls.push({ projectId, options }) },
        eventStream: null,
        active: null,
        activate: async () => {},
      },
      taskStore: {
        list: () => [
          { id: "tsk_running", status: "running", sessionId: "ses_task" },
          { id: "tsk_done", status: "succeeded", sessionId: "ses_done" },
        ],
        get: () => null,
      },
      runner: { runs: new Map(), pause: async () => {}, resume: async () => {} },
      releaseTaskLease: () => {},
      ensureTaskLease: () => {},
      scheduler: { accepting: false },
    };
    await AppServices.prototype.restartActiveSidecar.call(fake);
    expect(calls).toHaveLength(1);
    expect(calls[0].projectId).toBe("prj_restart");
    expect(calls[0].options).toMatchObject({ reason: "restart", sessionIds: ["ses_task"] });
  });

  it("project-manager 把 interrupted 透传给渲染层，字段走白名单", () => {
    const project = { id: "prj_broadcast", name: "b", path: process.cwd() };
    const store = {
      get: () => project,
      list: () => [project],
      touch: vi.fn(),
      markSession: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(),
      upsertByPath: vi.fn(() => project),
    };
    const pool = Object.assign(new EventEmitter(), {
      configure: vi.fn(),
      get: () => null,
      peek: () => null,
      all: () => [],
      stop: vi.fn(async () => {}),
      stopAll: vi.fn(async () => {}),
      startReaper: vi.fn(),
      acquire: vi.fn(() => vi.fn()),
    });
    const events = [];
    const manager = new ProjectManager({
      store,
      pool,
      logger: { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} },
      sendToRenderer: (payload) => { events.push(payload); return true; },
    });
    pool.emit("interrupted", {
      projectId: project.id,
      reason: "restart",
      sessionIds: ["ses_a", 42],
      internalSecret: "must-not-leak",
    });
    const interrupted = events.find((item) => item.type === "engine.interrupted");
    expect(interrupted).toBeTruthy();
    expect(interrupted.properties).toEqual({
      projectId: project.id,
      reason: "restart",
      sessionIds: ["ses_a"],
    });
    expect(manager).toBeTruthy();
  });
});
