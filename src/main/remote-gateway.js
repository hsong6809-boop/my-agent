const http = require("http");
const https = require("https");
const crypto = require("crypto");
const { AtomicJsonStore } = require("./lib/atomic-json");
const { AppError } = require("./lib/errors");
const { spkiSha256 } = require("./mobile/tls-certificate");
const {
  ALL_PROJECTS,
  DEFAULT_DEVICE_SCOPE,
  EMPTY_DEVICE_SCOPE,
  normalizeDeviceScope,
  cloneDeviceScope,
  deviceAllows,
} = require("./mobile/device-scope");

const MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_PAIR_RATE_LIMIT = Object.freeze({ windowMs: 60_000, maxPerIp: 20, maxPerDevice: 5, maxGlobal: 60 });

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("base64url");
}

function signScope(payload, secret) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
  return `ld1.${encoded}.${signature}`;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {});
      } catch {
        reject(new Error("JSON 格式错误"));
      }
    });
    req.on("error", reject);
  });
}

const PAGE = `<!doctype html>
<html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>lian code 远程任务</title>
<style>body{font:15px system-ui;max-width:760px;margin:24px auto;padding:0 16px;background:#fafafa;color:#18181b}input,button,textarea{font:inherit;padding:8px;margin:4px 0}input,textarea{width:100%;box-sizing:border-box}pre{whitepace:pre-wrap;background:#fff;border:1px solid #ddd;padding:12px;border-radius:8px}.row{display:flex;gap:8px;flex-wrap:wrap}</style>
<h1>lian code 远程任务</h1>
<p>默认只读。输入本机生成的访问令牌。</p>
<input id="token" type="password" placeholder="访问令牌"><button onclick="load()">连接</button>
<div id="list"></div>
<script>
const $=s=>document.querySelector(s); let token='';
async function api(path,options={}){const r=await fetch(path,{...options,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'}});const d=await r.json();if(!r.ok)throw new Error(d.error||r.status);return d}
async function load(){token=$('#token').value.trim();try{const tasks=await api('/tasks');$('#list').innerHTML='<pre>'+escapeHtml(JSON.stringify(tasks,null,2))+'</pre>'}catch(e){$('#list').innerHTML='<pre>'+escapeHtml(e.message)+'</pre>'}}
function escapeHtml(s){return String(s).replace(/[&<>]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c]))}
</script></html>`;

class RemoteGateway {
  /**
   * @param {{ host?: string, port?: number, token?: string, allowApprovals?: boolean, approvalToken?: string, deviceStorePath?: string, taskService?: *, logger?: import("./lib/logger").LoggerLike, pairRateLimit?: { windowMs?: number, maxPerIp?: number, maxPerDevice?: number, maxGlobal?: number }, tls?: { key: string | Buffer, cert: string | Buffer }, onRevokeDevice?: (deviceId: string) => void, apiExtensions?: Array<{ name?: string, match: (method: string, pathname: string) => boolean, handle: (req: import("http").IncomingMessage, res: import("http").ServerResponse, ctx: { url: URL }) => Promise<void> }> }} [options]
   */
  constructor({ host = "127.0.0.1", port = 0, token, allowApprovals = false, approvalToken, deviceStorePath, taskService, logger, pairRateLimit = {}, tls = null, apiExtensions, onRevokeDevice = null } = {}) {
    this.host = host;
    this.port = port;
    this.tls = tls;
    if (tls && ((typeof tls.key !== "string" && !Buffer.isBuffer(tls.key)) || (typeof tls.cert !== "string" && !Buffer.isBuffer(tls.cert)))) {
      throw new AppError("REMOTE_TLS_INVALID", "远程网关 TLS 配置缺少 key/cert", { status: 400 });
    }
    this.scheme = tls ? "https" : "http";
    this.certificateSha256 = tls ? spkiSha256(tls.cert) : null;
    this.token = typeof token === "string" && token.length >= 32 ? token : crypto.randomBytes(32).toString("base64url");
    this.allowApprovals = allowApprovals === true;
    this.approvalToken = this.allowApprovals ? approvalToken || crypto.randomBytes(32).toString("base64url") : null;
    this.taskService = taskService;
    this.logger = logger;
    // 扩展路由（如手机端 /mobile/*）在主令牌校验之前接管自己的鉴权
    this.apiExtensions = Array.isArray(apiExtensions) ? apiExtensions : [];
    this.onRevokeDevice = onRevokeDevice;
    this.server = null;
    this.pairRateLimit = { ...DEFAULT_PAIR_RATE_LIMIT, ...pairRateLimit };
    for (const [name, value] of Object.entries(this.pairRateLimit)) {
      if (!Number.isSafeInteger(value) || value < 1) throw new AppError("PAIR_RATE_LIMIT_INVALID", `${name} 必须是有效正整数`, { status: 400 });
    }
    this.pairRates = { global: new Map(), ip: new Map(), device: new Map() };
    this.pairReservations = new WeakMap();
    this.nextPairRatePrune = 0;
    this.deviceStore = deviceStorePath ? new AtomicJsonStore(deviceStorePath, { version: 1, devices: [] }) : null;
    const stored = this.deviceStore?.read().devices ?? [];
    let migrated = false;
    this.devices = new Map(stored.map((device) => {
      const entry = { ...device };
      try {
        entry.scope = normalizeDeviceScope(device.scope ?? EMPTY_DEVICE_SCOPE);
      } catch {
        entry.scope = cloneDeviceScope(EMPTY_DEVICE_SCOPE);
      }
      entry.scopeVersion = device.scopeVersion ?? 1;
      if (!device.scope || !Number.isSafeInteger(device.scopeVersion)) migrated = true;
      if (entry.token) {
        entry.tokenHash = hashToken(entry.token);
        delete entry.token;
        migrated = true;
      }
      return [entry.id, entry];
    }));
    if (migrated) this._persistDevices();
  }

