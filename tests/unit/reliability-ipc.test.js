/* global describe, it, expect, vi, beforeEach, afterAll */
const electronMock = {
  handlers: new Map(),
  dialog: {
    showOpenDialog: vi.fn(),
    showSaveDialog: vi.fn(),
  },
};
const electronPath = require.resolve("electron");
const previousElectron = require.cache[electronPath];
require.cache[electronPath] = {
  id: electronPath,
  filename: electronPath,
  loaded: true,
  exports: {
    ipcMain: {
      handle(channel, handler) { electronMock.handlers.set(channel, handler); },
    },
    dialog: electronMock.dialog,
  },
};

afterAll(() => {
  if (previousElectron) require.cache[electronPath] = previousElectron;
  else delete require.cache[electronPath];
});

const { registerIpc } = require("../../src/main/ipc");
const { IPC } = require("../../src/shared/constants");

const projectId = "prj_0123456789ab";

function setup(services = {}, config = null) {
  electronMock.handlers.clear();
  electronMock.dialog.showOpenDialog.mockReset();
  electronMock.dialog.showSaveDialog.mockReset();
  const mainFrame = { frameTreeNodeId: 1, url: "app://bundle/index.html" };
  const win = {
    id: 7,
    webContents: { mainFrame },
    isDestroyed: () => false,
    setBackgroundColor: vi.fn(),
    setTitleBarOverlay: vi.fn(),
  };
  const logger = {
    child() { return this; },
    debug() {}, info() {}, warn() {}, error() {},
  };
  const manager = {
    activeProject: { id: projectId, path: process.cwd() },
    activeSidecar: { port: 1234 },
    config: { ipc: { maxBodyBytes: 64, maxAttachmentBytes: 1024, maxExportBytes: 128 } },
    logger,
    metrics: { recordRequest: vi.fn() },
    request: vi.fn(async () => ({ ok: true, status: 200, data: [] })),
    ready: vi.fn(async () => ({ ok: true })),
    listAllSessions: vi.fn(async () => ({ ok: true, sessions: [] })),
    list: vi.fn(() => ({ projects: [], activeProjectId: projectId })),
    open: vi.fn(async () => ({ ok: true })),
    activate: vi.fn(async () => ({ ok: true })),
    update: vi.fn(() => ({ ok: true })),
    remove: vi.fn(async () => ({ ok: true })),
    markSession: vi.fn(),
  };
  registerIpc({ manager, services, getWindow: () => win, logger, metrics: manager.metrics, config });
  return {
    manager,
    win,
    logger,
    trusted: { senderFrame: mainFrame },
    invoke(channel, payload, event = { senderFrame: mainFrame }) {
      return electronMock.handlers.get(channel)(event, payload);
    },
  };
}

