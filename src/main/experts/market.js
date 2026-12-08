const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const { AtomicJsonStore } = require("../lib/atomic-json");
const { AppError } = require("../lib/errors");
const { ByteDownloader } = require("../tools/skill-market-download");
const {
  ID_PATTERN,
  MAX_CATALOG_BYTES,
  assertExactKeys,
  assertOperationId,
  assertSourceId,
  normalizePublicKey,
  normalizeSources,
  validateHttpsUrl,
} = require("../tools/skill-market-validation");

const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const EXPERT_ARTIFACT_MAX_BYTES = 2 * 1024 * 1024;
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const quietLogger = { child() { return this; }, debug() {}, info() {}, warn() {}, error() {} };

function fail(code, message, status = 400, details) {
  throw new AppError(code, message, { status, details });
}

function verifyEd25519(bytes, signature, publicKey) {
  const key = crypto.createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(normalizePublicKey(publicKey), "hex")]),
    format: "der",
    type: "spki",
  });
  return crypto.verify(null, bytes, key, signature);
}

function errorInfo(error) {
  const code = String(error?.code ?? "EXPERT_MARKET_FAILED").replace(/^SKILL_MARKET_/, "EXPERT_MARKET_");
  return { code, message: String(error?.message ?? error) };
}

function sameOrigin(url, origin) {
  return new URL(url).origin === new URL(origin).origin;
}

function validateCatalog(catalog, source) {
  assertExactKeys(catalog, ["schemaVersion", "sourceId", "keyId", "sequence", "issuedAt", "experts", "revocations"], "EXPERT_MARKET_CATALOG_INVALID");
  if (catalog.schemaVersion !== 1) fail("EXPERT_MARKET_CATALOG_INVALID", "目录 schemaVersion 不合法");
  if (!ID_PATTERN.test(catalog.sourceId) || catalog.sourceId !== source.id) {
    fail("EXPERT_MARKET_CATALOG_IDENTITY_INVALID", "目录 sourceId 与官方源不匹配", 403);
  }
  if (catalog.keyId !== source.trust.keyId) {
    fail("EXPERT_MARKET_CATALOG_IDENTITY_INVALID", "目录 keyId 与官方源不匹配", 403);
  }
  if (!Number.isSafeInteger(catalog.sequence) || catalog.sequence < 0) {
    fail("EXPERT_MARKET_CATALOG_INVALID", "目录 sequence 不合法");
  }
  if (typeof catalog.issuedAt !== "string" || catalog.issuedAt.length > 40) {
    fail("EXPERT_MARKET_CATALOG_INVALID", "目录 issuedAt 不合法");
  }
  if (!Array.isArray(catalog.experts) || catalog.experts.length > 500 || !Array.isArray(catalog.revocations) || catalog.revocations.length > 1000) {
    fail("EXPERT_MARKET_CATALOG_INVALID", "目录列表不合法");
  }
  const ids = new Set();
  for (const expert of catalog.experts) {
    assertExactKeys(expert, ["id", "name", "description", "versions"], "EXPERT_MARKET_CATALOG_INVALID");
    if (!ID_PATTERN.test(expert.id) || ids.has(expert.id)) fail("EXPERT_MARKET_CATALOG_INVALID", "专家 id 不合法或重复");
    ids.add(expert.id);
    if (typeof expert.name !== "string" || !expert.name.trim() || expert.name.length > 80
      || typeof expert.description !== "string" || expert.description.length > 1024) {
      fail("EXPERT_MARKET_CATALOG_INVALID", "专家名称或描述不合法");
    }
    if (!Array.isArray(expert.versions) || expert.versions.length < 1 || expert.versions.length > 50) {
      fail("EXPERT_MARKET_CATALOG_INVALID", "专家版本列表不合法");
    }
    const versions = new Set();
    for (const entry of expert.versions) {
      assertExactKeys(entry, ["version", "sha256", "sizeBytes", "downloadUrl"], "EXPERT_MARKET_CATALOG_INVALID");
      if (!VERSION_PATTERN.test(entry.version) || versions.has(entry.version)) {
        fail("EXPERT_MARKET_CATALOG_INVALID", "专家版本不合法或重复");
      }
      versions.add(entry.version);
      if (!/^[a-f0-9]{64}$/.test(entry.sha256) || !Number.isSafeInteger(entry.sizeBytes)
        || entry.sizeBytes < 1 || entry.sizeBytes > EXPERT_ARTIFACT_MAX_BYTES) {
        fail("EXPERT_MARKET_CATALOG_INVALID", "专家制品校验信息不合法");
      }
      const url = validateHttpsUrl(entry.downloadUrl, "EXPERT_MARKET_CATALOG_INVALID");
      if (!sameOrigin(url.toString(), source.catalogUrl)) {
        fail("EXPERT_MARKET_DOWNLOAD_DOMAIN_INVALID", "专家制品不在官方信任域", 403);
      }
    }
  }
  const revoked = new Set();
  for (const item of catalog.revocations) {
    if (!item || typeof item !== "object" || !["expert", "version"].includes(item.type)) {
      fail("EXPERT_MARKET_CATALOG_INVALID", "撤销项不合法");
    }
    if (!ID_PATTERN.test(item.expertId)) fail("EXPERT_MARKET_CATALOG_INVALID", "撤销项专家 id 不合法");
    const key = item.type === "version" ? `${item.expertId}@${item.version}` : item.expertId;
    if (item.type === "version" && !VERSION_PATTERN.test(item.version)) fail("EXPERT_MARKET_CATALOG_INVALID", "撤销项版本不合法");
    if (revoked.has(key)) fail("EXPERT_MARKET_CATALOG_INVALID", "撤销项重复");
    revoked.add(key);
  }
  return catalog;
}

