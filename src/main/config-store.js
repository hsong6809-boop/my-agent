const fs = require("fs");
const path = require("path");
const { normalizeRemoteHost } = require("./mobile/remote-host");
const {
  CONFIG_VERSION,
  DEFAULT_OPENCODE_CLI,
  SIDECAR_POLL_INTERVAL_MS,
  SIDECAR_READY_TIMEOUT_MS,
  SIDECAR_REQUEST_TIMEOUT_MS,
  SIDECAR_LONG_REQUEST_TIMEOUT_MS,
  SIDECAR_RESPONSE_MAX_BYTES,
  SIDECAR_GET_MAX_RETRIES,
  SIDECAR_RESTART_BASE_MS,
  SIDECAR_RESTART_MAX_MS,
  EVENT_RECONNECT_DELAY_MS,
  EVENT_HEARTBEAT_TIMEOUT_MS,
  EVENT_STREAM_TIMEOUT_MS,
  EVENT_BUFFER_SIZE,
  EVENT_MAX_BYTES,
  IPC_MAX_BODY_BYTES,
  IPC_MAX_ATTACHMENT_BYTES,
  IPC_MAX_EXPORT_BYTES,
} = require("../shared/constants");
const { AtomicJsonStore } = require("./lib/atomic-json");
const { AppError } = require("./lib/errors");

/** 旧版事件流寿命默认值（30 分钟），迁移时按「不限」处理 */
const LEGACY_EVENT_STREAM_TIMEOUT_MS = 30 * 60 * 1000;

function createDefaultConfig() {
  return {
    version: CONFIG_VERSION,
    engine: {
      path: DEFAULT_OPENCODE_CLI,
      version: "",
      updateSource: "stable",
    },
    sidecar: {
      pollIntervalMs: SIDECAR_POLL_INTERVAL_MS,
      readyTimeoutMs: SIDECAR_READY_TIMEOUT_MS,
      requestTimeoutMs: SIDECAR_REQUEST_TIMEOUT_MS,
      /** 长任务（发送消息/斜杠命令/压缩上下文）的超时，0 = 不限，等模型自己跑完 */
      longRequestTimeoutMs: SIDECAR_LONG_REQUEST_TIMEOUT_MS,
      responseMaxBytes: SIDECAR_RESPONSE_MAX_BYTES,
      getMaxRetries: SIDECAR_GET_MAX_RETRIES,
      restartBaseMs: SIDECAR_RESTART_BASE_MS,
      restartMaxMs: SIDECAR_RESTART_MAX_MS,
      poolSize: 3,
      idleMs: 10 * 60 * 1000,
    },
    events: {
      reconnectDelayMs: EVENT_RECONNECT_DELAY_MS,
      heartbeatTimeoutMs: EVENT_HEARTBEAT_TIMEOUT_MS,
      streamTimeoutMs: EVENT_STREAM_TIMEOUT_MS,
      bufferSize: EVENT_BUFFER_SIZE,
      maxEventBytes: EVENT_MAX_BYTES,
    },
    ipc: {
      maxBodyBytes: IPC_MAX_BODY_BYTES,
      maxAttachmentBytes: IPC_MAX_ATTACHMENT_BYTES,
      maxExportBytes: IPC_MAX_EXPORT_BYTES,
    },
    budget: {
      // 个人 agent 不做任何配额限制：全部 0 = 不限制
      taskCost: 0,
      dailyCost: 0,
      monthlyCost: 0,
      taskTokens: 0,
      dailyTokens: 0,
      monthlyTokens: 0,
      maxConcurrent: 32,
      requestsPerMinute: 6000,
    },
    logging: {
      level: "info",
      maxBytes: 5 * 1024 * 1024,
      retentionFiles: 1,
    },
    tools: {
      nativeAutoApprove: false,
      httpAllowedDomains: [],
    },
    runtime: {
      // 全功能模式：Workflow 与链路同为一等能力，默认开启
      workflows: { enabled: true },
      /** 同一轮并行执行的只读步骤数上限（1–4，1 = 完全串行） */
      stepConcurrency: 3,
    },
    memory: {
      // 每轮自动把画像和相关长期记忆注入 system
      autoInject: true,
      autoInjectMemories: true,
      injectTopK: 5,
      injectMinScore: 0.15,
    },
    desktop: {
      // 桌面自动化（截屏/点击/输入等）默认关闭，开启后高风险工具仍需逐次审批
      enabled: false,
    },
    skills: {
      // 技能市场默认开启；官方源（URL + 公钥）仍需配置后才可用
      market: { enabled: true, sources: [] },
    },
    experts: {
      // 专家市场默认关闭；官方源（URL + 公钥）需带外配置后才可用
      market: { enabled: false, sources: [] },
    },
    updates: {
      source: "stable",
    },
    remoteAccess: {
      enabled: false,
      remoteHost: "",
      allowedOrigins: [],
    },
  };
}

function isPlainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function merge(base, patch) {
  const out = { ...base };
  for (const [key, value] of Object.entries(patch ?? {})) {
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = merge(out[key], value);
    else out[key] = value;
  }
  return out;
}

function migrateLegacy(raw) {
  if (!isPlainObject(raw)) return { value: createDefaultConfig(), migrated: true };
  const defaults = createDefaultConfig();
  const legacy = raw.version === undefined;
  const value = legacy
    ? {
        ...defaults,
        engine: {
          ...defaults.engine,
          path: raw.enginePath ?? raw.opencodePath ?? raw.engine?.path ?? defaults.engine.path,
          version: raw.engineVersion ?? raw.engine?.version ?? defaults.engine.version,
          updateSource: raw.updateSource ?? defaults.engine.updateSource,
        },
        sidecar: {
          ...defaults.sidecar,
          requestTimeoutMs: raw.timeoutMs ?? raw.requestTimeoutMs ?? defaults.sidecar.requestTimeoutMs,
          poolSize: raw.poolSize ?? defaults.sidecar.poolSize,
        },
        budget: { ...defaults.budget, ...(raw.budgets ?? raw.budget ?? {}) },
        logging: {
          ...defaults.logging,
          level: raw.logLevel ?? defaults.logging.level,
          maxBytes: raw.logMaxBytes ?? defaults.logging.maxBytes,
        },
        updates: { source: raw.updateSource ?? defaults.updates.source },
        remoteAccess: { ...defaults.remoteAccess, ...(raw.remoteAccess ?? {}) },
      }
    : merge(defaults, raw);
  // 旧默认是 30 分钟强制断流，断流窗口里丢掉的 session.idle 会让界面永久停在「思考中」。
  // 存量配置里只要还是这个旧默认值，就一并改成不限。
  if (value.events?.streamTimeoutMs === LEGACY_EVENT_STREAM_TIMEOUT_MS) {
    value.events = { ...value.events, streamTimeoutMs: defaults.events.streamTimeoutMs };
  }
  return { value, migrated: legacy || JSON.stringify(value) !== JSON.stringify(raw) };
}

function assertNumber(value, label, { min = 0, max = Number.MAX_SAFE_INTEGER, integer = false } = {}) {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new AppError("INVALID_CONFIG", `${label} 必须是 ${min}–${max} 的${integer ? "整数" : "数字"}`);
  }
}

function assertString(value, label, { min = 0, max = 4096 } = {}) {
  if (typeof value !== "string" || value.length < min || value.length > max) {
    throw new AppError("INVALID_CONFIG", `${label} 必须是 ${min}–${max} 字符字符串`);
  }
}

