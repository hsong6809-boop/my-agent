const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { AtomicJsonStore } = require("../lib/atomic-json");
const { AppError } = require("../lib/errors");
const { prepareRoot, writeTextAtomic } = require("../tools/safe-path");
const { BUILTIN_EXPERTS } = require("./builtins");

const ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const TOOL_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const MAX_PERSONA_BYTES = 64 * 1024;
const MAX_KNOWLEDGE_BYTES = 128 * 1024;
const MAX_KNOWLEDGE_DOCUMENTS = 10;
const MAX_OUTPUT_BYTES = 16 * 1024;
const MAX_SKILLS = 30;
const EXPORT_FORMAT = "lian-expert";
const quietLogger = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} };

function assertText(value, field, maxLength, { allowEmpty = false } = {}) {
  if (value === undefined || value === null) {
    if (allowEmpty) return "";
    throw new AppError("EXPERT_INVALID", `${field} 不能为空`, { status: 400 });
  }
  if (typeof value !== "string") throw new AppError("EXPERT_INVALID", `${field} 必须是字符串`, { status: 400 });
  const text = value.trim();
  if (!allowEmpty && !text) throw new AppError("EXPERT_INVALID", `${field} 不能为空`, { status: 400 });
  if (text.length > maxLength || text.includes("\u0000")) {
    throw new AppError("EXPERT_INVALID", `${field} 超出长度限制`, { status: 400 });
  }
  return text;
}

function assertOptionalText(value, field, maxLength) {
  return assertText(value ?? "", field, maxLength, { allowEmpty: true });
}

function assertId(value) {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) {
    throw new AppError("EXPERT_INVALID", "专家 id 不合法", { status: 400 });
  }
  return value;
}

function normalizeTools(value) {
  const input = value && typeof value === "object" ? value : {};
  const normalize = (list, label) => {
    if (list === undefined) return [];
    if (!Array.isArray(list) || list.length > 50) {
      throw new AppError("EXPERT_INVALID", `${label} 数量不合法`, { status: 400 });
    }
    const result = [];
    for (const item of list) {
      if (typeof item !== "string" || !TOOL_PATTERN.test(item)) {
        throw new AppError("EXPERT_INVALID", `${label} 包含不合法工具名`, { status: 400 });
      }
      if (!result.includes(item)) result.push(item);
    }
    return result;
  };
  return {
    allow: normalize(input.allow, "tools.allow"),
    deny: normalize(input.deny, "tools.deny"),
  };
}

function normalizeSkills(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_SKILLS) {
    throw new AppError("EXPERT_INVALID", "技能列表不合法", { status: 400 });
  }
  const result = [];
  const seen = new Set();
  for (const item of value) {
    const reference = typeof item === "string" ? { id: item } : item;
    if (!reference || typeof reference !== "object") {
      throw new AppError("EXPERT_INVALID", "技能引用不合法", { status: 400 });
    }
    const id = assertId(reference.id);
    if (seen.has(id)) continue;
    seen.add(id);
    if (reference.version !== undefined) {
      if (typeof reference.version !== "string" || !VERSION_PATTERN.test(reference.version)) {
        throw new AppError("EXPERT_INVALID", "技能版本不合法", { status: 400 });
      }
      result.push({ id, version: reference.version });
    } else {
      result.push({ id });
    }
  }
  return result;
}

function normalizeKnowledge(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_KNOWLEDGE_DOCUMENTS) {
    throw new AppError("EXPERT_INVALID", `知识文档最多 ${MAX_KNOWLEDGE_DOCUMENTS} 份`, { status: 400 });
  }
  let total = 0;
  const result = [];
  for (const item of value) {
    if (!item || typeof item !== "object") {
      throw new AppError("EXPERT_INVALID", "知识文档格式不合法", { status: 400 });
    }
    const name = assertText(item.name, "知识文档名称", 80);
    const content = assertText(item.content, "知识文档内容", MAX_KNOWLEDGE_BYTES, { allowEmpty: true });
    total += Buffer.byteLength(content, "utf8");
    if (total > MAX_KNOWLEDGE_BYTES) {
      throw new AppError("EXPERT_INVALID", "知识文档总量超过上限", { status: 413 });
    }
    result.push({ name, content });
  }
  return result;
}