function publicCatalog(catalog) {
  return {
    sourceId: catalog.sourceId,
    sequence: catalog.sequence,
    issuedAt: catalog.issuedAt,
    experts: catalog.experts.map((expert) => ({
      id: expert.id,
      name: expert.name,
      description: expert.description,
      versions: expert.versions.map((entry) => ({
        version: entry.version,
        sha256: entry.sha256,
        sizeBytes: entry.sizeBytes,
      })),
      revoked: catalog.revocations.some((item) => item.type === "expert" && item.expertId === expert.id),
    })),
  };
}

class ExpertMarket {
  /**
   * @param {{
   *   root: string,
   *   store: import("./store").ExpertStore,
   *   enabled?: boolean,
   *   sources?: Record<string, *>[],
   *   refreshEngine?: () => Promise<void>,
   *   fetchImpl?: Function,
   *   dnsLookup?: Function,
   *   logger?: import("../lib/logger").LoggerLike,
   * }} options
   */
  constructor(options = /** @type {any} */ ({})) {
    const { root, store, enabled = false, sources = [], refreshEngine = async () => {}, fetchImpl, dnsLookup, logger = quietLogger } = options;
    if (!root || !store) throw new AppError("EXPERT_MARKET_CONFIG_INVALID", "专家市场未初始化", { status: 500 });
    this.root = root;
    this.store = store;
    this.enabled = enabled === true;
    this.refreshEngine = refreshEngine;
    this.logger = logger.child ? logger.child({ component: "expert-market" }) : logger;
    this.sources = normalizeSources(sources);
    this.downloader = new ByteDownloader({
      fetchImpl: /** @type {any} */ (fetchImpl),
      dnsLookup: /** @type {any} */ (dnsLookup),
    });
    fs.mkdirSync(path.join(root, "market"), { recursive: true });
    this.stateStore = new AtomicJsonStore(path.join(root, "market", "state.json"), {
      version: 1,
      sources: {},
      operations: {},
    });
    this.tail = Promise.resolve();
  }

  assertEnabled() {
    if (!this.enabled) fail("EXPERT_MARKET_DISABLED", "专家市场默认未启用", 403);
  }

  readState() {
    const value = this.stateStore.read();
    if (!value || value.version !== 1 || typeof value.sources !== "object" || typeof value.operations !== "object") {
      return { version: 1, sources: {}, operations: {} };
    }
    return value;
  }

  writeState(value) {
    this.stateStore.write(value);
  }

  enqueue(work) {
    const result = this.tail.then(work, work);
    this.tail = result.catch(() => {});
    return result;
  }

  sourceById(sourceId) {
    assertSourceId(sourceId);
    const source = this.sources.find((item) => item.id === sourceId);
    if (!source) fail("EXPERT_MARKET_SOURCE_NOT_FOUND", "专家市场源未配置", 404);
    return source;
  }

  listSources() {
    const state = this.readState();
    return this.sources.map((source) => ({
      id: source.id,
      keyId: source.trust.keyId,
      lastSequence: state.sources[source.id]?.lastSequence ?? -1,
      enabled: this.enabled,
    }));
  }

  saveOperation(operation) {
    const state = this.readState();
    state.operations[operation.operationId] = operation;
    // 只保留最近 100 条操作记录。
    const ids = Object.keys(state.operations);
    if (ids.length > 100) {
      const sorted = ids.sort((a, b) => String(state.operations[a].updatedAt ?? "").localeCompare(String(state.operations[b].updatedAt ?? "")));
      for (const id of sorted.slice(0, ids.length - 100)) delete state.operations[id];
    }
    this.writeState(state);
    return operation;
  }

