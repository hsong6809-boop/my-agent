const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { EventEmitter } = require("events");
const { EventStream } = require("./events");
const { listAllSessionsFromIndex } = require("./session-index");
const { canonicalPath } = require("./projects");
const { createDefaultConfig, getConfigStore, getUserDataDir } = require("./config-store");
const { Logger } = require("./lib/logger");
const { AppError, normalizeError } = require("./lib/errors");
const { Metrics, BudgetService, estimateTokens } = require("./metrics");
const { sessionIdFromPath, validateEngineRequest } = require("./validation");
const { SIDECAR_RESPONSE_MAX_BYTES } = require("../shared/constants");

/** 这些路由要等模型把整轮跑完，必须走长任务超时（默认不限），不能被 60 秒切断 */
const LONG_RUNNING_ROUTES = new Set(["message-create", "command-run", "summarize"]);

function resolveConfig(config) {
  const defaults = createDefaultConfig();
  if (!config) return defaults;
  return {
    ...defaults,
    ...config,
    engine: { ...defaults.engine, ...(config.engine ?? {}) },
    sidecar: { ...defaults.sidecar, ...(config.sidecar ?? {}) },
    events: { ...defaults.events, ...(config.events ?? {}) },
    ipc: { ...defaults.ipc, ...(config.ipc ?? {}) },
    budget: { ...defaults.budget, ...(config.budget ?? {}) },
    logging: { ...defaults.logging, ...(config.logging ?? {}) },
    tools: { ...defaults.tools, ...(config.tools ?? {}) },
    updates: { ...defaults.updates, ...(config.updates ?? {}) },
    remoteAccess: { ...defaults.remoteAccess, ...(config.remoteAccess ?? {}) },
  };
}

function requestFailure(err, requestId) {
  const error = normalizeError(err);
  const status = error.status === 500 ? 502 : error.status;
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
  };
}

class ProjectManager {
  /**
   * @param {object} options
   * @param {*} [options.store]
   * @param {*} [options.pool]
   * @param {(message: *) => boolean} [options.sendToRenderer]
   * @param {*} [options.config]
   * @param {import("./lib/logger").LoggerLike | null} [options.logger]
   * @param {*} [options.metrics]
   * @param {*} [options.budget]
   */
  constructor({ store, pool, sendToRenderer = () => true, config = null, logger = null, metrics = null, budget = null } = {}) {
    this.store = store;
    this.pool = pool;
    this.sendToRenderer = sendToRenderer;
    this.engineEvents = new EventEmitter();
    this.removeHooks = [];
    const configStore = config ? null : getConfigStore();
    this.configStore = configStore;
    this.config = resolveConfig(config ?? configStore?.read());
    this.pool.configure?.(this.config);
    const userData = getUserDataDir();
    this.logger = logger ?? new Logger({
      filePath: userData ? path.join(userData, "logs", "main.jsonl") : null,
      level: this.config.logging.level,
      maxBytes: this.config.logging.maxBytes,
    });
    for (const issue of configStore?.issues ?? []) {
      this.logger.warn("invalid config; using safe defaults", {
        event: "config.validation_failed",
        status: issue.status ?? 400,
        error: issue.message,
      });
    }
    this.metrics = metrics ?? new Metrics();
    this.budget = budget ?? new BudgetService(this.config.budget, { metrics: this.metrics });
    this.active = null;
    this.eventStream = null;
    this.eventStreams = new Map();
    this.pool.on?.("stopped", (projectId) => {
      if (this.active?.id === projectId) return;
      this.eventStreams.get(projectId)?.stop();
      this.eventStreams.delete(projectId);
    });
    // 引擎进程重启：在跑的那一轮已经随进程一起没了，必须让渲染层清掉运行态，
    // 否则它永远等不到 session.idle，界面就永久停在「思考中」
    this.pool.on?.("lifecycle", (info) => {
      if (info?.type !== "restarted") return;
      this.logger.warn("engine process restarted", {
        event: "engine.restarted",
        projectId: info.projectId,
        generation: info.generation,
        status: 200,
      });
      this.sendToRenderer({
        type: "engine.restarted",
        properties: { projectId: info.projectId ?? null, generation: info.generation ?? 0 },
      });
    });
    // 停掉旧进程的那一刻无条件广播：不依赖 generation、不等新进程就绪。
    // 字段走白名单，多余字段不往渲染层透传。
    this.pool.on?.("interrupted", (info) => {
      const properties = {
        projectId: typeof info?.projectId === "string" ? info.projectId : null,
        reason: typeof info?.reason === "string" ? info.reason : "stop",
        sessionIds: Array.isArray(info?.sessionIds) ? info.sessionIds.filter((id) => typeof id === "string") : [],
      };
      this.logger.warn("engine interrupted", {
        event: "engine.interrupted",
        projectId: properties.projectId,
        reason: properties.reason,
        sessionIds: properties.sessionIds,
      });
      this.sendToRenderer({ type: "engine.interrupted", properties });
    });
    this.sessionOwnership = new Map();
    this.permissionReplyHandler = null;
    this.readyPromise = null;
    this.activationSeq = 0;
    /** @type {Promise<*>} */
    this.activationQueue = Promise.resolve();
  }

