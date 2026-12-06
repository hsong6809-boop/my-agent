const { AtomicJsonStore } = require("../lib/atomic-json");
const { AppError } = require("../lib/errors");
const { redact } = require("../lib/logger");

const ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const ENV_REFERENCE = /^\$\{[A-Z_][A-Z0-9_]*\}$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const SENSITIVE_HEADER = /(authorization|cookie|token|secret|api[-_]?key|credential)/i;
const quietLogger = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} };

function isPlainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function deepMerge(base, patch) {
  if (!isPlainObject(patch)) return structuredClone(patch);
  const output = isPlainObject(base) ? structuredClone(base) : {};
  for (const [key, value] of Object.entries(patch)) {
    if (["__proto__", "prototype", "constructor"].includes(key)) continue;
    output[key] = isPlainObject(value) ? deepMerge(output[key], value) : structuredClone(value);
  }
  return output;
}

function validateEnvMap(env) {
  if (env === undefined) return {};
  if (!isPlainObject(env)) throw new AppError("MCP_CONFIG_INVALID", "MCP env 必须是对象", { status: 400 });
  const out = {};
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(key) || typeof value !== "string" || !ENV_REFERENCE.test(value)) {
      throw new AppError("MCP_CONFIG_INVALID", "MCP env 只能包含环境变量引用", { status: 400 });
    }
    out[key] = value;
  }
  return out;
}

function validateHeaders(headers) {
  if (headers === undefined) return {};
  if (!isPlainObject(headers)) throw new AppError("MCP_CONFIG_INVALID", "MCP headers 必须是对象", { status: 400 });
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!HEADER_NAME.test(name) || name.toLowerCase() === "host" || typeof value !== "string" || /[\r\n\0]/.test(value)) {
      throw new AppError("MCP_CONFIG_INVALID", "MCP header 不合法", { status: 400 });
    }
    if (SENSITIVE_HEADER.test(name) && !ENV_REFERENCE.test(value)) {
      throw new AppError("MCP_SECRET_INLINE_FORBIDDEN", "MCP 密钥必须使用环境变量引用", { status: 400 });
    }
    out[name] = value;
  }
  return out;
}

function normalizeServer(input, previous = {}) {
  if (!isPlainObject(input)) throw new AppError("MCP_CONFIG_INVALID", "MCP server 必须是对象", { status: 400 });
  const id = input.id ?? previous.id;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    throw new AppError("MCP_CONFIG_INVALID", "MCP server id 不合法", { status: 400 });
  }
  const name = input.name ?? previous.name ?? id;
  if (typeof name !== "string" || !name.trim() || name.length > 128 || /[\r\n\0]/.test(name)) {
    throw new AppError("MCP_CONFIG_INVALID", "MCP server 名称不合法", { status: 400 });
  }
  const transport = input.transport ?? previous.transport;
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
    throw new AppError("MCP_CONFIG_INVALID", "MCP enabled 必须是布尔值", { status: 400 });
  }
  const server = {
    id,
    name: name.trim(),
    enabled: input.enabled ?? previous.enabled ?? true,
    transport,
    state: previous.state ?? { status: "configured" },
    createdAt: previous.createdAt ?? new Date().toISOString(),
    updatedAt: previous.updatedAt ?? new Date().toISOString(),
  };
  if (transport === "streamable-http") {
    const value = input.url ?? previous.url;
    let url;
    try { url = new URL(value); } catch { throw new AppError("MCP_CONFIG_INVALID", "MCP URL 不合法", { status: 400 }); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new AppError("MCP_CONFIG_INVALID", "MCP URL 不合法", { status: 400 });
    }
    server.url = url.toString();
    server.headers = validateHeaders(input.headers ?? previous.headers);
    server.auth = {
      type: input.auth?.type ?? previous.auth?.type ?? (server.headers.authorization ? "env" : "none"),
      envRef: input.auth?.envRef ?? previous.auth?.envRef ?? null,
      oauthStatus: input.auth?.oauthStatus ?? previous.auth?.oauthStatus ?? "not_connected",
    };
    if (!["none", "env", "oauth"].includes(server.auth.type)) {
      throw new AppError("MCP_CONFIG_INVALID", "MCP 认证类型不合法", { status: 400 });
    }
    if (!["not_connected", "connected", "expired", "error"].includes(server.auth.oauthStatus)) {
      throw new AppError("MCP_CONFIG_INVALID", "MCP OAuth 状态不合法", { status: 400 });
    }
    if (server.auth.envRef && !/^[A-Z_][A-Z0-9_]*$/.test(server.auth.envRef)) {
      throw new AppError("MCP_CONFIG_INVALID", "MCP envRef 必须是环境变量名", { status: 400 });
    }
    if (server.auth.type === "env" && !server.auth.envRef) {
      throw new AppError("MCP_CONFIG_INVALID", "MCP env 认证缺少环境变量引用", { status: 400 });
    }
  } else if (transport === "stdio") {
    const command = input.command ?? previous.command;
    if (typeof command !== "string" || !command.trim() || command.length > 512 || /[\r\n\0]/.test(command)) {
      throw new AppError("MCP_CONFIG_INVALID", "MCP stdio command 不合法", { status: 400 });
    }
    const args = input.args ?? previous.args ?? [];
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string" || arg.length > 4096 || /[\r\n\0]/.test(arg))) {
      throw new AppError("MCP_CONFIG_INVALID", "MCP stdio args 不合法", { status: 400 });
    }
    server.command = command.trim();
    server.args = [...args];
    server.env = validateEnvMap(input.env ?? previous.env);
    server.auth = { type: "none", envRef: null, oauthStatus: "not_connected" };
  } else {
    throw new AppError("MCP_CONFIG_INVALID", "MCP transport 必须是 streamable-http 或 stdio", { status: 400 });
  }
  return server;
}

