/* global describe, it, expect, vi */
const fs = require("fs");
const path = require("path");
const { EventEmitter } = require("events");
const { ProjectManager } = require("../../src/main/project-manager");
const { EventStream } = require("../../src/main/events");
const { Metrics } = require("../../src/main/metrics");

const project = { id: "prj_0123456789ab", name: "demo", path: process.cwd() };
const projectB = { id: "prj_abcdef012345", name: "other", path: path.join(process.cwd(), "other") };
const logger = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} };

function setup() {
  const projects = new Map([[project.id, { ...project }], [projectB.id, { ...projectB }]]);
  const store = {
    get: (id) => projects.get(id),
    list: () => [...projects.values()],
    touch: vi.fn(),
    markSession: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
    upsertByPath: vi.fn(() => ({ ...project })),
  };
  const calls = [];
  const sidecar = {
    healthy: true,
    port: 1234,
    baseUrl: "http://127.0.0.1:1234",
    snapshot: () => ({ state: "running", healthy: true }),
    request: vi.fn(async (method, requestPath, body) => {
      calls.push({ method, path: requestPath, body });
      if (method === "GET" && requestPath.startsWith("/session/") && !requestPath.includes("/message")) {
        const id = requestPath.split("/")[2];
        return id === "ses_other"
          ? { ok: true, status: 200, data: { id, directory: path.join(process.cwd(), "other") } }
          : { ok: true, status: 200, data: { id, directory: project.path } };
      }
      return { ok: true, status: 200, data: [] };
    }),
  };
  const sidecarB = {
    healthy: true,
    port: 5678,
    baseUrl: "http://127.0.0.1:5678",
    snapshot: () => ({ state: "running", healthy: true }),
    request: vi.fn(async () => ({ ok: true, status: 200, data: [] })),
  };
  const pool = Object.assign(new EventEmitter(), {
    get: vi.fn((id) => id === projectB.id ? sidecarB : sidecar),
    peek: vi.fn((id) => id === projectB.id ? sidecarB : sidecar),
    getOrCreate: vi.fn(async (item) => item.id === projectB.id ? sidecarB : sidecar),
    activate: vi.fn(async (item) => item.id === projectB.id ? sidecarB : sidecar),
    all: vi.fn(() => [sidecar, sidecarB]),
    stop: vi.fn(async () => {}),
    stopAll: vi.fn(async () => {}),
    startReaper: vi.fn(),
    configure: vi.fn(),
    touch: vi.fn(),
    acquire: vi.fn(() => vi.fn()),
  });
  const metrics = new Metrics();
  const events = [];
  const manager = new ProjectManager({ store, pool, logger, metrics, sendToRenderer: (payload) => { events.push(payload); return true; } });
  manager.startEventStream = vi.fn();
  manager.ensureEventStream = vi.fn(() => ({ stop: vi.fn(), start: vi.fn() }));
  return { manager, sidecar, sidecarB, pool, calls, events, metrics };
}