  setPhase(operation, phase, extra = {}) {
    operation.phase = phase;
    operation.updatedAt = new Date().toISOString();
    Object.assign(operation, extra);
    return this.saveOperation(operation);
  }

  async fetchCatalog(sourceId) {
    const source = this.sourceById(sourceId);
    const catalogBytes = await this.downloader.download({
      url: source.catalogUrl,
      trustedOrigin: source.catalogUrl,
      maxBytes: MAX_CATALOG_BYTES,
    });
    const signatureBytes = await this.downloader.download({
      url: source.catalogSignatureUrl,
      trustedOrigin: source.catalogUrl,
      maxBytes: 4096,
    });
    const signature = signatureBytes.length === 64
      ? signatureBytes
      : Buffer.from(signatureBytes.toString("utf8").trim(), "hex");
    if (signature.length !== 64) fail("EXPERT_MARKET_SIGNATURE_INVALID", "目录签名必须是 64 字节", 403);
    let valid = false;
    try {
      valid = verifyEd25519(catalogBytes, signature, source.trust.publicKey);
    } catch {
      valid = false;
    }
    if (!valid) fail("EXPERT_MARKET_SIGNATURE_INVALID", "目录签名验证失败", 403);
    let catalog;
    try {
      catalog = JSON.parse(catalogBytes.toString("utf8"));
    } catch {
      fail("EXPERT_MARKET_CATALOG_INVALID", "目录不是有效 JSON");
    }
    validateCatalog(catalog, source);
    const catalogSha256 = crypto.createHash("sha256").update(catalogBytes).digest("hex");
    const state = this.readState();
    const previous = state.sources[source.id];
    if (previous && catalog.sequence < previous.lastSequence) {
      fail("EXPERT_MARKET_CATALOG_ROLLBACK", "目录序列比本地记录更旧，拒绝回放", 409);
    }
    if (previous && catalog.sequence === previous.lastSequence && previous.catalogSha256 && previous.catalogSha256 !== catalogSha256) {
      fail("EXPERT_MARKET_CATALOG_CHANGED", "同一序列的目录内容发生变化", 409);
    }
    state.sources[source.id] = {
      lastSequence: catalog.sequence,
      catalogSha256,
      keyId: source.trust.keyId,
    };
    this.writeState(state);
    return { source, catalog };
  }

  async catalog(sourceId) {
    this.assertEnabled();
    const { catalog } = await this.fetchCatalog(sourceId);
    return publicCatalog(catalog);
  }

  operation(operationId) {
    assertOperationId(operationId);
    const operation = this.readState().operations[operationId];
    if (!operation) fail("EXPERT_MARKET_OPERATION_NOT_FOUND", "操作不存在", 404);
    return structuredClone(operation);
  }

