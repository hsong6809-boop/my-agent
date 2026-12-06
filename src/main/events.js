const { EVENT_RECONNECT_DELAY_MS, EVENT_MAX_BYTES, EVENT_MAX_BUFFER_BYTES } = require("../shared/constants");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };
/** 字节预算吃紧时也不能丢的事件：丢了界面永久停在「思考中」 */
const PROTECTED_EVENT_TYPES = new Set(["session.idle"]);

function parseSseChunk(chunk) {
  const dataLines = [];
  let id = null;
  let event = "message";
  let retry = null;
  let hasField = false;
  let hasComment = false;
  const text = String(chunk).replace(/^\uFEFF/, "");
  for (const line of text.split(/\r\n|\r|\n/)) {
    if (!line) continue;
    if (line.startsWith(":")) {
      hasComment = true;
      continue;
    }
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") {
      dataLines.push(value);
      hasField = true;
    } else if (field === "id") {
      if (!value.includes("\u0000")) id = value;
      hasField = true;
    } else if (field === "event") {
      event = value || "message";
      hasField = true;
    } else if (field === "retry" && /^\d+$/.test(value)) {
      retry = Number(value);
      hasField = true;
    }
  }
  if (!hasField) return hasComment ? { id: null, event: "heartbeat", retry: null, data: null } : null;
  return { id, event, retry, data: dataLines.length ? dataLines.join("\n") : null };
}

class EventStream {
  /**
   * @param {object} options
   * @param {() => string} [options.getBaseUrl]
   * @param {() => Record<string, string>} [options.getHeaders]
   * @param {(data: *, meta: Record<string, *>) => boolean | void} [options.onEvent]
   * @param {(connected: boolean) => void} [options.onConnectionChange]
   * @param {(heartbeat: { projectId: string | null, at: number }) => void} [options.onHeartbeat]
   * @param {import("./lib/logger").LoggerLike} [options.logger]
   * @param {*} [options.metrics]
   * @param {string | null} [options.projectId]
   * @param {number} [options.reconnectDelayMs]
   * @param {number} [options.heartbeatTimeoutMs]
   * @param {number} [options.streamTimeoutMs]
   * @param {number} [options.bufferSize]
   * @param {number} [options.maxBufferBytes]
   * @param {number} [options.maxEventBytes]
   * @param {typeof fetch} [options.fetchImpl]
   * @param {(ms: number) => Promise<void>} [options.sleepImpl]
   */
  constructor({
    getBaseUrl,
    getHeaders = () => ({}),
    onEvent,
    onConnectionChange,
    onHeartbeat,
    logger = silentLogger,
    metrics = null,
    projectId = null,
    reconnectDelayMs = EVENT_RECONNECT_DELAY_MS,
    heartbeatTimeoutMs = 45000,
    streamTimeoutMs = 30 * 60 * 1000,
    bufferSize = 1000,
    maxEventBytes = EVENT_MAX_BYTES,
    maxBufferBytes = EVENT_MAX_BUFFER_BYTES,
    fetchImpl = globalThis.fetch,
    sleepImpl = sleep,
  } = {}) {
    this.getBaseUrl = getBaseUrl;
    this.getHeaders = getHeaders;
    this.onEvent = onEvent;
    this.onConnectionChange = onConnectionChange;
    this.onHeartbeat = onHeartbeat;
    this.logger = logger;
    this.metrics = metrics;
    this.projectId = projectId;
    this.reconnectDelayMs = reconnectDelayMs;
    this.retryDelayMs = reconnectDelayMs;
    this.heartbeatTimeoutMs = heartbeatTimeoutMs;
    this.streamTimeoutMs = streamTimeoutMs;
    this.bufferSize = bufferSize;
    this.maxEventBytes = maxEventBytes;
    this.maxBufferBytes = maxBufferBytes;
    /** 缓冲里所有事件占用的字节数，append 时累加、淘汰时扣减 */
    this.bufferBytes = 0;
    this.fetchImpl = fetchImpl;
    this.sleepImpl = sleepImpl;
    this.controller = null;
    this.closed = true;
    this.connected = false;
    this.attempt = 0;
    this.runId = 0;
    this.sequence = 0;
    this.cursor = { id: null, seq: 0 };
    this.buffer = [];
    this.seenIds = new Map();
    this.heartbeatTimer = null;
    this.streamTimer = null;
    this.lastActivityAt = null;
    this.deliveryBlocked = false;
    /** 丢弃过超大事件后置真，用于触发一次快照自愈 */
    this.degraded = false;
  }

  start() {
    if (!this.closed) return;
    this.closed = false;
    const runId = ++this.runId;
    void this.#loop(runId);
  }

  stop() {
    this.closed = true;
    this.runId += 1;
    this.#setConnected(false);
    this.#clearTimers();
    this.controller?.abort();
    this.controller = null;
  }