  _persistDevices() {
    this.deviceStore?.write({ version: 1, devices: [...this.devices.values()] });
  }

  async start() {
    if (this.server) return { ok: true, port: this.port, token: this.token, scheme: this.scheme, certificateSha256: this.certificateSha256 };
    const handler = (req, res) => void this.handle(req, res);
    this.server = this.tls ? https.createServer(this.tls, handler) : http.createServer(handler);
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.port, this.host, /** @type {() => void} */ (resolve));
    });
    this.port = /** @type {import("net").AddressInfo} */ (this.server.address()).port;
    this.logger?.info("remote gateway started", { host: this.host, port: this.port, scheme: this.scheme });
    return { ok: true, port: this.port, token: this.token, scheme: this.scheme, certificateSha256: this.certificateSha256 };
  }

  async stop() {
    const server = this.server;
    if (!server) return;
    this.server = null;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  pairDevice(deviceId, name = "", scope = DEFAULT_DEVICE_SCOPE) {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(deviceId)) throw new Error("deviceId 不合法");
    if (!this.devices.has(deviceId) && this.devices.size >= 10) throw new Error("设备数量已达上限");
    const normalizedScope = normalizeDeviceScope(scope);
    if (!this.allowApprovals) {
      normalizedScope.actions = normalizedScope.actions.filter((action) => !["approve", "reject"].includes(action));
      normalizedScope.capabilities = normalizedScope.capabilities.filter((capability) => !["tasks.decide", "permissions.reply"].includes(capability));
    }
    const previous = this.devices.get(deviceId);
    if (previous) this.onRevokeDevice?.(deviceId);
    const scopeVersion = (previous?.scopeVersion ?? 0) + 1;
    const payload = { v: 1, id: deviceId, scope: normalizedScope, scopeVersion, nonce: crypto.randomBytes(16).toString("base64url") };
    const token = signScope(payload, this.token);
    const device = {
      id: deviceId,
      name: String(name).slice(0, 100),
      tokenHash: hashToken(token),
      scope: normalizedScope,
      scopeVersion,
      createdAt: new Date().toISOString(),
    };
    this.devices.set(deviceId, device);
    this._persistDevices();
    return { ...device, scope: cloneDeviceScope(normalizedScope), token };
  }

  authenticateDevice(deviceId, token) {
    if (typeof deviceId !== "string" || typeof token !== "string" || token.length > 8192) return null;
    const device = this.devices.get(deviceId);
    if (!device || !safeEqual(hashToken(token), device.tokenHash ?? "")) return null;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== "ld1") return null;
    const [, encoded, signature] = parts;
    const expected = crypto.createHmac("sha256", this.token).update(encoded).digest("base64url");
    if (!safeEqual(signature, expected)) return null;
    try {
      const payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
      if (payload.v !== 1 || payload.id !== deviceId || (payload.scopeVersion ?? 1) !== device.scopeVersion || JSON.stringify(payload.scope) !== JSON.stringify(device.scope)) return null;
    } catch {
      return null;
    }
    return device;
  }

  /** @param {{ projectId?: string, action?: string, capability?: string }} [options] */
  authorizeDevice(device, options = {}) {
    const { projectId, action, capability } = options;
    if (!this.allowApprovals && (action === "approve" || action === "reject" || capability === "tasks.decide" || capability === "permissions.reply")) {
      throw new AppError("REMOTE_APPROVALS_DISABLED", "远程审批已关闭", { status: 403 });
    }
    const scope = device?.scope ?? EMPTY_DEVICE_SCOPE;
    if (!deviceAllows(scope, { projectId, action, capability })) {
      throw new AppError("DEVICE_SCOPE_DENIED", "设备授权范围不足", { status: 403 });
    }
    return true;
  }

  /**
   * projectId 缺省时判定“是否拥有全部项目权限”(scope 含通配),
   * 而不是无条件放行——否则受限设备会借无项目事件绕过项目边界。
   */
  deviceAllowsProject(device, projectId) {
    const scope = device?.scope ?? EMPTY_DEVICE_SCOPE;
    if (projectId === undefined || projectId === null) {
      return scope.projectIds.includes(ALL_PROJECTS);
    }
    return deviceAllows(scope, { projectId });
  }

  _takePairRate(bucket, key, limit, now) {
    const recent = (bucket.get(key) ?? []).filter((time) => time > now - this.pairRateLimit.windowMs);
    if (recent.length >= limit) {
      const error = Object.assign(new AppError("PAIRING_RATE_LIMITED", "配对尝试过于频繁，请稍后重试", { status: 429 }), {
        retryAfterSeconds: Math.max(1, Math.ceil((recent[0] + this.pairRateLimit.windowMs - now) / 1000)),
      });
      throw error;
    }
    recent.push(now);
    bucket.set(key, recent);
  }

  _prunePairRates(now) {
    if (now < this.nextPairRatePrune) return;
    this.nextPairRatePrune = now + this.pairRateLimit.windowMs;
    for (const bucket of Object.values(this.pairRates)) {
      for (const [key, times] of bucket) {
        const recent = times.filter((time) => time > now - this.pairRateLimit.windowMs);
        if (recent.length) bucket.set(key, recent);
        else bucket.delete(key);
      }
    }
  }

  rateLimitPairing(req, deviceId) {
    const now = Date.now();
    this._prunePairRates(now);
    let reservation = this.pairReservations.get(req);
    if (!reservation) {
      this._takePairRate(this.pairRates.global, "all", this.pairRateLimit.maxGlobal, now);
      const address = String(req.socket?.remoteAddress ?? "unknown").replace(/^::ffff:/i, "");
      this._takePairRate(this.pairRates.ip, address, this.pairRateLimit.maxPerIp, now);
      reservation = { devices: new Set() };
      this.pairReservations.set(req, reservation);
    }
    if (typeof deviceId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(deviceId) && !reservation.devices.has(deviceId)) {
      this._takePairRate(this.pairRates.device, deviceId, this.pairRateLimit.maxPerDevice, now);
      reservation.devices.add(deviceId);
    }
  }

  revokeDevice(deviceId) {
    const removed = this.devices.delete(deviceId);
    if (removed) {
      this._persistDevices();
      this.onRevokeDevice?.(deviceId);
    }
    return removed;
  }

  isAdmin(req) {
    return this.allowApprovals && Boolean(this.approvalToken) && safeEqual(req.headers["x-approval-token"] || "", this.approvalToken);
  }

  async handle(req, res) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    const url = new URL(req.url, "http://localhost");
    if (req.method === "POST" && (url.pathname === "/devices" || url.pathname === "/mobile/pair")) {
      try {
        this.rateLimitPairing(req, req.headers["x-device-id"]);
      } catch (err) {
        if (err?.retryAfterSeconds) res.setHeader("Retry-After", String(err.retryAfterSeconds));
        res.writeHead(err?.status ?? 429);
        res.end(JSON.stringify({ error: String(err?.message ?? err), code: err?.code ?? "PAIRING_RATE_LIMITED" }));
        return;
      }
    }
    if (req.method === "GET" && url.pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(PAGE);
      return;
    }
    for (const extension of this.apiExtensions) {
      if (extension.match(req.method ?? "GET", url.pathname)) {
        try {
          await extension.handle(req, res, { url });
        } catch (err) {
          if (!res.headersSent) {
            res.writeHead(err?.status >= 400 && err?.status < 600 ? err.status : 500);
          }
          if (!res.writableEnded) {
            res.end(JSON.stringify({ error: String(err?.message ?? err) }));
          }
        }
        return;
      }
    }
    if (!safeEqual(req.headers.authorization || "", `Bearer ${this.token}`)) {
      res.writeHead(401);
      res.end(JSON.stringify({ error: "未授权" }));
      return;
    }
    try {
      if (req.method === "GET" && url.pathname === "/health") {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "GET" && url.pathname === "/tasks") {
        res.end(JSON.stringify(await this.taskService.list()));
        return;
      }
      if (req.method === "POST" && url.pathname === "/devices") {
        if (!this.isAdmin(req)) {
          res.writeHead(403);
          res.end(JSON.stringify({ error: "设备管理需要管理员令牌" }));
          return;
        }
        const body = await readJson(req);
        this.rateLimitPairing(req, body?.deviceId);
        res.end(JSON.stringify(this.pairDevice(body.deviceId, body.name, body.scope)));
        return;
      }
      const deviceMatch = /^\/devices\/([^/]+)$/.exec(url.pathname);
      if (req.method === "DELETE" && deviceMatch) {
        if (!this.isAdmin(req)) {
          res.writeHead(403);
          res.end(JSON.stringify({ error: "设备管理需要管理员令牌" }));
          return;
        }
        res.end(JSON.stringify({ ok: this.revokeDevice(deviceMatch[1]) }));
        return;
      }
      const match = /^\/tasks\/([^/]+)(?:\/(approve|reject))?$/.exec(url.pathname);
      if (match && req.method === "GET") {
        res.end(JSON.stringify(await this.taskService.get(match[1])));
        return;
      }
      if (match && req.method === "POST" && match[2]) {
        const deviceId = req.headers["x-device-id"];
        const deviceToken = req.headers["x-device-token"];
        const device = this.authenticateDevice(deviceId, deviceToken);
        if (!this.allowApprovals || !this.approvalToken || !device || !safeEqual(req.headers["x-approval-token"] || "", this.approvalToken)) {
          res.writeHead(403);
          res.end(JSON.stringify({ error: "远程审批未授权" }));
          return;
        }
        this.authorizeDevice(device, { action: match[2], capability: "tasks.decide" });
        const task = await this.taskService.get(match[1]);
        if (!task) {
          res.writeHead(404);
          res.end(JSON.stringify({ error: "任务不存在" }));
          return;
        }
        if (typeof task.projectId !== "string" || !/^prj_[a-f0-9]{12}$/.test(task.projectId)) {
          res.writeHead(403);
          res.end(JSON.stringify({ error: "任务项目授权无法确认", code: "TASK_PROJECT_UNKNOWN" }));
          return;
        }
        this.authorizeDevice(device, { projectId: task.projectId });
        const body = await readJson(req);
        res.end(JSON.stringify(await this.taskService.decide(match[1], match[2], body)));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: "不存在" }));
    } catch (err) {
      const status = err?.status >= 400 && err?.status < 600 ? err.status : 400;
      if (err?.retryAfterSeconds) res.setHeader("Retry-After", String(err.retryAfterSeconds));
      res.writeHead(status);
      res.end(JSON.stringify({ error: String(err?.message ?? err), code: err?.code ?? "BAD_REQUEST" }));
    }
  }
}

module.exports = { RemoteGateway, hashToken };
