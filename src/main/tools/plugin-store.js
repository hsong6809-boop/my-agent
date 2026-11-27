const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { AtomicJsonStore } = require("../lib/atomic-json");
const { AppError } = require("../lib/errors");
const { redact } = require("../lib/logger");
const { assertNoSymlinks, prepareRoot } = require("./safe-path");

const ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const PACKAGE_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const PERMISSIONS = new Set(["fs.read", "fs.write", "network.fetch", "process.spawn", "mcp.use", "skill.execute", "desktop.automate"]);
const LIFECYCLE_SCRIPTS = new Set(["preinstall", "install", "postinstall", "prepare"]);
const quietLogger = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} };

function isPlainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value);
}

function normalizePermissions(value) {
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !PERMISSIONS.has(item))) {
    throw new AppError("PLUGIN_PERMISSIONS_INVALID", "插件权限声明不合法", { status: 400 });
  }
  return [...new Set(value)];
}

function validatePackage(packageName, version) {
  if (typeof packageName !== "string" || !PACKAGE_PATTERN.test(packageName) || packageName.length > 214) {
    throw new AppError("PLUGIN_PACKAGE_INVALID", "npm 包名不合法", { status: 400 });
  }
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) {
    throw new AppError("PLUGIN_VERSION_INVALID", "插件版本必须是精确 semver", { status: 400 });
  }
}

