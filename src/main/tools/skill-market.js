const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { AppError, normalizeError } = require("../lib/errors");
const { SkillsStore } = require("./skills-store");
const { MarketStorage } = require("./skill-market-store");
const { ByteDownloader } = require("./skill-market-download");
const {
  MAX_ARTIFACT_BYTES,
  MAX_CATALOG_BYTES,
  assertExactKeys,
  assertOperationId,
  assertSkillId,
  assertSourceId,
  assertVersion,
  compareVersions,
  fail,
  findCatalogVersion,
  normalizeSources,
  parseSkillMarkdown,
  publicCatalog,
  publicKeyFingerprint,
  validateArtifact,
  verifyCatalogBytes,
  assertCatalogVersionHashes,
} = require("./skill-market-validation");

const quietLogger = { child(_context) { return this; }, debug(_message, _fields) {}, info(_message, _fields) {}, warn(_message, _fields) {}, error(_message, _fields) {} };
const TRANSITIONS = {
  queued: new Set(["downloading", "verifying", "staging", "failed", "recovering"]),
  downloading: new Set(["verifying", "failed", "recovering"]),
  verifying: new Set(["staging", "failed", "recovering"]),
  staging: new Set(["ready_to_commit", "failed", "recovering"]),
  ready_to_commit: new Set(["committing", "failed", "recovering"]),
  committing: new Set(["committed", "failed", "recovering"]),
  committed: new Set(["refreshing_engine", "ready", "recovering"]),
  refreshing_engine: new Set(["ready", "committed", "recovering"]),
  ready: new Set(["recovering"]),
  recovering: new Set(["queued", "downloading", "verifying", "staging", "ready_to_commit", "committing", "committed", "refreshing_engine", "ready", "failed"]),
  failed: new Set(["queued", "recovering"]),
};

function errorInfo(error) {
  const normalized = normalizeError(error);
  const retryable = [
    "SKILL_MARKET_DOWNLOAD_TIMEOUT",
    "SKILL_MARKET_DOWNLOAD_NETWORK",
    "SKILL_MARKET_DOWNLOAD_HTTP_ERROR",
    "SKILL_MARKET_DOWNLOAD_RESPONSE_INVALID",
    "SKILL_MARKET_DOWNLOAD_REDIRECT_LIMIT",
    "SKILL_MARKET_DNS_FAILED",
    "SKILL_MARKET_ENGINE_REFRESH_FAILED",
    "SKILL_MARKET_OPERATION_INTERRUPTED",
    "SKILL_MARKET_WRITE_FAILED",
    "SKILL_MARKET_CATALOG_CHANGED",
  ].includes(normalized.code);
  return { code: normalized.code, message: normalized.message, retryable };
}

function marketOrigin(skill) {
  return skill?.origin?.type === "market" ? skill.origin : null;
}

function sameOrigin(left, right) {
  return left?.type === "market" && right?.type === "market"
    && left.sourceId === right.sourceId && left.keyId === right.keyId
    && left.keyFingerprint === right.keyFingerprint;
}

class SkillMarket {
  constructor({
    root = undefined,
    skillsStore = undefined,
    sources = [],
    enabled = false,
    fetchImpl = undefined,
    dnsLookup = undefined,
    timeoutMs = 15_000,
    maxRedirects = 3,
    maxConcurrent = 2,
    maxCatalogBytes = MAX_CATALOG_BYTES,
    retainedVersions = 3,
    refreshEngine = async (_context) => {},
    hooks = { beforePhase: undefined, afterPhase: undefined, beforeCatalogCommit: undefined, afterCatalogCommit: undefined, beforeEngineRefresh: undefined, afterEngineRefresh: undefined },
    now = () => new Date().toISOString(),
    logger = quietLogger,
  } = {}) {
    if (!root) fail("SKILL_MARKET_ROOT_REQUIRED", "Tools root 不能为空");
    if (typeof enabled !== "boolean") fail("SKILL_MARKET_CONFIG_INVALID", "enabled 必须是布尔值");
    if (!Number.isSafeInteger(maxCatalogBytes) || maxCatalogBytes < 1 || maxCatalogBytes > MAX_CATALOG_BYTES) {
      fail("SKILL_MARKET_CONFIG_INVALID", "maxCatalogBytes 必须在 1 到 1 MiB 之间");
    }
    if (!Number.isSafeInteger(retainedVersions) || retainedVersions < 3 || retainedVersions > 20) {
      fail("SKILL_MARKET_CONFIG_INVALID", "retainedVersions 必须在 3 到 20 之间");
    }
    if (typeof refreshEngine !== "function" || typeof now !== "function" || !hooks || typeof hooks !== "object") {
      fail("SKILL_MARKET_CONFIG_INVALID", "市场回调配置不合法");
    }
    if (fetchImpl !== undefined && typeof fetchImpl !== "function") fail("SKILL_MARKET_CONFIG_INVALID", "fetchImpl 必须是函数");
    if (dnsLookup !== undefined && typeof dnsLookup !== "function") fail("SKILL_MARKET_CONFIG_INVALID", "dnsLookup 必须是函数");
    this.root = root;
    this.skillsStore = skillsStore ?? new SkillsStore({ root: path.join(root, "skills"), logger });
    this.storage = new MarketStorage({ root, skillsStore: this.skillsStore });
    this.enabled = enabled;
    this.maxCatalogBytes = maxCatalogBytes;
    this.retainedVersions = retainedVersions;
    this.refreshEngine = refreshEngine;
    this.hooks = hooks;
    this.now = now;
    this.logger = logger.child ? logger.child({ component: "skill-market" }) : logger;
    this.downloader = new ByteDownloader({ fetchImpl, dnsLookup, timeoutMs, maxRedirects, maxConcurrent });
    const injectedSources = normalizeSources(sources);
    const previousState = this.storage.readSourcesState();
    const previousById = new Map(previousState.sources.map((source) => [source.id, source]));
    this.sources = injectedSources.map((source) => {
      const previous = previousById.get(source.id);
      const sameTrust = previous && previous.trust.keyId === source.trust.keyId && previous.trust.publicKey === source.trust.publicKey;
      return {
        ...source,
        lastSequence: previous?.lastSequence ?? -1,
        catalogSha256: sameTrust ? previous?.catalogSha256 ?? null : null,
        versionHashes: previous?.versionHashes ?? {},
      };
    });
    if (injectedSources.length > 0 || enabled || !fs.existsSync(this.storage.sourcesPath)) {
      const persisted = previousState.sources.map((previous) => this.sources.find((source) => source.id === previous.id) ?? previous);
      for (const source of this.sources) {
        if (!persisted.some((item) => item.id === source.id)) persisted.push(source);
      }
      const written = this.storage.writeSourcesState(persisted);
      this.sources = this.sources.map((source) => written.sources.find((item) => item.id === source.id));
    }
    this.mutationTail = Promise.resolve();
  }

