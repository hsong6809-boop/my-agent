/* global describe, it, expect, vi, afterEach, afterAll */
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const { EventEmitter } = require("events");

const electronMock = {
  userData: "",
  windows: [],
  shell: { openExternal: vi.fn() },
};

class BrowserWindow {
  constructor(options) {
    this.options = options;
    this.webContents = new EventEmitter();
    this.webContents.setWindowOpenHandler = (handler) => { this.openHandler = handler; };
    this.webContents.openDevTools = vi.fn();
    this.handlers = new Map();
    this.loadURL = vi.fn((url) => { this.url = url; });
    this.maximize = vi.fn();
    electronMock.windows.push(this);
  }
  on(name, handler) { this.handlers.set(name, handler); }
  isDestroyed() { return false; }
  isMaximized() { return false; }
  getBounds() { return { width: 1200, height: 800, x: 10, y: 20 }; }
  getNormalBounds() { return this.getBounds(); }
}

const electronPath = require.resolve("electron");
const previousElectron = require.cache[electronPath];
require.cache[electronPath] = {
  id: electronPath,
  filename: electronPath,
  loaded: true,
  exports: {
    app: { getPath: () => electronMock.userData },
    BrowserWindow,
    screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }] },
    shell: electronMock.shell,
    protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
    net: { fetch: vi.fn() },
  },
};

afterAll(() => {
  if (previousElectron) require.cache[electronPath] = previousElectron;
  else delete require.cache[electronPath];
});

const { createWindow, isOwnUrl } = require("../../src/main/window");
const { IPC } = require("../../src/shared/constants");

const tempDirs = [];
afterEach(() => {
  vi.restoreAllMocks();
  electronMock.windows.length = 0;
  electronMock.shell.openExternal.mockReset();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("reliability window sandbox and navigation", () => {
  it("uses exact origin matching and enables the renderer sandbox", () => {
    electronMock.userData = fs.mkdtempSync(path.join(os.tmpdir(), "reliability-window-"));
    tempDirs.push(electronMock.userData);
    const win = createWindow();
    expect(win.options.webPreferences).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    });
    expect(isOwnUrl("app://bundle/index.html")).toBe(true);
    expect(isOwnUrl("app://bundle.evil/index.html")).toBe(false);
    expect(isOwnUrl("http://127.0.0.1:5173/index.html", true)).toBe(true);
    expect(isOwnUrl("http://127.0.0.1:5173.evil/index.html", true)).toBe(false);
  });

  it("denies new windows and prevents non-application navigation", () => {
    electronMock.userData = fs.mkdtempSync(path.join(os.tmpdir(), "reliability-window-"));
    tempDirs.push(electronMock.userData);
    const win = createWindow();
    expect(win.openHandler({ url: "https://example.com" })).toEqual({ action: "deny" });
    expect(electronMock.shell.openExternal).toHaveBeenCalledWith("https://example.com");
    const navigate = win.webContents.listeners("will-navigate")[0];
    const ownEvent = { preventDefault: vi.fn() };
    navigate(ownEvent, "app://bundle/index.html");
    expect(ownEvent.preventDefault).not.toHaveBeenCalled();
    const externalEvent = { preventDefault: vi.fn() };
    navigate(externalEvent, "app://bundle.evil/index.html");
    expect(externalEvent.preventDefault).toHaveBeenCalled();
  });

  it("stores window bounds atomically with a backup", () => {
    electronMock.userData = fs.mkdtempSync(path.join(os.tmpdir(), "reliability-window-"));
    tempDirs.push(electronMock.userData);
    const win = createWindow();
    win.handlers.get("close")();
    win.handlers.get("close")();
    const file = path.join(electronMock.userData, "window-state.json");
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toMatchObject({ width: 1200, height: 800, maximized: false });
    expect(fs.existsSync(`${file}.bak.1`)).toBe(true);
  });
});

describe("reliability sandboxed preload bridge", () => {
  it("requires only Electron, preserves the API shape and deduplicates event IDs", () => {
    const source = fs.readFileSync(path.join(__dirname, "../../src/preload/index.js"), "utf8");
    const ipcRenderer = new EventEmitter();
    ipcRenderer.invoke = vi.fn(async () => ({}));
    let agent;
    const required = [];
    vm.runInNewContext(source, {
      require(name) {
        required.push(name);
        if (name !== "electron") throw new Error(`unexpected require: ${name}`);
        return {
          ipcRenderer,
          contextBridge: { exposeInMainWorld(_name, api) { agent = api; } },
        };
      },
    });
    expect(required).toEqual(["electron"]);
    expect(Object.keys(agent).sort()).toEqual([
      "meta", "ready", "listAllSessions", "setTheme", "exportFile", "listProjects", "openProject",
      "activateProject", "updateProject", "removeProject", "markProjectSession", "pickProjectDir",
      "request", "get", "post", "del",
      "listTasks", "createTask", "pauseTask", "resumeTask", "cancelTask", "deleteTask",
      "memoryStatus", "listMemories", "searchMemories", "createMemory", "updateMemory", "deleteMemory", "reindexMemories", "listMemorySources", "indexMemorySource",
      "listMcpServers", "saveMcpServer", "deleteMcpServer", "toggleMcpServer", "reconnectMcpServer",
      "listSkills", "saveSkill", "deleteSkill", "runSkill",
      "listSubagents", "listSubagentRuns", "delegateTask", "cancelSubagent",
      "getMetrics", "getSettings", "saveSettings", "configureRemoteAccess", "checkForUpdates", "exportData", "deleteData",
      "listChains", "getChainDraft", "createChain", "updateChainDraft", "validateChainDraft", "sendChainArchitectMessage", "confirmChainChange",
      "runChainTests", "reviewChainTest", "fixChainDraft", "confirmChainFix", "startChainRun", "getChainRun", "controlChainRun",
      "respondChainRun", "submitChainRunFeedback", "createChainDraftFromVersion", "setDefaultChainVersion", "archiveChain", "deleteChain",
      "importChain", "exportChain",
      "onEvent",
    ].sort());
    agent.resumeTask("task-1", true);
    expect(ipcRenderer.invoke).toHaveBeenCalledWith("runtime:task-control", { id: "task-1", action: "resume", confirmRecovery: true });
    const callback = vi.fn();
    const unsubscribe = agent.onEvent(callback);
    const payload = { type: "engine.event", properties: { projectId: "prj_test", eventId: "evt-1", event: {} } };
    ipcRenderer.emit(IPC.EVENT, {}, payload);
    ipcRenderer.emit(IPC.EVENT, {}, payload);
    ipcRenderer.emit(IPC.EVENT, {}, { ...payload, properties: { ...payload.properties, eventId: "evt-2" } });
    expect(callback).toHaveBeenCalledTimes(2);
    unsubscribe();
    ipcRenderer.emit(IPC.EVENT, {}, payload);
    expect(callback).toHaveBeenCalledTimes(2);
  });
});
