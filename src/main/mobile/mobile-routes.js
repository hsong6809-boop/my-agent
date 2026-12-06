const { canonicalPath } = require("../projects");
const { findSessionInIndex } = require("../session-index");
const { AppError } = require("../lib/errors");
const { LIAN_AGENT_NAME } = require("../prompts/registry");

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const SEND_MESSAGE_ACK_WAIT_MS = 10_000;
const MOBILE_PATH_PREFIX = "/mobile/";

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function readJson(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new AppError("BODY_TOO_LARGE", "请求体过大", { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        reject(new AppError("INVALID_JSON", "JSON 格式错误", { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  if (res.writableEnded || res.headersSent) return;
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data ?? {}));
}

function fail(res, err) {
  const status = err?.status ?? 500;
  sendJson(res, status >= 400 && status < 600 ? status : 500, {
    error: String(err?.message ?? err),
    code: err?.code ?? "INTERNAL_ERROR",
  });
}

function assertObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AppError("INVALID_SCHEMA", `${label} 必须是对象`, { status: 400 });
  }
  return value;
}

function assertString(value, label, { min = 1, max = 4096 } = {}) {
  if (typeof value !== "string" || value.length < min || value.length > max) {
    throw new AppError("INVALID_SCHEMA", `${label} 必须是 ${min}–${max} 字符字符串`, { status: 400 });
  }
  return value;
}

function assertProjectId(value) {
  if (typeof value !== "string" || !/^prj_[a-f0-9]{12}$/.test(value)) {
    throw new AppError("INVALID_SCHEMA", "projectId 格式非法", { status: 400 });
  }
  return value;
}

function assertSessionId(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value)) {
    throw new AppError("INVALID_SCHEMA", "sessionId 格式非法", { status: 400 });
  }
  return value;
}

/**
 * 手机端路由（挂载为 RemoteGateway 的 apiExtension，独立于主令牌的设备鉴权）。
 *
 * 鉴权模型：除 /mobile/pair 外全部要求设备凭据
 *   Authorization: Bearer <deviceToken> + x-device-id
 * 设备 token 在桌面端只存 sha256（复用 RemoteGateway 的设备表）。
 *
 * @param {{
 *   gateway: *,
 *   hub: *,
 *   services: {
 *     manager: *,
 *     listTasks: () => Promise<*>,
 *     decideTask: (id: string, action: string, body: *) => Promise<*>,
 *     getEndpoint: () => { host: string, port: number, name: string, version?: string, scheme?: string, certificateSha256?: string | null },
 *     sendMessageAckWaitMs?: number,
 *     enrichMessage?: (body: *, options: { projectId?: string }) => Promise<*>,
 *   },
 *   logger?: *,
 * }} options
 */