  enqueue(work) {
    const result = this.mutationTail.then(work, work);
    this.mutationTail = result.catch(() => {});
    return result;
  }

  assertEnabled() {
    if (!this.enabled) fail("SKILL_MARKET_DISABLED", "官方技能市场默认未启用", 403);
  }

  request(input, allowed, required = []) {
    assertExactKeys(input, allowed);
    for (const field of required) {
      if (!Object.hasOwn(input, field)) fail("SKILL_MARKET_INPUT_INVALID", `缺少字段: ${field}`);
    }
    if (Object.hasOwn(input, "operationId") && input.operationId !== undefined) assertOperationId(input.operationId);
    return input;
  }

  sourceById(sourceId) {
    assertSourceId(sourceId);
    const source = this.sources.find((item) => item.id === sourceId);
    if (!source) fail("SKILL_MARKET_SOURCE_NOT_FOUND", "官方源未由调用方注入或未启用", 404);
    return source;
  }

  listSources() {
    if (arguments.length) fail("SKILL_MARKET_INPUT_INVALID", "listSources 不接受参数");
    return this.sources.map((source) => ({ ...this.storage.sourceSummary(source), enabled: this.enabled }));
  }

  saveOperation(operation) {
    operation.updatedAt = this.now();
    return this.storage.writeTransaction(operation);
  }

  setPhase(operation, phase) {
    operation.phase = phase;
    return this.saveOperation(operation);
  }

  async transition(operation, phase) {
    if (operation.phase === phase) return;
    if (!TRANSITIONS[operation.phase]?.has(phase)) fail("SKILL_MARKET_TRANSITION_INVALID", `不允许从事务状态 ${operation.phase} 切换到 ${phase}`, 500);
    await this.hooks.beforePhase?.(structuredClone(operation), phase);
    await this.setPhase(operation, phase);
    await this.hooks.afterPhase?.(structuredClone(operation), phase);
  }

  createOperation({ kind, sourceId = null, skillId, toVersion = null, operationId = crypto.randomUUID() }) {
    assertOperationId(operationId);
    assertSkillId(skillId);
    if (sourceId !== null) assertSourceId(sourceId);
    if (toVersion !== null) assertVersion(toVersion);
    if (fs.existsSync(this.storage.transactionPath(operationId))) fail("SKILL_MARKET_OPERATION_EXISTS", "operationId 已存在", 409);
    const ordinal = this.storage.listTransactions().reduce((maximum, item) => Math.max(maximum, Number.isSafeInteger(item.ordinal) ? item.ordinal : 0), 0) + 1;
    const timestamp = this.now();
    const operation = {
      schemaVersion: 1,
      operationId,
      ordinal,
      kind,
      sourceId,
      skillId,
      fromVersion: null,
      toVersion,
      previousEnabled: null,
      artifactSha256: null,
      artifactSizeBytes: null,
      keyId: null,
      keyFingerprint: null,
      catalogSequence: null,
      phase: "queued",
      createdAt: timestamp,
      updatedAt: timestamp,
      committedAt: null,
      committed: false,
      versionWriteStarted: false,
      targetVersionExisted: false,
      targetVersionCreated: false,
      movedToTrash: false,
      pruneVersions: [],
      engineRefreshed: false,
      cleaned: false,
      attempts: 0,
      error: null,
      cleanupError: null,
    };
    this.storage.writeTransaction(operation);
    return operation;
  }

  publicOperation(operation) {
    return {
      operationId: operation.operationId,
      kind: operation.kind,
      sourceId: operation.sourceId,
      skillId: operation.skillId,
      fromVersion: operation.fromVersion,
      toVersion: operation.toVersion,
      previousEnabled: operation.previousEnabled,
      artifactSha256: operation.artifactSha256,
      artifactSizeBytes: operation.artifactSizeBytes,
      phase: operation.phase,
      committed: operation.committed,
      createdAt: operation.createdAt,
      updatedAt: operation.updatedAt,
      committedAt: operation.committedAt,
      attempts: operation.attempts,
      engineRefreshed: operation.engineRefreshed,
      cleaned: operation.cleaned,
      error: operation.error,
      cleanupError: operation.cleanupError,
    };
  }

  getOperation(input) {
    this.request(input, ["operationId"], ["operationId"]);
    return this.publicOperation(this.storage.readTransaction(input.operationId));
  }

  listOperations(input = {}) {
    this.request(input, ["skillId"]);
    if (input.skillId !== undefined) assertSkillId(input.skillId);
    return this.storage.listTransactions()
      .filter((operation) => input.skillId === undefined || operation.skillId === input.skillId)
      .map((operation) => this.publicOperation(operation));
  }

