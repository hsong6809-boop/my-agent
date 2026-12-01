const { contextBridge, ipcRenderer } = require("electron");

// Sandboxed preload 只能加载 Electron API，频道常量因此内联而不是 require 共享模块。
const IPC = Object.freeze({
  REQUEST: "api:request",
  META: "app:meta",
  READY: "app:engine-ready",
  STARTUP_STATUS: "app:startup-status",
  STARTUP_RETRY: "app:startup-retry",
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
  FILES_RECENT: "files:recent",
  FILES_OPEN: "files:open",
  FILES_OPEN_EXTERNAL: "files:open-external",
  OPEN_EXTERNAL: "app:open-external",
  BROWSER_OPEN: "browser:open-request",
  BROWSER_ATTACH: "browser:attach",
  TOOL_APPROVAL_REPLY: "tools:approval-reply",
  EVENT: "engine:event",
  TASKS_LIST: "runtime:tasks-list",
  TASK_CREATE: "runtime:task-create",
  TASK_CONTROL: "runtime:task-control",
  TASK_DECIDE: "runtime:task-decide",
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
  SKILLS_MARKET_SOURCES: "tools:skills-market-sources",
  SKILLS_MARKET_CATALOG: "tools:skills-market-catalog",
  SKILLS_MARKET_CONTENT: "tools:skills-market-content",
  SKILLS_MARKET_INSTALL: "tools:skills-market-install",
  SKILLS_MARKET_UPDATE: "tools:skills-market-update",
  SKILLS_MARKET_OPERATION: "tools:skills-market-operation",
  SKILLS_ROLLBACK: "tools:skills-rollback",
  SKILLS_UNINSTALL: "tools:skills-uninstall",
  AGENTS_LIST: "agents:list",
  SUBAGENT_RUNS_LIST: "agents:runs-list",
  SUBAGENT_DELEGATE: "agents:delegate",
  SUBAGENT_CANCEL: "agents:cancel",
  WORKFLOWS_LIST: "workflows:list",
  WORKFLOWS_CREATE: "workflows:create",
  WORKFLOWS_UPDATE: "workflows:update",
  WORKFLOWS_ARCHIVE: "workflows:archive",
  WORKFLOWS_START: "workflows:start",
  WORKFLOWS_GET_RUN: "workflows:get-run",
  WORKFLOWS_CANCEL: "workflows:cancel",
  WORKFLOWS_RETRY: "workflows:retry",
  WORKFLOWS_CONFIRM: "workflows:confirm",
  WORKFLOWS_EVENTS: "workflows:events",
  METRICS_GET: "observability:metrics",
  SETTINGS_GET: "settings:get",
  SETTINGS_SAVE: "settings:save",
  REMOTE_CONFIG: "settings:remote",
  MOBILE_PAIR_START: "mobile:pair-start",
  MOBILE_DEVICES: "mobile:devices",
  MOBILE_REVOKE: "mobile:revoke",
  UPDATE_CHECK: "settings:update-check",
  DATA_EXPORT: "settings:data-export",
  DATA_DELETE: "settings:data-delete",
});