class McpConfigStore {
  /**
   * @param {{ filePath?: string, env?: NodeJS.ProcessEnv, logger?: import("../lib/logger").LoggerLike, onChange?: (change: *) => *, onReconnect?: (server: *) => * }} [options]
   */
  constructor({ filePath, env = process.env, logger = quietLogger, onChange, onReconnect } = {}) {
    if (!filePath) throw new AppError("MCP_CONFIG_PATH_REQUIRED", "MCP 配置文件路径不能为空", { status: 400 });
    this.store = new AtomicJsonStore(filePath, { version: 1, servers: [] });
    this.env = env;
    this.logger = logger.child ? logger.child({ component: "mcp-config" }) : logger;
    this.onChange = onChange;
    this.onReconnect = onReconnect;
  }

  read() {
    const value = this.store.read();
    if (!isPlainObject(value) || value.version !== 1 || !Array.isArray(value.servers)) {
      throw new AppError("MCP_CONFIG_INVALID", "MCP 配置损坏", { status: 500 });
    }
    const ids = new Set();
    const servers = value.servers.map((item) => {
      const server = normalizeServer(item, item);
      if (ids.has(server.id)) throw new AppError("MCP_CONFIG_INVALID", "MCP server id 重复", { status: 500 });
      ids.add(server.id);
      return server;
    });
    return { ...value, servers };
  }

  emit(change) {
    if (typeof this.onChange !== "function") return;
    try {
      const result = this.onChange(redact(change));
      if (result && typeof result.catch === "function") {
        void result.catch((err) => this.logger.error("mcp lifecycle hook failed", { error: err.message }));
      }
    } catch (err) {
      this.logger.error("mcp lifecycle hook failed", { error: err.message });
    }
  }

  publicServer(server) {
    const auth = { ...server.auth };
    if (auth.envRef) {
      auth.configured = Boolean(this.env[auth.envRef]);
    } else {
      auth.configured = auth.type === "none" || auth.oauthStatus === "connected";
    }
    return { ...structuredClone(server), auth };
  }

  list() {
    return this.read().servers.map((server) => this.publicServer(server));
  }

  get(id) {
    const server = this.read().servers.find((item) => item.id === id);
    if (!server) throw new AppError("MCP_SERVER_NOT_FOUND", "MCP server 不存在", { status: 404 });
    return this.publicServer(server);
  }

  upsert(input) {
    if (!isPlainObject(input)) throw new AppError("MCP_CONFIG_INVALID", "MCP server 必须是对象", { status: 400 });
    const state = this.read();
    const id = input.id;
    const index = state.servers.findIndex((server) => server.id === id);
    const previous = index === -1 ? {} : state.servers[index];
    const server = normalizeServer(input, previous);
    server.updatedAt = new Date().toISOString();
    if (index === -1) state.servers.push(server);
    else state.servers[index] = server;
    this.store.write(state);
    this.emit({ type: index === -1 ? "created" : "updated", server: this.publicServer(server) });
    return this.publicServer(server);
  }

  remove(id) {
    const state = this.read();
    const index = state.servers.findIndex((server) => server.id === id);
    if (index === -1) return false;
    state.servers.splice(index, 1);
    this.store.write(state);
    this.emit({ type: "removed", server: { id } });
    return true;
  }

  setEnabled(id, enabled) {
    return this.upsert({ id, enabled: Boolean(enabled) });
  }

