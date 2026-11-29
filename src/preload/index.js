const { contextBridge, ipcRenderer } = require("electron");

// Sandboxed preload 只能加载 Electron API，频道常量因此内联而不是 require 共享模块。
const IPC = Object.freeze({
  REQUEST: "api:request",
  META: "app:meta",
  READY: "app:engine-ready",
  SET_THEME: "app:set-theme",
  EXPORT: "app:export-file",
  PROJECT_LIST: "projects:list",
  PROJECT_OPEN: "projects:open",
  PROJECT_ACTIVATE: "projects:activate",
  PROJECT_UPDATE: "projects:update",
  PROJECT_REMOVE: "projects:remove",
  PROJECT_MARK_SESSION: "projects:mark-session",
  PROJECT_PICK: "projects:pick",
  SESSIONS_ALL: "sessions:all",
  EVENT: "engine:event",
  TASKS_LIST: "runtime:tasks-list",
  TASK_CREATE: "runtime:task-create",
  TASK_CONTROL: "runtime:task-control",
  TASK_DELETE: "runtime:task-delete",
  MEMORY_STATUS: "memory:status",
  MEMORY_LIST: "memory:list",
  MEMORY_SEARCH: "memory:search",
  MEMORY_CREATE: "memory:create",
  MEMORY_UPDATE: "memory:update",
  MEMORY_DELETE: "memory:delete",
  MEMORY_REINDEX: "memory:reindex",
  MEMORY_SOURCES_LIST: "memory:sources-list",
  MEMORY_SOURCE_INDEX: "memory:source-index",
  MCP_LIST: "tools:mcp-list",
  MCP_SAVE: "tools:mcp-save",
  MCP_DELETE: "tools:mcp-delete",
  MCP_TOGGLE: "tools:mcp-toggle",
  MCP_RECONNECT: "tools:mcp-reconnect",
  SKILLS_LIST: "tools:skills-list",
  SKILLS_SAVE: "tools:skills-save",
  SKILLS_DELETE: "tools:skills-delete",
  SKILLS_RUN: "tools:skills-run",
  AGENTS_LIST: "agents:list",
  SUBAGENT_RUNS_LIST: "agents:runs-list",
  SUBAGENT_DELEGATE: "agents:delegate",
  SUBAGENT_CANCEL: "agents:cancel",
  METRICS_GET: "observability:metrics",
  SETTINGS_GET: "settings:get",
  SETTINGS_SAVE: "settings:save",
  REMOTE_CONFIG: "settings:remote",
  UPDATE_CHECK: "settings:update-check",
  DATA_EXPORT: "settings:data-export",
  DATA_DELETE: "settings:data-delete",
  CHAIN_LIST: "chains:list",
  CHAIN_DRAFT_GET: "chains:draft-get",
  CHAIN_CREATE: "chains:create",
  CHAIN_DRAFT_UPDATE: "chains:draft-update",
  CHAIN_VALIDATE: "chains:validate",
  CHAIN_ARCHITECT_MESSAGE: "chains:architect-message",
  CHAIN_CHANGE_CONFIRM: "chains:change-confirm",
  CHAIN_TEST: "chains:test",
  CHAIN_TEST_REVIEW: "chains:test-review",
  CHAIN_FIX: "chains:fix",
  CHAIN_CONFIRM_FIX: "chains:confirm-fix",
  CHAIN_RUN_START: "chains:run-start",
  CHAIN_RUN_GET: "chains:run-get",
  CHAIN_RUN_CONTROL: "chains:run-control",
  CHAIN_RUN_RESPOND: "chains:run-respond",
  CHAIN_RUN_FEEDBACK: "chains:run-feedback",
  CHAIN_DRAFT_FROM_VERSION: "chains:draft-from-version",
  CHAIN_DEFAULT_VERSION: "chains:default-version",
  CHAIN_ARCHIVE: "chains:archive",
  CHAIN_DELETE: "chains:delete",
  CHAIN_IMPORT: "chains:import",
  CHAIN_EXPORT: "chains:export",
});