  get activeProject() {
    return this.active;
  }

  get activeSidecar() {
    return this.active ? this.pool.get(this.active.id) : null;
  }

  init(projectDir) {
    this.initialDir = this.initialDir ?? projectDir;
    if (this.readyPromise) return this.readyPromise;
    this.readyPromise = (async () => {
      const project = this.store.upsertByPath(projectDir);
      await this.activate(project.id);
      this.pool.startReaper();
      return { ok: true };
    })().catch((err) => {
      this.logger.error("project initialization failed", {
        event: "project.init_failed",
        status: err?.status ?? 500,
        error: String(err?.message ?? err),
      });
      // 失败不缓存：/app:startup-retry 需要重新初始化默认项目与 sidecar
      this.readyPromise = null;
      return { ok: false, error: String(err?.message ?? err) };
    });
    return this.readyPromise;
  }

  /** 启动重试入口：清掉失败缓存后按最初目录重新初始化 */
  reinit() {
    this.readyPromise = null;
    return this.init(this.initialDir);
  }

  ready() {
    return this.readyPromise ?? Promise.resolve({ ok: false, error: "尚未初始化" });
  }

  list() {
    return {
      projects: this.store.list(),
      activeProjectId: this.active?.id ?? null,
      connected: this.eventStream?.connected ?? false,
    };
  }

  snapshot() {
    return {
      ok: true,
      project: this.active ? { ...this.active } : null,
      connected: this.eventStream?.connected ?? false,
    };
  }

  async open(projectDir) {
    const project = this.store.upsertByPath(projectDir);
    await this.activate(project.id);
    return this.snapshot();
  }

  /** @returns {Promise<*>} */
  activate(id) {
    const run = this.activationQueue.then(() => this.#activate(id));
    this.activationQueue = run.catch(() => {});
    return run;
  }

  async #activate(id) {
    const project = this.store.get(id);
    if (!project) throw new AppError("PROJECT_NOT_FOUND", "项目不存在", { status: 404 });
    if (!fs.existsSync(project.path)) {
      throw new AppError("PROJECT_PATH_MISSING", `项目目录不存在：${project.path}`, { status: 404 });
    }
    if (this.active?.id === id) {
      this.store.touch(id);
      return this.snapshot();
    }

    const sequence = ++this.activationSeq;
    await this.pool.activate(project);
    if (sequence !== this.activationSeq) return this.snapshot();
    this.active = project;
    this.store.touch(id);
    this.startEventStream();
    this.sendToRenderer({
      type: "project.changed",
      properties: { project: { ...project } },
    });
    return this.snapshot();
  }

  startEventStream() {
    if (!this.active) return;
    this.eventStream = this.ensureEventStream(this.active.id);
  }

  ensureEventStream(projectId) {
    let stream = this.eventStreams.get(projectId);
    if (!stream) {
      stream = new EventStream({
        projectId,
        getBaseUrl: () => this.pool.peek(projectId)?.baseUrl ?? "http://127.0.0.1:0",
        getHeaders: () => this.pool.peek(projectId)?.authHeaders ?? {},
        onEvent: (payload, meta) => this.#handleEngineEvent(projectId, payload, meta),
        onConnectionChange: (connected) => {
          if (this.active?.id !== projectId) return;
          this.sendToRenderer({
            type: "engine.connection",
            properties: { projectId, connected },
          });
        },
        onHeartbeat: (heartbeat) => this.logger.debug("engine heartbeat", {
          event: "engine.heartbeat",
          projectId,
          timestamp: new Date(heartbeat.at).toISOString(),
        }),
        logger: this.logger.child({ projectId }),
        metrics: this.metrics,
        reconnectDelayMs: this.config.events.reconnectDelayMs,
        heartbeatTimeoutMs: this.config.events.heartbeatTimeoutMs,
        streamTimeoutMs: this.config.events.streamTimeoutMs,
        bufferSize: this.config.events.bufferSize,
        maxEventBytes: this.config.events.maxEventBytes,
      });
      this.eventStreams.set(projectId, stream);
    }
    stream.start();
    return stream;
  }

