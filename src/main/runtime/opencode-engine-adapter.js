const { EventEmitter } = require("events");
const { Logger } = require("../lib/logger");
const { EngineError, RuntimeError, errorRecord } = require("./errors");
const { READ_ONLY_AGENT_NAME, READ_ONLY_TOOLS } = require("./read-only-policy");

/** @returns {Error & { code?: string }} */
function abortError() {
  const error = /** @type {Error & { code?: string }} */ (new Error("引擎请求已取消"));
  error.name = "AbortError";
  error.code = "ABORTED";
  return error;
}

function engineMessage(error) {
  return error?.data?.message ?? error?.data?.error?.message ?? error?.message ?? String(error);
}

class OpenCodeEngineAdapter extends EventEmitter {
  /**
   * @param {object} options
   * @param {(method: string, path: string, body?: *, context?: Record<string, *>) => Promise<*>} [options.request]
   * @param {*} [options.eventSource]
   * @param {import("../lib/logger").LoggerLike} [options.logger]
   * @param {number} [options.idleTimeoutMs]
   */
  constructor({
    request,
    eventSource,
    logger = new Logger({ level: "error" }),
    idleTimeoutMs = 10 * 60 * 1000,
  } = {}) {
    super();
    if (typeof request !== "function") {
      throw new RuntimeError("INVALID_CONFIG", "OpenCodeEngineAdapter 需要 request 函数", { status: 400 });
    }
    this.request = request;
    this.eventSource = eventSource;
    this.logger = logger.child ? logger.child({ component: "opencode-adapter" }) : logger;
    this.idleTimeoutMs = idleTimeoutMs;
    this.sessions = new Map();
    this.idleSequence = new Map();
    this.sourceListener = (event) => this._observe(event);
    if (eventSource) {
      if (typeof eventSource.on !== "function") {
        throw new RuntimeError("INVALID_CONFIG", "eventSource 必须是 EventEmitter", { status: 400 });
      }
      eventSource.on("event", this.sourceListener);
    }
  }

  _session(sessionId) {
    if (!this.sessions.has(sessionId)) {
      this.sessions.set(sessionId, {
        status: "unknown",
        messages: new Map(),
        reportedUsage: new Map(),
        text: new Map(),
        error: null,
        permission: null,
        cursor: 0,
      });
    }
    return this.sessions.get(sessionId);
  }

  _observe(raw) {
    if (!raw || typeof raw.type !== "string") return;
    const properties = raw.properties ?? {};
    const sessionId =
      properties.sessionID ??
      properties.sessionId ??
      properties.info?.sessionID ??
      (raw.type.startsWith("session.") && raw.type !== "session.idle" ? properties.info?.id : undefined);
    const event = { ...raw, properties };
    if (sessionId) {
      const session = this._session(sessionId);
      session.cursor += 1;
      event.cursor = session.cursor;
      if (raw.type === "session.status") session.status = properties.status?.type ?? "unknown";
      if (raw.type === "session.idle") {
        session.status = "idle";
        this.idleSequence.set(sessionId, (this.idleSequence.get(sessionId) ?? 0) + 1);
      }
      if (raw.type === "session.error" || raw.type === "message.error") {
        session.error = properties.error ?? properties;
      }
      if (raw.type === "permission.asked") session.permission = properties;
      if (raw.type === "permission.replied") session.permission = null;
      if (raw.type === "message.updated" && properties.info) this._recordMessage(sessionId, properties.info, event);
      if (raw.type === "message.part.updated" && properties.part) {
        this._recordPart(sessionId, properties.part);
      }
      if (raw.type === "message.part.delta") {
        const { messageID, partID, delta = "" } = properties;
        if (messageID && partID) {
          const key = `${messageID}:${partID}`;
          session.text.set(key, (session.text.get(key) ?? "") + delta);
        }
      }
    }
    this.emit("event", event);
    this.emit(raw.type, event);
  }

  _recordMessage(sessionId, info, event) {
    const session = this._session(sessionId);
    const previous = session.messages.get(info.id) ?? {};
    session.messages.set(info.id, { ...previous, ...info });
    if (info.role !== "assistant") return;
    const tokens = info.tokens ?? {};
    const previousTokens = previous.tokens ?? {};
    const total = Number(tokens.total) || (Number(tokens.input) || 0) + (Number(tokens.output) || 0);
    const previousTotal =
      Number(previousTokens.total) ||
      (Number(previousTokens.input) || 0) + (Number(previousTokens.output) || 0);
    const delta = Math.max(0, total - previousTotal);
    const costDelta = Math.max(0, (Number(info.cost) || 0) - (Number(previous.cost) || 0));
    if (delta || costDelta) {
      this.emit("usage", {
        sessionID: sessionId,
        messageId: info.id,
        inputTokens: delta,
        outputTokens: 0,
        costUsd: costDelta,
        contextTokens: total,
        cursor: event.cursor,
      });
    }
  }