  async loadCatalog(sourceId) {
    const source = this.sourceById(sourceId);
    const state = this.storage.readSourcesState();
    const sourceState = state.sources.find((item) => item.id === sourceId);
    if (!sourceState || sourceState.lastSequence < 0 || !sourceState.catalogSha256
      || sourceState.catalogUrl !== source.catalogUrl || sourceState.catalogSignatureUrl !== source.catalogSignatureUrl
      || sourceState.trust.keyId !== source.trust.keyId || sourceState.trust.publicKey !== source.trust.publicKey) {
      fail("SKILL_MARKET_CATALOG_NOT_FOUND", "尚未刷新或验证官方目录", 404);
    }
    const files = this.storage.catalogCachePaths(sourceId);
    const bytes = this.storage.readBytes(this.storage.marketRoot, files.catalog, this.maxCatalogBytes);
    const signature = this.storage.readBytes(this.storage.marketRoot, files.signature, 128);
    const verified = verifyCatalogBytes(bytes, signature, source);
    if (verified.catalog.sequence < sourceState.lastSequence) fail("SKILL_MARKET_SEQUENCE_REPLAY", "官方目录 sequence 回放", 409);
    if (verified.catalog.sequence !== sourceState.lastSequence || verified.catalogSha256 !== sourceState.catalogSha256) {
      fail("SKILL_MARKET_CATALOG_STATE_MISMATCH", "官方目录缓存与已验证状态不一致", 409);
    }
    return { catalog: verified.catalog, verified, source, sourceState };
  }

  async refreshCatalog(input) {
    this.request(input, ["sourceId"], ["sourceId"]);
    return this.enqueue(async () => {
      this.assertEnabled();
      const source = this.sourceById(input.sourceId);
      const state = this.storage.readSourcesState();
      const sourceState = state.sources.find((item) => item.id === source.id);
      let previous = null;
      if (sourceState?.catalogSha256) {
        try {
          previous = await this.loadCatalog(source.id);
        } catch {
          try {
            const cachedFiles = this.storage.catalogCachePaths(source.id);
            const cachedBytes = this.storage.readBytes(this.storage.marketRoot, cachedFiles.catalog, this.maxCatalogBytes);
            const cachedSignature = this.storage.readBytes(this.storage.marketRoot, cachedFiles.signature, 128);
            const cachedVerified = verifyCatalogBytes(cachedBytes, cachedSignature, source);
            previous = { catalog: cachedVerified.catalog, verified: cachedVerified };
          } catch {
            previous = null;
          }
          this.logger.warn("skill market catalog cache will be refreshed", { sourceId: source.id });
        }
      }
      const trustedOrigin = new URL(source.catalogUrl).origin;
      const [bytes, signature] = await Promise.all([
        this.downloader.download({ url: source.catalogUrl, trustedOrigin, maxBytes: this.maxCatalogBytes }),
        this.downloader.download({ url: source.catalogSignatureUrl, trustedOrigin, maxBytes: 128 }),
      ]);
      const verified = verifyCatalogBytes(bytes, signature, source);
      const lastSequence = sourceState?.lastSequence ?? -1;
      if (verified.catalog.sequence < lastSequence
        || (previous?.catalog && verified.catalog.sequence < previous.catalog.sequence)) {
        fail("SKILL_MARKET_SEQUENCE_REPLAY", "官方目录 sequence 回放", 409);
      }
      if (previous?.catalog && verified.catalog.sequence === previous.catalog.sequence
        && previous.verified?.catalogSha256 !== verified.catalogSha256) {
        fail("SKILL_MARKET_SEQUENCE_REPLAY", "相同 sequence 的目录内容不同", 409);
      }
      if (verified.catalog.sequence === lastSequence) {
        if (verified.catalogSha256 === sourceState?.catalogSha256) return publicCatalog(verified.catalog, source);
        fail("SKILL_MARKET_SEQUENCE_REPLAY", "相同 sequence 的目录内容不同", 409);
      }
      assertCatalogVersionHashes(verified.catalog, previous?.catalog);
      this.assertInstalledVersionHashes(verified.catalog);
      const versionHashes = { ...(sourceState?.versionHashes ?? {}) };
      let knownVersionCount = Object.keys(versionHashes).length;
      for (const skill of verified.catalog.skills) {
        for (const entry of skill.versions) {
          const key = `${skill.id}@${entry.version}`;
          if (versionHashes[key] && versionHashes[key] !== entry.sha256) {
            fail("SKILL_MARKET_VERSION_HASH_CONFLICT", "同一版本在历史目录中出现不同 SHA-256", 409);
          }
          if (!versionHashes[key]) {
            if (knownVersionCount >= 100_000) fail("SKILL_MARKET_CATALOG_SCHEMA_INVALID", "官方源版本哈希历史超过上限", 400);
            knownVersionCount++;
          }
          versionHashes[key] = entry.sha256;
        }
      }
      const files = this.storage.catalogCachePaths(source.id);
      this.storage.writeAtomic(this.storage.marketRoot, files.catalog, bytes);
      this.storage.writeAtomic(this.storage.marketRoot, files.signature, signature);
      const updatedSource = {
        ...(sourceState ?? source),
        lastSequence: verified.catalog.sequence,
        catalogSha256: verified.catalogSha256,
        versionHashes,
      };
      const nextSources = state.sources.some((item) => item.id === source.id)
        ? state.sources.map((item) => item.id === source.id ? updatedSource : item)
        : [...state.sources, updatedSource];
      const written = this.storage.writeSourcesState(nextSources);
      this.sources = this.sources.map((item) => written.sources.find((sourceItem) => sourceItem.id === item.id));
      this.logger.debug("skill market catalog verified", { sourceId: source.id, sequence: verified.catalog.sequence });
      return publicCatalog(verified.catalog, source);
    });
  }

  async listCatalog(input) {
    this.request(input, ["sourceId"], ["sourceId"]);
    return this.enqueue(async () => {
      this.assertEnabled();
      const loaded = await this.loadCatalog(input.sourceId);
      return publicCatalog(loaded.catalog, loaded.source);
    });
  }