function normalizeMcpServers(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 20) {
    throw new AppError("EXPERT_INVALID", "MCP server 列表不合法", { status: 400 });
  }
  const result = [];
  for (const item of value) {
    if (typeof item !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(item)) {
      throw new AppError("EXPERT_INVALID", "MCP server id 不合法", { status: 400 });
    }
    if (!result.includes(item)) result.push(item);
  }
  return result;
}

function normalizeModel(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new AppError("EXPERT_INVALID", "模型配置不合法", { status: 400 });
  }
  const providerID = assertText(value.providerID, "模型提供方", 128);
  const modelID = assertText(value.modelID, "模型 ID", 160);
  return { providerID, modelID };
}

function normalizeDefinition(input, context) {
  const source = input.source && typeof input.source === "object"
    ? { type: String(input.source.type ?? context.source.type), ...(input.source.id ? { id: String(input.source.id) } : {}) }
    : context.source;
  const persona = assertText(input.persona ?? "", "专家人设", MAX_PERSONA_BYTES, { allowEmpty: true });
  if (Buffer.byteLength(persona, "utf8") > MAX_PERSONA_BYTES) {
    throw new AppError("EXPERT_INVALID", "专家人设超过大小上限", { status: 413 });
  }
  return {
    schemaVersion: 1,
    id: context.id,
    name: assertText(input.name, "专家名称", 80),
    description: assertOptionalText(input.description, "专家描述", 512),
    category: assertOptionalText(input.category, "分类", 32) || "general",
    version: context.version,
    enabled: input.enabled === undefined ? true : Boolean(input.enabled),
    source,
    persona,
    knowledge: normalizeKnowledge(input.knowledge),
    skills: normalizeSkills(input.skills),
    mcpServers: normalizeMcpServers(input.mcpServers),
    tools: normalizeTools(input.tools),
    model: normalizeModel(input.model),
    outputContract: assertText(input.outputContract ?? "", "交付规范", MAX_OUTPUT_BYTES, { allowEmpty: true }),
    createdAt: context.createdAt,
    updatedAt: context.updatedAt,
  };
}