describe("reliability IPC boundary", () => {
  beforeEach(() => {
    setup();
  });

  it("registers only the documented bridge channels", () => {
    // BROWSER_OPEN 是主进程单向推送，不注册 handler
    const expected = Object.values(IPC)
      .filter((channel) => channel !== IPC.EVENT && channel !== IPC.BROWSER_OPEN)
      .sort();
    expect([...electronMock.handlers.keys()].sort()).toEqual(expected);
  });

  it("rejects forged frames and origin-prefix bypasses with a requestId", async () => {
    const { manager, invoke, win } = setup();
    const forged = await invoke(IPC.REQUEST, { method: "GET", path: "/session" }, {
      senderFrame: { frameTreeNodeId: 2, url: "app://bundle/index.html" },
    });
    const prefix = await invoke(IPC.REQUEST, { method: "GET", path: "/session" }, {
      senderFrame: { ...win.webContents.mainFrame, url: "app://bundle.evil/index.html" },
    });
    expect(forged.error.code).toBe("UNTRUSTED_SENDER");
    expect(forged.requestId).toBeTruthy();
    expect(prefix.error.code).toBe("UNTRUSTED_SENDER");
    expect(manager.request).not.toHaveBeenCalled();
  });

  it("rejects unregistered endpoints, invalid IDs, methods and oversized bodies", async () => {
    const { manager, invoke } = setup();
    const unknown = await invoke(IPC.REQUEST, { method: "GET", path: "/unknown" });
    const invalidId = await invoke(IPC.REQUEST, { method: "GET", path: "/session/bad.id" });
    const method = await invoke(IPC.REQUEST, { method: "PUT", path: "/session" });
    const large = await invoke(IPC.REQUEST, { method: "POST", path: "/session", body: { title: "x".repeat(100) } });
    expect(unknown.error.code).toBe("ENDPOINT_NOT_ALLOWED");
    expect(invalidId.error.code).toBe("INVALID_SCHEMA");
    expect(method.error.code).toBe("METHOD_NOT_ALLOWED");
    expect(large.error.code).toBe("BODY_TOO_LARGE");
    expect(manager.request).not.toHaveBeenCalled();
  });

  it("forwards validated engine requests with trace context", async () => {
    const { manager, invoke } = setup();
    const result = await invoke(IPC.REQUEST, {
      method: "PATCH",
      path: "/session/ses_123",
      body: { title: "renamed" },
    });
    expect(result.ok).toBe(true);
    expect(manager.request).toHaveBeenCalledWith("PATCH", "/session/ses_123", { title: "renamed" }, expect.objectContaining({
      requestId: expect.any(String),
      traceId: expect.any(String),
      windowId: 7,
      sessionId: "ses_123",
    }));
    expect(manager.metrics.recordRequest).toHaveBeenCalledWith(expect.objectContaining({ status: 200, ok: true }));
  });

  it("defaults UI message requests to the lian agent", async () => {
    const { manager, invoke } = setup({}, { ipc: { maxBodyBytes: 100_000, maxAttachmentBytes: 1024 } });
    const result = await invoke(IPC.REQUEST, {
      method: "POST",
      path: "/session/ses_123/message",
      body: { model: { providerID: "p", modelID: "m" }, parts: [{ type: "text", text: "hi" }] },
    });
    expect(result.ok).toBe(true);
    expect(manager.request).toHaveBeenCalledWith(
      "POST",
      "/session/ses_123/message",
      expect.objectContaining({ agent: "lian" }),
      expect.objectContaining({ sessionId: "ses_123" }),
    );
  });

  it("preserves an explicitly selected agent", async () => {
    const { manager, invoke } = setup({}, { ipc: { maxBodyBytes: 100_000, maxAttachmentBytes: 1024 } });
    await invoke(IPC.REQUEST, {
      method: "POST",
      path: "/session/ses_123/message",
      body: { model: { providerID: "p", modelID: "m" }, agent: "build", parts: [{ type: "text", text: "hi" }] },
    });
    expect(manager.request).toHaveBeenCalledWith(
      "POST",
      "/session/ses_123/message",
      expect.objectContaining({ agent: "build" }),
      expect.any(Object),
    );
  });

  it("validates project mutations and refuses marking a non-active project", async () => {
    const { manager, invoke } = setup();
    await expect(invoke(IPC.PROJECT_ACTIVATE, "other")).rejects.toMatchObject({ code: "INVALID_SCHEMA" });
    const wrongProject = await invoke(IPC.PROJECT_MARK_SESSION, { id: "prj_aaaaaaaaaaaa", sessionId: null });
    expect(wrongProject.error.code).toBe("PROJECT_NOT_ACTIVE");
    expect(manager.activate).not.toHaveBeenCalled();
    expect(manager.markSession).not.toHaveBeenCalled();
  });

  it("forwards task approval decisions and rejects missing task ids", async () => {
    const decideTask = vi.fn(async () => ({ id: "task-1", status: "running" }));
    const { invoke } = setup({ decideTask });
    const result = await invoke(IPC.TASK_DECIDE, {
      id: "task-1",
      action: "approve",
      body: { permissionId: "per-1", response: "once" },
    });
    expect(result).toEqual({ id: "task-1", status: "running" });
    expect(decideTask).toHaveBeenCalledWith("task-1", "approve", { permissionId: "per-1", response: "once" });
    await expect(invoke(IPC.TASK_DECIDE, { action: "approve", body: {} })).rejects.toMatchObject({ code: "INVALID_SCHEMA" });
    expect(decideTask).toHaveBeenCalledOnce();
  });

  it("limits export size and preserves cancellation shape", async () => {
    const { invoke } = setup();
    const tooLarge = await invoke(IPC.EXPORT, { filename: "session.json", content: "x".repeat(129) });
    expect(tooLarge.error.code).toBe("EXPORT_TOO_LARGE");
    electronMock.dialog.showSaveDialog.mockResolvedValue({ canceled: true, filePath: undefined });
    const canceled = await invoke(IPC.EXPORT, { filename: "session.json", content: "{\n}\n" });
    expect(canceled).toEqual({ ok: false, canceled: true });
  });

  it("returns structured error envelopes for chain channels instead of throwing", async () => {
    const { AppError } = require("../../src/main/lib/errors");
    const chainService = {
      listLibrary: vi.fn(() => {
        throw new AppError("CHAIN_PROJECT_MISMATCH", "链路不属于当前项目", { status: 403, details: { projectId: "other" } });
      }),
    };
    const { invoke } = setup({ chainService });
    const result = await invoke(IPC.CHAIN_LIST, {});
    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({
      code: "CHAIN_PROJECT_MISMATCH",
      status: 403,
      details: { projectId: "other" },
    });
    expect(chainService.listLibrary).toHaveBeenCalledOnce();
  });
});
