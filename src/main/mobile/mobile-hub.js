const crypto = require("crypto");
const { DEFAULT_DEVICE_SCOPE, normalizeDeviceScope } = require("./device-scope");

const PAIRING_TTL_MS = 2 * 60 * 1000;
const MAX_PENDING_PAIRINGS = 3;
const MAX_PAIR_FAILURES = 5;
const DEFAULT_BUFFER_SIZE = 1000;
const HEARTBEAT_INTERVAL_MS = 15 * 1000;

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function randomId(bytes = 12) {
  return crypto.randomBytes(bytes).toString("base64url");
}

/**
 * 手机端事件枢纽：引擎事件扇出给 SSE 客户端 + 一次性配对码管理。
 *
 * 事件缓冲沿用主进程 EventStream 的思路：手机断线重连时带 Last-Event-ID
 * 补发缓冲内的事件，避免长时间断线丢失中间状态。
 */
class MobileHub {
  /**
   * @param {{ logger?: *, bufferSize?: number, heartbeatIntervalMs?: number }} [options]
   */
  constructor({ logger = silentLogger, bufferSize = DEFAULT_BUFFER_SIZE, heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS } = {}) {
    this.logger = logger;
    this.bufferSize = bufferSize;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    /** @type {Map<string, { res: import("http").ServerResponse, afterSeq: number, shouldPublish?: (payload: *) => boolean, deviceId?: string | null }>} */
    this.clients = new Map();
    /** @type {Array<{ seq: number, payload: * }>} */
    this.buffer = [];
    this.seq = 0;
    /** @type {Map<string, { code: string, createdAt: number, expiresAt: number, failures: number, deviceName?: string, scope: * }>} */
    this.pairings = new Map();
    this.heartbeatTimer = null;
    this.startedAt = Date.now();
  }