function fingerprint(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

/** 启停和更新时间属于元数据，不参与「内容是否变化」的判断。 */
function contentFingerprint(value) {
  const content = { ...value };
  delete content.version;
  delete content.updatedAt;
  delete content.enabled;
  return fingerprint(content);
}

function nextVersion(version) {
  const match = VERSION_PATTERN.exec(version);
  if (!match) throw new AppError("EXPERT_VERSION_INVALID", "专家版本不合法", { status: 400 });
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

function compareVersions(left, right) {
  const a = left.split(".").map((part) => BigInt(part));
  const b = right.split(".").map((part) => BigInt(part));
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

function toSummary(entry) {
  return {
    id: entry.id,
    name: entry.name,
    description: entry.description ?? "",
    category: entry.category ?? "general",
    enabled: entry.enabled !== false,
    version: entry.currentVersion,
    source: entry.source ?? { type: "local" },
    skillCount: entry.skillCount ?? 0,
    toolCount: entry.toolCount ?? 0,
    updatedAt: entry.updatedAt,
  };
}

class ExpertStore {
  /** @param {{ root?: string, logger?: import("../lib/logger").LoggerLike }} [options] */
  constructor({ root, logger = quietLogger } = {}) {
    if (!root) throw new AppError("EXPERT_ROOT_REQUIRED", "专家根目录不能为空", { status: 400 });
    this.root = prepareRoot(root);
    this.logger = logger.child ? logger.child({ component: "experts-store" }) : logger;
    this.catalogPath = path.join(this.root, "catalog.json");
    this.store = new AtomicJsonStore(this.catalogPath, { version: 1, seededBuiltins: false, experts: [] });
    try {
      this.seedBuiltins();
    } catch (error) {
      // 专家是增强能力：首次播种失败只告警，不让整个应用起不来。
      this.logger.warn("builtin experts seed failed", {
        event: "experts.seed_failed",
        error: error?.message ?? String(error),
      });
    }
  }

  readCatalog() {
    const value = this.store.read();
    if (!value || value.version !== 1 || !Array.isArray(value.experts)) {
      throw new AppError("EXPERT_CATALOG_INVALID", "专家目录索引损坏", { status: 500 });
    }
    for (const entry of value.experts) {
      assertId(entry.id);
      if (!VERSION_PATTERN.test(entry.currentVersion)) {
        throw new AppError("EXPERT_CATALOG_INVALID", "专家目录索引损坏", { status: 500 });
      }
    }
    return value;
  }

  writeCatalog(value) {
    return this.store.write(value);
  }

  expertDir(id) {
    return path.join(this.root, "experts", assertId(id));
  }

  activePath(id) {
    return path.join(this.expertDir(id), "expert.json");
  }

  versionPath(id, version) {
    if (!VERSION_PATTERN.test(version)) {
      throw new AppError("EXPERT_VERSION_INVALID", "专家版本不合法", { status: 400 });
    }
    return path.join(this.expertDir(id), "versions", version, "expert.json");
  }

  writeDefinition(definition) {
    const text = `${JSON.stringify(definition, null, 2)}\n`;
    writeTextAtomic(this.root, this.versionPath(definition.id, definition.version), text);
    writeTextAtomic(this.root, this.activePath(definition.id), text);
    return { sha256: fingerprint(definition), sizeBytes: Buffer.byteLength(text, "utf8") };
  }

  readDefinitionFile(file) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      throw new AppError("EXPERT_NOT_FOUND", "专家不存在", { status: 404 });
    }
    try {
      return { text, value: JSON.parse(text) };
    } catch {
      throw new AppError("EXPERT_CORRUPTED", "专家定义文件损坏", { status: 500 });
    }
  }

  seedBuiltins() {
    const catalog = this.readCatalog();
    if (catalog.seededBuiltins === true) return;
    const now = new Date().toISOString();
    for (const item of BUILTIN_EXPERTS) {
      if (catalog.experts.some((entry) => entry.id === item.id)) continue;
      const definition = normalizeDefinition(item, {
        id: item.id,
        version: "1.0.0",
        createdAt: now,
        updatedAt: now,
        source: { type: "builtin" },
      });
      const written = this.writeDefinition(definition);
      catalog.experts.push({
        id: definition.id,
        name: definition.name,
        description: definition.description,
        category: definition.category,
        enabled: definition.enabled,
        currentVersion: definition.version,
        source: definition.source,
        skillCount: definition.skills.length,
        toolCount: definition.tools.allow.length + definition.tools.deny.length,
        sha256: written.sha256,
        updatedAt: definition.updatedAt,
      });
    }
    catalog.seededBuiltins = true;
    this.writeCatalog(catalog);
    this.logger.info("builtin experts seeded", { count: BUILTIN_EXPERTS.length });
  }

  list() {
    return this.readCatalog().experts
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))
      .map(toSummary);
  }

  findEntry(id) {
    assertId(id);
    const entry = this.readCatalog().experts.find((item) => item.id === id);
    if (!entry) throw new AppError("EXPERT_NOT_FOUND", "专家不存在", { status: 404 });
    return entry;
  }

  entry(id) {
    return structuredClone(this.findEntry(id));
  }

  /** @param {string} id @param {{ version?: string }} [options] */
  get(id, { version } = {}) {
    const entry = this.findEntry(id);
    const selected = version ?? entry.currentVersion;
    if (version && version !== entry.currentVersion && !VERSION_PATTERN.test(version)) {
      throw new AppError("EXPERT_VERSION_INVALID", "专家版本不合法", { status: 400 });
    }
    const file = version ? this.versionPath(id, selected) : this.activePath(id);
    const { value } = this.readDefinitionFile(file);
    if (!value || value.id !== id || !VERSION_PATTERN.test(value.version)) {
      throw new AppError("EXPERT_CORRUPTED", "专家定义文件损坏", { status: 500 });
    }
    // 活跃版本与索引里的哈希对不上时，说明文件被外部改过；版本快照允许只读查看。
    if (!version && entry.sha256 && fingerprint(value) !== entry.sha256) {
      throw new AppError("EXPERT_INTEGRITY_FAILED", "专家定义与索引不一致", { status: 409 });
    }
    // 启停只落在 catalog，避免每次开关都产生新版本快照。
    value.enabled = entry.enabled !== false;
    return structuredClone(value);
  }

  create(input = {}) {
    const id = assertId(input.id);
    const catalog = this.readCatalog();
    if (catalog.experts.some((entry) => entry.id === id)) {
      throw new AppError("EXPERT_ALREADY_EXISTS", "专家已存在", { status: 409 });
    }
    const now = new Date().toISOString();
    const definition = normalizeDefinition(input, {
      id,
      version: "1.0.0",
      createdAt: now,
      updatedAt: now,
      source: { type: "local" },
    });
    const written = this.writeDefinition(definition);
    catalog.experts.push({
      id,
      name: definition.name,
      description: definition.description,
      category: definition.category,
      enabled: definition.enabled,
      currentVersion: definition.version,
      source: definition.source,
      skillCount: definition.skills.length,
      toolCount: definition.tools.allow.length + definition.tools.deny.length,
      sha256: written.sha256,
      updatedAt: definition.updatedAt,
    });
    this.writeCatalog(catalog);
    this.logger.info("expert created", { expertId: id, version: definition.version });
    return structuredClone(definition);
  }

  update(id, input = {}) {
    assertId(id);
    const catalog = this.readCatalog();
    const index = catalog.experts.findIndex((entry) => entry.id === id);
    if (index === -1) throw new AppError("EXPERT_NOT_FOUND", "专家不存在", { status: 404 });
    const previous = this.get(id);
    const candidate = normalizeDefinition(
      { ...previous, ...input, id },
      {
        id,
        version: previous.version,
        createdAt: previous.createdAt,
        updatedAt: new Date().toISOString(),
        source: previous.source,
      },
    );
    // 只有内容真变了才推进版本；改启停等元数据不产生新快照。
    const changed = contentFingerprint(candidate) !== contentFingerprint(previous);
    const definition = changed
      ? normalizeDefinition(candidate, {
        id,
        version: nextVersion(previous.version),
        createdAt: previous.createdAt,
        updatedAt: candidate.updatedAt,
        source: previous.source,
      })
      : { ...previous, enabled: candidate.enabled, updatedAt: candidate.updatedAt };
    if (changed) this.writeDefinition(definition);
    const written = changed
      ? { sha256: fingerprint(definition) }
      : { sha256: catalog.experts[index].sha256 };
    catalog.experts[index] = {
      ...catalog.experts[index],
      name: definition.name,
      description: definition.description,
      category: definition.category,
      enabled: definition.enabled,
      currentVersion: definition.version,
      source: definition.source,
      skillCount: definition.skills.length,
      toolCount: definition.tools.allow.length + definition.tools.deny.length,
      sha256: written.sha256,
      updatedAt: definition.updatedAt,
    };
    this.writeCatalog(catalog);
    if (changed) this.logger.info("expert updated", { expertId: id, version: definition.version });
    return structuredClone(definition);
  }

  /**
   * 市场安装专用：按发布版本落盘，不推进本地补丁版本。
   * @param {Record<string, *>} input
   * @param {{ version?: string, source?: Record<string, *> }} [options]
   */
  put(input, { version, source } = {}) {
    const id = assertId(input.id);
    const catalog = this.readCatalog();
    const index = catalog.experts.findIndex((entry) => entry.id === id);
    let previous = null;
    if (index >= 0) {
      try { previous = this.get(id); } catch { previous = null; }
    }
    const now = new Date().toISOString();
    const sourceInfo = source ?? previous?.source ?? { type: "local" };
    const definition = normalizeDefinition({ ...input, source: sourceInfo }, {
      id,
      version: version && VERSION_PATTERN.test(version) ? version : (previous?.version ?? "1.0.0"),
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
      source: sourceInfo,
    });
    const written = this.writeDefinition(definition);
    const entry = {
      id,
      name: definition.name,
      description: definition.description,
      category: definition.category,
      enabled: definition.enabled,
      currentVersion: definition.version,
      source: definition.source,
      skillCount: definition.skills.length,
      toolCount: definition.tools.allow.length + definition.tools.deny.length,
      sha256: written.sha256,
      updatedAt: definition.updatedAt,
    };
    if (index >= 0) catalog.experts[index] = entry;
    else catalog.experts.push(entry);
    this.writeCatalog(catalog);
    return structuredClone(definition);
  }

  /** 列出专家本地版本快照，供回滚和审计。 */
  listVersions(id) {
    const entry = this.findEntry(id);
    const dir = path.join(this.expertDir(id), "versions");
    let names;
    try {
      names = fs.readdirSync(dir, { withFileTypes: true }).filter((item) => item.isDirectory()).map((item) => item.name);
    } catch {
      return [];
    }
    const versions = [];
    for (const name of names) {
      if (!VERSION_PATTERN.test(name)) continue;
      const file = this.versionPath(id, name);
      try {
        const stat = fs.statSync(file);
        const { value } = this.readDefinitionFile(file);
        versions.push({
          version: name,
          createdAt: value?.createdAt ?? null,
          updatedAt: value?.updatedAt ?? null,
          sizeBytes: stat.size,
          current: name === entry.currentVersion,
        });
      } catch {
        // 损坏的快照不阻塞其他版本展示。
      }
    }
    return versions.sort((a, b) => compareVersions(b.version, a.version));
  }

  /** 市场回滚：把已有版本快照重新设为当前版本。 */
  activateVersion(id, version) {
    this.findEntry(id);
    const file = this.versionPath(id, version);
    const { value } = this.readDefinitionFile(file);
    if (!value || value.id !== id || value.version !== version) {
      throw new AppError("EXPERT_CORRUPTED", "专家版本快照损坏", { status: 500 });
    }
    const text = `${JSON.stringify(value, null, 2)}\n`;
    writeTextAtomic(this.root, this.activePath(id), text);
    const catalog = this.readCatalog();
    const target = catalog.experts.find((item) => item.id === id);
    target.currentVersion = version;
    target.sha256 = fingerprint(value);
    target.updatedAt = new Date().toISOString();
    this.writeCatalog(catalog);
    value.enabled = target.enabled !== false;
    return structuredClone(value);
  }

  setEnabled(id, enabled) {
    assertId(id);
    const catalog = this.readCatalog();
    const entry = catalog.experts.find((item) => item.id === id);
    if (!entry) throw new AppError("EXPERT_NOT_FOUND", "专家不存在", { status: 404 });
    entry.enabled = Boolean(enabled);
    entry.updatedAt = new Date().toISOString();
    this.writeCatalog(catalog);
    const definition = this.get(id);
    definition.enabled = entry.enabled;
    definition.updatedAt = entry.updatedAt;
    return structuredClone(definition);
  }

  remove(id) {
    assertId(id);
    const catalog = this.readCatalog();
    const index = catalog.experts.findIndex((entry) => entry.id === id);
    if (index === -1) return false;
    fs.rmSync(this.expertDir(id), { recursive: true, force: true });
    catalog.experts.splice(index, 1);
    this.writeCatalog(catalog);
    this.logger.info("expert removed", { expertId: id });
    return true;
  }

  import(json) {
    let parsed;
    try {
      parsed = typeof json === "string" ? JSON.parse(json) : json;
    } catch {
      throw new AppError("EXPERT_IMPORT_INVALID", "专家文件不是合法 JSON", { status: 400 });
    }
    const raw = parsed?.format === EXPORT_FORMAT ? parsed.expert : parsed;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new AppError("EXPERT_IMPORT_INVALID", "专家文件缺少有效定义", { status: 400 });
    }
    if (raw.id && this.readCatalog().experts.some((entry) => entry.id === raw.id)) {
      throw new AppError("EXPERT_ALREADY_EXISTS", `专家 ${raw.id} 已存在`, { status: 409 });
    }
    return this.create({ ...raw, source: { type: "local" } });
  }

  export(id) {
    const definition = this.get(id);
    return JSON.stringify({
      format: EXPORT_FORMAT,
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      expert: definition,
    }, null, 2);
  }
}

module.exports = { ExpertStore, EXPORT_FORMAT, normalizeDefinition, nextVersion, compareVersions, toSummary };