contextBridge.exposeInMainWorld("agent", Object.freeze({
  meta: () => ipcRenderer.invoke(IPC.META),
  ready: () => ipcRenderer.invoke(IPC.READY),
  startupStatus: () => ipcRenderer.invoke(IPC.STARTUP_STATUS),
  retryStartup: () => ipcRenderer.invoke(IPC.STARTUP_RETRY),
  listAllSessions: () => ipcRenderer.invoke(IPC.SESSIONS_ALL),
  listRecentFiles: (limit) => ipcRenderer.invoke(IPC.FILES_RECENT, { limit }),
  openFile: (filePath) => ipcRenderer.invoke(IPC.FILES_OPEN, { path: filePath }),
  openFileExternal: (filePath) => ipcRenderer.invoke(IPC.FILES_OPEN_EXTERNAL, { path: filePath }),
  openExternal: (url) => ipcRenderer.invoke(IPC.OPEN_EXTERNAL, url),
  onBrowserOpen: (callback) => {
    const handler = (_event, url) => callback(url);
    ipcRenderer.on(IPC.BROWSER_OPEN, handler);
    return () => ipcRenderer.removeListener(IPC.BROWSER_OPEN, handler);
  },
  attachBrowser: (webContentsId) => ipcRenderer.invoke(IPC.BROWSER_ATTACH, webContentsId),
  replyToolApproval: (id, approved) => ipcRenderer.invoke(IPC.TOOL_APPROVAL_REPLY, { id, approved }),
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
  decideTask: (id, action, body = {}) => ipcRenderer.invoke(IPC.TASK_DECIDE, { id, action, body }),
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

  listSkillMarketSources: () => ipcRenderer.invoke(IPC.SKILLS_MARKET_SOURCES),
  listSkillMarketCatalog: (sourceId) => ipcRenderer.invoke(IPC.SKILLS_MARKET_CATALOG, { sourceId }),
  getSkillMarketContent: (input) => ipcRenderer.invoke(IPC.SKILLS_MARKET_CONTENT, input),
  installMarketSkill: (input) => ipcRenderer.invoke(IPC.SKILLS_MARKET_INSTALL, input),
  updateMarketSkill: (input) => ipcRenderer.invoke(IPC.SKILLS_MARKET_UPDATE, input),
  getSkillMarketOperation: (operationId) => ipcRenderer.invoke(IPC.SKILLS_MARKET_OPERATION, { operationId }),
  rollbackSkill: (input) => ipcRenderer.invoke(IPC.SKILLS_ROLLBACK, input),
  uninstallSkill: (input) => ipcRenderer.invoke(IPC.SKILLS_UNINSTALL, input),

  listSubagents: () => ipcRenderer.invoke(IPC.AGENTS_LIST),
  listSubagentRuns: () => ipcRenderer.invoke(IPC.SUBAGENT_RUNS_LIST),
  delegateTask: (input) => ipcRenderer.invoke(IPC.SUBAGENT_DELEGATE, input),
  cancelSubagent: (id) => ipcRenderer.invoke(IPC.SUBAGENT_CANCEL, id),

  listWorkflows: () => ipcRenderer.invoke(IPC.WORKFLOWS_LIST),
  createWorkflow: (input) => ipcRenderer.invoke(IPC.WORKFLOWS_CREATE, input),
  updateWorkflow: (id, patch, options = {}) => ipcRenderer.invoke(IPC.WORKFLOWS_UPDATE, { id, patch, ...options }),
  archiveWorkflow: (id, options = {}) => ipcRenderer.invoke(IPC.WORKFLOWS_ARCHIVE, { id, ...options }),
  startWorkflow: (definitionId, input) => ipcRenderer.invoke(IPC.WORKFLOWS_START, { definitionId, input }),
  getWorkflowRun: (runId, afterSeq) => ipcRenderer.invoke(IPC.WORKFLOWS_GET_RUN, { runId, afterSeq }),
  cancelWorkflow: (runId) => ipcRenderer.invoke(IPC.WORKFLOWS_CANCEL, { runId }),
  retryWorkflow: (runId) => ipcRenderer.invoke(IPC.WORKFLOWS_RETRY, { runId }),
  confirmWorkflow: (runId) => ipcRenderer.invoke(IPC.WORKFLOWS_CONFIRM, { runId }),
  listWorkflowEvents: (runId, afterSeq) => ipcRenderer.invoke(IPC.WORKFLOWS_EVENTS, { runId, afterSeq }),

  getMetrics: () => ipcRenderer.invoke(IPC.METRICS_GET),
  getSettings: () => ipcRenderer.invoke(IPC.SETTINGS_GET),
  saveSettings: (patch) => ipcRenderer.invoke(IPC.SETTINGS_SAVE, patch),
  configureRemoteAccess: (settings) => ipcRenderer.invoke(IPC.REMOTE_CONFIG, settings),
  startMobilePairing: (options) => ipcRenderer.invoke(IPC.MOBILE_PAIR_START, options),
  listMobileDevices: () => ipcRenderer.invoke(IPC.MOBILE_DEVICES),
  revokeMobileDevice: (id) => ipcRenderer.invoke(IPC.MOBILE_REVOKE, { id }),
  checkForUpdates: () => ipcRenderer.invoke(IPC.UPDATE_CHECK),
  exportData: () => ipcRenderer.invoke(IPC.DATA_EXPORT),
  deleteData: (scope, id) => ipcRenderer.invoke(IPC.DATA_DELETE, { scope, id }),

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