  assertInstalledVersionHashes(catalog) {
    const installed = this.storage.readCatalog().skills;
    for (const remoteSkill of catalog.skills) {
      const localSkill = installed.find((skill) => skill.id === remoteSkill.id);
      if (!marketOrigin(localSkill)) continue;
      for (const remoteVersion of remoteSkill.versions) {
        const localVersion = localSkill.versions.find((item) => item.version === remoteVersion.version);
        if (localVersion && localVersion.sha256 !== remoteVersion.sha256) {
          fail("SKILL_MARKET_VERSION_HASH_CONFLICT", "已安装版本与官方目录出现不同 SHA-256", 409);
        }
      }
    }
  }

  async writeCache(sourceId, skillId, version, bytes, expectedSha256) {
    const file = this.storage.cachePath(sourceId, skillId, version);
    if (fs.existsSync(file)) {
      const existing = this.storage.readBytes(this.storage.marketRoot, file, MAX_ARTIFACT_BYTES);
      if (!existing.equals(bytes) || crypto.createHash("sha256").update(existing).digest("hex") !== expectedSha256) {
        fail("SKILL_MARKET_VERSION_HASH_CONFLICT", "缓存版本与官方目录哈希不一致", 409);
      }
      return file;
    }
    return this.storage.writeExclusive(this.storage.marketRoot, file, bytes);
  }

  async getContent(input) {
    this.request(input, ["sourceId", "skillId", "version"], ["sourceId", "skillId", "version"]);
    return this.enqueue(async () => {
      this.assertEnabled();
      assertSkillId(input.skillId);
      assertVersion(input.version);
      const loaded = await this.loadCatalog(input.sourceId);
      const { skill, entry } = findCatalogVersion(loaded.catalog, input.skillId, input.version);
      const cache = this.storage.cachePath(input.sourceId, input.skillId, input.version);
      let bytes = fs.existsSync(cache)
        ? this.storage.readBytes(this.storage.marketRoot, cache, MAX_ARTIFACT_BYTES)
        : await this.downloader.download({ url: entry.downloadUrl, trustedOrigin: new URL(loaded.source.catalogUrl).origin, maxBytes: MAX_ARTIFACT_BYTES });
      const artifact = validateArtifact(bytes, entry, skill);
      if (!fs.existsSync(cache)) await this.writeCache(input.sourceId, input.skillId, input.version, bytes, entry.sha256);
      return {
        sourceId: loaded.source.id,
        skillId: skill.id,
        version: entry.version,
        name: artifact.name,
        description: artifact.description,
        content: artifact.text,
        body: artifact.body,
        sha256: artifact.sha256,
        sizeBytes: artifact.sizeBytes,
        keyId: loaded.source.trust.keyId,
        keyFingerprint: loaded.verified.keyFingerprint,
        catalogSequence: loaded.catalog.sequence,
      };
    });
  }

  async install(input) {
    this.request(input, ["sourceId", "skillId", "version", "operationId"], ["sourceId", "skillId", "version"]);
    return this.enqueue(async () => {
      this.assertEnabled();
      assertSourceId(input.sourceId);
      assertSkillId(input.skillId);
      assertVersion(input.version);
      const operation = this.createOperation({ kind: "install", sourceId: input.sourceId, skillId: input.skillId, toVersion: input.version, operationId: input.operationId });
      return this.executeOperation(operation);
    });
  }

  async update(input) {
    this.request(input, ["sourceId", "skillId", "operationId"], ["sourceId", "skillId"]);
    return this.enqueue(async () => {
      this.assertEnabled();
      assertSourceId(input.sourceId);
      assertSkillId(input.skillId);
      const operation = this.createOperation({ kind: "update", sourceId: input.sourceId, skillId: input.skillId, operationId: input.operationId });
      return this.executeOperation(operation);
    });
  }

  async rollback(input) {
    this.request(input, ["skillId", "version", "operationId"], ["skillId", "version"]);
    return this.enqueue(async () => {
      this.assertEnabled();
      assertSkillId(input.skillId);
      assertVersion(input.version);
      const operation = this.createOperation({ kind: "rollback", skillId: input.skillId, toVersion: input.version, operationId: input.operationId });
      return this.executeOperation(operation);
    });
  }

  async uninstall(input) {
    this.request(input, ["skillId", "operationId"], ["skillId"]);
    return this.enqueue(async () => {
      this.assertEnabled();
      assertSkillId(input.skillId);
      const operation = this.createOperation({ kind: "uninstall", skillId: input.skillId, operationId: input.operationId });
      return this.executeOperation(operation);
    });
  }

  async executeOperation(operation) {
    try {
      if (operation.kind === "install" || operation.kind === "update") await this.executeInstall(operation);
      else if (operation.kind === "rollback") await this.executeRollback(operation);
      else if (operation.kind === "uninstall") await this.executeUninstall(operation);
      else fail("SKILL_MARKET_TRANSACTION_INVALID", "未知市场操作", 500);
      return this.publicOperation(operation);
    } catch (error) {
      await this.handleFailure(operation, error);
      if (operation.committed) return this.publicOperation(operation);
      throw normalizeError(error);
    }
  }