  start() {
    if (this.heartbeatTimer) return;
    this.heartbeatTimer = setInterval(() => {
      if (!this.clients.size) return;
      for (const client of this.clients.values()) {
        this.#write(client, ": ping\n\n");
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  stop() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const [id, client] of this.clients) {
      try {
        client.res.end();
      } catch {}
      this.clients.delete(id);
    }
    this.pairings.clear();
  }

  get clientCount() {
    return this.clients.size;
  }

  disconnectDevice(deviceId) {
    for (const [id, client] of this.clients) {
      if (client.deviceId !== deviceId) continue;
      this.clients.delete(id);
      try {
        client.res.end();
      } catch {}
    }
  }

  /**
   * 主进程事件出口统一接到这里（sendToRenderer 同形 payload）。
   * @param {{ type: string, properties?: * }} payload
   */
  publish(payload) {
    if (!payload || typeof payload !== "object") return;
    const seq = ++this.seq;
    const entry = { seq, payload };
    this.buffer.push(entry);
    while (this.buffer.length > this.bufferSize) this.buffer.shift();
    for (const client of this.clients.values()) {
      this.#writeEntry(client, entry);
    }
  }

  /**
   * 挂载 SSE 客户端。since/Last-Event-ID 之前的缓冲事件先补发。
   * initialEvent 为接入时的状态快照（如引擎连接状态），不占事件序号、不进缓冲。
   * @param {import("http").IncomingMessage} req
   * @param {import("http").ServerResponse} res
   * @param {{ shouldPublish?: (payload: *) => boolean, initialEvent?: *, deviceId?: string | null }} [options]
   */
  attachStream(req, res, { shouldPublish, initialEvent, deviceId = null } = {}) {
    const url = new URL(req.url ?? "/mobile/stream", "http://localhost");
    const sinceRaw = url.searchParams.get("since") ?? req.headers["last-event-id"];
    const since = Number.parseInt(Array.isArray(sinceRaw) ? sinceRaw[0] : sinceRaw ?? "", 10);
    const afterSeq = Number.isFinite(since) && since >= 0 ? since : this.seq;

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    req.socket.setKeepAlive?.(true, 30_000);
    req.on("error", () => {});

    const id = randomId(8);
    const client = { res, afterSeq, shouldPublish, deviceId };
    // 补发断线期间缓冲的事件；缓冲太旧（已被裁剪）就从当前开始
    const replayable = this.buffer.filter((entry) => entry.seq > afterSeq && (!shouldPublish || shouldPublish(entry.payload)));
    const fromSeq = replayable.length ? replayable[0].seq : this.seq + 1;
    client.afterSeq = fromSeq - 1;
    this.#write(client, `retry: 3000\n\n`);
    if (initialEvent !== undefined && (!shouldPublish || shouldPublish(initialEvent))) {
      // 不带 id：不推进客户端游标，纯状态快照（手机晚于引擎状态变更连入也能立刻知道）
      this.#write(client, `event: engine\ndata: ${JSON.stringify(initialEvent)}\n\n`);
    }
    for (const entry of replayable) {
      if (entry.seq <= client.afterSeq) continue;
      this.#writeEntry(client, entry);
    }
    this.clients.set(id, client);
    this.logger.info("mobile stream attached", {
      event: "mobile.stream_attached",
      clientId: id,
      afterSeq,
      replayed: replayable.length,
      clients: this.clients.size,
    });
    res.on("close", () => {
      this.clients.delete(id);
      this.logger.info("mobile stream detached", {
        event: "mobile.stream_detached",
        clientId: id,
        clients: this.clients.size,
      });
    });
  }

  /**
   * 生成一次性配对码。二维码不包含配对码，配对码由用户在手机上手动输入。
   * v2 二维码携带 scheme 与证书 SPKI SHA-256 指纹（fp），手机端必须按指纹绑定校验 TLS。
   * @param {{ host: string, port: number, name: string, scheme?: string, certificateSha256?: string | null, remoteHost?: string | null, remotePort?: number | null }} endpoint
   */
  startPairing(endpoint, scope = DEFAULT_DEVICE_SCOPE) {
    this.#prunePairings();
    if (this.pairings.size >= MAX_PENDING_PAIRINGS) {
      /** @type {Error & { status?: number }} */
      const error = new Error("已有配对请求待确认，请等待其过期后重试");
      error.status = 429;
      throw error;
    }
    const pairId = randomId(9);
    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
    const now = Date.now();
    this.pairings.set(pairId, {
      code,
      createdAt: now,
      expiresAt: now + PAIRING_TTL_MS,
      failures: 0,
      scope: normalizeDeviceScope(scope),
    });
    const params = new URLSearchParams({
      v: "2",
      host: endpoint.host,
      port: String(endpoint.port),
      name: endpoint.name,
      id: pairId,
    });
    if (endpoint.scheme) params.set("scheme", endpoint.scheme);
    if (endpoint.certificateSha256) params.set("fp", endpoint.certificateSha256);
    // 备用地址：手机在外网（已加入同一 Tailscale/ZeroTier 组网）时优先尝试
    if (endpoint.remoteHost && endpoint.remoteHost !== endpoint.host) {
      params.set("altHost", endpoint.remoteHost);
      params.set("altPort", String(endpoint.remotePort ?? endpoint.port));
    }
    const qr = `liancode://pair?${params.toString()}`;
    this.logger.info("mobile pairing started", {
      event: "mobile.pairing_started",
      pairId,
      scheme: endpoint.scheme ?? "http",
      expiresAt: new Date(now + PAIRING_TTL_MS).toISOString(),
    });
    return { pairId, code, expiresAt: now + PAIRING_TTL_MS, qr };
  }

  /**
   * 校验配对码并签发设备凭据（复用 RemoteGateway.pairDevice，磁盘只存 hash）。
   * pairId 缺省时（手动连接路径）按配对码反向匹配唯一的待配对请求。
   * @param {{ pairId?: string, code: string, deviceId: string, deviceName?: string }} input
   * @param {(deviceId: string, name: string, scope: *) => * } pairDevice
   */
  confirmPairing(input, pairDevice) {
    this.#prunePairings();
    const code = String(input.code ?? "").trim();
    let pairId = String(input.pairId ?? "");
    let pairing = pairId ? this.pairings.get(pairId) : null;
    if (!pairing) {
      const candidates = [...this.pairings.entries()].filter(([, item]) => item.code === code);
      if (candidates.length > 1) {
        throw pairingError("PAIRING_AMBIGUOUS", "当前有多个配对请求待确认，请通过扫码配对");
      }
      if (candidates.length === 1) {
        pairId = candidates[0][0];
        pairing = candidates[0][1];
      }
    }
    if (!pairing) {
      throw pairingError("PAIRING_NOT_FOUND", "配对请求不存在或已过期，请在电脑端重新发起");
    }
    if (pairing.expiresAt <= Date.now()) {
      this.pairings.delete(pairId);
      throw pairingError("PAIRING_EXPIRED", "配对码已过期，请在电脑端重新发起");
    }
    if (code !== pairing.code) {
      pairing.failures += 1;
      this.logger.warn("mobile pairing code mismatch", {
        event: "mobile.pairing_failed",
        pairId,
        failures: pairing.failures,
      });
      if (pairing.failures >= MAX_PAIR_FAILURES) {
        this.pairings.delete(pairId);
        throw pairingError("PAIRING_INVALIDATED", "配对码错误次数过多，本次配对已作废");
      }
      throw pairingError("PAIRING_CODE_MISMATCH", "配对码不正确");
    }
    const device = pairDevice(String(input.deviceId ?? ""), String(input.deviceName ?? "").slice(0, 100), pairing.scope);
    this.pairings.delete(pairId);
    this.logger.info("mobile pairing completed", {
      event: "mobile.paired",
      pairId,
      deviceId: device.id,
    });
    return device;
  }

  #prunePairings() {
    const now = Date.now();
    for (const [pairId, pairing] of this.pairings) {
      if (pairing.expiresAt <= now) this.pairings.delete(pairId);
    }
  }

  #write(client, text) {
    try {
      if (!client.res.writableEnded) client.res.write(text);
    } catch {
      // 客户端断开由 close 事件统一清理
    }
  }

  #writeEntry(client, entry) {
    if (entry.seq <= client.afterSeq) return;
    if (client.shouldPublish && !client.shouldPublish(entry.payload)) return;
    this.#write(
      client,
      `id: ${entry.seq}\nevent: engine\ndata: ${JSON.stringify(entry.payload)}\n\n`,
    );
    client.afterSeq = entry.seq;
  }
}

function pairingError(code, message, status = 403) {
  /** @type {Error & { code?: string, status?: number }} */
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

module.exports = { MobileHub, PAIRING_TTL_MS };