  startOperation(input, action) {
    const operation = {
      operationId: crypto.randomUUID(),
      action,
      sourceId: input.sourceId ?? null,
      expertId: input.expertId ?? null,
      version: input.version ?? null,
      phase: "queued",
      error: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    this.saveOperation(operation);
    return operation;
  }

  async install(input = {}) {
    this.assertEnabled();
    assertExactKeys(input, ["sourceId", "expertId", "version", "operationId"], "EXPERT_MARKET_INPUT_INVALID");
    assertSourceId(input.sourceId);
    if (!ID_PATTERN.test(input.expertId ?? "")) fail("EXPERT_MARKET_INPUT_INVALID", "专家 id 不合法");
    if (!VERSION_PATTERN.test(input.version ?? "")) fail("EXPERT_MARKET_INPUT_INVALID", "专家版本不合法");
    const operation = this.startOperation(input, "install");
    return this.enqueue(async () => {
      try {
        this.setPhase(operation, "downloading");
        const { source, catalog } = await this.fetchCatalog(input.sourceId);
        const expert = catalog.experts.find((item) => item.id === input.expertId);
        if (!expert) fail("EXPERT_MARKET_EXPERT_NOT_FOUND", "目录中没有该专家", 404);
        if (catalog.revocations.some((item) => item.type === "expert" && item.expertId === input.expertId)) {
          fail("EXPERT_MARKET_REVOKED", "该专家已被官方撤销", 409);
        }
        if (catalog.revocations.some((item) => item.type === "version" && item.expertId === input.expertId && item.version === input.version)) {
          fail("EXPERT_MARKET_REVOKED", "该版本已被官方撤销", 409);
        }
        const entry = expert.versions.find((item) => item.version === input.version);
        if (!entry) fail("EXPERT_MARKET_VERSION_NOT_FOUND", "目录中没有该版本", 404);

        this.setPhase(operation, "verifying");
        const bytes = await this.downloader.download({
          url: entry.downloadUrl,
          trustedOrigin: source.catalogUrl,
          maxBytes: EXPERT_ARTIFACT_MAX_BYTES,
        });
        if (bytes.length !== entry.sizeBytes || crypto.createHash("sha256").update(bytes).digest("hex") !== entry.sha256) {
          fail("EXPERT_MARKET_INTEGRITY_FAILED", "专家制品与目录校验信息不一致", 409);
        }
        let parsed;
        try {
          parsed = JSON.parse(bytes.toString("utf8"));
        } catch {
          fail("EXPERT_MARKET_ARTIFACT_INVALID", "专家制品不是有效 JSON");
        }
        const raw = parsed?.format === "lian-expert" ? parsed.expert : parsed;
        if (!raw || typeof raw !== "object" || raw.id !== input.expertId) {
          fail("EXPERT_MARKET_ARTIFACT_INVALID", "专家制品 id 与目录不一致");
        }

        this.setPhase(operation, "committing");
        let existing = null;
        try { existing = this.store.entry(input.expertId); } catch { existing = null; }
        if (existing && existing.source?.type !== "market") {
          fail("EXPERT_MARKET_CONFLICT", "本地已有同 id 的非市场专家，拒绝覆盖", 409);
        }
        this.store.put(
          { ...raw, id: input.expertId },
          { version: input.version, source: { type: "market", id: input.sourceId } },
        );
        this.setPhase(operation, "ready");
        try {
          await this.refreshEngine();
        } catch (error) {
          this.logger.warn("expert market engine refresh failed", { error: error?.message ?? String(error) });
        }
        return structuredClone(operation);
      } catch (error) {
        this.setPhase(operation, "failed", { error: errorInfo(error) });
        throw error;
      }
    });
  }

  async update(input = {}) {
    this.assertEnabled();
    assertExactKeys(input, ["sourceId", "expertId"], "EXPERT_MARKET_INPUT_INVALID");
    const { catalog } = await this.fetchCatalog(input.sourceId);
    const expert = catalog.experts.find((item) => item.id === input.expertId);
    if (!expert) fail("EXPERT_MARKET_EXPERT_NOT_FOUND", "目录中没有该专家", 404);
    if (catalog.revocations.some((item) => item.type === "expert" && item.expertId === input.expertId)) {
      fail("EXPERT_MARKET_REVOKED", "该专家已被官方撤销", 409);
    }
    const revoked = new Set(catalog.revocations.filter((item) => item.type === "version").map((item) => item.version));
    const latest = expert.versions
      .filter((item) => !revoked.has(item.version))
      .sort((a, b) => compareVersions(b.version, a.version))[0];
    if (!latest) fail("EXPERT_MARKET_VERSION_NOT_FOUND", "没有可安装的版本", 404);
    return this.install({ sourceId: input.sourceId, expertId: input.expertId, version: latest.version });
  }

  async rollback(input = {}) {
    this.assertEnabled();
    assertExactKeys(input, ["expertId", "version"], "EXPERT_MARKET_INPUT_INVALID");
    if (!VERSION_PATTERN.test(input.version ?? "")) fail("EXPERT_MARKET_INPUT_INVALID", "版本不合法");
    const operation = this.startOperation(input, "rollback");
    return this.enqueue(async () => {
      try {
        const entry = this.store.entry(input.expertId);
        if (entry.source?.type !== "market") fail("EXPERT_MARKET_NOT_MANAGED", "该专家不是市场安装的", 409);
        this.store.activateVersion(input.expertId, input.version);
        this.setPhase(operation, "ready");
        try { await this.refreshEngine(); } catch {}
        return structuredClone(operation);
      } catch (error) {
        this.setPhase(operation, "failed", { error: errorInfo(error) });
        throw error;
      }
    });
  }

  async uninstall(input = {}) {
    this.assertEnabled();
    assertExactKeys(input, ["expertId"], "EXPERT_MARKET_INPUT_INVALID");
    const operation = this.startOperation(input, "uninstall");
    return this.enqueue(async () => {
      try {
        const entry = this.store.entry(input.expertId);
        if (entry.source?.type !== "market") fail("EXPERT_MARKET_NOT_MANAGED", "该专家不是市场安装的", 409);
        this.store.remove(input.expertId);
        this.setPhase(operation, "ready");
        try { await this.refreshEngine(); } catch {}
        return structuredClone(operation);
      } catch (error) {
        this.setPhase(operation, "failed", { error: errorInfo(error) });
        throw error;
      }
    });
  }
}

function compareVersions(left, right) {
  const a = left.split(".").map((part) => BigInt(part));
  const b = right.split(".").map((part) => BigInt(part));
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

module.exports = { ExpertMarket, validateCatalog };