  async executeInstall(operation) {
    const loaded = operation.sourceId ? await this.loadCatalog(operation.sourceId) : null;
    const catalog = this.storage.readCatalog();
    const existing = catalog.skills.find((skill) => skill.id === operation.skillId);
    if (existing && !marketOrigin(existing)) fail("SKILL_MARKET_LOCAL_ID_CONFLICT", "Skill ID 已被本地技能占用", 409);
    if (existing && existing.origin.sourceId !== operation.sourceId) fail("SKILL_MARKET_SOURCE_CONFLICT", "Skill 已来自其他官方源", 409);
    if (operation.kind === "update" && !existing) fail("SKILL_MARKET_NOT_INSTALLED", "只能更新已安装的市场技能", 404);
    let toVersion = operation.toVersion;
    if (operation.kind === "update" && toVersion === null) {
      if (loaded.catalog.revocations.some((item) => item.type === "skill" && item.skillId === operation.skillId)) {
        fail("SKILL_MARKET_REVOKED", "该 Skill 已被官方源撤销", 403);
      }
      const remoteSkill = loaded.catalog.skills.find((skill) => skill.id === operation.skillId);
      if (!remoteSkill) fail("SKILL_MARKET_SKILL_NOT_FOUND", "官方目录中不存在该 Skill", 404);
      const available = remoteSkill.versions
        .filter((entry) => !loaded.catalog.revocations.some((item) => (item.type === "skill" && item.skillId === operation.skillId)
          || (item.type === "version" && item.skillId === operation.skillId && item.version === entry.version)))
        .map((entry) => entry.version)
        .sort(compareVersions);
      toVersion = available.at(-1);
      if (!toVersion) fail("SKILL_MARKET_VERSION_NOT_FOUND", "官方源没有可更新版本", 404);
    }
    if (!toVersion) fail("SKILL_MARKET_VERSION_REQUIRED", "安装必须指定精确版本");
    const { skill, entry } = findCatalogVersion(loaded.catalog, operation.skillId, toVersion);
    if (existing) {
      const order = compareVersions(toVersion, existing.currentVersion);
      if (order === 0) fail(operation.kind === "update" ? "SKILL_MARKET_UP_TO_DATE" : "SKILL_MARKET_ALREADY_INSTALLED", "该版本已经是当前版本", 409);
      if (order < 0) fail("SKILL_MARKET_ROLLBACK_REQUIRED", "降级必须使用显式回滚", 409);
    }
    const installedVersion = existing?.versions.find((item) => item.version === toVersion);
    if (installedVersion && installedVersion.sha256 !== entry.sha256) fail("SKILL_MARKET_VERSION_HASH_CONFLICT", "同版本已安装内容与官方目录哈希不同", 409);
    Object.assign(operation, {
      toVersion,
      fromVersion: existing?.currentVersion ?? null,
      previousEnabled: existing?.enabled ?? false,
      artifactSha256: entry.sha256,
      artifactSizeBytes: entry.sizeBytes,
      keyId: loaded.source.trust.keyId,
      keyFingerprint: loaded.verified.keyFingerprint,
      catalogSequence: loaded.catalog.sequence,
      targetVersionExisted: Boolean(installedVersion),
    });
    await this.saveOperation(operation);
    await this.transition(operation, "downloading");
    const bytes = await this.downloader.download({
      url: entry.downloadUrl,
      trustedOrigin: new URL(loaded.source.catalogUrl).origin,
      maxBytes: MAX_ARTIFACT_BYTES,
    });
    const part = this.storage.downloadPath(operation.operationId);
    this.storage.writeExclusive(this.storage.marketRoot, part, bytes);
    await this.transition(operation, "verifying");
    const downloaded = this.storage.readBytes(this.storage.marketRoot, part, MAX_ARTIFACT_BYTES);
    const artifact = validateArtifact(downloaded, entry, skill);
    await this.transition(operation, "staging");
    const staging = this.storage.stagingPath(operation.operationId);
    this.storage.writeAtomic(this.storage.marketRoot, staging, downloaded);
    await this.writeCache(operation.sourceId, operation.skillId, toVersion, downloaded, entry.sha256);
    operation.versionWriteStarted = true;
    await this.saveOperation(operation);
    const versionFile = this.storage.skillVersionPath(operation.skillId, toVersion);
    if (fs.existsSync(versionFile)) {
      const existingBytes = this.storage.readSkillVersion(operation.skillId, toVersion);
      if (!existingBytes.equals(downloaded)) fail("SKILL_MARKET_VERSION_HASH_CONFLICT", "目标版本文件内容不同", 409);
      operation.targetVersionExisted = true;
      await this.saveOperation(operation);
    } else {
      this.storage.writeExclusive(this.skillsStore.root, versionFile, downloaded);
      operation.targetVersionCreated = true;
      await this.saveOperation(operation);
    }
    operation.artifactSha256 = artifact.sha256;
    operation.artifactSizeBytes = artifact.sizeBytes;
    await this.transition(operation, "ready_to_commit");
    await this.commitInstall(operation, skill);
    await this.finalizeCommitted(operation);
  }

  async commitInstall(operation, remoteSkill) {
    const current = this.storage.readCatalog();
    const existing = current.skills.find((skill) => skill.id === operation.skillId);
    if ((existing?.currentVersion ?? null) !== operation.fromVersion) fail("SKILL_MARKET_CATALOG_CHANGED", "Skills catalog 在提交前发生变化", 409);
    const timestamp = this.now();
    const previousVersions = existing?.versions ?? [];
    const previousRecord = previousVersions.find((item) => item.version === operation.toVersion);
    const record = previousRecord ?? {
      version: operation.toVersion,
      createdAt: timestamp,
      sha256: operation.artifactSha256,
      sizeBytes: operation.artifactSizeBytes,
    };
    const versions = previousRecord ? previousVersions : [...previousVersions, record];
    const kept = versions.slice(-this.retainedVersions);
    operation.pruneVersions = versions.filter((item) => !kept.some((entry) => entry.version === item.version)).map((item) => item.version);
    await this.saveOperation(operation);
    const skill = {
      id: operation.skillId,
      name: remoteSkill.name,
      description: remoteSkill.description,
      enabled: existing?.enabled ?? false,
      currentVersion: operation.toVersion,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
      versions: kept,
      origin: {
        type: "market",
        sourceId: operation.sourceId,
        keyId: operation.keyId,
        keyFingerprint: operation.keyFingerprint,
        catalogSequence: operation.catalogSequence,
      },
    };
    const next = structuredClone(current);
    const index = next.skills.findIndex((item) => item.id === operation.skillId);
    if (index === -1) next.skills.push(skill);
    else next.skills[index] = skill;
    await this.transition(operation, "committing");
    await this.commitCatalog(operation, next);
  }