function validateConfig(config) {
  if (!isPlainObject(config) || config.version !== CONFIG_VERSION) {
    throw new AppError("INVALID_CONFIG", `不支持的配置版本：${config?.version}`);
  }
  assertString(config.engine.path, "engine.path", { min: 1, max: 32767 });
  assertString(config.engine.version, "engine.version", { max: 128 });
  assertString(config.engine.updateSource, "engine.updateSource", { min: 1, max: 2048 });
  for (const key of ["pollIntervalMs", "readyTimeoutMs", "requestTimeoutMs", "restartBaseMs", "restartMaxMs", "idleMs"]) {
    assertNumber(config.sidecar[key], `sidecar.${key}`, { min: 1, integer: true });
  }
  // 0 = 不限（长任务等模型跑完，不截断）
  assertNumber(config.sidecar.longRequestTimeoutMs, "sidecar.longRequestTimeoutMs", { min: 0, integer: true });
  assertNumber(config.sidecar.responseMaxBytes, "sidecar.responseMaxBytes", { min: 1024, max: 64 * 1024 * 1024, integer: true });
  assertNumber(config.sidecar.getMaxRetries, "sidecar.getMaxRetries", { min: 0, max: 5, integer: true });
  assertNumber(config.sidecar.poolSize, "sidecar.poolSize", { min: 1, max: 32, integer: true });
  assertNumber(config.events.reconnectDelayMs, "events.reconnectDelayMs", { min: 1, integer: true });
  assertNumber(config.events.heartbeatTimeoutMs, "events.heartbeatTimeoutMs", { min: 1000, integer: true });
  // 0 = 事件流不限寿命，只在心跳超时时重连（避免周期性断流丢掉 session.idle）
  assertNumber(config.events.streamTimeoutMs, "events.streamTimeoutMs", { min: 0, integer: true });
  assertNumber(config.events.bufferSize, "events.bufferSize", { min: 1, max: 10000, integer: true });
  assertNumber(config.events.maxEventBytes, "events.maxEventBytes", { min: 1024 * 1024, max: 256 * 1024 * 1024, integer: true });
  for (const key of ["maxBodyBytes", "maxAttachmentBytes", "maxExportBytes"]) {
    assertNumber(config.ipc[key], `ipc.${key}`, { min: 1024, max: 100 * 1024 * 1024, integer: true });
  }
  for (const key of ["taskCost", "dailyCost", "monthlyCost", "taskTokens", "dailyTokens", "monthlyTokens"]) {
    assertNumber(config.budget[key], `budget.${key}`, { min: 0 });
  }
  assertNumber(config.budget.maxConcurrent, "budget.maxConcurrent", { min: 1, max: 64, integer: true });
  assertNumber(config.budget.requestsPerMinute, "budget.requestsPerMinute", { min: 1, max: 10000, integer: true });
  if (!["debug", "info", "warn", "error"].includes(config.logging.level)) {
    throw new AppError("INVALID_CONFIG", "logging.level 非法");
  }
  assertNumber(config.logging.maxBytes, "logging.maxBytes", { min: 1024, integer: true });
  assertNumber(config.logging.retentionFiles, "logging.retentionFiles", { min: 1, max: 10, integer: true });
  assertString(config.updates.source, "updates.source", { min: 1, max: 2048 });
  if (config.tools !== undefined) {
    if (typeof config.tools.nativeAutoApprove !== "boolean" || !Array.isArray(config.tools.httpAllowedDomains)) {
      throw new AppError("INVALID_CONFIG", "tools 配置非法");
    }
    for (const domain of config.tools.httpAllowedDomains) assertString(domain, "tools.httpAllowedDomains", { min: 1, max: 253 });
  }
  if (config.runtime !== undefined) {
    if (!isPlainObject(config.runtime)) throw new AppError("INVALID_CONFIG", "runtime 配置非法");
    if (config.runtime.stepConcurrency !== undefined) {
      assertNumber(config.runtime.stepConcurrency, "runtime.stepConcurrency", { min: 1, max: 4, integer: true });
    }
  }
  if (typeof config.remoteAccess.enabled !== "boolean" || !Array.isArray(config.remoteAccess.allowedOrigins)) {
    throw new AppError("INVALID_CONFIG", "remoteAccess 配置非法");
  }
  if (normalizeRemoteHost(config.remoteAccess.remoteHost) === null) {
    throw new AppError("INVALID_CONFIG", "remoteAccess.remoteHost 不是合法的 IP 或域名");
  }
  for (const origin of config.remoteAccess.allowedOrigins) assertString(origin, "remoteAccess.allowedOrigins", { min: 1, max: 2048 });
  return config;
}