function stableHash(value) {
  const canonical = (item) => {
    if (Array.isArray(item)) return item.map(canonical);
    if (isPlainObject(item)) return Object.fromEntries(Object.keys(item).sort().map((key) => [key, canonical(item[key])]));
    return item;
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}

function auditInput(plugin, manifest) {
  return {
    packageName: plugin.packageName,
    version: plugin.version,
    source: plugin.source,
    localPath: plugin.localPath ?? null,
    permissions: plugin.permissions,
    manifest: {
      name: manifest?.name ?? null,
      version: manifest?.version ?? null,
      dependencies: manifest?.dependencies ?? {},
      optionalDependencies: manifest?.optionalDependencies ?? {},
      scripts: manifest?.scripts ?? {},
      myAgentPermissions: manifest?.myAgentPermissions ?? null,
    },
  };
}

async function auditPlugin({ packageName, version, source = "npm", localPath, permissions = [], manifest, auditor }) {
  validatePackage(packageName, version);
  if (!["npm", "local"].includes(source)) {
    throw new AppError("PLUGIN_SOURCE_INVALID", "插件来源不合法", { status: 400 });
  }
  if (source === "local" && (typeof localPath !== "string" || !localPath || path.isAbsolute(localPath) || localPath.includes("\\") || localPath.split("/").includes(".."))) {
    throw new AppError("PLUGIN_PATH_REJECTED", "本地插件路径不合法", { status: 400 });
  }
  const normalizedPermissions = normalizePermissions(permissions);
  if (!isPlainObject(manifest)) {
    throw new AppError("PLUGIN_MANIFEST_REQUIRED", "审计需要 package.json", { status: 400 });
  }
  if (manifest.name !== packageName || manifest.version !== version) {
    throw new AppError("PLUGIN_MANIFEST_MISMATCH", "package.json 名称或版本不匹配", { status: 400 });
  }
  if (manifest.myAgentPermissions !== undefined) {
    const declared = normalizePermissions(manifest.myAgentPermissions).sort();
    if (stableHash(declared) !== stableHash([...normalizedPermissions].sort())) {
      throw new AppError("PLUGIN_PERMISSIONS_MISMATCH", "插件权限声明与 package.json 不一致", { status: 400 });
    }
  }
  const scripts = manifest.scripts ?? {};
  if (!isPlainObject(scripts) || !isPlainObject(manifest.dependencies ?? {}) || !isPlainObject(manifest.optionalDependencies ?? {})) {
    throw new AppError("PLUGIN_MANIFEST_INVALID", "package.json 脚本或依赖声明不合法", { status: 400 });
  }
  const installScripts = [...LIFECYCLE_SCRIPTS].filter((name) => typeof scripts[name] === "string" && scripts[name].trim());
  if (installScripts.length && !normalizedPermissions.includes("process.spawn")) {
    throw new AppError("PLUGIN_SCRIPT_PERMISSION_MISSING", "安装脚本未声明 process.spawn 权限", { status: 403 });
  }
  if (typeof auditor !== "function") {
    throw new AppError("PLUGIN_DEPENDENCY_AUDIT_UNAVAILABLE", "依赖审计器未配置", { status: 503 });
  }
  const input = auditInput({ packageName, version, source, localPath, permissions: normalizedPermissions }, manifest);
  const inputHash = stableHash(input);
  const result = await auditor({ ...input, manifest });
  if (!isPlainObject(result) || typeof result.ok !== "boolean" || !Array.isArray(result.vulnerabilities)) {
    throw new AppError("PLUGIN_DEPENDENCY_AUDIT_INVALID", "依赖审计结果不合法", { status: 502 });
  }
  const vulnerabilities = result.vulnerabilities.map((item) => {
    if (!isPlainObject(item) || typeof item.packageName !== "string" || !["critical", "high", "moderate", "low", "info"].includes(item.severity)) {
      throw new AppError("PLUGIN_DEPENDENCY_AUDIT_INVALID", "依赖漏洞结果不合法", { status: 502 });
    }
    return redact({ packageName: item.packageName, severity: item.severity, title: item.title ?? "", advisory: item.advisory ?? null });
  });
  const blocking = vulnerabilities.some((item) => item.severity === "critical" || item.severity === "high");
  return {
    status: result.ok && !blocking ? "passed" : "failed",
    auditedAt: new Date().toISOString(),
    inputHash,
    auditor: result.auditor ?? "injected",
    installScripts,
    vulnerabilities,
    reason: result.ok && !blocking ? null : result.reason ?? "dependency audit rejected",
  };
}

class PluginStore {
  /**
   * @param {{ root?: string, auditor?: (input: *) => Promise<*>, logger?: import("../lib/logger").LoggerLike }} [options]
   */
  constructor({ root, auditor, logger = quietLogger } = {}) {
    if (!root) throw new AppError("PLUGIN_ROOT_REQUIRED", "插件 root 不能为空", { status: 400 });
    this.root = prepareRoot(root);
    this.localRoot = path.join(this.root, "local");
    fs.mkdirSync(this.localRoot, { recursive: true });
    assertNoSymlinks(this.root, this.localRoot);
    this.auditor = auditor;
    this.logger = logger.child ? logger.child({ component: "plugin-store" }) : logger;
    this.store = new AtomicJsonStore(path.join(this.root, "plugins.json"), { version: 1, plugins: [] });
  }

  read() {
    assertNoSymlinks(this.root, path.join(this.root, "plugins.json"));
    const value = this.store.read();
    if (!isPlainObject(value) || value.version !== 1 || !Array.isArray(value.plugins)) {
      throw new AppError("PLUGIN_CONFIG_INVALID", "插件配置损坏", { status: 500 });
    }
    const ids = new Set();
    for (const plugin of value.plugins) {
      if (typeof plugin.id !== "string" || !ID_PATTERN.test(plugin.id) || ids.has(plugin.id)) throw new AppError("PLUGIN_CONFIG_INVALID", "插件索引损坏", { status: 500 });
      ids.add(plugin.id);
      validatePackage(plugin.packageName, plugin.version);
      normalizePermissions(plugin.permissions);
    }
    return value;
  }

  normalize(input, previous = {}) {
    const id = input.id ?? previous.id ?? String(input.packageName ?? previous.packageName ?? "").replace(/^@/, "").replace(/[/.]/g, "-");
    if (!ID_PATTERN.test(id)) throw new AppError("PLUGIN_ID_INVALID", "插件 id 不合法", { status: 400 });
    const packageName = input.packageName ?? previous.packageName;
    const version = input.version ?? previous.version;
    validatePackage(packageName, version);
    const source = input.source ?? previous.source ?? "npm";
    if (!["npm", "local"].includes(source)) throw new AppError("PLUGIN_SOURCE_INVALID", "插件来源不合法", { status: 400 });
    const plugin = {
      id,
      packageName,
      version,
      source,
      permissions: normalizePermissions(input.permissions ?? previous.permissions ?? []),
      enabled: false,
      audit: { status: "pending", inputHash: null, auditedAt: null, vulnerabilities: [] },
      createdAt: previous.createdAt ?? new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    if (source === "local") {
      const localPath = input.localPath ?? previous.localPath;
      if (typeof localPath !== "string" || path.isAbsolute(localPath) || !localPath || localPath.includes("\\")) {
        throw new AppError("PLUGIN_PATH_REJECTED", "本地插件路径不合法", { status: 400 });
      }
      plugin.localPath = path.relative(this.root, assertNoSymlinks(this.localRoot, path.resolve(this.localRoot, localPath))).split(path.sep).join("/");
      if (!plugin.localPath.startsWith("local/")) throw new AppError("PLUGIN_PATH_REJECTED", "本地插件路径越界", { status: 403 });
    }
    return plugin;
  }

  get(id) {
    const plugin = this.read().plugins.find((item) => item.id === id);
    if (!plugin) throw new AppError("PLUGIN_NOT_FOUND", "插件不存在", { status: 404 });
    return structuredClone(plugin);
  }

  list() {
    return this.read().plugins.map((plugin) => structuredClone(plugin));
  }

  register(input) {
    const state = this.read();
    const index = state.plugins.findIndex((plugin) => plugin.id === input.id || plugin.packageName === input.packageName);
    const plugin = this.normalize(input, index === -1 ? {} : state.plugins[index]);
    if (index === -1) state.plugins.push(plugin);
    else state.plugins[index] = plugin;
    assertNoSymlinks(this.root, path.join(this.root, "plugins.json"));
    this.store.write(state);
    this.logger.info("plugin registered pending audit", { pluginId: plugin.id });
    return structuredClone(plugin);
  }

  inspectLocal(id) {
    const plugin = this.get(id);
    if (plugin.source !== "local") throw new AppError("PLUGIN_NOT_LOCAL", "插件不是本地插件", { status: 400 });
    const directory = assertNoSymlinks(this.root, path.resolve(this.root, plugin.localPath));
    const manifestPath = assertNoSymlinks(directory, path.join(directory, "package.json"));
    let stat;
    try { stat = fs.lstatSync(manifestPath); } catch { throw new AppError("PLUGIN_MANIFEST_REQUIRED", "本地插件缺少 package.json", { status: 404 }); }
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new AppError("PLUGIN_MANIFEST_INVALID", "package.json 大小不合法", { status: 400 });
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")); } catch { throw new AppError("PLUGIN_MANIFEST_INVALID", "package.json 不是有效 JSON", { status: 400 }); }
    if (manifest.name !== plugin.packageName || manifest.version !== plugin.version) {
      throw new AppError("PLUGIN_MANIFEST_MISMATCH", "本地 package.json 名称或版本不匹配", { status: 400 });
    }
    return manifest;
  }

  /**
   * @param {string} id
   * @param {object} [options]
   * @param {Record<string, *>} [options.manifest]
   */
  async audit(id, { manifest } = {}) {
    const state = this.read();
    const plugin = state.plugins.find((item) => item.id === id);
    if (!plugin) throw new AppError("PLUGIN_NOT_FOUND", "插件不存在", { status: 404 });
    const inspected = plugin.source === "local" ? this.inspectLocal(id) : manifest;
    let report;
    try {
      report = await auditPlugin({ ...plugin, manifest: inspected, auditor: this.auditor });
    } catch (err) {
      plugin.enabled = false;
      plugin.audit = { status: "failed", inputHash: null, auditedAt: new Date().toISOString(), vulnerabilities: [], reason: err.code ?? "AUDIT_FAILED" };
      plugin.updatedAt = new Date().toISOString();
      this.store.write(state);
      throw err;
    }
    plugin.enabled = false;
    plugin.audit = report;
    plugin.updatedAt = new Date().toISOString();
    this.store.write(state);
    return structuredClone(report);
  }

  setEnabled(id, enabled) {
    const state = this.read();
    const plugin = state.plugins.find((item) => item.id === id);
    if (!plugin) throw new AppError("PLUGIN_NOT_FOUND", "插件不存在", { status: 404 });
    if (enabled) {
      if (plugin.audit?.status !== "passed" || !plugin.audit.inputHash) {
        throw new AppError("PLUGIN_NOT_AUDITED", "插件未通过依赖审计", { status: 409 });
      }
      if (plugin.source === "local") {
        const manifest = this.inspectLocal(id);
        const expected = stableHash(auditInput(plugin, manifest));
        if (expected !== plugin.audit.inputHash) {
          throw new AppError("PLUGIN_AUDIT_STALE", "本地插件审计已过期", { status: 409 });
        }
      }
    }
    plugin.enabled = Boolean(enabled);
    plugin.updatedAt = new Date().toISOString();
    this.store.write(state);
    return structuredClone(plugin);
  }

  remove(id) {
    const state = this.read();
    const index = state.plugins.findIndex((plugin) => plugin.id === id);
    if (index === -1) return false;
    state.plugins.splice(index, 1);
    this.store.write(state);
    return true;
  }

  enabledSpecs() {
    return this.read().plugins.filter((plugin) => plugin.enabled).map((plugin) => ({
      packageName: plugin.packageName,
      version: plugin.version,
      enabled: true,
      opencodeSpec: plugin.source === "local"
        ? path.join(this.root, plugin.localPath)
        : `${plugin.packageName}@${plugin.version}`,
    }));
  }
}

module.exports = { PluginStore, auditPlugin, normalizePermissions, PERMISSIONS, stableHash };