  async executeRollback(operation) {
    const catalog = this.storage.readCatalog();
    const skill = catalog.skills.find((item) => item.id === operation.skillId);
    const origin = marketOrigin(skill);
    if (!skill || !origin) fail("SKILL_MARKET_NOT_INSTALLED", "只能回滚已安装的市场技能", 404);
    const record = skill.versions.find((item) => item.version === operation.toVersion);
    if (!record) fail("SKILL_MARKET_VERSION_NOT_FOUND", "该历史版本未安装或已被保留策略清理", 404);
    if (record.version === skill.currentVersion) fail("SKILL_MARKET_ALREADY_INSTALLED", "该版本已经是当前版本", 409);
    Object.assign(operation, {
      sourceId: origin.sourceId,
      fromVersion: skill.currentVersion,
      previousEnabled: skill.enabled,
      artifactSha256: record.sha256,
      artifactSizeBytes: record.sizeBytes,
      keyId: origin.keyId,
      keyFingerprint: origin.keyFingerprint,
      catalogSequence: origin.catalogSequence,
    });
    await this.saveOperation(operation);
    await this.transition(operation, "verifying");
    const bytes = this.storage.readSkillVersion(operation.skillId, operation.toVersion);
    if (bytes.length !== record.sizeBytes || crypto.createHash("sha256").update(bytes).digest("hex") !== record.sha256) {
      fail("SKILL_MARKET_ARTIFACT_HASH_MISMATCH", "历史版本完整性校验失败", 409);
    }
    const parsed = parseSkillMarkdown(bytes);
    if (parsed.name !== skill.name || parsed.description !== skill.description) fail("SKILL_MARKET_FRONTMATTER_MISMATCH", "历史版本 frontmatter 与目录不一致", 409);
    await this.transition(operation, "staging");
    this.storage.writeAtomic(this.storage.marketRoot, this.storage.stagingPath(operation.operationId), bytes);
    await this.transition(operation, "ready_to_commit");
    const next = structuredClone(catalog);
    const target = next.skills.find((item) => item.id === operation.skillId);
    target.currentVersion = operation.toVersion;
    target.updatedAt = this.now();
    await this.transition(operation, "committing");
    await this.commitCatalog(operation, next);
    await this.finalizeCommitted(operation);
  }

  async executeUninstall(operation) {
    const catalog = this.storage.readCatalog();
    const skill = catalog.skills.find((item) => item.id === operation.skillId);
    const origin = marketOrigin(skill);
    if (!skill || !origin) fail("SKILL_MARKET_NOT_INSTALLED", "只能卸载已安装的市场技能", 404);
    Object.assign(operation, {
      sourceId: origin.sourceId,
      fromVersion: skill.currentVersion,
      toVersion: null,
      previousEnabled: skill.enabled,
      keyId: origin.keyId,
      keyFingerprint: origin.keyFingerprint,
      catalogSequence: origin.catalogSequence,
    });
    await this.saveOperation(operation);
    await this.transition(operation, "staging");
    await this.transition(operation, "ready_to_commit");
    await this.transition(operation, "committing");
    operation.movedToTrash = true;
    await this.saveOperation(operation);
    const skillDirectory = this.storage.skillDirectory(operation.skillId);
    const trashDirectory = this.storage.trashDirectory(operation.operationId);
    if (fs.existsSync(skillDirectory)) {
      if (fs.existsSync(trashDirectory)) fail("SKILL_MARKET_PATH_REJECTED", "卸载回收站目标已存在", 409);
      this.storage.moveDirectory(this.skillsStore.root, skillDirectory, this.storage.marketRoot, trashDirectory);
    } else if (!fs.existsSync(trashDirectory)) {
      fail("SKILL_MARKET_NOT_INSTALLED", "技能目录和回收站目录均不存在", 404);
    }
    await this.saveOperation(operation);
    const next = structuredClone(catalog);
    next.skills = next.skills.filter((item) => item.id !== operation.skillId);
    await this.commitCatalog(operation, next);
    await this.finalizeCommitted(operation);
  }

  catalogCommitPresent(operation, catalog) {
    if (operation.kind === "uninstall") return !catalog.skills.some((skill) => skill.id === operation.skillId);
    const skill = catalog.skills.find((item) => item.id === operation.skillId);
    const origin = marketOrigin(skill);
    const record = skill?.versions.find((item) => item.version === operation.toVersion && item.sha256 === operation.artifactSha256);
    if (!record || !sameOrigin(origin, {
      type: "market",
      sourceId: operation.sourceId,
      keyId: operation.keyId,
      keyFingerprint: operation.keyFingerprint,
    })) return false;
    return skill.currentVersion === operation.toVersion || (!operation.targetVersionExisted && operation.targetVersionCreated);
  }

  async commitCatalog(operation, nextCatalog) {
    await this.hooks.beforeCatalogCommit?.(structuredClone(operation), structuredClone(nextCatalog));
    try {
      this.storage.writeCatalog(nextCatalog);
    } catch (error) {
      const current = this.storage.readCatalog();
      if (!this.catalogCommitPresent(operation, current)) throw error;
    }
    operation.committed = true;
    operation.committedAt = this.now();
    await this.transition(operation, "committed");
    await this.hooks.afterCatalogCommit?.(structuredClone(operation));
  }

  isSuperseded(operation) {
    return this.storage.listTransactions().some((other) => other.operationId !== operation.operationId
      && other.skillId === operation.skillId && (other.ordinal ?? 0) > (operation.ordinal ?? 0)
      && (other.committed || ["ready", "committed", "refreshing_engine"].includes(other.phase)));
  }