class ConfigStore {
  constructor(filePath, { safeStorage = null } = {}) {
    if (!filePath) throw new AppError("INVALID_CONFIG", "配置文件路径不能为空");
    this.filePath = filePath;
    this.safeStorage = safeStorage ?? (() => {
      try { return require("electron").safeStorage; } catch { return null; }
    })();
    this.atomic = new AtomicJsonStore(filePath, { version: CONFIG_VERSION, ...createDefaultConfig() });
    this.issues = [];
    const existed = fs.existsSync(filePath);
    const raw = this.atomic.read();
    try {
      const { config: decoded, migrated: secretsMigrated } = this.decodeSecrets(raw);
      const { value, migrated } = migrateLegacy(decoded);
      validateConfig(value);
      this.config = value;
      if (!existed || migrated || secretsMigrated) {
        if (existed && secretsMigrated) {
          this.replaceFile(filePath, this.encodeSecrets(value));
          this.migrateBackups();
        } else {
          this.write(value);
        }
      }
    } catch (err) {
      this.issues.push(err);
      this.config = createDefaultConfig();
    }
  }

  decodeSecrets(value) {
    const config = structuredClone(value);
    const remote = config?.remoteAccess;
    let migrated = false;
    if (!remote || typeof remote !== "object") return { config, migrated };
    for (const key of ["token", "approvalToken"]) {
      const secret = remote[key];
      if (typeof secret !== "string" || !secret) continue;
      if (!secret.startsWith("safeStorage:v1:")) {
        migrated = true;
        continue;
      }
      if (!this.safeStorage?.isEncryptionAvailable?.()) throw new AppError("CONFIG_SECRET_UNAVAILABLE", "系统凭证加密不可用，拒绝读取明文回退", { status: 503 });
      try {
        remote[key] = this.safeStorage.decryptString(Buffer.from(secret.slice("safeStorage:v1:".length), "base64"));
      } catch {
        throw new AppError("CONFIG_SECRET_INVALID", "远程访问凭证无法解密", { status: 500 });
      }
      migrated = true;
    }
    return { config, migrated };
  }

  encodeSecrets(config) {
    const persisted = structuredClone(config);
    const remote = persisted.remoteAccess;
    if (remote && typeof remote === "object") {
      for (const key of ["token", "approvalToken"]) {
        const secret = remote[key];
        if (typeof secret !== "string" || !secret || secret.startsWith("safeStorage:v1:")) continue;
        if (!this.safeStorage?.isEncryptionAvailable?.()) throw new AppError("CONFIG_SECRET_UNAVAILABLE", "系统凭证加密不可用，不能保存远程访问凭证", { status: 503 });
        remote[key] = `safeStorage:v1:${this.safeStorage.encryptString(secret).toString("base64")}`;
      }
    }
    return persisted;
  }

  replaceFile(filePath, value) {
    const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
      fs.renameSync(temp, filePath);
    } finally {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    }
  }

  migrateBackups() {
    for (let index = 1; index <= 3; index += 1) {
      const backup = `${this.filePath}.bak.${index}`;
      if (!fs.existsSync(backup)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(backup, "utf8"));
        const { config } = this.decodeSecrets(raw);
        const { value } = migrateLegacy(config);
        validateConfig(value);
        this.replaceFile(backup, this.encodeSecrets(value));
      } catch (error) {
        this.issues.push(new AppError("CONFIG_SECRET_BACKUP_NOT_MIGRATED", `无法安全迁移配置备份 ${index}`, { status: 500, details: { cause: error.code ?? "INVALID_BACKUP" } }));
      }
    }
  }

  write(config) {
    this.atomic.write(this.encodeSecrets(config));
  }

  /** @returns {Record<string, *>} */
  read() {
    return structuredClone(this.config);
  }

  /** @param {Record<string, *>} patch @returns {Record<string, *>} */
  update(patch) {
    const next = merge(this.read(), patch);
    validateConfig(next);
    this.write(next);
    this.config = next;
    return structuredClone(next);
  }
}

let defaultStore = null;

function getUserDataDir() {
  try {
    const { app } = require("electron");
    return app?.getPath ? app.getPath("userData") : null;
  } catch {
    return null;
  }
}

function getConfigStore() {
  if (defaultStore) return defaultStore;
  const userData = getUserDataDir();
  if (!userData) return null;
  defaultStore = new ConfigStore(path.join(userData, "config.json"));
  return defaultStore;
}

module.exports = {
  ConfigStore,
  createDefaultConfig,
  getConfigStore,
  getUserDataDir,
  validateConfig,
};