function createMobileExtension({ gateway, hub, services, logger = silentLogger }) {
  const { manager } = services;

  /** 校验设备凭据，失败返回 null */
  function deviceAuth(req) {
    const deviceId = req.headers["x-device-id"];
    const token = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ""))?.[1];
    if (typeof deviceId !== "string" || !token) return null;
    return gateway.authenticateDevice(deviceId, token);
  }

  function requireScope(device, options) {
    return gateway.authorizeDevice(device, options);
  }

  function requireApprovalsEnabled() {
    if (!gateway.allowApprovals) {
      throw new AppError("REMOTE_APPROVALS_DISABLED", "远程审批已关闭", { status: 403 });
    }
  }

  /**
   * 按会话定位项目：索引查目录 → 匹配已注册项目 → 未注册则自动建档。
   * 让手机端能打开电脑端任意目录下的历史会话，不受“已注册项目”限制。
   * 失败时已写响应，返回 null。
   */
  async function resolveSessionProject(res, sessionId, requestId) {
    try {
      const indexed = findSessionInIndex(sessionId);
      const directory = indexed?.directory;
      if (typeof directory === "string" && directory) {
        const registered = manager.store.list().find(
          (project) => canonicalPath(project.path) === canonicalPath(directory),
        );
        if (registered) return registered.id;
        const created = manager.store.upsertByPath?.(directory);
        if (created?.id) {
          logger.info("mobile project auto-registered", {
            event: "mobile.project_autoregistered",
            requestId,
            sessionId,
            projectId: created.id,
            directory,
          });
          return created.id;
        }
        throw new AppError("PROJECT_RESOLVE_FAILED", "无法为会话目录建立项目", { status: 500 });
      }
      // 索引不可用：遍历已注册项目，用各自 sidecar 查会话归属
      for (const project of manager.store.list()) {
        const sidecar = manager.pool.get(project.id);
        if (!sidecar) continue;
        const lookup = await sidecar.request("GET", `/session/${sessionId}`, undefined, { projectId: project.id, requestId });
        if (lookup.ok && typeof lookup.data?.directory === "string" && canonicalPath(lookup.data.directory) === canonicalPath(project.path)) {
          return project.id;
        }
      }
      throw new AppError("SESSION_NOT_FOUND", "会话不存在或无法定位其项目", { status: 404 });
    } catch (err) {
      fail(res, err);
      return null;
    }
  }

  /** 解析可选 projectId：显式提供则校验，否则按会话定位 */
  async function optionalProjectId(res, explicit, sessionId, requestId) {
    if (explicit) return assertProjectId(explicit);
    return resolveSessionProject(res, sessionId, requestId);
  }

  /**
   * 调引擎代理并映射为 HTTP 响应；waitMs > 0 时超时先回 202（结果走 SSE 事件流）。
   * @param {import("http").ServerResponse} res
   * @param {string} method
   * @param {string} path
   * @param {Record<string, *> | undefined} body
   * @param {{ projectId?: string, requestId?: string, waitMs?: number }} [options]
   */
  async function engine(res, method, path, body, { projectId, requestId, waitMs = 0 } = {}) {
    const pending = manager.request(method, path, body, { projectId, requestId });
    let result;
    if (waitMs > 0) {
      result = await Promise.race([
        pending,
        new Promise((resolve) => setTimeout(() => resolve(null), waitMs)),
      ]);
      if (result === null) {
        // 长任务不阻塞 HTTP：结果经 SSE 事件流推送，此处只确认已受理
        pending.catch((err) => logger.warn("mobile engine request failed (late)", {
          event: "mobile.request_late_failure",
          requestId,
          path,
          error: String(err?.message ?? err),
        }));
        sendJson(res, 202, { ok: true, accepted: true, requestId });
        return;
      }
    } else {
      result = await pending;
    }
    if (result?.ok) {
      sendJson(res, 200, { ok: true, data: result.data });
      return;
    }
    const status = result?.error?.status ?? 502;
    sendJson(res, status >= 400 && status < 600 ? status : 502, {
      ok: false,
      error: typeof result?.data === "string" ? result.data : result?.error?.message ?? "引擎请求失败",
      code: result?.error?.code ?? "ENGINE_ERROR",
    });
  }

  /**
   * 会话归属校验：优先查询已就绪项目引擎，未就绪时走引擎代理查询。
   */
  async function ownSession(res, sessionId, projectId, requestId) {
    try {
      const project = manager.store.get(projectId);
      if (!project) throw new AppError("PROJECT_NOT_FOUND", "项目不存在", { status: 404 });
      const sidecar = manager.pool.get(projectId);
      const lookup = sidecar
        ? await sidecar.request("GET", `/session/${sessionId}`, undefined, { projectId, requestId })
        : await manager.request("GET", `/session/${sessionId}`, undefined, { projectId, requestId });
      if (!lookup.ok) {
        const status = lookup.error?.status ?? 502;
        throw new AppError(
          lookup.error?.code ?? "SESSION_LOOKUP_FAILED",
          typeof lookup.data === "string" ? lookup.data : lookup.error?.message ?? "会话查询失败",
          { status: status >= 400 && status < 600 ? status : 502 },
        );
      }
      const directory = lookup.data?.directory;
      if (typeof directory !== "string" || canonicalPath(directory) !== canonicalPath(project.path)) {
        throw new AppError("SESSION_PROJECT_MISMATCH", "会话不属于该项目的目录", { status: 403 });
      }
      return true;
    } catch (err) {
      fail(res, err);
      return false;
    }
  }

  async function handle(req, res, { url, requestId }) {
    const pathname = url.pathname;
    const method = req.method ?? "GET";

    // ---- 配对：无需设备凭据 ----
    if (method === "POST" && pathname === "/mobile/pair") {
      const body = assertObject(await readJson(req), "请求体");
      const deviceId = assertString(String(body.deviceId ?? ""), "deviceId", { max: 128 });
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(deviceId)) {
        throw new AppError("INVALID_SCHEMA", "deviceId 格式非法", { status: 400 });
      }
      gateway.rateLimitPairing(req, deviceId);
      const device = hub.confirmPairing(
        {
          pairId: String(body.pairId ?? ""),
          code: String(body.code ?? ""),
          deviceId,
          deviceName: typeof body.deviceName === "string" ? body.deviceName : "",
        },
        (id, name, scope) => gateway.pairDevice(id, name, scope),
      );
      sendJson(res, 200, {
        ok: true,
        deviceId: device.id,
        deviceName: device.name,
        token: device.token,
        scope: device.scope,
      });
      return;
    }

    // ---- 其余路由：设备凭据 ----
    const device = deviceAuth(req);
    if (!device) {
      sendJson(res, 401, { error: "设备未授权", code: "DEVICE_UNAUTHORIZED" });
      return;
    }

    if (method === "GET" && pathname === "/mobile/info") {
      requireScope(device, { action: "read", capability: "mobile.info" });
      const endpoint = services.getEndpoint();
      sendJson(res, 200, {
        ok: true,
        name: endpoint.name,
        version: endpoint.version ?? "",
        port: endpoint.port,
        scheme: endpoint.scheme ?? "http",
        certificateSha256: endpoint.certificateSha256 ?? null,
        deviceId: device.id,
        activeProjectId: manager.activeProject?.id ?? null,
        connected: manager.eventStream?.connected ?? false,
        hubClients: hub.clientCount,
        scope: device.scope,
      });
      return;
    }

    if (method === "GET" && pathname === "/mobile/projects") {
      requireScope(device, { action: "read", capability: "projects.read" });
      const list = manager.list();
      const projects = list.projects.filter((project) => gateway.deviceAllowsProject(device, project.id));
      sendJson(res, 200, {
        ok: true,
        projects: projects.map((project) => ({
          id: project.id,
          name: project.name,
          path: project.path,
          pinned: project.pinned ?? false,
          system: project.system ?? false,
          exists: project.exists ?? true,
          lastOpenedAt: project.lastOpenedAt,
          lastSessionId: project.lastSessionId ?? undefined,
        })),
        activeProjectId: gateway.deviceAllowsProject(device, list.activeProjectId) ? list.activeProjectId : null,
      });
      return;
    }

    if (method === "GET" && pathname === "/mobile/sessions") {
      requireScope(device, { action: "read", capability: "sessions.read" });
      const projectId = url.searchParams.get("projectId");
      const all = await manager.listAllSessions({ requestId });
      let sessions = Array.isArray(all.sessions) ? all.sessions : [];
      if (projectId) {
        assertProjectId(projectId);
        requireScope(device, { projectId });
        const project = manager.store.get(projectId);
        if (!project) {
          sendJson(res, 404, { ok: false, error: "项目不存在", code: "PROJECT_NOT_FOUND" });
          return;
        }
        const base = canonicalPath(project.path);
        sessions = sessions.filter(
          (item) => !item.parentID && typeof item.directory === "string" && canonicalPath(item.directory) === base,
        );
      } else {
        const allowedProjects = manager.store.list().filter((project) => gateway.deviceAllowsProject(device, project.id));
        if (gateway.deviceAllowsProject(device)) {
          sessions = sessions.filter((item) => !item.parentID);
        } else {
          const allowedPaths = new Set(allowedProjects.map((project) => canonicalPath(project.path)));
          sessions = sessions.filter(
            (item) => !item.parentID && typeof item.directory === "string" && allowedPaths.has(canonicalPath(item.directory)),
          );
        }
      }
      sendJson(res, 200, { ok: true, source: all.source, sessions });
      return;
    }

    const messagesMatch = /^\/mobile\/sessions\/([^/]+)\/messages$/.exec(pathname);
    if (messagesMatch) {
      const sessionId = assertSessionId(decodeURIComponent(messagesMatch[1]));
      const body = method === "POST" ? assertObject(await readJson(req), "请求体") : {};
      const explicitProjectId = method === "POST" ? body.projectId : url.searchParams.get("projectId");
      if (explicitProjectId) {
        assertProjectId(explicitProjectId);
        requireScope(device, { projectId: explicitProjectId });
      }
      const projectId = await optionalProjectId(res, explicitProjectId, sessionId, requestId);
      if (!projectId) return;
      requireScope(device, {
        projectId,
        action: method === "POST" ? "write" : "read",
        capability: method === "POST" ? "sessions.write" : "sessions.read",
      });
      if (!(await ownSession(res, sessionId, projectId, requestId))) return;
      if (method === "GET") {
        await engine(res, "GET", `/session/${sessionId}/message`, undefined, { projectId, requestId });
        return;
      }
      if (method === "POST") {
        const text = assertString(String(body.text ?? ""), "text", { min: 1, max: 200_000 });
        let model = body.model;
        if (model === undefined || model === null) {
          const providers = await manager.request("GET", "/config/providers", undefined, { projectId, requestId });
          const data = providers?.data;
          // 兼容两种形状:数组 或 { providers: [...] };models 均为 { modelId: meta } 映射
          const providerList = Array.isArray(data) ? data : Array.isArray(data?.providers) ? data.providers : [];
          const candidates = providerList.flatMap((provider) =>
            Object.entries(provider.models ?? {}).map(([modelId]) => ({
              providerID: provider.id,
              modelID: modelId,
            })),
          );
          const preferred = providerList.find((provider) => provider.connected)?.id;
          model = candidates.find((candidate) => candidate.providerID === preferred) ?? candidates[0];
          if (!model) {
            sendJson(res, 400, { ok: false, error: "没有可用模型", code: "NO_MODEL" });
            return;
          }
        } else {
          assertObject(model, "model");
          assertString(String(model.providerID ?? ""), "model.providerID", { max: 128 });
          assertString(String(model.modelID ?? ""), "model.modelID", { max: 128 });
        }
        const payload = {
          model: { providerID: model.providerID, modelID: model.modelID },
          parts: [{ type: "text", text }],
        };
        // 与桌面端一致：未指定 agent 时统一落到 lian，避免手机端丢失注入的人格。
        payload.agent = typeof body.agent === "string" && body.agent ? body.agent : LIAN_AGENT_NAME;
        let enriched = payload;
        if (typeof services.enrichMessage === "function") {
          try {
            enriched = await services.enrichMessage(payload, { projectId });
          } catch {
            enriched = payload;
          }
        }
        await engine(res, "POST", `/session/${sessionId}/message`, enriched, {
          projectId,
          requestId,
          waitMs: services.sendMessageAckWaitMs ?? SEND_MESSAGE_ACK_WAIT_MS,
        });
        return;
      }
    }

    const abortMatch = /^\/mobile\/sessions\/([^/]+)\/abort$/.exec(pathname);
    if (abortMatch && method === "POST") {
      const sessionId = assertSessionId(decodeURIComponent(abortMatch[1]));
      const body = assertObject(await readJson(req), "请求体");
      if (body.projectId) {
        assertProjectId(body.projectId);
        requireScope(device, { projectId: body.projectId });
      }
      const projectId = await optionalProjectId(res, body.projectId, sessionId, requestId);
      if (!projectId) return;
      requireScope(device, { projectId, action: "write", capability: "sessions.write" });
      if (!(await ownSession(res, sessionId, projectId, requestId))) return;
      await engine(res, "POST", `/session/${sessionId}/abort`, {}, { projectId, requestId });
      return;
    }

    const permissionMatch = /^\/mobile\/sessions\/([^/]+)\/permissions\/([^/]+)$/.exec(pathname);
    if (permissionMatch && method === "POST") {
      requireApprovalsEnabled();
      const sessionId = assertSessionId(decodeURIComponent(permissionMatch[1]));
      const permissionId = assertSessionId(decodeURIComponent(permissionMatch[2]));
      const body = assertObject(await readJson(req), "请求体");
      if (body.projectId) {
        assertProjectId(body.projectId);
        requireScope(device, { projectId: body.projectId });
      }
      const projectId = await optionalProjectId(res, body.projectId, sessionId, requestId);
      if (!projectId) return;
      const response = body.response;
      if (!["once", "always", "reject"].includes(response)) {
        throw new AppError("INVALID_SCHEMA", "response 必须是 once、always 或 reject", { status: 400 });
      }
      requireScope(device, {
        projectId,
        action: response === "reject" ? "reject" : "approve",
        capability: "permissions.reply",
      });
      if (!(await ownSession(res, sessionId, projectId, requestId))) return;
      await engine(res, "POST", `/session/${sessionId}/permissions/${permissionId}`, { response }, { projectId, requestId });
      return;
    }

    if (method === "POST" && pathname === "/mobile/sessions") {
      const body = assertObject(await readJson(req), "请求体");
      const projectId = assertProjectId(body.projectId);
      requireScope(device, { projectId, action: "write", capability: "sessions.write" });
      const title = body.title === undefined ? undefined : assertString(String(body.title), "title", { max: 200 });
      await engine(res, "POST", "/session", {
        ...(title ? { title } : {}),
        ...(body.parentID ? { parentID: assertSessionId(String(body.parentID)) } : {}),
      }, { projectId, requestId });
      return;
    }

    if (method === "GET" && pathname === "/mobile/models") {
      const projectId = url.searchParams.get("projectId");
      if (projectId) assertProjectId(projectId);
      requireScope(device, { projectId: projectId ?? manager.activeProject?.id, action: "read", capability: "models.read" });
      await engine(res, "GET", "/config/providers", undefined, { projectId: projectId ?? undefined, requestId });
      return;
    }

    if (method === "GET" && pathname === "/mobile/agents") {
      const projectId = url.searchParams.get("projectId");
      if (projectId) assertProjectId(projectId);
      requireScope(device, { projectId: projectId ?? manager.activeProject?.id, action: "read", capability: "agents.read" });
      await engine(res, "GET", "/agent", undefined, { projectId: projectId ?? undefined, requestId });
      return;
    }

    if (method === "GET" && pathname === "/mobile/tasks") {
      requireScope(device, { action: "read", capability: "tasks.read" });
      const tasks = await services.listTasks();
      sendJson(res, 200, { ok: true, tasks: tasks.filter((task) => gateway.deviceAllowsProject(device, task.projectId)) });
      return;
    }

    const decideMatch = /^\/mobile\/tasks\/([^/]+)\/decide$/.exec(pathname);
    if (decideMatch && method === "POST") {
      requireApprovalsEnabled();
      const taskId = assertString(decodeURIComponent(decideMatch[1]), "taskId", { max: 128 });
      const body = assertObject(await readJson(req), "请求体");
      const action = body.action;
      if (!["approve", "reject"].includes(action)) {
        throw new AppError("INVALID_SCHEMA", "action 必须是 approve 或 reject", { status: 400 });
      }
      requireScope(device, { action, capability: "tasks.decide" });
      const task = (await services.listTasks()).find((item) => item.id === taskId);
      if (!task) {
        throw new AppError("TASK_NOT_FOUND", "任务不存在", { status: 404 });
      }
      if (typeof task.projectId !== "string" || !/^prj_[a-f0-9]{12}$/.test(task.projectId)) {
        throw new AppError("TASK_PROJECT_UNKNOWN", "任务项目授权无法确认", { status: 403 });
      }
      requireScope(device, { projectId: task.projectId });
      const result = await services.decideTask(taskId, action, {
        permissionId: typeof body.permissionId === "string" ? body.permissionId : undefined,
        response: typeof body.response === "string" ? body.response : "once",
        confirmRecovery: body.confirmRecovery === true,
      });
      sendJson(res, 200, { ok: true, task: result });
      return;
    }

    if (method === "GET" && pathname === "/mobile/stream") {
      requireScope(device, { action: "read", capability: "events.read" });
      hub.attachStream(req, res, {
        deviceId: device.id,
        // 接入即下发引擎状态快照：否则手机晚于引擎状态变更连入时,
        // 收不到 engine.connection 事件,会一直显示"重连中"
        initialEvent: {
          type: "engine.connection",
          properties: {
            projectId: manager.activeProject?.id ?? null,
            connected: manager.eventStream?.connected ?? false,
          },
        },
        shouldPublish(payload) {
          const projectId = payload?.properties?.projectId;
          // 无项目归属的事件(全局状态类)只对拥有全项目权限的设备放行,
          // 受限设备一律丢弃,避免借全局事件窥视未授权项目
          if (projectId === undefined || projectId === null) return gateway.deviceAllowsProject(device);
          return gateway.deviceAllowsProject(device, projectId);
        },
      });
      return;
    }

    sendJson(res, 404, { error: "不存在", code: "NOT_FOUND" });
  }

  return {
    name: "mobile",
    match(method, pathname) {
      return pathname === "/mobile" || pathname.startsWith(MOBILE_PATH_PREFIX);
    },
    /**
     * @param {import("http").IncomingMessage} req
     * @param {import("http").ServerResponse} res
     * @param {{ url: URL }} ctx
     */
    async handle(req, res, ctx) {
      const requestId = `mob_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      try {
        await handle(req, res, { url: ctx.url, requestId });
      } catch (err) {
        logger.warn("mobile route failed", {
          event: "mobile.route_error",
          requestId,
          method: req.method,
          path: ctx.url.pathname,
          status: err?.status ?? 500,
          error: String(err?.message ?? err),
        });
        fail(res, err);
      }
    },
  };
}

module.exports = { createMobileExtension };