  async finalizeCommitted(operation) {
    const catalog = this.storage.readCatalog();
    const skill = catalog.skills.find((item) => item.id === operation.skillId);
    const superseded = this.isSuperseded(operation);
    if (operation.kind === "uninstall") {
      if (skill && !superseded) fail("SKILL_MARKET_CATALOG_CHANGED", "卸载提交后技能记录重新出现", 409);
    } else {
      const record = skill?.versions.find((item) => item.version === operation.toVersion && item.sha256 === operation.artifactSha256);
      if (!record && !superseded) fail("SKILL_MARKET_ARTIFACT_HASH_MISMATCH", "提交后的版本记录不完整", 409);
      if (record && skill.currentVersion === operation.toVersion) {
        const bytes = this.storage.readSkillVersion(operation.skillId, operation.toVersion);
        if (bytes.length !== record.sizeBytes || crypto.createHash("sha256").update(bytes).digest("hex") !== record.sha256) {
          fail("SKILL_MARKET_ARTIFACT_HASH_MISMATCH", "提交后的版本文件完整性失败", 409);
        }
        this.storage.syncActive(operation.skillId, skill.enabled, bytes);
      }
      if (skill) {
        for (const version of operation.pruneVersions) {
          if (!skill.versions.some((item) => item.version === version)) this.storage.removeSkillVersion(operation.skillId, version);
        }
      }
    }
    if (operation.phase === "committing") await this.setPhase(operation, "committed");
    if (operation.phase !== "refreshing_engine") {
      if (operation.engineRefreshed) await this.transition(operation, "ready");
      else await this.transition(operation, "refreshing_engine");
    }
    if (!operation.engineRefreshed) {
      try {
        await this.hooks.beforeEngineRefresh?.(structuredClone(operation));
        await this.refreshEngine({
          operationId: operation.operationId,
          kind: operation.kind,
          skillId: operation.skillId,
          fromVersion: operation.fromVersion,
          toVersion: operation.toVersion,
        });
        operation.engineRefreshed = true;
        await this.saveOperation(operation);
        await this.hooks.afterEngineRefresh?.(structuredClone(operation));
      } catch (error) {
        await this.setPhase(operation, "committed");
        const refreshError = error?.code === "SKILL_MARKET_ENGINE_REFRESH_FAILED"
          ? error
          : new AppError("SKILL_MARKET_ENGINE_REFRESH_FAILED", error?.message ?? "引擎刷新失败", { status: 502, details: { cause: error?.code } });
        operation.error = errorInfo(refreshError);
        await this.saveOperation(operation);
        throw refreshError;
      }
    }
    operation.error = null;
    await this.transition(operation, "ready");
    await this.cleanupOperation(operation);
  }

  async cleanupOperation(operation) {
    try {
      this.storage.removeFile(this.storage.marketRoot, this.storage.downloadPath(operation.operationId));
      this.storage.removeTree(this.storage.marketRoot, this.storage.stagingDirectory(operation.operationId));
      if (operation.kind === "uninstall") {
        this.storage.removeTree(this.storage.marketRoot, this.storage.trashDirectory(operation.operationId));
        const reinstalled = this.storage.readCatalog().skills.some((skill) => skill.id === operation.skillId);
        if (!reinstalled) this.storage.removeTree(this.storage.marketRoot, this.storage.cacheDirectory(operation.sourceId, operation.skillId));
      }
      operation.cleaned = true;
      operation.cleanupError = null;
    } catch (error) {
      operation.cleaned = false;
      operation.cleanupError = errorInfo(error);
    }
    await this.saveOperation(operation);
  }

  async rollbackIncomplete(operation) {
    const catalog = this.storage.readCatalog();
    const skill = catalog.skills.find((item) => item.id === operation.skillId);
    if (operation.kind === "uninstall" && operation.movedToTrash && skill) {
      const skillDirectory = this.storage.skillDirectory(operation.skillId);
      const trashDirectory = this.storage.trashDirectory(operation.operationId);
      const skillExists = fs.existsSync(skillDirectory);
      const trashExists = fs.existsSync(trashDirectory);
      if (skillExists && trashExists) fail("SKILL_MARKET_RECOVERY_CONFLICT", "恢复时技能目录与回收站目录同时存在", 409);
      if (!skillExists && trashExists) this.storage.moveDirectory(this.storage.marketRoot, trashDirectory, this.skillsStore.root, skillDirectory);
      operation.movedToTrash = false;
      await this.saveOperation(operation);
    }
    if (operation.kind !== "uninstall" && operation.versionWriteStarted && !operation.targetVersionExisted) {
      const record = skill?.versions.find((item) => item.version === operation.toVersion);
      if (!record) this.storage.removeSkillVersion(operation.skillId, operation.toVersion);
    }
    this.storage.removeFile(this.storage.marketRoot, this.storage.downloadPath(operation.operationId));
    this.storage.removeTree(this.storage.marketRoot, this.storage.stagingDirectory(operation.operationId));
  }

  async handleFailure(operation, error) {
    operation.error = errorInfo(error);
    let commitKnown = operation.committed;
    let commitUnknown = false;
    if (!commitKnown && ["committing", "committed", "refreshing_engine", "recovering"].includes(operation.phase)) {
      try {
        commitKnown = this.catalogCommitPresent(operation, this.storage.readCatalog());
      } catch {
        commitUnknown = true;
      }
    }
    if (commitKnown) {
      operation.committed = true;
      if (operation.phase === "committing" || operation.phase === "recovering") await this.setPhase(operation, "committed");
      await this.saveOperation(operation);
      return;
    }
    try {
      await this.rollbackIncomplete(operation);
      await this.setPhase(operation, "failed");
    } catch (cleanupError) {
      await this.setPhase(operation, "recovering");
      operation.cleanupError = errorInfo(cleanupError);
      await this.saveOperation(operation);
    }
    if (commitUnknown) this.logger.warn("skill market commit state unknown", { operationId: operation.operationId });
  }

