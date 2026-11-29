// The SDK ships ESM type entries that this CommonJS main process does not resolve under its moduleResolution setting.
const CLIENT_MODULE = "@modelcontextprotocol/sdk/client";
const STDIO_MODULE = "@modelcontextprotocol/sdk/client/stdio.js";
const HTTP_MODULE = "@modelcontextprotocol/sdk/client/streamableHttp.js";
const { Client } = require(CLIENT_MODULE);
const { StdioClientTransport, getDefaultEnvironment } = require(STDIO_MODULE);
const { StreamableHTTPClientTransport } = require(HTTP_MODULE);
const { AppError } = require("../lib/errors");

const ENV_REFERENCE = /^\$\{([A-Z_][A-Z0-9_]*)\}$/;
const quietLogger = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} };

function resolveEnvReference(value, env) {
  const match = ENV_REFERENCE.exec(String(value ?? ""));
  if (!match) return String(value ?? "");
  const resolved = env[match[1]];
  if (typeof resolved !== "string" || !resolved) {
    throw new AppError("MCP_CREDENTIAL_MISSING", `环境变量 ${match[1]} 未配置`, { status: 403 });
  }
  return resolved;
}

function resolveHeaders(server, env) {
  const headers = {};
  for (const [name, value] of Object.entries(server.headers ?? {})) {
    headers[name] = resolveEnvReference(value, env);
  }
  if (server.auth?.type === "env" && server.auth.envRef && !headers.authorization) {
    headers.authorization = `Bearer ${resolveEnvReference(`\${${server.auth.envRef}}`, env)}`;
  }
  if (server.auth?.type === "oauth" && server.auth.oauthStatus !== "connected") {
    throw new AppError("MCP_OAUTH_NOT_CONNECTED", "MCP OAuth 尚未连接", { status: 403 });
  }
  return headers;
}

function resolveStdioEnv(server, env) {
  const output = getDefaultEnvironment();
  for (const [name, value] of Object.entries(server.env ?? {})) {
    output[name] = resolveEnvReference(value, env);
  }
  return output;
}

class McpToolBroker {
  /** @param {{ configStore: any, env?: any, logger?: any, clientFactory?: any }} options */
  constructor({ configStore, env = process.env, logger = quietLogger, clientFactory = null }) {
    if (!configStore) throw new AppError("MCP_BROKER_CONFIG_REQUIRED", "McpToolBroker 需要 configStore", { status: 400 });
    this.configStore = configStore;
    this.env = env;
    this.logger = logger.child ? logger.child({ component: "chain-mcp-broker" }) : logger;
    this.clientFactory = clientFactory;
  }

  _transport(server) {
    if (server.transport === "stdio") {
      return new StdioClientTransport({
        command: server.command,
        args: server.args ?? [],
        env: resolveStdioEnv(server, this.env),
        stderr: "pipe",
        maxBufferSize: 4 * 1024 * 1024,
      });
    }
    if (server.transport === "streamable-http") {
      return new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: resolveHeaders(server, this.env), redirect: "error" },
        reconnectionOptions: {
          maxReconnectionDelay: 1000,
          initialReconnectionDelay: 250,
          reconnectionDelayGrowFactor: 2,
          maxRetries: 0,
        },
      });
    }
    throw new AppError("MCP_TRANSPORT_UNSUPPORTED", `不支持的 MCP transport: ${server.transport}`, { status: 400 });
  }

  _client(transport) {
    if (this.clientFactory) return this.clientFactory(transport);
    return new Client({ name: "lian-code-chain", version: "1.0.0" }, { capabilities: {} });
  }

  async listTools(serverId) {
    const server = this.configStore.get(serverId);
    if (!server.enabled) throw new AppError("MCP_SERVER_DISABLED", "MCP server 已停用", { status: 403 });
    const transport = this._transport(server);
    const client = this._client(transport);
    try {
      await client.connect(transport);
      return await client.listTools();
    } finally {
      await client.close?.();
    }
  }

  /** @param {string} serverId @param {string} toolName @param {any} [args] @param {{ signal?: AbortSignal, timeoutMs?: number, onprogress?: Function }} [options] */
  async call(serverId, toolName, args = {}, { signal, timeoutMs = 30_000, onprogress } = {}) {
    const server = this.configStore.get(serverId);
    if (!server.enabled) throw new AppError("MCP_SERVER_DISABLED", "MCP server 已停用", { status: 403 });
    if (typeof toolName !== "string" || !toolName || toolName.length > 256) {
      throw new AppError("MCP_TOOL_INVALID", "MCP toolName 不合法", { status: 400 });
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw new AppError("MCP_TOOL_ARGS_INVALID", "MCP 工具参数必须是对象", { status: 400 });
    }
    const transport = this._transport(server);
    const client = this._client(transport);
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await client.connect(transport, { signal: controller.signal, timeout: timeoutMs });
      const tools = await client.listTools({ signal: controller.signal, timeout: timeoutMs });
      const tool = tools.tools?.find((item) => item.name === toolName);
      if (!tool) throw new AppError("MCP_TOOL_NOT_FOUND", `MCP 工具不存在: ${toolName}`, { status: 404 });
      if (tool.annotations?.readOnlyHint === false && controller.signal.aborted) {
        throw new AppError("MCP_CANCELLED", "MCP 调用已取消", { status: 499 });
      }
      const result = await client.callTool(
        { name: toolName, arguments: args },
        { signal: controller.signal, timeout: timeoutMs, maxTotalTimeout: timeoutMs, onprogress },
      );
      if (result?.isError) {
        throw new AppError("MCP_TOOL_EXECUTION_FAILED", "MCP 工具返回错误", {
          status: 502,
          details: { result },
        });
      }
      return result;
    } catch (error) {
      if (controller.signal.aborted) throw new AppError("MCP_CANCELLED", "MCP 调用已取消", { status: 499 });
      throw error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await Promise.resolve(client.close?.()).catch((error) => this.logger.warn("mcp client close failed", { error: error.message }));
    }
  }

  async close() {}
}

module.exports = { McpToolBroker, resolveEnvReference, resolveHeaders, resolveStdioEnv };