contextBridge.exposeInMainWorld("agent", Object.freeze({
  meta: () => ipcRenderer.invoke(IPC.META),
  ready: () => ipcRenderer.invoke(IPC.READY),
  listAllSessions: () => ipcRenderer.invoke(IPC.SESSIONS_ALL),
  setTheme: (dark) => ipcRenderer.invoke(IPC.SET_THEME, dark),
  exportFile: (filename, content) => ipcRenderer.invoke(IPC.EXPORT, { filename, content }),
  listProjects: () => ipcRenderer.invoke(IPC.PROJECT_LIST),
  openProject: (dir) => ipcRenderer.invoke(IPC.PROJECT_OPEN, dir),
  activateProject: (id) => ipcRenderer.invoke(IPC.PROJECT_ACTIVATE, id),
  updateProject: (id, patch) => ipcRenderer.invoke(IPC.PROJECT_UPDATE, { id, patch }),
  removeProject: (id) => ipcRenderer.invoke(IPC.PROJECT_REMOVE, id),
  markProjectSession: (id, sessionId) => ipcRenderer.invoke(IPC.PROJECT_MARK_SESSION, { id, sessionId }),
  pickProjectDir: () => ipcRenderer.invoke(IPC.PROJECT_PICK),
  request: (method, path, body) => ipcRenderer.invoke(IPC.REQUEST, { method, path, body }),
  get: (path) => ipcRenderer.invoke(IPC.REQUEST, { method: "GET", path }),
  post: (path, body) => ipcRenderer.invoke(IPC.REQUEST, { method: "POST", path, body }),
  del: (path) => ipcRenderer.invoke(IPC.REQUEST, { method: "DELETE", path }),

  listTasks: () => ipcRenderer.invoke(IPC.TASKS_LIST),
  createTask: (input) => ipcRenderer.invoke(IPC.TASK_CREATE, input),
  pauseTask: (id) => ipcRenderer.invoke(IPC.TASK_CONTROL, { id, action: "pause" }),
  resumeTask: (id, confirmRecovery = false) => ipcRenderer.invoke(IPC.TASK_CONTROL, { id, action: "resume", confirmRecovery }),
  cancelTask: (id) => ipcRenderer.invoke(IPC.TASK_CONTROL, { id, action: "cancel" }),
  deleteTask: (id) => ipcRenderer.invoke(IPC.TASK_DELETE, id),

  memoryStatus: () => ipcRenderer.invoke(IPC.MEMORY_STATUS),
  listMemories: () => ipcRenderer.invoke(IPC.MEMORY_LIST),
  searchMemories: (query, options) => ipcRenderer.invoke(IPC.MEMORY_SEARCH, { query, options }),
  createMemory: (input) => ipcRenderer.invoke(IPC.MEMORY_CREATE, input),
  updateMemory: (id, patch) => ipcRenderer.invoke(IPC.MEMORY_UPDATE, { id, patch }),
  deleteMemory: (id) => ipcRenderer.invoke(IPC.MEMORY_DELETE, id),
  reindexMemories: () => ipcRenderer.invoke(IPC.MEMORY_REINDEX),
  listMemorySources: () => ipcRenderer.invoke(IPC.MEMORY_SOURCES_LIST),
  indexMemorySource: (input) => ipcRenderer.invoke(IPC.MEMORY_SOURCE_INDEX, input),

  listMcpServers: () => ipcRenderer.invoke(IPC.MCP_LIST),
  saveMcpServer: (config) => ipcRenderer.invoke(IPC.MCP_SAVE, config),
  deleteMcpServer: (name) => ipcRenderer.invoke(IPC.MCP_DELETE, name),
  toggleMcpServer: (name, disabled) => ipcRenderer.invoke(IPC.MCP_TOGGLE, { name, disabled }),
  reconnectMcpServer: (name) => ipcRenderer.invoke(IPC.MCP_RECONNECT, name),

  listSkills: () => ipcRenderer.invoke(IPC.SKILLS_LIST),
  saveSkill: (skill) => ipcRenderer.invoke(IPC.SKILLS_SAVE, skill),
  deleteSkill: (name) => ipcRenderer.invoke(IPC.SKILLS_DELETE, name),
  runSkill: (name, args) => ipcRenderer.invoke(IPC.SKILLS_RUN, { name, args }),

  listSubagents: () => ipcRenderer.invoke(IPC.AGENTS_LIST),
  listSubagentRuns: () => ipcRenderer.invoke(IPC.SUBAGENT_RUNS_LIST),
  delegateTask: (input) => ipcRenderer.invoke(IPC.SUBAGENT_DELEGATE, input),
  cancelSubagent: (id) => ipcRenderer.invoke(IPC.SUBAGENT_CANCEL, id),

  getMetrics: () => ipcRenderer.invoke(IPC.METRICS_GET),
  getSettings: () => ipcRenderer.invoke(IPC.SETTINGS_GET),
  saveSettings: (patch) => ipcRenderer.invoke(IPC.SETTINGS_SAVE, patch),
  configureRemoteAccess: (settings) => ipcRenderer.invoke(IPC.REMOTE_CONFIG, settings),
  checkForUpdates: () => ipcRenderer.invoke(IPC.UPDATE_CHECK),
  exportData: () => ipcRenderer.invoke(IPC.DATA_EXPORT),
  deleteData: (scope, id) => ipcRenderer.invoke(IPC.DATA_DELETE, { scope, id }),

  listChains: () => ipcRenderer.invoke(IPC.CHAIN_LIST),
  getChainDraft: (id) => ipcRenderer.invoke(IPC.CHAIN_DRAFT_GET, id),
  createChain: (input) => ipcRenderer.invoke(IPC.CHAIN_CREATE, input),
  updateChainDraft: (id, patch) => ipcRenderer.invoke(IPC.CHAIN_DRAFT_UPDATE, { id, patch }),
  validateChainDraft: (id) => ipcRenderer.invoke(IPC.CHAIN_VALIDATE, id),
  sendChainArchitectMessage: (id, message) => ipcRenderer.invoke(IPC.CHAIN_ARCHITECT_MESSAGE, { id, message }),
  confirmChainChange: (id, approved) => ipcRenderer.invoke(IPC.CHAIN_CHANGE_CONFIRM, { id, approved }),
  runChainTests: (id, input) => ipcRenderer.invoke(IPC.CHAIN_TEST, { id, input }),
  reviewChainTest: (id, testCaseId, approved) => ipcRenderer.invoke(IPC.CHAIN_TEST_REVIEW, { id, testCaseId, approved }),
  fixChainDraft: (id, input) => ipcRenderer.invoke(IPC.CHAIN_FIX, { id, input }),
  confirmChainFix: (id) => ipcRenderer.invoke(IPC.CHAIN_CONFIRM_FIX, { id, confirmed: true }),
  startChainRun: (versionId, input) => ipcRenderer.invoke(IPC.CHAIN_RUN_START, { versionId, input }),
  getChainRun: (id) => ipcRenderer.invoke(IPC.CHAIN_RUN_GET, id),
  controlChainRun: (id, action) => ipcRenderer.invoke(IPC.CHAIN_RUN_CONTROL, {
    id,
    action,
    ...(action === "resume" ? { confirmedBy: "local-user" } : {}),
  }),
  respondChainRun: (id, nodeId, response) => ipcRenderer.invoke(IPC.CHAIN_RUN_RESPOND, { id, nodeId, response }),
  submitChainRunFeedback: (id, feedback) => ipcRenderer.invoke(IPC.CHAIN_RUN_FEEDBACK, { id, feedback }),
  createChainDraftFromVersion: (versionId) => ipcRenderer.invoke(IPC.CHAIN_DRAFT_FROM_VERSION, versionId),
  setDefaultChainVersion: (chainId, versionId) => ipcRenderer.invoke(IPC.CHAIN_DEFAULT_VERSION, { chainId, versionId }),
  archiveChain: (chainId) => ipcRenderer.invoke(IPC.CHAIN_ARCHIVE, chainId),
  deleteChain: (chainId) => ipcRenderer.invoke(IPC.CHAIN_DELETE, chainId),
  importChain: (json) => ipcRenderer.invoke(IPC.CHAIN_IMPORT, json),
  exportChain: (chainId) => ipcRenderer.invoke(IPC.CHAIN_EXPORT, chainId),

  onEvent: (callback) => {
    const seen = new Set();
    const handler = (_event, payload) => {
      if (payload?.type === "engine.event") {
        const eventId = payload.properties?.eventId;
        if (eventId) {
          const key = `${payload.properties?.projectId ?? ""}:${eventId}`;
          if (seen.has(key)) return;
          seen.add(key);
          if (seen.size > 2000) seen.delete(seen.values().next().value);
        }
      }
      callback(payload);
    };
    ipcRenderer.on(IPC.EVENT, handler);
    return () => {
      ipcRenderer.removeListener(IPC.EVENT, handler);
      seen.clear();
    };
  },
}));