  async recoverOperation(operation) {
    await this.transition(operation, "recovering");
    const catalog = this.storage.readCatalog();
    const committed = operation.committed || this.catalogCommitPresent(operation, catalog);
    if (committed) {
      operation.committed = true;
      await this.setPhase(operation, "committed");
      await this.finalizeCommitted(operation);
      return;
    }
    try {
      await this.rollbackIncomplete(operation);
      operation.error = { code: "SKILL_MARKET_OPERATION_INTERRUPTED", message: "操作在 catalog 提交前中断，已恢复旧状态", retryable: true };
      await this.setPhase(operation, "failed");
    } catch (error) {
      await this.setPhase(operation, "recovering");
      operation.error = errorInfo(error);
      operation.cleanupError = errorInfo(error);
      await this.saveOperation(operation);
      throw error;
    }
  }

  async rebuildActiveFiles() {
    const catalog = this.storage.readCatalog();
    for (const skill of catalog.skills) {
      if (!marketOrigin(skill)) continue;
      const record = skill.versions.find((item) => item.version === skill.currentVersion);
      if (!record) fail("SKILL_MARKET_ARTIFACT_HASH_MISMATCH", "市场技能当前版本记录缺失", 409);
      const bytes = this.storage.readSkillVersion(skill.id, skill.currentVersion);
      if (bytes.length !== record.sizeBytes || crypto.createHash("sha256").update(bytes).digest("hex") !== record.sha256) {
        fail("SKILL_MARKET_ARTIFACT_HASH_MISMATCH", "市场技能当前版本文件损坏", 409);
      }
      this.storage.syncActive(skill.id, skill.enabled, bytes);
    }
  }

  async recover() {
    if (arguments.length) fail("SKILL_MARKET_INPUT_INVALID", "recover 不接受参数");
    return this.enqueue(async () => {
      let recovered = 0;
      let failed = 0;
      const errors = [];
      for (const operation of this.storage.listTransactions()) {
        try {
          if (operation.phase === "ready") {
            await this.cleanupOperation(operation);
            recovered++;
          } else if (operation.phase === "failed" && !operation.committed) {
            continue;
          } else {
            await this.recoverOperation(operation);
            recovered++;
          }
        } catch (error) {
          failed++;
          errors.push({ operationId: operation.operationId, ...errorInfo(error) });
        }
      }
      try {
        await this.rebuildActiveFiles();
      } catch (error) {
        failed++;
        errors.push({ operationId: null, ...errorInfo(error) });
      }
      return { recovered, failed, errors };
    });
  }

  async retryOperation(input) {
    this.request(input, ["operationId"], ["operationId"]);
    return this.enqueue(async () => {
      this.assertEnabled();
      const operation = this.storage.readTransaction(input.operationId);
      if (operation.phase === "ready") {
        if (!operation.cleaned) await this.cleanupOperation(operation);
        return this.publicOperation(operation);
      }
      if (operation.committed) {
        await this.transition(operation, "recovering");
        await this.setPhase(operation, "committed");
        try {
          await this.finalizeCommitted(operation);
        } catch (error) {
          if (error?.code !== "SKILL_MARKET_ENGINE_REFRESH_FAILED") throw error;
        }
        return this.publicOperation(operation);
      }
      if (operation.phase !== "failed") {
        await this.recoverOperation(operation);
        return this.publicOperation(operation);
      }
      if (!operation.error?.retryable) fail(operation.error?.code ?? "SKILL_MARKET_OPERATION_NOT_RETRYABLE", operation.error?.message ?? "该操作不可重试", 409);
      operation.attempts++;
      operation.error = null;
      operation.cleanupError = null;
      operation.cleaned = false;
      await this.setPhase(operation, "queued");
      return this.executeOperation(operation);
    });
  }

  async getInstalled(input) {
    this.request(input, ["skillId", "version", "includeContent"], ["skillId"]);
    assertSkillId(input.skillId);
    if (input.version !== undefined) assertVersion(input.version);
    if (input.includeContent !== undefined && typeof input.includeContent !== "boolean") fail("SKILL_MARKET_INPUT_INVALID", "includeContent 必须是布尔值");
    const skill = this.storage.readCatalog().skills.find((item) => item.id === input.skillId);
    if (!skill || !marketOrigin(skill)) fail("SKILL_MARKET_NOT_INSTALLED", "该市场技能未安装", 404);
    const version = input.version ?? skill.currentVersion;
    const record = skill.versions.find((item) => item.version === version);
    if (!record) fail("SKILL_MARKET_VERSION_NOT_FOUND", "该市场历史版本不存在", 404);
    const result = {
      id: skill.id,
      name: skill.name,
      description: skill.description,
      enabled: skill.enabled,
      currentVersion: skill.currentVersion,
      createdAt: skill.createdAt,
      updatedAt: skill.updatedAt,
      versions: structuredClone(skill.versions),
      origin: structuredClone(skill.origin),
    };
    if (input.includeContent !== false) {
      const bytes = this.storage.readSkillVersion(skill.id, version);
      if (bytes.length !== record.sizeBytes || crypto.createHash("sha256").update(bytes).digest("hex") !== record.sha256) {
        fail("SKILL_MARKET_ARTIFACT_HASH_MISMATCH", "已安装市场技能完整性失败", 409);
      }
      result.content = parseSkillMarkdown(bytes).text;
    }
    return result;
  }

  listInstalled() {
    if (arguments.length) fail("SKILL_MARKET_INPUT_INVALID", "listInstalled 不接受参数");
    return this.storage.readCatalog().skills.filter((skill) => marketOrigin(skill)).map((skill) => structuredClone(skill));
  }
}

module.exports = {
  SkillMarket,
  SkillMarketService: SkillMarket,
  ByteDownloader,
  MarketStorage,
  MAX_ARTIFACT_BYTES,
  MAX_CATALOG_BYTES,
  catalogSchema: require("./skill-market-validation").catalogSchema,
  normalizeSources,
  verifyCatalogBytes,
  parseSkillMarkdown,
  validateArtifact,
  findCatalogVersion,
  compareVersions,
  publicKeyFingerprint,
};