  async reconnect(id) {
    this.get(id);
    const state = this.read();
    const target = state.servers.find((item) => item.id === id);
    target.state = { status: "connecting", startedAt: new Date().toISOString() };
    this.store.write(state);
    this.emit({ type: "reconnecting", server: this.publicServer(target) });
    try {
      if (typeof this.onReconnect !== "function") throw new AppError("MCP_RECONNECT_UNAVAILABLE", "未配置 MCP 重连处理器", { status: 503 });
      await this.onReconnect(this.publicServer(target));
      target.state = { status: "connected", connectedAt: new Date().toISOString() };
    } catch (err) {
      target.state = { status: "error", error: err.code ?? "RECONNECT_FAILED", failedAt: new Date().toISOString() };
      this.store.write(state);
      this.emit({ type: "reconnect_failed", server: this.publicServer(target) });
      throw err;
    }
    this.store.write(state);
    this.emit({ type: "reconnected", server: this.publicServer(target) });
    return this.publicServer(target);
  }
}

function opencodeEnvRef(value) {
  return String(value).replace(/^\$\{([A-Z_][A-Z0-9_]*)\}$/, "{env:$1}");
}

function mapEnvReferences(values = {}) {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, opencodeEnvRef(value)]));
}

function serverToOpencode(server) {
  if (!server.enabled) return null;
  if (server.transport === "streamable-http") {
    return { type: "remote", url: server.url, enabled: true, ...(Object.keys(server.headers).length ? { headers: mapEnvReferences(server.headers) } : {}) };
  }
  return {
    type: "local",
    command: [server.command, ...server.args],
    enabled: true,
    ...(Object.keys(server.env).length ? { environment: mapEnvReferences(server.env) } : {}),
  };
}

/**
 * @param {{ mcpServers?: Array<*>, nativeMcp?: *, plugins?: Array<*>, permission?: *, compaction?: *, agents?: Record<string, *>, instructions?: string[], existingConfig?: string | Record<string, *>, skillsDir?: string }} [options]
 */
function buildOpencodeConfig({
  mcpServers = [],
  nativeMcp,
  plugins = [],
  agents,
  permission,
  compaction,
  instructions,
  existingConfig,
} = {}) {
  /** @type {Record<string, *>} */
  let config = {};
  if (typeof existingConfig === "string") {
    try { config = JSON.parse(existingConfig); } catch { throw new AppError("OPENCODE_CONFIG_INVALID", "现有 opencode 配置不是 JSON", { status: 400 }); }
  } else if (existingConfig !== undefined) {
    if (!isPlainObject(existingConfig)) throw new AppError("OPENCODE_CONFIG_INVALID", "现有 opencode 配置必须是对象", { status: 400 });
    config = existingConfig;
  }
  const servers = {};
  for (const server of mcpServers) {
    const mapped = serverToOpencode(server);
    if (mapped) servers[server.id] = mapped;
  }
  if (nativeMcp?.enabled !== false && nativeMcp?.url) {
    servers["my-agent-native"] = { type: "remote", url: nativeMcp.url, enabled: true, headers: nativeMcp.headers ?? {} };
  }
  if (config.mcp?.servers && typeof config.mcp.servers === "object") {
    config.mcp = { ...config.mcp.servers, ...config.mcp };
    delete config.mcp.servers;
  }
  config = deepMerge(config, { mcp: servers });
  if (agents !== undefined) config = deepMerge(config, { agent: agents });
  if (permission !== undefined) config = deepMerge(config, { permission });
  if (compaction !== undefined) config = deepMerge(config, { compaction });
  if (Array.isArray(instructions) && instructions.length) config = deepMerge(config, { instructions });
  const enabledPlugins = plugins.filter((plugin) => plugin.enabled).map((plugin) => plugin.opencodeSpec ?? `${plugin.packageName}@${plugin.version}`);
  if (enabledPlugins.length) config = deepMerge(config, { plugin: enabledPlugins });
  return config;
}

class OpencodeInlineConfig {
  /** @param {Record<string, *>} [options] */
  constructor(options = {}) {
    this.options = options;
  }

  build() {
    return buildOpencodeConfig(this.options);
  }

  serialize() {
    return JSON.stringify(this.build());
  }

  environment() {
    const env = { OPENCODE_CONFIG_CONTENT: this.serialize() };
    if (this.options.skillsDir) env.OPENCODE_CONFIG_DIR = this.options.skillsDir;
    return env;
  }
}

module.exports = { McpConfigStore, OpencodeInlineConfig, buildOpencodeConfig, normalizeServer, deepMerge };