  _recordPart(sessionId, part) {
    if (part.type !== "text" || !part.messageID || !part.id) return;
    const session = this._session(sessionId);
    session.text.set(`${part.messageID}:${part.id}`, part.text ?? "");
  }

  async _call(method, path, body, context = {}) {
    let response;
    try {
      response = await this.request(method, path, body, context);
    } catch (error) {
      if (error instanceof EngineError || error?.name === "AbortError") throw error;
      throw new EngineError(engineMessage(error), { details: errorRecord(error) });
    }
    if (!response || typeof response.ok !== "boolean") {
      throw new EngineError("引擎返回了无效响应", { details: { path, response } });
    }
    return response;
  }

  async _request(method, path, body, { allowNotFound = false, context = {} } = {}) {
    const response = await this._call(method, path, body, context);
    if (response.ok) return response.data;
    if (allowNotFound && response.status === 404) return null;
    const aborted = response.error?.code === "REQUEST_ABORTED";
    const error = new EngineError(engineMessage(response), {
      code: aborted ? "ABORTED" : "ENGINE_ERROR",
      details: { status: response.status, path, data: response.data },
    });
    if (aborted) error.name = "AbortError";
    throw error;
  }

  /**
   * @param {{ title?: string, summary?: string, model?: *, agent?: string, signal?: AbortSignal, timeoutMs?: number, projectId?: string }} [options]
   */
  async createSession({ title = "Autonomous task", summary = "", model, agent, signal, timeoutMs, projectId } = {}) {
    const data = await this._request("POST", "/session", { title }, { context: { projectId, signal, timeoutMs } });
    if (!data?.id) throw new EngineError("创建会话失败：引擎未返回 session id");
    this._session(data.id);
    if (summary) {
      await this.sendMessage(
        data.id,
        {
          text: `Continue this autonomous task from its checkpoint summary:\n${summary}`,
          model,
          agent,
        },
        { signal, timeoutMs, projectId },
      );
    }
    return data;
  }

  /** @param {string} sessionId @param {{ projectId?: string, signal?: AbortSignal, timeoutMs?: number }} [options] */
  async sessionExists(sessionId, { projectId, signal, timeoutMs } = {}) {
    if (!sessionId) return false;
    const data = await this._request("GET", `/session/${encodeURIComponent(sessionId)}`, undefined, {
      allowNotFound: true,
      context: { projectId, signal, timeoutMs },
    });
    if (data) this._session(sessionId);
    return Boolean(data);
  }

