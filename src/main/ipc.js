const crypto = require("crypto");
const { ipcMain, dialog, shell } = require("electron");
const fs = require("fs");
const { IPC } = require("../shared/constants");
const {
  DEFAULT_LIMITS,
  validateEngineRequest,
  validateProjectId,
  validateProjectOpen,
  validateProjectPatch,
  validateMarkSession,
  validateExport,
  isTrustedSender,
  hasControlCharacters,
} = require("./validation");
const { AppError, normalizeError } = require("./lib/errors");
const files = require("./files");
const { PREVIEW_BASE } = require("./app-protocol");
const { LIAN_AGENT_NAME } = require("./prompts/registry");

const silentLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

function rejection(err, requestId) {
  const error = normalizeError(err);
  const status = error.status === 500 ? 500 : error.status;
  return {
    ok: false,
    status,
    data: error.message,
    error: {
      code: error.code,
      message: error.message,
      status,
      details: error.details,
      requestId: error.requestId ?? requestId,
    },
    requestId: error.requestId ?? requestId,
  };
}

function registerIpc({ manager, services = null, getWindow, dev = false, logger = null, metrics = null, config = null }) {
  const logRoot = logger ?? manager.logger ?? silentLogger;
  const metricsService = metrics ?? manager.metrics;
  const limits = { ...DEFAULT_LIMITS, ...(config?.ipc ?? manager.config?.ipc ?? {}) };

  const secureHandle = (channel, handler, { measure = false, rejectErrors = false } = {}) => {
    ipcMain.handle(channel, async (event, payload) => {
      const requestId = crypto.randomUUID();
      const win = getWindow();
      const startedAt = Date.now();
      const projectId = manager.activeProject?.id ?? null;
      const sessionId = payload?.sessionId ?? (typeof payload?.path === "string" ? payload.path.match(/^\/session\/([^/]+)/)?.[1] : undefined);
      const log = logRoot.child({
        requestId,
        traceId: requestId,
        projectId,
        sessionId,
        windowId: win?.id,
      });
      if (!isTrustedSender(event, win, dev)) {
        log.warn("IPC sender rejected", {
          event: "ipc.sender_rejected",
          channel,
          status: 403,
        });
        const result = rejection(new AppError("UNTRUSTED_SENDER", "IPC sender 不属于当前主窗口或 origin 非法", { status: 403 }), requestId);
        if (measure) metricsService?.recordRequest({ requestId, projectId, sessionId, windowId: win?.id, event: channel, durationMs: Date.now() - startedAt, status: 403, ok: false });
        return result;
      }
      try {
        const result = await handler(event, payload, { requestId, log, win });
        const status = result?.status ?? (result?.ok === false ? 400 : 200);
        if (measure) metricsService?.recordRequest({
          requestId,
          projectId,
          sessionId,
          windowId: win.id,
          event: channel,
          durationMs: Date.now() - startedAt,
          status,
          ok: result?.ok !== false,
        });
        log.info("IPC completed", {
          event: "ipc.completed",
          channel,
          durationMs: Date.now() - startedAt,
          status,
        });
        return result;
      } catch (err) {
        const result = rejection(err, requestId);
        log.error("IPC failed", {
          event: "ipc.failed",
          channel,
          durationMs: Date.now() - startedAt,
          status: result.status,
          error: String(err?.message ?? err),
        });
        if (measure) metricsService?.recordRequest({
          requestId,
          projectId,
          sessionId,
          windowId: win.id,
          event: channel,
          durationMs: Date.now() - startedAt,
          status: result.status,
          ok: false,
        });
        if (rejectErrors) {
          const error = normalizeError(err);
          error.requestId = result.requestId;
          throw error;
        }
        return result;
      }
    });
  };

  secureHandle(IPC.REQUEST, async (_event, payload, { requestId, win }) => {
    const request = validateEngineRequest(payload, limits);
    let body = request.body;
    // 统一身份：优先使用会话绑定的专家/团队，其次落到 lian，避免退回引擎默认人格。
    if (request.route.name === "message-create") {
      if (!body?.agent) {
        const bound = services?.getSessionAgent?.(request.params.sessionId);
        body = { ...body, agent: bound || LIAN_AGENT_NAME };
      }
      if (services?.enrichMessage) {
        try {
          body = await services.enrichMessage(body, {
            projectId: manager.activeProject?.id,
            sessionId: request.params.sessionId,
          });
        } catch {}
      }
    }
    return manager.request(request.method, request.path, body, {
      requestId,
      traceId: requestId,
      windowId: win.id,
      sessionId: request.params.sessionId,
    });
  }, { measure: true });

  secureHandle(IPC.META, () => {
    const project = manager.activeProject;
    return {
      dev,
      projectId: project?.id ?? null,
      projectDir: project?.path ?? "",
      enginePort: manager.activeSidecar?.port ?? null,
    };
  });

  secureHandle(IPC.READY, () => services?.ready() ?? manager.ready());
  secureHandle(IPC.STARTUP_STATUS, () => services?.startupStatus() ?? null);
  secureHandle(IPC.FILES_RECENT, (_event, payload) => {
    const limit = Number.isSafeInteger(payload?.limit) ? Math.min(Math.max(payload.limit, 1), 50) : 12;
    return files.listRecentFiles(manager.activeProject?.path, { limit });
  });
  secureHandle(IPC.FILES_OPEN, (_event, payload) => {
    if (!payload || typeof payload.path !== "string") {
      throw new AppError("INVALID_SCHEMA", "path 必须是字符串");
    }
    return files.openFile(manager.activeProject?.path, payload.path, { previewBase: PREVIEW_BASE })
      .then((file) => ({ ok: true, file }));
  });
  secureHandle(IPC.FILES_OPEN_EXTERNAL, async (_event, payload) => {
    if (!payload || typeof payload.path !== "string") {
      throw new AppError("INVALID_SCHEMA", "path 必须是字符串");
    }
    const full = files.resolveInsidePath(manager.activeProject?.path, payload.path);
    const error = await shell.openPath(full);
    if (error) throw new AppError("FILE_OPEN_FAILED", error, { status: 500 });
    return { ok: true };
  });
  secureHandle(IPC.SESSIONS_ALL, (_event, _payload, { requestId, win }) => manager.listAllSessions({
    requestId,
    traceId: requestId,
    windowId: win.id,
  }), { measure: true });
  secureHandle(IPC.OPEN_EXTERNAL, async (_event, url) => {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
      throw new AppError("INVALID_SCHEMA", "只允许打开 http/https 链接");
    }
    await shell.openExternal(url);
    return { ok: true };
  });

  secureHandle(IPC.PROJECT_LIST, () => manager.list());

  secureHandle(IPC.PROJECT_OPEN, async (_event, dir) => manager.open(validateProjectOpen(dir)), { rejectErrors: true });
  secureHandle(IPC.PROJECT_ACTIVATE, async (_event, id) => manager.activate(validateProjectId(id)), { rejectErrors: true });

  secureHandle(IPC.PROJECT_UPDATE, (_event, payload) => {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      throw new AppError("INVALID_SCHEMA", "项目更新请求必须是对象");
    }
    const keys = Object.keys(payload);
    if (keys.some((key) => !["id", "patch"].includes(key))) {
      throw new AppError("INVALID_SCHEMA", "项目更新请求包含未知字段");
    }
    return manager.update(validateProjectId(payload.id), validateProjectPatch(payload.patch));
  });

  secureHandle(IPC.PROJECT_REMOVE, async (_event, id) => {
    await manager.remove(validateProjectId(id));
    return { ok: true };
  });

  secureHandle(IPC.PROJECT_MARK_SESSION, (_event, payload) => {
    const input = validateMarkSession(payload);
    if (input.id !== manager.activeProject?.id) {
      throw new AppError("PROJECT_NOT_ACTIVE", "只能标记活跃项目的会话", { status: 403 });
    }
    manager.markSession(input.id, input.sessionId);
    return { ok: true };
  });

  secureHandle(IPC.PROJECT_PICK, async (_event, _payload, { win }) => {
    if (!win || win.isDestroyed()) return { ok: false, error: "窗口不可用" };
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: "选择项目目录",
      properties: ["openDirectory", "createDirectory"],
    });
    if (canceled || !filePaths[0]) return { ok: false, canceled: true };
    return { ok: true, dir: filePaths[0] };
  });

  secureHandle(IPC.SET_THEME, (_event, dark, { win }) => {
    if (typeof dark !== "boolean") throw new AppError("INVALID_SCHEMA", "dark 必须是布尔值");
    if (!win || win.isDestroyed()) return { ok: false };
    win.setBackgroundColor(dark ? "#0a0a0a" : "#ffffff");
    win.setTitleBarOverlay({
      color: dark ? "#0a0a0a" : "#ffffff",
      symbolColor: dark ? "#a1a1a1" : "#525252",
      height: 44,
    });
    return { ok: true };
  });

  secureHandle(IPC.EXPORT, async (_event, payload, { win }) => {
    const { filename, content } = validateExport(payload, limits);
    if (!win || win.isDestroyed()) return { ok: false, error: "窗口不可用" };
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: filename,
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    await fs.promises.writeFile(filePath, content, "utf8");
    return { ok: true, filePath };
  });

  if (!services) return;
  const serviceHandle = (channel, handler) => secureHandle(channel, handler, { rejectErrors: true });
  // 链路通道返回结构化错误信封 {ok:false,error:{code,status,details,requestId}}，
  // 避免 Electron 只透传 message 导致 code/details 丢失。
  const envelopeHandle = (channel, handler) => secureHandle(channel, handler);
  serviceHandle(IPC.STARTUP_RETRY, () => services.startupRetry());
  const requireObject = (value, label = "请求体") => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new AppError("INVALID_SCHEMA", `${label} 必须是对象`);
    return value;
  };
  const requireString = (value, label) => {
    if (typeof value !== "string" || !value.trim()) throw new AppError("INVALID_SCHEMA", `${label} 不能为空`);
    return value;
  };

  serviceHandle(IPC.BROWSER_ATTACH, (_event, webContentsId) => services.attachBrowser(Number(webContentsId)));
  serviceHandle(IPC.TOOL_APPROVAL_REPLY, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.id, "id");
    if (typeof value.approved !== "boolean") throw new AppError("INVALID_SCHEMA", "approved 必须是布尔值");
    return services.replyToolApproval(value.id, value.approved);
  });

  serviceHandle(IPC.TASKS_LIST, () => services.listTasks());
  serviceHandle(IPC.TASK_CREATE, (_event, input) => {
    const value = requireObject(input);
    requireString(value.projectId, "projectId");
    requireString(value.goal, "goal");
    return services.createTask(value);
  });
  serviceHandle(IPC.TASK_CONTROL, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.id, "id");
    if (!["pause", "resume", "cancel", "start"].includes(value.action)) throw new AppError("INVALID_SCHEMA", "action 不合法");
    return services.controlTask(value.id, value.action, { confirmRecovery: value.confirmRecovery === true });
  });
  serviceHandle(IPC.TASK_DECIDE, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.id, "id");
    requireString(value.action, "action");
    return services.decideTask(value.id, value.action, requireObject(value.body ?? {}, "body"));
  });
  serviceHandle(IPC.TASK_DELETE, (_event, id) => services.deleteTask(requireString(id, "id")));

  serviceHandle(IPC.MEMORY_STATUS, () => services.memoryStatus());
  serviceHandle(IPC.MEMORY_LIST, () => services.listMemories());
  serviceHandle(IPC.MEMORY_SEARCH, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.query, "query");
    return services.searchMemories(value.query, value.options ?? {});
  });
  serviceHandle(IPC.MEMORY_CREATE, (_event, input) => {
    const value = requireObject(input);
    requireString(value.content, "content");
    return services.createMemory(value);
  });
  serviceHandle(IPC.MEMORY_UPDATE, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.id, "id");
    return services.updateMemory(value.id, requireObject(value.patch, "patch"));
  });
  serviceHandle(IPC.MEMORY_DELETE, (_event, id) => services.deleteMemory(requireString(id, "id")));
  serviceHandle(IPC.MEMORY_REINDEX, () => services.reindexMemories());
  serviceHandle(IPC.MEMORY_SOURCES_LIST, () => services.listMemorySources());
  serviceHandle(IPC.MEMORY_SOURCE_INDEX, (_event, input) => {
    const value = requireObject(input);
    if (!["directory", "url"].includes(value.type)) throw new AppError("INVALID_SCHEMA", "type 必须是 directory 或 url");
    if (value.type === "url") requireString(value.url, "url");
    return services.indexMemorySource(value);
  });

  serviceHandle(IPC.PROFILE_GET, () => services.getProfile());
  serviceHandle(IPC.PROFILE_SAVE, (_event, patch) => services.saveProfile(requireObject(patch, "profile")));
  serviceHandle(IPC.PROJECT_AGENTS_PREVIEW, (_event, payload) => {
    const value = payload === undefined ? {} : requireObject(payload);
    if (value.projectId !== undefined) requireString(value.projectId, "projectId");
    return services.previewProjectAgents(value.projectId);
  });
  serviceHandle(IPC.PROJECT_AGENTS_SAVE, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.content, "content");
    if (value.projectId !== undefined) requireString(value.projectId, "projectId");
    return services.saveProjectAgents(value.projectId, value.content, value.mode);
  });
  // 提示词热更新：读取当前版本与冲突状态 / 重新加载并重启活动 sidecar
  // 命令面板已提供「重新加载提示词」入口，内部调用 loadPrompts/prompts:reload
  serviceHandle(IPC.PROMPTS_INFO, () => services.promptInfo());
  serviceHandle(IPC.PROMPTS_RELOAD, () => services.reloadPrompts());

  serviceHandle(IPC.MCP_LIST, () => services.listMcpServers());
  serviceHandle(IPC.MCP_SAVE, (_event, input) => services.saveMcpServer(requireObject(input)));
  serviceHandle(IPC.MCP_DELETE, (_event, name) => services.deleteMcpServer(requireString(name, "name")));
  serviceHandle(IPC.MCP_TOGGLE, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.name, "name");
    if (typeof value.disabled !== "boolean") throw new AppError("INVALID_SCHEMA", "disabled 必须是布尔值");
    return services.toggleMcpServer(value.name, value.disabled);
  });
  serviceHandle(IPC.MCP_RECONNECT, (_event, name) => services.reconnectMcpServer(requireString(name, "name")));

  serviceHandle(IPC.SKILLS_LIST, () => services.listSkills());
  serviceHandle(IPC.SKILLS_SAVE, (_event, input) => {
    const value = requireObject(input);
    requireString(value.name, "name");
    requireString(value.content, "content");
    return services.saveSkill(value);
  });
  serviceHandle(IPC.SKILLS_DELETE, (_event, name) => services.deleteSkill(requireString(name, "name")));
  serviceHandle(IPC.SKILLS_RUN, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.name, "name");
    return services.runSkill(value.name, value.args ?? "");
  });

  // ---- 技能市场（官方源试点） ----
  serviceHandle(IPC.SKILLS_MARKET_SOURCES, () => services.skillMarketSources());
  serviceHandle(IPC.SKILLS_MARKET_CATALOG, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.sourceId, "sourceId");
    return services.skillMarketCatalog(value.sourceId);
  });
  serviceHandle(IPC.SKILLS_MARKET_CONTENT, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.sourceId, "sourceId");
    requireString(value.skillId, "skillId");
    requireString(value.version, "version");
    return services.skillMarketContent(value);
  });
  serviceHandle(IPC.SKILLS_MARKET_INSTALL, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.sourceId, "sourceId");
    requireString(value.skillId, "skillId");
    requireString(value.version, "version");
    return services.skillMarketInstall(value);
  });
  serviceHandle(IPC.SKILLS_MARKET_UPDATE, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.sourceId, "sourceId");
    requireString(value.skillId, "skillId");
    return services.skillMarketUpdate(value);
  });
  serviceHandle(IPC.SKILLS_MARKET_OPERATION, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.operationId, "operationId");
    return services.skillMarketOperation(value);
  });
  serviceHandle(IPC.SKILLS_ROLLBACK, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.skillId, "skillId");
    requireString(value.version, "version");
    return services.skillMarketRollback(value);
  });
  serviceHandle(IPC.SKILLS_UNINSTALL, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.skillId, "skillId");
    return services.skillMarketUninstall(value);
  });

  // ---- 专家系统 ----
  serviceHandle(IPC.EXPERTS_LIST, () => services.listExperts());
  serviceHandle(IPC.EXPERTS_GET, (_event, id) => services.getExpert(requireString(id, "id")));
  serviceHandle(IPC.EXPERTS_SAVE, (_event, input) => services.saveExpert(requireObject(input, "专家定义")));
  serviceHandle(IPC.EXPERTS_DELETE, (_event, id) => services.deleteExpert(requireString(id, "id")));
  serviceHandle(IPC.EXPERTS_TOGGLE, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.id, "id");
    if (typeof value.enabled !== "boolean") throw new AppError("INVALID_SCHEMA", "enabled 必须是布尔值");
    return services.setExpertEnabled(value.id, value.enabled);
  });
  serviceHandle(IPC.EXPERTS_PREVIEW, (_event, id) => services.previewExpert(requireString(id, "id")));
  serviceHandle(IPC.EXPERTS_IMPORT, (_event, json) => {
    const value = requireString(json, "json");
    if (Buffer.byteLength(value, "utf8") > 2 * 1024 * 1024) throw new AppError("INVALID_SCHEMA", "专家文件过大");
    return services.importExpert(value);
  });
  serviceHandle(IPC.EXPERTS_EXPORT, (_event, id) => services.exportExpert(requireString(id, "id")));
  serviceHandle(IPC.EXPERTS_VERSIONS, (_event, id) => services.listExpertVersions(requireString(id, "id")));
  serviceHandle(IPC.EXPERTS_ROLLBACK, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.id, "id");
    requireString(value.version, "version");
    return services.rollbackExpert(value.id, value.version);
  });
  serviceHandle(IPC.EXPERTS_SESSION_GET, (_event, id) => services.getSessionAgent(requireString(id, "id")));
  serviceHandle(IPC.EXPERTS_SESSIONS, () => services.listSessionAgents());
  serviceHandle(IPC.EXPERTS_SESSION_BIND, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.sessionId, "sessionId");
    if (value.agentName !== null && value.agentName !== undefined) requireString(value.agentName, "agentName");
    return services.bindSessionAgent(value.sessionId, value.agentName ?? null);
  });
  serviceHandle(IPC.EXPERTS_USAGE, () => services.expertUsageStats());
  serviceHandle(IPC.EXPERTS_TEAMS_LIST, () => services.listExpertTeams());
  serviceHandle(IPC.EXPERTS_TEAMS_GET, (_event, id) => services.getExpertTeam(requireString(id, "id")));
  serviceHandle(IPC.EXPERTS_TEAMS_SAVE, (_event, input) => services.saveExpertTeam(requireObject(input, "专家团队定义")));
  serviceHandle(IPC.EXPERTS_TEAMS_DELETE, (_event, id) => services.deleteExpertTeam(requireString(id, "id")));
  serviceHandle(IPC.EXPERTS_TEAMS_TOGGLE, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.id, "id");
    if (typeof value.enabled !== "boolean") throw new AppError("INVALID_SCHEMA", "enabled 必须是布尔值");
    return services.setExpertTeamEnabled(value.id, value.enabled);
  });
  serviceHandle(IPC.EXPERTS_MARKET_SOURCES, () => services.expertMarketSources());
  serviceHandle(IPC.EXPERTS_MARKET_CATALOG, (_event, sourceId) => services.expertMarketCatalog(requireString(sourceId, "sourceId")));
  serviceHandle(IPC.EXPERTS_MARKET_INSTALL, (_event, input) => {
    const value = requireObject(input);
    requireString(value.sourceId, "sourceId");
    requireString(value.expertId, "expertId");
    requireString(value.version, "version");
    return services.expertMarketInstall(value);
  });
  serviceHandle(IPC.EXPERTS_MARKET_UPDATE, (_event, input) => {
    const value = requireObject(input);
    requireString(value.sourceId, "sourceId");
    requireString(value.expertId, "expertId");
    return services.expertMarketUpdate(value);
  });
  serviceHandle(IPC.EXPERTS_MARKET_OPERATION, (_event, operationId) => services.expertMarketOperation(requireString(operationId, "operationId")));
  serviceHandle(IPC.EXPERTS_MARKET_ROLLBACK, (_event, input) => {
    const value = requireObject(input);
    requireString(value.expertId, "expertId");
    requireString(value.version, "version");
    return services.expertMarketRollback(value);
  });
  serviceHandle(IPC.EXPERTS_MARKET_UNINSTALL, (_event, input) => {
    const value = requireObject(input);
    requireString(value.expertId, "expertId");
    return services.expertMarketUninstall(value);
  });

  serviceHandle(IPC.AGENTS_LIST, () => services.listSubagents());
  serviceHandle(IPC.SUBAGENT_RUNS_LIST, () => services.listSubagentRuns());
  serviceHandle(IPC.SUBAGENT_DELEGATE, (_event, input) => {
    const value = requireObject(input);
    requireString(value.parentSessionId, "parentSessionId");
    requireString(value.agentName, "agentName");
    requireString(value.prompt, "prompt");
    return services.delegateTask(value);
  });
  serviceHandle(IPC.SUBAGENT_CANCEL, (_event, id) => services.cancelSubagent(requireString(id, "id")));

  // ---- Workflow MVP ----
  serviceHandle(IPC.WORKFLOWS_LIST, () => services.listWorkflows());
  serviceHandle(IPC.WORKFLOWS_CREATE, (_event, input) => services.createWorkflow(requireObject(input, "工作流定义")));
  serviceHandle(IPC.WORKFLOWS_UPDATE, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.id, "id");
    return services.updateWorkflow(value.id, requireObject(value.patch, "patch"), {
      expectedVersion: value.expectedVersion,
      expectedStatus: value.expectedStatus,
    });
  });
  serviceHandle(IPC.WORKFLOWS_ARCHIVE, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.id, "id");
    return services.archiveWorkflow(value.id, { expectedVersion: value.expectedVersion, expectedStatus: value.expectedStatus });
  });
  serviceHandle(IPC.WORKFLOWS_START, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.definitionId, "definitionId");
    return services.startWorkflowRun({ definitionId: value.definitionId, input: value.input });
  });
  serviceHandle(IPC.WORKFLOWS_GET_RUN, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.runId, "runId");
    return services.getWorkflowRun(value.runId, { afterSeq: value.afterSeq });
  });
  serviceHandle(IPC.WORKFLOWS_CANCEL, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.runId, "runId");
    return services.cancelWorkflowRun(value.runId);
  });
  serviceHandle(IPC.WORKFLOWS_RETRY, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.runId, "runId");
    return services.retryWorkflowRun(value.runId);
  });
  serviceHandle(IPC.WORKFLOWS_CONFIRM, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.runId, "runId");
    return services.confirmWorkflowRun(value.runId);
  });
  serviceHandle(IPC.WORKFLOWS_EVENTS, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.runId, "runId");
    return services.getWorkflowRun(value.runId, { afterSeq: value.afterSeq });
  });

  serviceHandle(IPC.METRICS_GET, () => services.metricsSnapshot());
  serviceHandle(IPC.SETTINGS_GET, () => services.getSettings());
  serviceHandle(IPC.SETTINGS_SAVE, (_event, patch) => services.saveSettings(requireObject(patch, "settings")));
  serviceHandle(IPC.REMOTE_CONFIG, (_event, settings) => services.configureRemoteAccess(requireObject(settings, "remoteAccess")));
  serviceHandle(IPC.MOBILE_PAIR_START, (_event, payload) => {
    const value = payload === undefined ? {} : requireObject(payload);
    if (Object.keys(value).some((key) => key !== "allowWrites") || (value.allowWrites !== undefined && typeof value.allowWrites !== "boolean")) {
      throw new AppError("INVALID_SCHEMA", "手机配对权限配置无效");
    }
    return services.startMobilePairing({ allowWrites: value.allowWrites === true });
  });
  serviceHandle(IPC.MOBILE_DEVICES, () => services.listMobileDevices());
  serviceHandle(IPC.MOBILE_REVOKE, (_event, payload) => {
    const value = requireObject(payload);
    requireString(value.id, "id");
    return services.revokeMobileDevice(value.id);
  });
  serviceHandle(IPC.UPDATE_CHECK, () => services.updateService.check());
  serviceHandle(IPC.DATA_EXPORT, () => services.exportData());
  serviceHandle(IPC.DATA_DELETE, (_event, payload) => {
    const value = requireObject(payload);
    if (!["task", "memory", "session", "logs"].includes(value.scope)) throw new AppError("INVALID_SCHEMA", "scope 不合法");
    return services.deleteData(value.scope, value.id);
  });

  const chainService = () => {
    if (!services.chainService) throw new AppError("CHAINS_UNAVAILABLE", "链路服务未初始化", { status: 503 });
    return services.chainService;
  };
  const requireId = (value, label = "id") => {
    const id = requireString(value, label);
    if (id.length > 200 || hasControlCharacters(id)) throw new AppError("INVALID_SCHEMA", `${label} 不合法`);
    return id;
  };

  envelopeHandle(IPC.CHAIN_LIST, (_event, payload) => chainService().listLibrary(payload && typeof payload === "object" ? payload : {}));
  envelopeHandle(IPC.CHAIN_DRAFT_GET, (_event, id) => chainService().getDraft(requireId(id)));
  envelopeHandle(IPC.CHAIN_CREATE, (_event, input) => {
    const value = requireObject(input);
    requireString(value.requirement, "requirement");
    if (Buffer.byteLength(value.requirement, "utf8") > 64 * 1024) throw new AppError("INVALID_SCHEMA", "requirement 过大");
    return chainService().createChain(value);
  });
  envelopeHandle(IPC.CHAIN_DRAFT_UPDATE, (_event, payload) => {
    const value = requireObject(payload);
    requireId(value.id);
    return chainService().updateDraft(value.id, requireObject(value.patch, "patch"));
  });
  envelopeHandle(IPC.CHAIN_VALIDATE, (_event, id) => chainService().validateDraft(requireId(id)));
  envelopeHandle(IPC.CHAIN_ARCHITECT_MESSAGE, (_event, payload) => {
    const value = requireObject(payload);
    requireId(value.id);
    requireString(value.message, "message");
    if (Buffer.byteLength(value.message, "utf8") > 64 * 1024) throw new AppError("INVALID_SCHEMA", "message 过大");
    return chainService().sendArchitectMessage(value.id, value.message);
  });
  envelopeHandle(IPC.CHAIN_TEST, (_event, payload) => {
    const value = requireObject(payload);
    requireId(value.id);
    return chainService().runTests(value.id, value.input === undefined ? undefined : requireObject(value.input, "input"));
  });
  envelopeHandle(IPC.CHAIN_CHANGE_CONFIRM, (_event, payload) => {
    const value = requireObject(payload);
    requireId(value.id);
    if (typeof value.approved !== "boolean") throw new AppError("INVALID_SCHEMA", "approved 必须是布尔值");
    return chainService().confirmChange(value.id, value.approved);
  });
  envelopeHandle(IPC.CHAIN_TEST_REVIEW, (_event, payload) => {
    const value = requireObject(payload);
    requireId(value.id);
    requireId(value.testCaseId, "testCaseId");
    if (typeof value.approved !== "boolean") throw new AppError("INVALID_SCHEMA", "approved 必须是布尔值");
    return chainService().reviewTest(value.id, value.testCaseId, value.approved);
  });
  envelopeHandle(IPC.CHAIN_FIX, (_event, payload) => {
    const value = requireObject(payload);
    requireId(value.id);
    return chainService().fixDraft(value.id, value.input === undefined ? undefined : requireObject(value.input, "input"));
  });
  envelopeHandle(IPC.CHAIN_CONFIRM_FIX, (_event, payload) => {
    const value = requireObject(payload);
    requireId(value.id);
    if (value.confirmed !== true) throw new AppError("CHAIN_FIX_CONFIRMATION_REQUIRED", "固定链路必须明确确认", { status: 409 });
    return chainService().confirmFix(value.id, { confirmedBy: "local-user" });
  });
  envelopeHandle(IPC.CHAIN_RUN_START, (_event, payload) => {
    const value = requireObject(payload);
    requireId(value.versionId, "versionId");
    return chainService().startRun(value.versionId, requireObject(value.input, "input"));
  });
  envelopeHandle(IPC.CHAIN_RUN_GET, (_event, id) => chainService().getRun(requireId(id)));
  envelopeHandle(IPC.CHAIN_RUN_CONTROL, (_event, payload) => {
    const value = requireObject(payload);
    requireId(value.id);
    if (!["pause", "resume", "cancel", "retry"].includes(value.action)) throw new AppError("INVALID_SCHEMA", "action 不合法");
    if (value.confirmedBy !== undefined) requireString(value.confirmedBy, "confirmedBy");
    return chainService().controlRun(value.id, value.action, { confirmedBy: value.confirmedBy });
  });
  envelopeHandle(IPC.CHAIN_RUN_RESPOND, (_event, payload) => {
    const value = requireObject(payload);
    requireId(value.id);
    requireId(value.nodeId, "nodeId");
    return chainService().respondRun(value.id, value.nodeId, value.response);
  });
  envelopeHandle(IPC.CHAIN_RUN_FEEDBACK, (_event, payload) => {
    const value = requireObject(payload);
    requireId(value.id);
    return chainService().submitRunFeedback(value.id, requireObject(value.feedback, "feedback"));
  });
  envelopeHandle(IPC.CHAIN_DRAFT_FROM_VERSION, (_event, versionId) => chainService().createDraftFromVersion(requireId(versionId, "versionId")));
  envelopeHandle(IPC.CHAIN_DEFAULT_VERSION, (_event, payload) => {
    const value = requireObject(payload);
    requireId(value.chainId, "chainId");
    requireId(value.versionId, "versionId");
    return chainService().setDefaultVersion(value.chainId, value.versionId);
  });
  envelopeHandle(IPC.CHAIN_ARCHIVE, (_event, chainId) => chainService().archive(requireId(chainId, "chainId")));
  envelopeHandle(IPC.CHAIN_DELETE, (_event, chainId) => chainService().delete(requireId(chainId, "chainId")));
  envelopeHandle(IPC.CHAIN_IMPORT, (_event, json) => {
    const value = requireString(json, "json");
    if (Buffer.byteLength(value, "utf8") > 16 * 1024 * 1024) throw new AppError("INVALID_SCHEMA", "链路文件过大");
    return chainService().importChain(value);
  });
  envelopeHandle(IPC.CHAIN_EXPORT, (_event, chainId) => chainService().exportChain(requireId(chainId, "chainId")));
}

module.exports = { registerIpc };
