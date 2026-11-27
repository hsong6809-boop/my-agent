const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { AtomicJsonStore } = require("../lib/atomic-json");
const { AppError, normalizeError } = require("../lib/errors");
const { assertNoSymlinks, prepareRoot, writeTextAtomic } = require("./safe-path");

const ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const MAX_CONTENT_BYTES = 512 * 1024;
const quietLogger = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} };

function assertString(value, field, maximum) {
  if (typeof value !== "string" || !value.trim() || value.length > maximum || /[\r\n\0]/.test(value)) {
    throw new AppError("SKILL_INVALID", `${field} 不合法`, { status: 400 });
  }
  return value.trim();
}

function parseFrontmatter(content) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(content);
  if (!match) return null;
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const item = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (!item) continue;
    let value = item[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    fields[item[1]] = value;
  }
  return { fields, body: content.slice(match[0].length) };
}

function normalizeMarkdown(input) {
  if (input.content !== undefined && typeof input.content !== "string") {
    throw new AppError("SKILL_INVALID", "content 必须是字符串", { status: 400 });
  }
  const parsed = parseFrontmatter(input.content ?? "");
  const name = assertString(input.name ?? parsed?.fields.name, "name", 64);
  const description = assertString(input.description ?? parsed?.fields.description, "description", 1024);
  const body = parsed ? parsed.body : (input.content ?? "");
  const markdown = `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${body.trim()}\n`;
  if (Buffer.byteLength(markdown, "utf8") > MAX_CONTENT_BYTES) {
    throw new AppError("SKILL_TOO_LARGE", "SKILL.md 超过大小上限", { status: 413 });
  }
  return { name, description, markdown };
}

