const http = require("http");
const crypto = require("crypto");
const { AtomicJsonStore } = require("./lib/atomic-json");

const MAX_BODY_BYTES = 64 * 1024;

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("base64url");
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
   * @param {{ host?: string, port?: number, token?: string, allowApprovals?: boolean, approvalToken?: string, deviceStorePath?: string, taskService?: *, logger?: import("./lib/logger").LoggerLike }} [options]
   */
  constructor({ host = "127.0.0.1", port = 0, token, allowApprovals = false, approvalToken, deviceStorePath, taskService, logger } = {}) {
    this.host = host;
    this.port = port;
    this.token = typeof token === "string" && token.length >= 32 ? token : crypto.randomBytes(32).toString("base64url");
    this.allowApprovals = allowApprovals === true;
    this.approvalToken = this.allowApprovals ? approvalToken || crypto.randomBytes(32).toString("base64url") : null;
    this.taskService = taskService;
    this.logger = logger;
    this.server = null;
    this.deviceStore = deviceStorePath ? new AtomicJsonStore(deviceStorePath, { version: 1, devices: [] }) : null;
    const stored = this.deviceStore?.read().devices ?? [];
    let migrated = false;
    this.devices = new Map(stored.map((device) => {
      const entry = { ...device };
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
    if (this.server) return { ok: true, port: this.port, token: this.token };
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.port, this.host, /** @type {() => void} */ (resolve));
    });
    this.port = /** @type {import("net").AddressInfo} */ (this.server.address()).port;
    this.logger?.info("remote gateway started", { host: this.host, port: this.port });
    return { ok: true, port: this.port, token: this.token };
  }

  async stop() {
    const server = this.server;
    if (!server) return;
    this.server = null;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  pairDevice(deviceId, name = "") {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(deviceId)) throw new Error("deviceId 不合法");
    if (!this.devices.has(deviceId) && this.devices.size >= 10) throw new Error("设备数量已达上限");
    const token = crypto.randomBytes(32).toString("base64url");
    const device = {
      id: deviceId,
      name: String(name).slice(0, 100),
      tokenHash: hashToken(token),
      createdAt: new Date().toISOString(),
    };
    this.devices.set(deviceId, device);
    this._persistDevices();
    return { ...device, token };
  }

  revokeDevice(deviceId) {
    const removed = this.devices.delete(deviceId);
    this._persistDevices();
    return removed;
  }

  isAdmin(req) {
    return this.allowApprovals && Boolean(this.approvalToken) && safeEqual(req.headers["x-approval-token"] || "", this.approvalToken);
  }

  async handle(req, res) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    const url = new URL(req.url, "http://localhost");
    if (req.method === "GET" && url.pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(PAGE);
      return;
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
        res.end(JSON.stringify(this.pairDevice(body.deviceId, body.name)));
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
        const device = typeof deviceId === "string" ? this.devices.get(deviceId) : null;
        if (!this.allowApprovals || !this.approvalToken || !device || !safeEqual(req.headers["x-approval-token"] || "", this.approvalToken) || !safeEqual(hashToken(req.headers["x-device-token"] || ""), device.tokenHash ?? "")) {
          res.writeHead(403);
          res.end(JSON.stringify({ error: "远程审批未授权" }));
          return;
        }
        const body = await readJson(req);
        res.end(JSON.stringify(await this.taskService.decide(match[1], match[2], body)));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: "不存在" }));
    } catch (err) {
      res.writeHead(400);
      res.end(JSON.stringify({ error: String(err?.message ?? err) }));
    }
  }
}

module.exports = { RemoteGateway };