  #handleEngineEvent(projectId, payload, meta) {
    // 事件流自报降级（丢过超大事件）：让渲染层重拉快照，避免状态停在运行中
    if (payload?.type === "engine.degraded") {
      this.sendToRenderer({
        type: "engine.degraded",
        properties: { projectId, reason: payload.properties?.reason ?? "unknown" },
      });
      return true;
    }
    if (payload?.type === "message.updated" && payload.properties?.info?.role === "assistant") {
      this.metrics.recordUsage({
        messageId: payload.properties.info.id,
        projectId,
        sessionId: payload.properties.sessionID,
        tokens: payload.properties.info.tokens,
        cost: payload.properties.info.cost,
      });
    }
    this.engineEvents.emit("event", { ...payload, projectId });
    const delivered = this.sendToRenderer({
      type: "engine.event",
      properties: {
        projectId,
        event: payload,
        eventId: meta.id,
        sequence: meta.sequence,
      },
    });
    return delivered !== false;
  }

  /**
   * @param {string} sessionId
   * @param {{ sidecar?: *, project?: *, context?: Record<string, *> }} [options]
   */
  async assertSessionOwnership(sessionId, { sidecar = this.activeSidecar, project = this.active, context = {} } = {}) {
    if (!project || !sidecar) throw new AppError("ENGINE_UNAVAILABLE", "当前项目引擎未就绪", { status: 503 });
    const key = `${project.id}:${sessionId}`;
    const cached = this.sessionOwnership.get(key);
    if (cached && cached.expiresAt > Date.now() && cached.path === canonicalPath(project.path)) return;
    const response = await sidecar.request("GET", `/session/${sessionId}`, undefined, {
      ...context,
      projectId: project.id,
      sessionId,
      // 探活请求不该占用默认的完整超时，否则预算租约会长期被压着
      timeoutMs: 15_000,
    });
    if (!response.ok) {
      throw new AppError(response.status === 404 ? "SESSION_NOT_FOUND" : "SESSION_LOOKUP_FAILED", response.data, {
        status: response.status || 502,
        details: response.error,
        requestId: context.requestId,
      });
    }
    const directory = response.data?.directory;
    if (typeof directory !== "string" || canonicalPath(directory) !== canonicalPath(project.path)) {
      throw new AppError("SESSION_PROJECT_MISMATCH", "会话不属于当前活跃项目", {
        status: 403,
        details: { projectId: project.id, sessionId },
        requestId: context.requestId,
      });
    }
    this.sessionOwnership.set(key, { path: canonicalPath(project.path), expiresAt: Date.now() + 5 * 60 * 1000 });
  }

  /** @param {Record<string, *>} [context] */
  async request(method = "GET", rawPath, body, context = {}) {
    const requestId = context.requestId ?? crypto.randomUUID();
    let validated;
    try {
      validated = validateEngineRequest({ method, path: rawPath, body });
      method = validated.method;
      rawPath = validated.path;
      body = validated.body;
    } catch (err) {
      return requestFailure(err, requestId);
    }
    const project = context.projectId ? this.store.get(context.projectId) : this.active;
    if (!project) return requestFailure(new AppError("ENGINE_UNAVAILABLE", context.projectId ? "后台任务项目不存在" : "当前项目引擎未就绪", { status: 503 }), requestId);
    let lease;
    let releaseLease = null;
    try {
      if (validated.route.name === "permission-reply" && context.taskPermission !== true && this.permissionReplyHandler) {
        const replied = await this.permissionReplyHandler({
          projectId: project.id,
          sessionId: validated.params.sessionId,
          permissionId: validated.params.permissionId,
          response: validated.body.response,
          requestId,
        });
        if (replied) return { ok: true, status: 200, data: replied, requestId };
      }
      lease = this.budget.acquire({
        projectId: project.id,
        sessionId: context.sessionId ?? sessionIdFromPath(rawPath),
        requestId,
        estimatedTokens: estimateTokens(body),
      });
      let sidecar = this.pool.get(project.id);
      if (!sidecar) sidecar = await this.pool.getOrCreate(project);
      this.ensureEventStream(project.id);
      releaseLease = this.pool.acquire?.(project.id) ?? null;
      const sessionId = sessionIdFromPath(rawPath);
      if (sessionId) await this.assertSessionOwnership(sessionId, { sidecar, project, context: { ...context, requestId } });
      if (!context.projectId && this.active?.id !== project.id) {
        throw new AppError("PROJECT_SWITCHED", "请求期间项目已切换，请重试", { status: 409 });
      }
      const result = await sidecar.request(method, rawPath, body, {
        ...context,
        requestId,
        projectId: project.id,
        sessionId,
        // 重试进度上报到主日志（attempt/total），本层无需等待，只让调用方可观测
        onRetry: (info) => this.logger.warn("engine request retry", {
          event: "engine.request_retry",
          requestId,
          traceId: context.traceId,
          projectId: project.id,
          sessionId,
          status: info.status,
          attempt: info.attempt,
          total: info.total,
          error: info.error,
        }),
        timeoutMs: context.timeoutMs ?? (LONG_RUNNING_ROUTES.has(validated.route.name)
          ? this.config.sidecar.longRequestTimeoutMs
          : this.config.sidecar.requestTimeoutMs),
        responseMaxBytes: context.responseMaxBytes ?? (validated.route.name === "messages"
          // 长会话的历史消息会很大，别让用户自己调配置才读得出来
          ? Math.max(this.config.sidecar.responseMaxBytes ?? 0, SIDECAR_RESPONSE_MAX_BYTES)
          : this.config.sidecar.responseMaxBytes),
        maxBodyBytes: context.maxBodyBytes ?? this.config.ipc.maxBodyBytes,
      });
      if (result.ok && result.data?.info) {
        this.metrics.recordUsage({
          messageId: result.data.info.id,
          projectId: project.id,
          sessionId: result.data.info.sessionID ?? sessionId,
          tokens: result.data.info.tokens,
          cost: result.data.info.cost,
        });
      }
      if (sessionId && ((!result.ok && result.status === 404) || (result.ok && method.toUpperCase() === "DELETE"))) {
        this.sessionOwnership.delete(`${project.id}:${sessionId}`);
      }
      return result;
    } catch (err) {
      this.logger.error("engine request blocked", {
        event: "engine.request_blocked",
        requestId,
        traceId: context.traceId,
        projectId: project.id,
        sessionId: context.sessionId,
        status: err?.status ?? 502,
        error: String(err?.message ?? err),
      });
      return requestFailure(err, requestId);
    } finally {
      lease?.release();
      releaseLease?.();
    }
  }

  async listAllSessions(context = {}) {
    const fromIndex = listAllSessionsFromIndex();
    if (fromIndex) return { ok: true, sessions: fromIndex, source: "index" };
    const requestId = context.requestId ?? crypto.randomUUID();
    let lease;
    try {
      lease = this.budget.acquire({ projectId: this.active?.id, requestId });
      const results = await Promise.all(this.pool.all().map((sidecar) => sidecar.request("GET", "/session", undefined, {
        ...context,
        requestId,
        projectId: this.active?.id,
      })));
      const byId = new Map();
      for (const result of results) {
        if (!result.ok || !Array.isArray(result.data)) continue;
        for (const item of result.data) {
          if (item && item.id && !item.parentID) byId.set(item.id, item);
        }
      }
      return {
        ok: true,
        sessions: [...byId.values()].sort((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0)),
        source: "fanout",
      };
    } catch (err) {
      return requestFailure(err, requestId);
    } finally {
      lease?.release();
    }
  }

  update(id, patch) {
    const project = this.store.update(id, patch);
    if (!project) return null;
    if (this.active?.id === id) this.active = { ...project };
    this.sendToRenderer({ type: "project.updated", properties: { project: { ...project } } });
    return project;
  }

  onRemove(hook) {
    this.removeHooks.push(hook);
  }

  setPermissionReplyHandler(handler) {
    this.permissionReplyHandler = typeof handler === "function" ? handler : null;
  }

  async remove(id) {
    for (const hook of this.removeHooks) {
      try {
        await hook(id);
      } catch (error) {
        this.logger.warn("project remove hook failed", { projectId: id, error: error.message });
      }
    }
    const wasActive = this.active?.id === id;
    if (wasActive) {
      this.eventStream?.stop();
      this.eventStream = null;
    }
    this.eventStreams.get(id)?.stop();
    this.eventStreams.delete(id);
    await this.pool.stop(id);
    this.store.remove(id);
    if (wasActive) {
      this.active = null;
      const next = this.store.list()[0];
      if (next) await this.activate(next.id);
      else this.sendToRenderer({ type: "project.changed", properties: { project: null } });
    }
  }

  markSession(id, sessionId) {
    this.store.markSession(id, sessionId);
    if (this.active?.id === id && sessionId) this.active = { ...this.active, lastSessionId: sessionId };
  }

  stopAll() {
    this.activationSeq += 1;
    for (const stream of this.eventStreams.values()) stream.stop();
    this.eventStreams.clear();
    this.eventStream = null;
    this.active = null;
    return this.pool.stopAll();
  }
}

module.exports = { ProjectManager };
