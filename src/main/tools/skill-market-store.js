const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { assertNoSymlinks, prepareRoot } = require("./safe-path");
const {
  MAX_ARTIFACT_BYTES,
  assertOperationId,
  assertSourceId,
  assertSkillId,
  assertVersion,
  fail,
  normalizeSources,
  phases,
  publicKeyFingerprint,
} = require("./skill-market-validation");

function checkedPath(root, target) {
  const resolved = assertNoSymlinks(root, target);
  const base = path.resolve(root);
  const relative = path.relative(base, resolved);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    fail("SKILL_MARKET_PATH_REJECTED", "市场路径越界", 403);
  }
  let current = base;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    const parent = current;
    current = path.join(current, part);
    let entries;
    try {
      entries = fs.readdirSync(parent);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      continue;
    }
    const collision = entries.find((entry) => entry.toLowerCase() === part.toLowerCase() && entry !== part);
    if (collision) fail("SKILL_MARKET_PATH_CASE_CONFLICT", "路径存在大小写冲突", 403);
  }
  return resolved;
}

function ensureDirectory(root, target) {
  const resolved = checkedPath(root, target);
  const base = path.resolve(root);
  const relative = path.relative(base, resolved);
  if (!relative) return resolved;
  let current = base;
  for (const part of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    checkedPath(root, current);
    try {
      fs.mkdirSync(current);
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail("SKILL_MARKET_PATH_REJECTED", "市场目录不是安全目录", 403);
    checkedPath(root, current);
  }
  return resolved;
}

function exists(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function normalizeVersionHashes(value) {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("SKILL_MARKET_SOURCES_STATE_INVALID", "官方源版本哈希状态损坏", 500);
  const entries = Object.entries(value);
  if (entries.length > 100_000) fail("SKILL_MARKET_SOURCES_STATE_INVALID", "官方源版本哈希状态超过上限", 500);
  const normalized = {};
  for (const [key, hash] of entries) {
    const separator = key.indexOf("@");
    try {
      assertSkillId(key.slice(0, separator));
      assertVersion(key.slice(separator + 1));
    } catch {
      fail("SKILL_MARKET_SOURCES_STATE_INVALID", "官方源版本哈希状态包含非法键", 500);
    }
    if (separator < 1 || key.indexOf("@", separator + 1) !== -1 || typeof hash !== "string" || !/^[0-9a-f]{64}$/.test(hash)) {
      fail("SKILL_MARKET_SOURCES_STATE_INVALID", "官方源版本哈希状态损坏", 500);
    }
    normalized[key] = hash;
  }
  return normalized;
}

class MarketStorage {
  constructor({ root, skillsStore }) {
    if (!root) fail("SKILL_MARKET_ROOT_REQUIRED", "Tools root 不能为空");
    this.toolsRoot = prepareRoot(root);
    this.skillsStore = skillsStore;
    this.skillsRoot = path.resolve(skillsStore.root);
    if (path.basename(this.skillsRoot) !== "skills" || path.resolve(path.dirname(this.skillsRoot)) !== path.resolve(this.toolsRoot)) {
      fail("SKILL_MARKET_ROOT_INVALID", "SkillsStore 必须位于 <tools>/skills");
    }
    this.marketRoot = ensureDirectory(this.toolsRoot, path.join(this.toolsRoot, "skill-market"));
    this.sourcesPath = path.join(this.marketRoot, "sources.json");
    this.catalogCacheRoot = path.join(this.marketRoot, "catalog-cache");
    this.downloadsRoot = path.join(this.marketRoot, "downloads");
    this.stagingRoot = path.join(this.marketRoot, "staging");
    this.cacheRoot = path.join(this.marketRoot, "cache");
    this.transactionsRoot = path.join(this.marketRoot, "transactions");
    this.trashRoot = path.join(this.marketRoot, "trash");
  }

  sourceStatePath() {
    return checkedPath(this.marketRoot, this.sourcesPath);
  }

  catalogCachePaths(sourceId) {
    assertSourceId(sourceId);
    const directory = ensureDirectory(this.marketRoot, path.join(this.catalogCacheRoot, sourceId));
    return {
      directory,
      catalog: checkedPath(this.marketRoot, path.join(directory, "catalog.json")),
      signature: checkedPath(this.marketRoot, path.join(directory, "catalog.json.sig")),
    };
  }

  downloadPath(operationId) {
    assertOperationId(operationId);
    ensureDirectory(this.marketRoot, this.downloadsRoot);
    return checkedPath(this.marketRoot, path.join(this.downloadsRoot, `${operationId}.part`));
  }

  stagingDirectory(operationId) {
    assertOperationId(operationId);
    ensureDirectory(this.marketRoot, this.stagingRoot);
    return checkedPath(this.marketRoot, path.join(this.stagingRoot, operationId));
  }

  stagingPath(operationId) {
    const directory = ensureDirectory(this.marketRoot, this.stagingDirectory(operationId));
    return checkedPath(this.marketRoot, path.join(directory, "SKILL.md"));
  }

  cacheDirectory(sourceId, skillId) {
    assertSourceId(sourceId);
    assertSkillId(skillId);
    return ensureDirectory(this.marketRoot, path.join(this.cacheRoot, sourceId, skillId));
  }

  cachePath(sourceId, skillId, version) {
    const directory = this.cacheDirectory(sourceId, skillId);
    assertVersion(version);
    return checkedPath(this.marketRoot, path.join(directory, `${version}.skill.md`));
  }

  trashDirectory(operationId) {
    assertOperationId(operationId);
    ensureDirectory(this.marketRoot, this.trashRoot);
    return checkedPath(this.marketRoot, path.join(this.trashRoot, operationId));
  }

  transactionPath(operationId) {
    assertOperationId(operationId);
    ensureDirectory(this.marketRoot, this.transactionsRoot);
    return checkedPath(this.marketRoot, path.join(this.transactionsRoot, `${operationId}.json`));
  }

  skillDirectory(skillId) {
    return checkedPath(this.skillsRoot, this.skillsStore.skillDir(skillId));
  }

  skillVersionPath(skillId, version) {
    return checkedPath(this.skillsRoot, this.skillsStore.versionPath(skillId, version));
  }

  skillActivePath(skillId) {
    return checkedPath(this.skillsRoot, this.skillsStore.activePath(skillId));
  }

  readOptionalBytes(root, target, maxBytes) {
    const file = checkedPath(root, target);
    if (!exists(file)) return null;
    let descriptor;
    try {
      const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
      descriptor = fs.openSync(file, flags);
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile() || stat.isSymbolicLink()) fail("SKILL_MARKET_PATH_REJECTED", "市场文件不是普通文件", 403);
      if (stat.size > maxBytes) fail("SKILL_MARKET_FILE_TOO_LARGE", "市场文件超过大小上限", 413);
      const bytes = fs.readFileSync(descriptor);
      if (bytes.length > maxBytes) fail("SKILL_MARKET_FILE_TOO_LARGE", "市场文件超过大小上限", 413);
      checkedPath(root, file);
      const after = fs.lstatSync(file);
      if (!after.isFile() || after.isSymbolicLink() || after.size > maxBytes || (stat.ino && after.ino && stat.ino !== after.ino)) {
        fail("SKILL_MARKET_PATH_CHANGED", "市场文件在读取过程中发生变化", 409);
      }
      return bytes;
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
  }

  readBytes(root, target, maxBytes) {
    const bytes = this.readOptionalBytes(root, target, maxBytes);
    if (bytes === null) fail("SKILL_MARKET_FILE_NOT_FOUND", "市场文件不存在", 404);
    return bytes;
  }

  writeExclusive(root, target, bytes) {
    const file = checkedPath(root, target);
    ensureDirectory(root, path.dirname(file));
    checkedPath(root, file);
    let descriptor;
    let written;
    try {
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
      descriptor = fs.openSync(file, flags, 0o600);
      const before = fs.fstatSync(descriptor);
      if (!before.isFile()) fail("SKILL_MARKET_PATH_REJECTED", "写入目标不是普通文件", 403);
      fs.writeFileSync(descriptor, bytes);
      written = fs.fstatSync(descriptor);
      if (written.size !== bytes.length) fail("SKILL_MARKET_WRITE_FAILED", "文件写入长度不一致", 500);
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
    }
    checkedPath(root, file);
    const after = fs.lstatSync(file);
    if (!after.isFile() || after.isSymbolicLink() || after.size !== bytes.length
      || (written.ino && after.ino && written.ino !== after.ino)) {
      fail("SKILL_MARKET_PATH_CHANGED", "市场文件在写入过程中发生变化", 409);
    }
    return file;
  }

  writeAtomic(root, target, bytes) {
    const file = checkedPath(root, target);
    ensureDirectory(root, path.dirname(file));
    const temporary = checkedPath(root, path.join(path.dirname(file), `.${crypto.randomUUID()}.tmp`));
    let descriptor;
    let written;
    try {
      const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
      descriptor = fs.openSync(temporary, flags, 0o600);
      fs.writeFileSync(descriptor, bytes);
      written = fs.fstatSync(descriptor);
      fs.fsyncSync(descriptor);
      fs.closeSync(descriptor);
      descriptor = undefined;
      checkedPath(root, temporary);
      checkedPath(root, file);
      fs.renameSync(temporary, file);
      checkedPath(root, file);
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== bytes.length
        || (written.ino && stat.ino && written.ino !== stat.ino)) {
        fail("SKILL_MARKET_PATH_CHANGED", "市场文件在替换过程中发生变化", 409);
      }
      return file;
    } finally {
      if (descriptor !== undefined) fs.closeSync(descriptor);
      if (exists(temporary)) fs.unlinkSync(temporary);
    }
  }

  writeJsonAtomic(root, target, value) {
    return this.writeAtomic(root, target, Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8"));
  }

  readJsonStrict(root, target, maxBytes = 2 * 1024 * 1024) {
    const bytes = this.readBytes(root, target, maxBytes);
    try {
      return JSON.parse(bytes.toString("utf8"));
    } catch {
      fail("SKILL_MARKET_JSON_INVALID", "市场 JSON 文件损坏", 500);
    }
  }

  readSourcesState() {
    if (!exists(this.sourceStatePath())) return { schemaVersion: 1, sources: [] };
    const state = this.readJsonStrict(this.marketRoot, this.sourcesPath, 24 * 1024 * 1024);
    if (!state || state.schemaVersion !== 1 || !Array.isArray(state.sources) || Object.keys(state).some((key) => !["schemaVersion", "sources"].includes(key))) {
      fail("SKILL_MARKET_SOURCES_STATE_INVALID", "官方源状态文件损坏", 500);
    }
    const sources = state.sources.map((item) => {
      if (!item || typeof item !== "object" || Object.keys(item).some((key) => !["id", "catalogUrl", "catalogSignatureUrl", "trust", "lastSequence", "catalogSha256", "versionHashes"].includes(key))) {
        fail("SKILL_MARKET_SOURCES_STATE_INVALID", "官方源状态文件损坏", 500);
      }
      const trust = { id: item.id, catalogUrl: item.catalogUrl, catalogSignatureUrl: item.catalogSignatureUrl, trust: item.trust };
      normalizeSources([trust]);
      if (!Number.isSafeInteger(item.lastSequence) || item.lastSequence < -1
        || (item.catalogSha256 !== null && !/^[0-9a-f]{64}$/.test(item.catalogSha256))) {
        fail("SKILL_MARKET_SOURCES_STATE_INVALID", "官方源状态文件损坏", 500);
      }
      return {
        ...normalizeSources([trust])[0],
        lastSequence: item.lastSequence,
        catalogSha256: item.catalogSha256,
        versionHashes: normalizeVersionHashes(item.versionHashes),
      };
    });
    if (new Set(sources.map((item) => item.id)).size !== sources.length) fail("SKILL_MARKET_SOURCES_STATE_INVALID", "官方源状态包含重复 ID", 500);
    return { schemaVersion: 1, sources };
  }

  writeSourcesState(sources) {
    const normalized = normalizeSources(sources.map((source) => ({
      id: source.id,
      catalogUrl: source.catalogUrl,
      catalogSignatureUrl: source.catalogSignatureUrl,
      trust: source.trust,
    })));
    const value = {
      schemaVersion: 1,
      sources: normalized.map((source, index) => ({
        ...source,
        lastSequence: sources[index].lastSequence ?? -1,
        catalogSha256: sources[index].catalogSha256 ?? null,
        versionHashes: normalizeVersionHashes(sources[index].versionHashes),
      })),
    };
    this.writeJsonAtomic(this.marketRoot, this.sourcesPath, value);
    return value;
  }

  readTransaction(operationId) {
    const transaction = this.readJsonStrict(this.marketRoot, this.transactionPath(operationId));
    if (!transaction || transaction.operationId !== operationId || !phases.has(transaction.phase)) {
      fail("SKILL_MARKET_TRANSACTION_INVALID", "事务日志损坏", 500);
    }
    return transaction;
  }

  writeTransaction(transaction) {
    assertOperationId(transaction.operationId);
    if (!phases.has(transaction.phase)) fail("SKILL_MARKET_TRANSACTION_INVALID", "事务状态不合法", 500);
    this.writeJsonAtomic(this.marketRoot, this.transactionPath(transaction.operationId), transaction);
    return transaction;
  }

  listTransactions() {
    ensureDirectory(this.marketRoot, this.transactionsRoot);
    const directory = checkedPath(this.marketRoot, this.transactionsRoot);
    return fs.readdirSync(directory)
      .filter((name) => name.endsWith(".json"))
      .map((name) => this.readTransaction(name.slice(0, -5)))
      .sort((left, right) => (left.ordinal ?? 0) - (right.ordinal ?? 0)
        || String(left.createdAt).localeCompare(String(right.createdAt)) || left.operationId.localeCompare(right.operationId));
  }

  readCatalog() {
    checkedPath(this.skillsRoot, this.skillsStore.catalogPath);
    for (let index = 1; index <= 3; index++) checkedPath(this.skillsRoot, `${this.skillsStore.catalogPath}.bak.${index}`);
    const catalog = this.skillsStore.readCatalog();
    checkedPath(this.skillsRoot, this.skillsStore.catalogPath);
    return catalog;
  }

  writeCatalog(catalog) {
    const file = checkedPath(this.skillsRoot, this.skillsStore.catalogPath);
    const backup = checkedPath(this.skillsRoot, `${file}.bak.1`);
    const bytes = Buffer.from(`${JSON.stringify(catalog, null, 2)}\n`, "utf8");
    if (exists(file)) {
      const previous = this.readBytes(this.skillsRoot, file, 16 * 1024 * 1024);
      this.writeAtomic(this.skillsRoot, backup, previous);
    }
    this.writeAtomic(this.skillsRoot, file, bytes);
    return catalog;
  }

  removeFile(root, target) {
    const file = checkedPath(root, target);
    if (!exists(file)) return false;
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) fail("SKILL_MARKET_PATH_REJECTED", "待删除市场路径不是普通文件", 403);
    fs.unlinkSync(file);
    checkedPath(root, file);
    return true;
  }

  removeTree(root, target) {
    const directory = checkedPath(root, target);
    if (!exists(directory)) return false;
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail("SKILL_MARKET_PATH_REJECTED", "待删除市场目录不是安全目录", 403);
    fs.rmSync(directory, { recursive: true, force: true });
    checkedPath(root, directory);
    return true;
  }

  moveDirectory(sourceRoot, source, destinationRoot, destination) {
    const from = checkedPath(sourceRoot, source);
    const to = checkedPath(destinationRoot, destination);
    ensureDirectory(destinationRoot, path.dirname(to));
    const stat = fs.lstatSync(from);
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail("SKILL_MARKET_PATH_REJECTED", "待移动技能目录不安全", 403);
    if (exists(to)) fail("SKILL_MARKET_PATH_REJECTED", "回收站目标已存在", 409);
    fs.renameSync(from, to);
    checkedPath(destinationRoot, to);
    const after = fs.lstatSync(to);
    if (!after.isDirectory() || after.isSymbolicLink() || (stat.ino && after.ino && stat.ino !== after.ino)) {
      fail("SKILL_MARKET_PATH_CHANGED", "技能目录移动后发生变化", 409);
    }
    return to;
  }

  syncActive(skillId, enabled, bytes) {
    const file = this.skillActivePath(skillId);
    if (enabled) {
      this.writeAtomic(this.skillsRoot, file, bytes);
    } else {
      this.removeFile(this.skillsRoot, file);
    }
  }

  readSkillVersion(skillId, version) {
    const file = this.skillVersionPath(skillId, version);
    return this.readBytes(this.skillsRoot, file, MAX_ARTIFACT_BYTES);
  }

  removeSkillVersion(skillId, version) {
    const file = this.skillVersionPath(skillId, version);
    const removed = this.removeFile(this.skillsRoot, file);
    const directory = checkedPath(this.skillsRoot, path.dirname(file));
    if (exists(directory)) {
      const stat = fs.lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) fail("SKILL_MARKET_PATH_REJECTED", "版本目录不安全", 403);
      try {
        fs.rmdirSync(directory);
      } catch (error) {
        if (error?.code !== "ENOTEMPTY" && error?.code !== "EEXIST" && error?.code !== "ENOENT") throw error;
      }
    }
    return removed;
  }

  sourceSummary(source) {
    return {
      id: source.id,
      algorithm: source.trust.algorithm,
      keyId: source.trust.keyId,
      keyFingerprint: publicKeyFingerprint(source.trust.publicKey),
      lastSequence: source.lastSequence ?? -1,
    };
  }
}

module.exports = { MarketStorage, checkedPath, ensureDirectory };