  /**
   * @param {string} sessionId
   * @param {{ text: string, model?: *, agent?: string, idempotencyKey?: string, readOnly?: boolean, system?: string, tools?: Record<string, boolean> }} message
   * @param {{ signal?: AbortSignal, timeoutMs?: number, projectId?: string }} [options]
   */
  async sendMessage(sessionId, { text, model, agent, idempotencyKey, readOnly = false, system, tools }, { signal, timeoutMs, projectId } = {}) {
    if (!sessionId || typeof text !== "string") {
      throw new RuntimeError("INVALID_ENGINE_REQUEST", "sendMessage 需要 sessionId 和 text", { status: 400 });
    }
    const session = this._session(sessionId);
    session.status = "busy";
    session.error = null;
    session.permission = null;
    session.text.clear();
    const idleBefore = this.idleSequence.get(sessionId) ?? 0;
    let timer;
    let removeAbort = () => {};
    let cleanupIdle = () => {};
    const idle = new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.off("session.idle", onIdle);
        this.off("session.error", onError);
        this.off("message.error", onError);
        removeAbort();
      };
      cleanupIdle = cleanup;
      const onIdle = (event) => {
        if ((event.properties?.sessionID ?? event.properties?.info?.id) !== sessionId) return;
        cleanup();
        resolve();
      };
      const onError = (event) => {
        if ((event.properties?.sessionID ?? event.properties?.info?.id) !== sessionId) return;
        cleanup();
        reject(new EngineError(engineMessage(event.properties?.error ?? event.properties), {
          details: errorRecord(event.properties?.error ?? event.properties),
        }));
      };
      const onAbort = () => {
        cleanup();
        reject(abortError());
      };
      this.on("session.idle", onIdle);
      this.on("session.error", onError);
      this.on("message.error", onError);
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      removeAbort = () => signal?.removeEventListener("abort", onAbort);
      timer = setTimeout(() => {
        cleanup();
        reject(new EngineError(`等待 session.idle 超时: ${sessionId}`, { code: "ENGINE_IDLE_TIMEOUT" }));
      }, timeoutMs ?? this.idleTimeoutMs);
    });
    idle.catch(() => {});

    const body = {
      ...(model ? { model: { providerID: model.providerID, modelID: model.modelID } } : {}),
      ...(readOnly ? { agent: READ_ONLY_AGENT_NAME } : (agent ? { agent } : {})),
      ...(system ? { system } : {}),
      ...(readOnly ? { tools: READ_ONLY_TOOLS } : (tools && typeof tools === "object" ? { tools } : {})),
      parts: [{ type: "text", text }],
    };
    const request = this._call("POST", `/session/${encodeURIComponent(sessionId)}/message`, body, {
      projectId,
      signal,
      timeoutMs: timeoutMs ?? this.idleTimeoutMs,
    });
    const terminal = Promise.race([request, idle]);
    const pending = terminal
      .then(async (response) => {
        if (!response || typeof response.ok !== "boolean") return this._result(sessionId);
        if (!response.ok || response.data?.info?.error) {
          throw new EngineError(engineMessage(response.data?.info?.error ?? response.data), {
            details: { status: response.status, data: response.data },
          });
        }
        if ((this.idleSequence.get(sessionId) ?? 0) === idleBefore) await idle;
        return this._result(sessionId, response.data);
      })
      .finally(() => cleanupIdle());
    if (idempotencyKey) this.logger.debug("engine.message", { sessionId, idempotencyKey });
    return pending;
  }

  _result(sessionId, responseData) {
    const session = this._session(sessionId);
    const texts = [...session.text.entries()]
      .filter(([key]) => session.messages.get(key.split(":")[0])?.role === "assistant")
      .map(([, text]) => text)
      .filter(Boolean);
    const responseText = responseData?.parts
      ?.filter((part) => part.type === "text")
      .map((part) => part.text)
      .filter(Boolean);
    return {
      text: (responseText?.length ? responseText : texts).join("\n").trim(),
      sessionId,
      eventCursor: session.cursor,
    };
  }

  /** @param {string} sessionId @param {{ projectId?: string, signal?: AbortSignal, timeoutMs?: number }} [options] */
  async abortSession(sessionId, { projectId, signal, timeoutMs } = {}) {
    if (!sessionId) return;
    await this._request("POST", `/session/${encodeURIComponent(sessionId)}/abort`, {}, { context: { projectId, signal, timeoutMs } });
  }

  /**
   * @param {string} sessionId
   * @param {string} permissionId
   * @param {string} response
   * @param {{ projectId?: string, signal?: AbortSignal, timeoutMs?: number, taskPermission?: boolean }} [options]
   */
  async replyPermission(sessionId, permissionId, response, { projectId, signal, timeoutMs, taskPermission } = {}) {
    await this._request(
      "POST",
      `/session/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(permissionId)}`,
      { response },
      { context: { projectId, signal, timeoutMs, taskPermission } },
    );
    const session = this._session(sessionId);
    session.permission = null;
  }

  /** @param {string} sessionId @param {*} model @param {{ projectId?: string, signal?: AbortSignal, timeoutMs?: number }} [options] */
  async summarize(sessionId, model, { projectId, signal, timeoutMs } = {}) {
    const data = await this._request("POST", `/session/${encodeURIComponent(sessionId)}/summarize`, {
      providerID: model?.providerID,
      modelID: model?.modelID,
    }, { context: { projectId, signal, timeoutMs } });
    return data;
  }

  /** @param {string} sessionId @param {{ projectId?: string, signal?: AbortSignal, timeoutMs?: number }} [options] */
  async getSessionMessages(sessionId, { projectId, signal, timeoutMs } = {}) {
    const data = await this._request("GET", `/session/${encodeURIComponent(sessionId)}/message`, undefined, {
      context: { projectId, signal, timeoutMs },
    });
    if (!Array.isArray(data)) throw new EngineError("会话消息格式无效");
    return data;
  }

  snapshot(sessionId) {
    const session = this._session(sessionId);
    return {
      status: session.status,
      error: session.error,
      permission: session.permission,
      eventCursor: session.cursor,
      messages: [...session.messages.values()],
    };
  }

  close() {
    this.eventSource?.off("event", this.sourceListener);
    this.removeAllListeners();
  }
}

module.exports = { OpenCodeEngineAdapter };