  #setConnected(next) {
    if (this.connected === next) return;
    this.connected = next;
    this.onConnectionChange?.(next);
  }

  async #loop(runId) {
    while (!this.closed && runId === this.runId) {
      try {
        this.controller = new AbortController();
        this.#armStreamTimeout(runId);
        this.#armHeartbeat(runId);
        const headers = { Accept: "text/event-stream", ...(this.getHeaders() ?? {}) };
        if (this.cursor.id !== null) headers["Last-Event-ID"] = this.cursor.id;
        const response = await this.fetchImpl(`${this.getBaseUrl()}/event`, {
          method: "GET",
          headers,
          signal: this.controller.signal,
          redirect: "error",
        });
        if (!response.ok || !response.body) {
          await response.body?.cancel?.();
          throw new Error(`HTTP ${response.status}`);
        }
        if (this.closed || runId !== this.runId) {
          await response.body.cancel?.();
          return;
        }
        this.attempt = 0;
        this.#setConnected(true);
        this.#replay(runId);
        this.#armHeartbeat(runId);
        await this.#consume(response.body, runId);
      } catch (err) {
        if (!this.closed && runId === this.runId) {
          this.logger.warn("event stream disconnected", {
            event: "sse.reconnect",
            projectId: this.projectId,
            status: 0,
            reason: String(err?.message ?? err),
            cursor: this.cursor,
          });
        }
      }
      if (this.closed || runId !== this.runId) return;
      this.#clearTimers();
      this.#setConnected(false);
      const delay = Math.min(this.retryDelayMs * 2 ** this.attempt, 15000);
      this.attempt += 1;
      await this.sleepImpl(delay);
    }
  }

  async #consume(body, runId) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (!this.closed && runId === this.runId) {
        const { value, done } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = /\r\n\r\n|\r\n\n|\n\r\n|\n\n|\r\r/.exec(buffer))) {
          const chunk = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          const eventBytes = Buffer.byteLength(chunk, "utf8");
          if (eventBytes > this.maxEventBytes) this.#dropOversizedEvent(eventBytes);
          else this.#handleChunk(chunk, runId);
        }
        if (Buffer.byteLength(buffer, "utf8") > this.maxEventBytes) {
          this.#dropOversizedEvent(Buffer.byteLength(buffer, "utf8"));
          buffer = "";
        }
      }
      if (buffer.trim()) this.#handleChunk(buffer, runId);
    } finally {
      reader.releaseLock?.();
    }
  }

  #dropOversizedEvent(size) {
    this.logger.warn("SSE event exceeded limit; dropping oversized fragment", {
      event: "sse.event_too_large",
      projectId: this.projectId,
      status: 413,
      detail: `${size} > ${this.maxEventBytes}`,
    });
    if (this.degraded) return;
    this.degraded = true;
    const sequence = ++this.sequence;
    this.onEvent?.({ type: "engine.degraded", properties: { projectId: this.projectId, reason: "oversized-event" } }, {
      sequence,
      id: `local:degraded:${sequence}`,
      sseId: null,
      event: "degraded",
      retry: null,
      data: null,
    });
  }

  #handleChunk(chunk, runId) {
    if (this.closed || runId !== this.runId) return;
    this.lastActivityAt = Date.now();
    this.#armHeartbeat(runId);
    const parsed = parseSseChunk(chunk);
    if (!parsed) return;
    if (parsed.retry !== null) this.retryDelayMs = Math.max(1, Math.min(parsed.retry, 15000));
    if (parsed.data === null) {
      if (chunk.trimStart().startsWith(":") || parsed.event === "heartbeat") {
        this.logger.debug("event stream heartbeat", {
          event: "sse.heartbeat",
          projectId: this.projectId,
        });
        this.onHeartbeat?.({ projectId: this.projectId, at: this.lastActivityAt });
      }
      return;
    }
    let payload;
    try {
      payload = JSON.parse(parsed.data);
    } catch (err) {
      this.logger.warn("invalid SSE JSON", {
        event: "sse.bad_json",
        projectId: this.projectId,
        id: parsed.id,
        error: err.message,
      });
      return;
    }
    if (parsed.id !== null && this.seenIds.has(parsed.id)) {
      this.logger.debug("duplicate SSE event", {
        event: "sse.duplicate",
        projectId: this.projectId,
        id: parsed.id,
      });
      return;
    }
    const entry = {
      sequence: ++this.sequence,
      id: parsed.id ?? `local:${this.projectId ?? "project"}:${this.sequence}`,
      sseId: parsed.id,
      event: parsed.event,
      retry: parsed.retry,
      data: payload,
      bytes: Buffer.byteLength(parsed.data, "utf8"),
    };
    if (parsed.id !== null) this.seenIds.set(parsed.id, entry.sequence);
    this.buffer.push(entry);
    this.bufferBytes += entry.bytes;
    this.#prune();
    if (!this.deliveryBlocked) this.#deliver(entry);
  }

  #deliver(entry) {
    if (entry.sequence <= this.cursor.seq) return true;
    const delivered = this.onEvent?.(entry.data, entry) !== false;
    if (delivered) {
      this.cursor = { id: entry.sseId ?? this.cursor.id, seq: entry.sequence };
    } else {
      this.deliveryBlocked = true;
    }
    return delivered;
  }

  #replay(runId) {
    if (this.closed || runId !== this.runId) return 0;
    let replayed = 0;
    for (const entry of this.buffer) {
      if (entry.sequence <= this.cursor.seq) continue;
      if (!this.#deliver(entry)) break;
      replayed += 1;
    }
    if (!this.buffer.some((entry) => entry.sequence > this.cursor.seq)) this.deliveryBlocked = false;
    if (replayed) this.logger.info("replayed buffered events", {
      event: "sse.replay",
      projectId: this.projectId,
      status: 200,
      count: replayed,
    });
    return replayed;
  }

  replay() {
    return this.#replay(this.runId);
  }

  pendingEvents() {
    return this.buffer.filter((entry) => entry.sequence > this.cursor.seq).map((entry) => ({ ...entry }));
  }

  #prune() {
    while (this.buffer.length > this.bufferSize) this.#evictAt(0);
    if (this.bufferBytes > this.maxBufferBytes) this.#pruneByBytes();
    while (this.seenIds.size > this.bufferSize) {
      const oldest = this.seenIds.keys().next().value;
      this.seenIds.delete(oldest);
    }
  }

  /**
   * 字节超预算：先淘汰已投递给全部订阅者的事件，再淘汰最旧的未投递事件。
   * 丢未投递事件时必须广播一次 engine.degraded 让渲染层重拉快照，且绝不断流。
   */
  #pruneByBytes() {
    let dropped = 0;
    while (this.bufferBytes > this.maxBufferBytes && this.buffer.length > 1) {
      const delivered = this.buffer.findIndex((entry) => entry.sequence <= this.cursor.seq);
      if (delivered >= 0) {
        this.#evictAt(delivered);
        continue;
      }
      // 已投递的淘汰完了：丢最旧的未投递事件，但保留最新一条和 session.idle
      const candidate = this.buffer.findIndex(
        (entry, index) => index < this.buffer.length - 1 && !PROTECTED_EVENT_TYPES.has(entry.data?.type),
      );
      if (candidate < 0) break;
      this.#evictAt(candidate);
      dropped += 1;
    }
    if (dropped > 0) this.#broadcastBufferOverflow(dropped);
  }

  #evictAt(index) {
    const [removed] = this.buffer.splice(index, 1);
    if (!removed) return null;
    this.bufferBytes = Math.max(0, this.bufferBytes - (removed.bytes ?? 0));
    if (removed.sseId !== null && this.seenIds.get(removed.sseId) === removed.sequence) {
      this.seenIds.delete(removed.sseId);
    }
    return removed;
  }

  #broadcastBufferOverflow(dropped) {
    this.logger.warn("SSE buffer over byte budget; dropped undelivered events", {
      event: "sse.buffer_overflow",
      projectId: this.projectId,
      status: 200,
      detail: `${this.bufferBytes} > ${this.maxBufferBytes}`,
      dropped,
    });
    const sequence = ++this.sequence;
    this.onEvent?.(
      { type: "engine.degraded", properties: { projectId: this.projectId, reason: "buffer-overflow", dropped } },
      { sequence, id: `local:degraded:${sequence}`, sseId: null, event: "degraded", retry: null, data: null, bytes: 0 },
    );
  }

  #armHeartbeat(runId) {
    clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = setTimeout(() => {
      if (this.closed || runId !== this.runId) return;
      this.logger.warn("event stream heartbeat timeout", {
        event: "sse.heartbeat_timeout",
        projectId: this.projectId,
        durationMs: this.heartbeatTimeoutMs,
      });
      this.controller?.abort();
    }, this.heartbeatTimeoutMs);
    this.heartbeatTimer.unref?.();
  }

  #armStreamTimeout(runId) {
    clearTimeout(this.streamTimer);
    this.streamTimer = null;
    // 0/负数 = 不限寿命，只在心跳超时时重连
    if (!(this.streamTimeoutMs > 0)) return;
    this.streamTimer = setTimeout(() => {
      if (this.closed || runId !== this.runId) return;
      this.logger.warn("event stream lifetime timeout", {
        event: "sse.stream_timeout",
        projectId: this.projectId,
        durationMs: this.streamTimeoutMs,
      });
      this.controller?.abort();
    }, this.streamTimeoutMs);
    this.streamTimer.unref?.();
  }

  #clearTimers() {
    clearTimeout(this.heartbeatTimer);
    clearTimeout(this.streamTimer);
    this.heartbeatTimer = null;
    this.streamTimer = null;
  }
}

module.exports = { EventStream, parseSseChunk };