function nextVersion(version) {
  const match = VERSION_PATTERN.exec(version);
  if (!match) throw new AppError("SKILL_VERSION_INVALID", "Skill 版本不合法", { status: 400 });
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`;
}

function fingerprint(content) {
  return crypto.createHash("sha256").update(content).digest("hex");
}

class SkillsStore {
  /**
   * @param {{ root?: string, logger?: import("../lib/logger").LoggerLike }} [options]
   */
  constructor({ root, logger = quietLogger } = {}) {
    if (!root) throw new AppError("SKILL_ROOT_REQUIRED", "Skills root 不能为空", { status: 400 });
    this.root = prepareRoot(root);
    this.logger = logger.child ? logger.child({ component: "skills-store" }) : logger;
    this.catalogPath = path.join(this.root, "catalog.json");
    this.store = new AtomicJsonStore(this.catalogPath, { version: 1, skills: [] });
  }

  readCatalog() {
    assertNoSymlinks(this.root, this.catalogPath);
    const value = this.store.read();
    if (!value || value.version !== 1 || !Array.isArray(value.skills)) {
      throw new AppError("SKILL_CATALOG_INVALID", "Skills 目录索引损坏", { status: 500 });
    }
    const ids = new Set();
    for (const skill of value.skills) {
      this.assertId(skill.id);
      if (ids.has(skill.id) || !VERSION_PATTERN.test(skill.currentVersion) || !Array.isArray(skill.versions)
        || !skill.versions.some((item) => item.version === skill.currentVersion)) {
        throw new AppError("SKILL_CATALOG_INVALID", "Skills 目录索引损坏", { status: 500 });
      }
      const versions = new Set();
      for (const item of skill.versions) {
        if (!VERSION_PATTERN.test(item.version) || versions.has(item.version)
          || !/^[a-f0-9]{64}$/.test(item.sha256) || !Number.isSafeInteger(item.sizeBytes) || item.sizeBytes < 1) {
          throw new AppError("SKILL_CATALOG_INVALID", "Skills 版本索引损坏", { status: 500 });
        }
        versions.add(item.version);
      }
      ids.add(skill.id);
    }
    return value;
  }

  writeCatalog(value) {
    assertNoSymlinks(this.root, this.catalogPath);
    return this.store.write(value);
  }

  assertId(id) {
    if (typeof id !== "string" || !ID_PATTERN.test(id) || id === "." || id === "..") {
      throw new AppError("SKILL_PATH_REJECTED", "Skill id 不合法", { status: 400 });
    }
    return id;
  }

  skillDir(id) {
    this.assertId(id);
    return assertNoSymlinks(this.root, path.join(this.root, "skills", id));
  }

  versionPath(id, version) {
    if (typeof version !== "string" || !VERSION_PATTERN.test(version)) {
      throw new AppError("SKILL_VERSION_INVALID", "Skill 版本不合法", { status: 400 });
    }
    return assertNoSymlinks(this.root, path.join(this.skillDir(id), "versions", version, "SKILL.md"));
  }

  activePath(id) {
    return assertNoSymlinks(this.root, path.join(this.skillDir(id), "SKILL.md"));
  }

  find(id) {
    this.assertId(id);
    const skill = this.readCatalog().skills.find((item) => item.id === id);
    if (!skill) throw new AppError("SKILL_NOT_FOUND", "Skill 不存在", { status: 404 });
    return skill;
  }

  publicSkill(skill, content) {
    const result = structuredClone(skill);
    if (content !== undefined) result.content = content;
    return result;
  }

  /** @param {{ includeContent?: boolean }} [options] */
  list({ includeContent = false } = {}) {
    return this.readCatalog().skills
      .slice()
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((skill) => this.publicSkill(skill, includeContent ? this.readVersion(skill.id, skill.currentVersion) : undefined));
  }

  readVersion(id, version) {
    const record = this.find(id).versions.find((item) => item.version === version);
    if (!record) throw new AppError("SKILL_NOT_FOUND", "Skill 版本不存在", { status: 404 });
    const file = this.versionPath(id, version);
    let stat;
    try { stat = fs.lstatSync(file); } catch { throw new AppError("SKILL_NOT_FOUND", "Skill 版本不存在", { status: 404 }); }
    if (!stat.isFile() || stat.size > MAX_CONTENT_BYTES) {
      throw new AppError("SKILL_TOO_LARGE", "SKILL.md 不是有效文件", { status: 413 });
    }
    const content = fs.readFileSync(file, "utf8");
    const parsed = parseFrontmatter(content);
    if (!parsed?.fields.name || !parsed?.fields.description) {
      throw new AppError("SKILL_INVALID", "SKILL.md 缺少 frontmatter", { status: 400 });
    }
    if (fingerprint(content) !== record.sha256 || stat.size !== record.sizeBytes) {
      throw new AppError("SKILL_INTEGRITY_FAILED", "SKILL.md 与版本索引不一致", { status: 409 });
    }
    return content;
  }

  writeVersion(id, version, markdown) {
    const file = this.versionPath(id, version);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    assertNoSymlinks(this.root, file);
    fs.writeFileSync(file, markdown, { encoding: "utf8", flag: "wx" });
    return fingerprint(markdown);
  }

  syncActive(skill, markdown) {
    const file = this.activePath(skill.id);
    if (skill.enabled) {
      writeTextAtomic(this.root, file, markdown);
    } else if (fs.existsSync(file)) {
      fs.unlinkSync(file);
    }
  }

  create(id, input = {}) {
    this.assertId(id);
    const normalized = normalizeMarkdown(input);
    const catalog = this.readCatalog();
    if (catalog.skills.some((skill) => skill.id === id)) {
      throw new AppError("SKILL_ALREADY_EXISTS", "Skill 已存在", { status: 409 });
    }
    const now = new Date().toISOString();
    const skill = {
      id,
      name: normalized.name,
      description: normalized.description,
      enabled: input.enabled !== false,
      currentVersion: "1.0.0",
      createdAt: now,
      updatedAt: now,
      versions: [],
    };
    const digest = this.writeVersion(id, skill.currentVersion, normalized.markdown);
    skill.versions.push({ version: skill.currentVersion, createdAt: now, sha256: digest, sizeBytes: Buffer.byteLength(normalized.markdown) });
    this.syncActive(skill, normalized.markdown);
    catalog.skills.push(skill);
    this.writeCatalog(catalog);
    this.logger.info("skill created", { skillId: id, version: skill.currentVersion });
    return this.publicSkill(skill);
  }

  update(id, input = {}) {
    const catalog = this.readCatalog();
    const skill = catalog.skills.find((item) => item.id === id);
    if (!skill) return this.find(id);
    const previous = this.readVersion(id, skill.currentVersion);
    const parsed = parseFrontmatter(previous);
    const normalized = normalizeMarkdown({
      name: input.name ?? skill.name,
      description: input.description ?? skill.description,
      content: input.content ?? parsed.body,
    });
    const version = nextVersion(skill.currentVersion);
    const now = new Date().toISOString();
    const digest = this.writeVersion(id, version, normalized.markdown);
    Object.assign(skill, {
      name: normalized.name,
      description: normalized.description,
      currentVersion: version,
      updatedAt: now,
      versions: [...skill.versions, { version, createdAt: now, sha256: digest, sizeBytes: Buffer.byteLength(normalized.markdown) }],
    });
    this.syncActive(skill, normalized.markdown);
    this.writeCatalog(catalog);
    this.logger.info("skill updated", { skillId: id, version });
    return this.publicSkill(skill);
  }

  setEnabled(id, enabled) {
    const catalog = this.readCatalog();
    const skill = catalog.skills.find((item) => item.id === id);
    if (!skill) return this.find(id);
    skill.enabled = Boolean(enabled);
    skill.updatedAt = new Date().toISOString();
    this.syncActive(skill, this.readVersion(id, skill.currentVersion));
    this.writeCatalog(catalog);
    return this.publicSkill(skill);
  }

  remove(id) {
    this.skillDir(id);
    const catalog = this.readCatalog();
    const index = catalog.skills.findIndex((skill) => skill.id === id);
    if (index === -1) return false;
    fs.rmSync(this.skillDir(id), { recursive: true, force: true });
    catalog.skills.splice(index, 1);
    this.writeCatalog(catalog);
    return true;
  }

  /**
   * @param {string} id
   * @param {object} [options]
   * @param {string} [options.version]
   * @param {boolean} [options.includeContent]
   */
  get(id, { version, includeContent = true } = {}) {
    const skill = this.find(id);
    const selected = version ?? skill.currentVersion;
    if (!skill.versions.some((item) => item.version === selected)) {
      throw new AppError("SKILL_NOT_FOUND", "Skill 版本不存在", { status: 404 });
    }
    return this.publicSkill(skill, includeContent ? this.readVersion(id, selected) : undefined);
  }

  /**
   * @param {string} id
   * @param {{ version?: string, input?: Record<string, *>, executor?: (content: string, context: *) => *, timeoutMs?: number, maxOutputBytes?: number, signal?: AbortSignal }} [options]
   */
  async execute(id, { version, input = {}, executor = /** @type {{ executor?: * }} */ (this).executor, timeoutMs = 30_000, maxOutputBytes = 256 * 1024, signal } = {}) {
    const skill = this.find(id);
    if (!skill.enabled) throw new AppError("SKILL_DISABLED", "Skill 已停用", { status: 403 });
    if (typeof executor !== "function") {
      throw new AppError("SKILL_EXECUTOR_NOT_CONFIGURED", "Skill 执行器未配置", { status: 501 });
    }
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || !Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1) {
      throw new AppError("SKILL_EXECUTION_INVALID", "Skill 执行限制不合法", { status: 400 });
    }
    const selected = version ?? skill.currentVersion;
    if (!skill.versions.some((item) => item.version === selected)) {
      throw new AppError("SKILL_NOT_FOUND", "Skill 版本不存在", { status: 404 });
    }
    const content = this.readVersion(id, selected);
    if (signal?.aborted) throw new AppError("SKILL_CANCELLED", "Skill 执行已取消", { status: 499 });
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    let timer;
    try {
      const execution = Promise.resolve().then(() => executor(content, {
        skill: this.publicSkill(skill),
        version: selected,
        input,
        signal: controller.signal,
      }));
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new AppError("SKILL_TIMEOUT", "Skill 执行超时", { status: 408 });
          controller.abort(err);
          reject(err);
        }, timeoutMs);
        timer.unref?.();
      });
      const result = await Promise.race([execution, timeout]);
      const serialized = result === undefined ? "" : typeof result === "string" ? result : JSON.stringify(result);
      if (serialized === undefined || Buffer.byteLength(serialized, "utf8") > maxOutputBytes) {
        throw new AppError("SKILL_OUTPUT_TOO_LARGE", "Skill 输出超过大小上限", { status: 413 });
      }
      return result;
    } catch (err) {
      if (controller.signal.aborted) {
        throw controller.signal.reason instanceof AppError
          ? controller.signal.reason
          : new AppError("SKILL_CANCELLED", "Skill 执行已取消", { status: 499 });
      }
      throw normalizeError(err);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}

module.exports = { SkillsStore, normalizeMarkdown, parseFrontmatter, nextVersion };