describe("reliability project request governance", () => {
  it("verifies session ownership before forwarding and caches successful checks", async () => {
    const { manager, calls } = setup();
    await manager.activate(project.id);
    const first = await manager.request("GET", "/session/ses_123/message", undefined, { requestId: "r1" });
    const second = await manager.request("GET", "/session/ses_123/todo", undefined, { requestId: "r2" });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(calls.map((call) => call.path)).toEqual([
      "/session/ses_123",
      "/session/ses_123/message",
      "/session/ses_123/todo",
    ]);
  });

  it("blocks a session belonging to another project before the mutation", async () => {
    const { manager, calls } = setup();
    await manager.activate(project.id);
    const result = await manager.request("POST", "/session/ses_other/abort", {}, { requestId: "r1" });
    expect(result.status).toBe(403);
    expect(result.error.code).toBe("SESSION_PROJECT_MISMATCH");
    expect(calls.map((call) => call.path)).toEqual(["/session/ses_other"]);
  });

  it("routes background task requests to their explicit project", async () => {
    const { manager, sidecar, sidecarB, pool } = setup();
    await manager.activate(project.id);
    const result = await manager.request("POST", "/session", { title: "background" }, { projectId: projectB.id });
    expect(result.ok).toBe(true);
    expect(manager.ensureEventStream).toHaveBeenCalledWith(projectB.id);
    expect(pool.acquire).toHaveBeenCalledWith(projectB.id);
    expect(sidecarB.request).toHaveBeenCalledWith("POST", "/session", { title: "background" }, expect.objectContaining({ projectId: projectB.id }));
    expect(sidecar.request).not.toHaveBeenCalled();
  });

  it("routes task permission replies through the registered unified handler", async () => {
    const { manager, sidecar } = setup();
    await manager.activate(project.id);
    const handler = vi.fn(async () => ({ status: "running" }));
    manager.setPermissionReplyHandler(handler);
    const result = await manager.request("POST", "/session/ses_123/permissions/per_1", { response: "once" });
    expect(result).toMatchObject({ ok: true, status: 200, data: { status: "running" } });
    expect(handler).toHaveBeenCalledWith({
      projectId: project.id,
      sessionId: "ses_123",
      permissionId: "per_1",
      response: "once",
      requestId: expect.any(String),
    });
    expect(sidecar.request).not.toHaveBeenCalled();
    await manager.request("POST", "/session/ses_123/permissions/per_1", { response: "once" }, { taskPermission: true });
    expect(handler).toHaveBeenCalledOnce();
    expect(sidecar.request).toHaveBeenCalled();
  });

  it("starts an independent event stream for background projects", () => {
    const { manager } = setup();
    manager.ensureEventStream = ProjectManager.prototype.ensureEventStream.bind(manager);
    const start = vi.spyOn(EventStream.prototype, "start").mockImplementation(function () { return this; });
    const stream = manager.ensureEventStream(projectB.id);
    expect(stream.projectId).toBe(projectB.id);
    expect(manager.eventStreams.get(projectB.id)).toBe(stream);
    expect(start).toHaveBeenCalledOnce();
    stream.stop();
    start.mockRestore();
  });

  it("keeps background event streams alive when switching projects", async () => {
    const { manager } = setup();
    const background = { stop: vi.fn(), start: vi.fn() };
    manager.eventStreams.set(project.id, background);
    manager.eventStream = background;
    const exists = vi.spyOn(fs, "existsSync").mockReturnValue(true);
    await manager.activate(projectB.id);
    expect(background.stop).not.toHaveBeenCalled();
    exists.mockRestore();
  });

  it("stops a background event stream when its sidecar is evicted", () => {
    const { manager, pool } = setup();
    const stream = { stop: vi.fn(), start: vi.fn() };
    manager.eventStreams.set(projectB.id, stream);
    pool.emit("stopped", projectB.id);
    expect(stream.stop).toHaveBeenCalledOnce();
    expect(manager.eventStreams.has(projectB.id)).toBe(false);
  });

  it("broadcasts engine restarts so the renderer can drop stale running state", () => {
    const { pool, events } = setup();
    events.length = 0;
    pool.emit("lifecycle", { type: "started", projectId: project.id, generation: 1 });
    expect(events).toHaveLength(0);
    pool.emit("lifecycle", { type: "restarted", projectId: project.id, generation: 2 });
    const restarted = events.find((item) => item.type === "engine.restarted");
    expect(restarted).toBeTruthy();
    expect(restarted.properties).toEqual({ projectId: project.id, generation: 2 });
  });

  it("never blocks requests by budget, even after usage blows past every limit", async () => {
    const { manager, sidecar, metrics } = setup();
    await manager.activate(project.id);
    manager.config.budget.dailyTokens = 1;
    manager.config.budget.taskTokens = 1;
    metrics.recordUsage({ messageId: "msg_1", tokens: { input: 1, output: 0 }, cost: 0 });
    const result = await manager.request("POST", "/session", { title: "new task" }, { requestId: "r1" });
    expect(result.status).toBe(200);
    expect(sidecar.request).toHaveBeenCalledOnce();
  });

  it("rejects traversal and unlisted engine paths before the sidecar call", async () => {
    const { manager, sidecar } = setup();
    await manager.activate(project.id);
    for (const [method, requestPath] of [
      ["DELETE", "/session/../../config"],
      ["DELETE", "/session/%2e%2e/config"],
      ["GET", "/anything"],
      ["PUT", "/session"],
    ]) {
      const result = await manager.request(method, requestPath, undefined, { requestId: "r1" });
      expect(result.ok).toBe(false);
      expect(result.error.code).toBeTruthy();
    }
    expect(sidecar.request).not.toHaveBeenCalled();
  });

  it("removes project-scoped tasks and schedules before dropping the project", async () => {
    const { manager, pool } = setup();
    await manager.activate(project.id);
    const hook = vi.fn(async () => {});
    manager.onRemove(hook);
    await manager.remove(project.id);
    expect(hook).toHaveBeenCalledWith(project.id);
    expect(pool.stop).toHaveBeenCalledWith(project.id);
  });
});
