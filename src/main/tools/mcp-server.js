const http = require("http");
const crypto = require("crypto");
const { Server } = require("@modelcontextprotocol/sdk/server/index.js");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const { ListToolsRequestSchema, CallToolRequestSchema } = require("@modelcontextprotocol/sdk/types.js");
const { AppError, errorEnvelope, normalizeError } = require("../lib/errors");
const { ToolRegistry } = require("./registry");
const { registerNativeTools } = require("./native-tools");

const DEFAULT_PERMISSIONS = ["tasks:read", "tasks:control", "memory:read", "memory:write", "profile:read", "profile:write", "project:read", "project:write", "http:request", "diagnostics:read", "browser:read", "browser:control"];
const quietLogger = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} };

function tokenEqual(provided, expected) {
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function sendJson(res, status, value, headers = {}) {
  if (res.writableEnded) return;
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(body);
}

function readJsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const timer = setTimeout(() => finish(new AppError("MCP_BODY_TIMEOUT", "MCP 请求体读取超时", { status: 408 })), 10_000);
    timer.unref?.();
    const cleanup = () => {
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(value);
    };
    const onData = (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        chunks.length = 0;
        finish(new AppError("MCP_BODY_TOO_LARGE", "MCP 请求体超过大小上限", { status: 413 }));
        req.resume();
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => {
      if (settled) return;
      try {
        const text = Buffer.concat(chunks, total).toString("utf8");
        finish(null, text ? JSON.parse(text) : undefined);
      } catch {
        finish(new AppError("MCP_BODY_INVALID", "MCP 请求体不是有效 JSON", { status: 400 }));
      }
    };
    const onError = (err) => finish(err);
    const onAborted = () => finish(new AppError("MCP_BODY_ABORTED", "MCP 请求体已中止", { status: 400 }));
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

function safeOrigin(value) {
  if (!value) return true;
  try {
    const origin = new URL(value);
    return ["http:", "https:"].includes(origin.protocol) && ["127.0.0.1", "localhost", "[::1]", "::1"].includes(origin.hostname);
  } catch {
    return false;
  }
}

function safeHost(value) {
  if (typeof value !== "string" || !value) return false;
  try {
    const host = new URL(`http://${value}`);
    return !host.username && !host.password && ["127.0.0.1", "localhost", "[::1]", "::1"].includes(host.hostname);
  } catch {
    return false;
  }
}

function toolResult(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  const result = { content: [{ type: "text", text }] };
  if (value && typeof value === "object" && !Array.isArray(value)) result.structuredContent = value;
  return result;
}

class McpHttpServer {
  /**
   * @param {object} options
   * @param {*} [options.registry]
   * @param {{ task?: *, memory?: *, http?: *, diagnostics?: * }} [options.services]
   * @param {string} [options.host]
   * @param {number} [options.port]
   * @param {string} [options.endpoint]
   * @param {string} [options.token]
   * @param {string[]} [options.permissions]
   * @param {(request: *) => Promise<boolean> | boolean} [options.approve]
   * @param {number} [options.maxRequestBodyBytes]
   * @param {import("../lib/logger").LoggerLike} [options.logger]
   */
  constructor({
    registry,
    services,
    host = "127.0.0.1",
    port = 0,
    endpoint = "/mcp",
    token = crypto.randomBytes(32).toString("hex"),
    permissions = DEFAULT_PERMISSIONS,
    approve,
    maxRequestBodyBytes = 1024 * 1024,
    logger = quietLogger,
  } = {}) {
    if (!["127.0.0.1", "::1"].includes(host)) {
      throw new AppError("MCP_BIND_BLOCKED", "MCP 服务只能监听 loopback", { status: 400 });
    }
    if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
      throw new AppError("MCP_PORT_INVALID", "MCP 端口不合法", { status: 400 });
    }
    if (!endpoint.startsWith("/") || endpoint.includes("?") || endpoint.includes("#")) {
      throw new AppError("MCP_ENDPOINT_INVALID", "MCP endpoint 不合法", { status: 400 });
    }
    if (typeof token !== "string" || token.length < 32 || /\s/.test(token)) {
      throw new AppError("MCP_TOKEN_INVALID", "MCP token 不合法", { status: 400 });
    }
    if (!Array.isArray(permissions) || permissions.some((permission) => typeof permission !== "string")) {
      throw new AppError("MCP_PERMISSIONS_INVALID", "MCP permissions 不合法", { status: 400 });
    }
    if (!Number.isSafeInteger(maxRequestBodyBytes) || maxRequestBodyBytes < 1) {
      throw new AppError("MCP_BODY_LIMIT_INVALID", "MCP 请求体上限不合法", { status: 400 });
    }
    if (approve !== undefined && typeof approve !== "function") {
      throw new AppError("MCP_APPROVAL_INVALID", "MCP approve 必须是函数", { status: 400 });
    }
    this.registry = registry ?? new ToolRegistry({ logger });
    if (services) registerNativeTools(this.registry, services);
    this.host = host;
    this.port = port;
    this.endpoint = endpoint;
    this.token = token;
    this.permissions = [...permissions];
    this.approve = approve;
    this.maxRequestBodyBytes = maxRequestBodyBytes;
    this.logger = logger.child ? logger.child({ component: "mcp-http" }) : logger;
    this.server = null;
    this.sockets = new Set();
    this.started = false;
  }

  get url() {
    const host = this.host.includes(":") ? `[${this.host}]` : this.host;
    return `http://${host}:${this.port}${this.endpoint}`;
  }

  async start() {
    if (this.started) return { port: this.port, url: this.url, token: this.token };
    const server = http.createServer((req, res) => {
      void this.handle(req, res).catch((err) => {
        const error = normalizeError(err);
        this.logger.warn("mcp request failed", { method: req.method, error: error.code });
        sendJson(res, error.status, errorEnvelope(error));
      });
    });
    server.requestTimeout = 30_000;
    server.headersTimeout = 15_000;
    server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
    await new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      server.once("error", onError);
      server.listen(this.port, this.host, () => {
        server.off("error", onError);
        resolve();
      });
    });
    this.server = server;
    this.port = /** @type {import("net").AddressInfo} */ (server.address()).port;
    this.started = true;
    this.logger.info("mcp server listening", { host: this.host, port: this.port, endpoint: this.endpoint });
    return { port: this.port, url: this.url, token: this.token };
  }

  async stop() {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    this.started = false;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  async handle(req, res) {
    let pathname;
    try { pathname = new URL(req.url, `http://${this.host}`).pathname; } catch {
      throw new AppError("MCP_PATH_INVALID", "MCP 路径不合法", { status: 400 });
    }
    if (pathname !== this.endpoint) throw new AppError("MCP_NOT_FOUND", "MCP endpoint 不存在", { status: 404 });
    if (!safeHost(req.headers.host)) throw new AppError("MCP_HOST_BLOCKED", "MCP Host 被拒绝", { status: 403 });
    if (!safeOrigin(req.headers.origin)) throw new AppError("MCP_ORIGIN_BLOCKED", "MCP Origin 被拒绝", { status: 403 });
    const authorization = req.headers.authorization;
    const match = typeof authorization === "string" ? /^Bearer\s+(.+)$/i.exec(authorization) : null;
    if (!match || !tokenEqual(match[1], this.token)) {
      req.resume();
      formatMcpAuthError(res);
      return;
    }
    if (!["GET", "POST", "DELETE"].includes(req.method)) {
      throw new AppError("MCP_METHOD_NOT_ALLOWED", "MCP 方法不允许", { status: 405 });
    }
    if (req.method !== "POST") {
      throw new AppError("MCP_STATELESS_TRANSPORT", "无状态 MCP 服务只接受 POST", { status: 405 });
    }
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      throw new AppError("MCP_CONTENT_TYPE_INVALID", "MCP 请求必须使用 application/json", { status: 415 });
    }
    const body = await readJsonBody(req, this.maxRequestBodyBytes);
    const mcp = new Server({ name: "my-agent-native", version: "1.0.0" }, { capabilities: { tools: {} } });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.registry.list().map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: {
          readOnlyHint: tool.risk === "low",
          destructiveHint: tool.risk === "high",
          openWorldHint: tool.name === "http_request",
          idempotentHint: tool.risk === "low",
        },
      })),
    }));
    mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args = {} } = request.params;
      try {
        const value = await this.registry.execute(name, args, {
          source: "mcp",
          permissions: this.permissions,
          approve: this.approve,
        });
        return toolResult(value);
      } catch (err) {
        const error = normalizeError(err);
        return {
          isError: true,
          content: [{ type: "text", text: error.message }],
          _meta: { code: error.code, status: error.status },
        };
      }
    });
    req.auth = { token: this.token, clientId: "my-agent", scopes: this.permissions };
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } finally {
      await mcp.close().catch(() => {});
    }
  }
}

function formatMcpAuthError(res) {
  sendJson(res, 401, { ok: false, error: { code: "MCP_UNAUTHORIZED", message: "MCP 认证失败", status: 401 } }, { "WWW-Authenticate": 'Bearer realm="my-agent"' });
}

module.exports = { McpHttpServer, formatMcpAuthError };
