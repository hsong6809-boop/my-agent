const fs = require("fs");
const { randomUUID } = require("crypto");
const { AtomicJsonStore } = require("../lib/atomic-json");
const { AppError } = require("../lib/errors");
const { Logger } = require("../lib/logger");
const { validateDefinition } = require("./validation");
const {
  NODE_STATUSES,
  RUN_STATUSES,
  createAuditEntry,
  createDefinition,
  createDraft,
  createRun,
  createVersion,
  clone,
  iso,
} = require("./models");

const COLLECTIONS = ["assets", "drafts", "versions", "runs", "audit"];

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function emptyDocument() {
  return { schemaVersion: 2, assets: [], drafts: [], versions: [], runs: [], audit: [] };
}

function chainError(code, message, status = 400, details) {
  return new AppError(code, message, { status, details });
}

function assertRecord(value, label, code = "CORRUPT_CHAIN_STORE") {
  if (!isRecord(value) || typeof value.id !== "string" || !value.id || value.id.length > 128) {
    throw chainError(code, `${label} 必须是带有效 id 的对象`, code === "CORRUPT_CHAIN_STORE" ? 500 : 400);
  }
}

function assertDefinitionShape(definition, label) {
  if (!isRecord(definition) || !Array.isArray(definition.nodes) || !Array.isArray(definition.edges)) {
    throw chainError("INVALID_CHAIN_DEFINITION", `${label} 必须包含 nodes 和 edges 数组`);
  }
}

function assertDocument(document) {
  if (!isRecord(document) || document.schemaVersion !== 2) {
    throw chainError("CORRUPT_CHAIN_STORE", "链路存储 schemaVersion 必须为 2", 500);
  }
  for (const collection of COLLECTIONS) {
    if (!Array.isArray(document[collection])) {
      throw chainError("CORRUPT_CHAIN_STORE", `链路存储 ${collection} 必须是数组`, 500);
    }
    const ids = new Set();
    for (const record of document[collection]) {
      assertRecord(record, collection);
      if (ids.has(record.id)) {
        throw chainError("CORRUPT_CHAIN_STORE", `${collection} 存在重复 id: ${record.id}`, 500);
      }
      ids.add(record.id);
    }
  }
  for (const asset of document.assets) {
    if (typeof asset.name !== "string" || !asset.name || !["active", "archived"].includes(asset.status)) {
      throw chainError("CORRUPT_CHAIN_STORE", `资产 ${asset.id} 的名称或状态无效`, 500);
    }
  }
  for (const draft of document.drafts) {
    if (typeof draft.chainId !== "string" || !draft.chainId) {
      throw chainError("CORRUPT_CHAIN_STORE", `草稿 ${draft.id} 缺少 chainId`, 500);
    }
    assertDefinitionShape(draft.definition, `草稿 ${draft.id} 的定义`);
  }
  for (const version of document.versions) {
    if (typeof version.chainId !== "string" || !version.chainId || !Number.isInteger(version.versionNo) || version.versionNo < 1) {
      throw chainError("CORRUPT_CHAIN_STORE", `版本 ${version.id} 的 chainId 或 versionNo 无效`, 500);
    }
    assertDefinitionShape(version.definition, `版本 ${version.id} 的定义`);
  }
  for (const run of document.runs) {
    if (typeof run.chainId !== "string" || !run.chainId || !RUN_STATUSES.includes(run.status)) {
      throw chainError("CORRUPT_CHAIN_STORE", `运行 ${run.id} 的 chainId 或状态无效`, 500);
    }
    assertDefinitionShape(run.definitionSnapshot, `运行 ${run.id} 的定义快照`);
    if (!isRecord(run.nodeRuns) || !isRecord(run.edgeRuns) || !Array.isArray(run.artifacts) || !isRecord(run.usage)) {
      throw chainError("CORRUPT_CHAIN_STORE", `运行 ${run.id} 的节点、边、产物或用量结构无效`, 500);
    }
    for (const nodeRun of Object.values(run.nodeRuns)) {
      if (!isRecord(nodeRun) || typeof nodeRun.nodeId !== "string" || !NODE_STATUSES.includes(nodeRun.status)) {
        throw chainError("CORRUPT_CHAIN_STORE", `运行 ${run.id} 包含无效节点状态`, 500);
      }
    }
  }
  for (const entry of document.audit) {
    if (typeof entry.action !== "string" || !entry.action) {
      throw chainError("CORRUPT_CHAIN_STORE", `审计 ${entry.id} 缺少 action`, 500);
    }
  }
}

class ChainStore {
  /** @param {{ filePath?: string, logger?: any }} [options] */
  constructor({ filePath, logger = new Logger({ level: "error" }) } = {}) {
    if (!filePath) throw chainError("INVALID_CONFIG", "ChainStore 需要 filePath");
    this.filePath = filePath;
    this.logger = logger.child ? logger.child({ component: "chain-store" }) : logger;
    this.storage = new AtomicJsonStore(filePath, emptyDocument());
    this.document = null;
    this._load();
  }

  /** @returns {any} */
  _load() {
    if (this.document) return this.document;
    const read = (filePath) => JSON.parse(fs.readFileSync(filePath, "utf8"));
    let raw = null;
    let recoveredFrom = null;
    if (fs.existsSync(this.filePath)) {
      try {
        raw = read(this.filePath);
      } catch (error) {
        // 主文件损坏时尝试原子写入留下的备份；找不到可用备份才报错，绝不覆盖原文件。
        for (let index = 1; index <= 3; index += 1) {
          const backup = `${this.filePath}.bak.${index}`;
          if (!fs.existsSync(backup)) continue;
          try {
            raw = read(backup);
            recoveredFrom = backup;
            this.logger.warn?.("chain store recovered from backup", { backup, error: error.message });
            break;
          } catch { /* 试下一个备份 */ }
        }
        if (!raw) {
          throw chainError("CORRUPT_CHAIN_STORE", `无法读取链路存储: ${error.message}；原文件保持未改动`, 500);
        }
      }
    } else {
      for (let index = 1; index <= 3; index += 1) {
        const backup = `${this.filePath}.bak.${index}`;
        if (!fs.existsSync(backup)) continue;
        raw = read(backup);
        recoveredFrom = backup;
        break;
      }
    }
    if (!raw) raw = emptyDocument();
    if (raw?.schemaVersion !== 2) {
      throw chainError(
        "CORRUPT_CHAIN_STORE",
        `链路存储版本 ${String(raw?.schemaVersion)} 不受支持（当前需要 2）；原文件保持未改动，可先备份或从 ${this.filePath}.bak.1 恢复`,
        500,
      );
    }
    assertDocument(raw);
    this.document = raw;
    if (recoveredFrom) this.logger.warn?.("chain store using recovered document", { source: recoveredFrom });
    return this.document;
  }

  /** @param {(document: any) => void} mutator */
  _commit(mutator) {
    const next = clone(this._load());
    mutator(next);
    assertDocument(next);
    try {
      JSON.stringify(next);
    } catch (error) {
      throw chainError("INVALID_CHAIN_DATA", `链路数据无法序列化: ${error.message}`);
    }
    this.storage.write(next);
    this.document = next;
    return next;
  }

  _appendAudit(document, action, { chainId = null, targetType = null, targetId = null, actor = "system", metadata = {} } = {}) {
    document.audit.push(createAuditEntry({ chainId, action, targetType, targetId, actor, metadata }));
  }

  _asset(document, chainId) {
    return document.assets.find((asset) => asset.id === chainId) ?? null;
  }

  _draft(document, draftId) {
    return document.drafts.find((draft) => draft.id === draftId) ?? null;
  }

  _version(document, versionId) {
    return document.versions.find((version) => version.id === versionId) ?? null;
  }

  _run(document, runId) {
    return document.runs.find((run) => run.id === runId) ?? null;
  }

  /** @param {any} [filters] */
  listLibrary(filters = {}) {
    const options = typeof filters === "string" ? { status: filters } : filters;
    return this._load().assets
      .filter((asset) =>
        (!options.status || asset.status === options.status)
        && (!options.chainId || asset.id === options.chainId)
        && (!options.projectId || !asset.projectId || asset.projectId === options.projectId))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(clone);
  }

  /** @param {string} chainId */
  getAsset(chainId) {
    const asset = this._asset(this._load(), chainId);
    return asset ? clone(asset) : null;
  }

  /** @param {string} draftId */
  getDraft(draftId) {
    const draft = this._draft(this._load(), draftId);
    return draft ? clone(draft) : null;
  }

  /** @param {string} versionId */
  getVersion(versionId) {
    const version = this._version(this._load(), versionId);
    return version ? clone(version) : null;
  }

  /** @param {string} runId */
  getRun(runId) {
    const run = this._run(this._load(), runId);
    return run ? clone(run) : null;
  }

  /** @param {any} input */
  createDraft(input = {}) {
    if (!isRecord(input)) throw chainError("INVALID_CHAIN_DEFINITION", "草稿输入必须是对象");
    const definition = createDefinition(input.definition ?? {});
    assertDefinitionShape(definition, "草稿");
    const chainId = input.chainId ?? input.assetId ?? input.id ?? randomUUID();
    if (input.chainId !== undefined && input.chainId !== chainId) {
      throw chainError("INVALID_CHAIN_DEFINITION", "chainId 与 assetId 不一致");
    }
    const draft = createDraft({ ...input, chainId, definition });
    let assetExisted = false;
    const document = this._commit((next) => {
      let asset = this._asset(next, chainId);
      if (!asset) {
        asset = {
          id: chainId,
          name: input.name ?? definition.name,
          description: input.description ?? definition.description,
          status: "active",
          tags: clone(input.tags) ?? [],
          projectId: input.projectId ?? null,
          defaultVersionId: input.defaultVersionId ?? null,
          currentDraftId: draft.id,
          createdAt: draft.createdAt,
          updatedAt: draft.updatedAt,
          archivedAt: null,
        };
        next.assets.push(asset);
      } else if (asset.status === "archived") {
        throw chainError("CHAIN_ARCHIVED", "已归档链路不能创建草稿", 409);
      } else {
        assetExisted = true;
        asset.currentDraftId = draft.id;
        asset.updatedAt = draft.updatedAt;
      }
      next.drafts.push(clone(draft));
      this._appendAudit(next, assetExisted ? "draft.created" : "asset.created", {
        chainId,
        targetType: "draft",
        targetId: draft.id,
        actor: input.actor,
        metadata: { name: definition.name },
      });
    });
    return clone(document.drafts.find((item) => item.id === draft.id));
  }

  /**
   * @param {string} draftId
   * @param {any} patchOrMutator
   */
  updateDraft(draftId, patchOrMutator) {
    const document = this._commit((next) => {
      const index = next.drafts.findIndex((draft) => draft.id === draftId);
      if (index < 0) throw chainError("DRAFT_NOT_FOUND", `草稿不存在: ${draftId}`, 404);
      const current = next.drafts[index];
      const patch = typeof patchOrMutator === "function" ? patchOrMutator(clone(current)) : patchOrMutator;
      if (!isRecord(patch)) throw chainError("INVALID_DRAFT_UPDATE", "草稿更新必须是对象或函数");
      if (patch.chainId !== undefined && patch.chainId !== current.chainId) {
        throw chainError("INVALID_DRAFT_UPDATE", "草稿不能变更 chainId", 409);
      }
      const definition = patch.definition === undefined ? current.definition : createDefinition(patch.definition);
      assertDefinitionShape(definition, "草稿");
      const definitionChanged = patch.definition !== undefined && JSON.stringify(definition) !== JSON.stringify(current.definition);
      const updated = createDraft({
        ...current,
        ...patch,
        definition,
        updatedAt: iso(patch.updatedAt ?? new Date()),
        ...(definitionChanged ? { validationReport: null, testReports: [] } : {}),
      });
      next.drafts[index] = updated;
      const asset = this._asset(next, current.chainId);
      if (asset) {
        asset.currentDraftId = updated.id;
        asset.updatedAt = updated.updatedAt;
      }
      this._appendAudit(next, "draft.updated", {
        chainId: current.chainId,
        targetType: "draft",
        targetId: draftId,
        actor: patch.actor,
        metadata: { definitionChanged },
      });
    });
    return clone(document.drafts.find((item) => item.id === draftId));
  }

  /**
   * @param {string | any} draftOrInput
   * @param {any} [options]
   */
  createVersion(draftOrInput, options = {}) {
    const input = typeof draftOrInput === "string" ? { ...options, draftId: draftOrInput } : draftOrInput;
    if (!isRecord(input)) throw chainError("INVALID_VERSION", "版本输入必须是对象或草稿 id");
    const draft = typeof input.draft === "object" && input.draft ? input.draft : this._draft(this._load(), input.draftId);
    if (!draft) throw chainError("DRAFT_NOT_FOUND", `草稿不存在: ${String(input.draftId)}`, 404);
    const asset = this._asset(this._load(), draft.chainId);
    if (!asset) throw chainError("CHAIN_NOT_FOUND", `链路不存在: ${draft.chainId}`, 404);
    if (asset.status === "archived") throw chainError("CHAIN_ARCHIVED", "已归档链路不能固定版本", 409);
    const definition = createDefinition(input.definition ?? draft.definition);
    const report = validateDefinition(definition, { executors: input.executors });
    if (!report.valid) {
      throw chainError("CHAIN_DEFINITION_INVALID", "链路定义未通过校验", 400, { errors: report.errors, warnings: report.warnings });
    }
    const versionNo = input.versionNo ?? Math.max(0, ...this._load().versions.filter((item) => item.chainId === draft.chainId).map((item) => item.versionNo)) + 1;
    const version = createVersion({
      ...input,
      chainId: draft.chainId,
      draftId: draft.id,
      versionNo,
      definition,
      parentVersionId: input.parentVersionId ?? draft.parentVersionId,
      validationReport: input.validationReport ?? report,
      fixedBy: input.fixedBy ?? input.actor ?? "user",
      fixedAt: input.fixedAt ?? new Date(),
    });
    const document = this._commit((next) => {
      if (next.versions.some((item) => item.chainId === draft.chainId && item.versionNo === version.versionNo)) {
        throw chainError("VERSION_EXISTS", `版本号已存在: ${version.versionNo}`, 409);
      }
      next.versions.push(clone(version));
      const storedAsset = this._asset(next, draft.chainId);
      storedAsset.defaultVersionId = version.id;
      storedAsset.updatedAt = iso(new Date());
      const storedDraft = this._draft(next, draft.id);
      if (storedDraft) storedDraft.validationReport = clone(report);
      this._appendAudit(next, "version.fixed", {
        chainId: draft.chainId,
        targetType: "version",
        targetId: version.id,
        actor: version.fixedBy,
        metadata: { versionNo, draftId: draft.id },
      });
    });
    return clone(document.versions.find((item) => item.id === version.id));
  }

  /** @param {string} chainId */
  listVersions(chainId) {
    return this._load().versions
      .filter((version) => !chainId || version.chainId === chainId)
      .sort((a, b) => a.versionNo - b.versionNo)
      .map(clone);
  }

  /** @param {any} input */
  createRun(input = {}) {
    const value = typeof input === "string" ? { versionId: input } : input;
    if (!isRecord(value)) throw chainError("INVALID_RUN", "运行输入必须是对象");
    const versionId = value.versionId ?? value.chainVersionId;
    const version = versionId ? this._version(this._load(), versionId) : null;
    if (versionId && !version) throw chainError("VERSION_NOT_FOUND", `版本不存在: ${versionId}`, 404);
    const draft = !version && value.draftId ? this._draft(this._load(), value.draftId) : null;
    if (!version && value.draftId && !draft) throw chainError("DRAFT_NOT_FOUND", `草稿不存在: ${value.draftId}`, 404);
    if (!version && !draft) throw chainError("INVALID_RUN", "createRun 需要 versionId 或 draftId");
    const definition = createDefinition(value.definitionSnapshot ?? version?.definition ?? draft.definition);
    assertDefinitionShape(definition, "运行快照");
    const mode = value.mode ?? (version ? "use" : "test");
    if (!["test", "use"].includes(mode)) throw chainError("INVALID_RUN_MODE", "mode 必须是 test 或 use");
    const run = createRun({
      ...value,
      chainId: version?.chainId ?? draft.chainId,
      chainVersionId: version?.id ?? draft.parentVersionId ?? null,
      draftId: version ? value.draftId ?? null : draft.id,
      definitionSnapshot: definition,
      mode,
      status: value.status ?? "idle",
    });
    const document = this._commit((next) => {
      next.runs.push(clone(run));
      this._appendAudit(next, "run.created", {
        chainId: run.chainId,
        targetType: "run",
        targetId: run.id,
        actor: value.actor,
        metadata: { mode, versionId: run.chainVersionId, draftId: run.draftId },
      });
    });
    return clone(document.runs.find((item) => item.id === run.id));
  }

  /**
   * @param {string} runId
   * @param {any} patchOrMutator
   */
  updateRun(runId, patchOrMutator) {
    const document = this._commit((next) => {
      const index = next.runs.findIndex((run) => run.id === runId);
      if (index < 0) throw chainError("RUN_NOT_FOUND", `运行不存在: ${runId}`, 404);
      const current = next.runs[index];
      const patch = typeof patchOrMutator === "function" ? patchOrMutator(clone(current)) : patchOrMutator;
      if (!isRecord(patch)) throw chainError("INVALID_RUN_UPDATE", "运行更新必须是对象或函数");
      if (patch.chainId !== undefined && patch.chainId !== current.chainId) {
        throw chainError("INVALID_RUN_UPDATE", "运行不能变更 chainId", 409);
      }
      const updated = createRun({ ...current, ...patch, updatedAt: iso(patch.updatedAt ?? new Date()) });
      next.runs[index] = updated;
    });
    return clone(document.runs.find((item) => item.id === runId));
  }

  /** @param {any} [filters] */
  listRuns(filters = {}) {
    const options = typeof filters === "string" ? { chainId: filters } : filters;
    const statuses = options.statuses ? new Set(options.statuses) : null;
    return this._load().runs
      .filter((run) =>
        (!options.chainId || run.chainId === options.chainId)
        && (!options.status || run.status === options.status)
        && (!statuses || statuses.has(run.status))
        && (!options.mode || run.mode === options.mode)
        && (!options.projectId || !run.projectId || run.projectId === options.projectId))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(clone);
  }

  /**
   * @param {string} chainId
   * @param {string} versionId
   */
  setDefaultVersion(chainId, versionId) {
    const document = this._commit((next) => {
      const asset = this._asset(next, chainId);
      if (!asset) throw chainError("CHAIN_NOT_FOUND", `链路不存在: ${chainId}`, 404);
      const version = this._version(next, versionId);
      if (!version || version.chainId !== chainId) {
        throw chainError("VERSION_NOT_FOUND", `版本不存在或不属于该链路: ${versionId}`, 404);
      }
      const previousVersionId = asset.defaultVersionId;
      asset.defaultVersionId = versionId;
      asset.updatedAt = iso(new Date());
      this._appendAudit(next, "version.default_changed", {
        chainId,
        targetType: "version",
        targetId: versionId,
        metadata: { previousVersionId },
      });
    });
    return clone(this._asset(document, chainId));
  }

  /** @param {string} chainId */
  archiveAsset(chainId) {
    const document = this._commit((next) => {
      const asset = this._asset(next, chainId);
      if (!asset) throw chainError("CHAIN_NOT_FOUND", `链路不存在: ${chainId}`, 404);
      if (asset.status !== "archived") {
        asset.status = "archived";
        asset.archivedAt = iso(new Date());
        asset.updatedAt = asset.archivedAt;
      }
      this._appendAudit(next, "asset.archived", { chainId, targetType: "asset", targetId: chainId });
    });
    return clone(this._asset(document, chainId));
  }

  /** @param {string} chainId */
  deleteAsset(chainId) {
    let removed = false;
    this._commit((next) => {
      const index = next.assets.findIndex((asset) => asset.id === chainId);
      if (index < 0) throw chainError("CHAIN_NOT_FOUND", `链路不存在: ${chainId}`, 404);
      next.assets.splice(index, 1);
      next.drafts = next.drafts.filter((draft) => draft.chainId !== chainId);
      next.versions = next.versions.filter((version) => version.chainId !== chainId);
      removed = true;
      this._appendAudit(next, "asset.deleted", {
        chainId,
        targetType: "asset",
        targetId: chainId,
        metadata: { runsPreserved: next.runs.filter((run) => run.chainId === chainId).length },
      });
    });
    return removed;
  }

  /** @param {any} [filters] */
  audit(filters = {}) {
    const options = typeof filters === "string" ? { chainId: filters } : filters;
    return this._load().audit
      .filter((entry) =>
        (!options.chainId || entry.chainId === options.chainId)
        && (!options.action || entry.action === options.action)
        && (!options.targetId || entry.targetId === options.targetId)
        && (!options.actor || entry.actor === options.actor))
      .slice(options.offset ?? 0, options.limit === undefined ? undefined : (options.offset ?? 0) + options.limit)
      .map(clone);
  }

  /** @param {string} chainId */
  exportChain(chainId) {
    const document = this._load();
    const asset = this._asset(document, chainId);
    if (!asset) throw chainError("CHAIN_NOT_FOUND", `链路不存在: ${chainId}`, 404);
    return clone({
      format: "lian.chain",
      schemaVersion: 1,
      exportedAt: iso(new Date()),
      asset,
      drafts: document.drafts.filter((draft) => draft.chainId === chainId),
      versions: document.versions.filter((version) => version.chainId === chainId),
    });
  }

  /** @param {any} payload */
  importChain(payload) {
    let input = payload;
    if (typeof payload === "string") {
      try {
        input = JSON.parse(payload);
      } catch (error) {
        throw chainError("INVALID_CHAIN_IMPORT", `导入内容不是有效 JSON: ${error.message}`);
      }
    }
    if (!isRecord(input) || input.format !== "lian.chain" || !isRecord(input.asset) || !Array.isArray(input.drafts) || !Array.isArray(input.versions)) {
      throw chainError("INVALID_CHAIN_IMPORT", "链路导出格式无效");
    }
    assertRecord(input.asset, "导入资产", "INVALID_CHAIN_IMPORT");
    const chainId = input.asset.id;
    if (this._asset(this._load(), chainId)) throw chainError("CHAIN_EXISTS", `链路已存在: ${chainId}`, 409);
    const drafts = input.drafts.map((draft) => {
      assertRecord(draft, "导入草稿", "INVALID_CHAIN_IMPORT");
      if (draft.chainId !== chainId) throw chainError("INVALID_CHAIN_IMPORT", "草稿不属于导出链路");
      assertDefinitionShape(draft.definition, "导入草稿");
      return createDraft(draft);
    });
    const versions = input.versions.map((version) => {
      assertRecord(version, "导入版本", "INVALID_CHAIN_IMPORT");
      if (version.chainId !== chainId) throw chainError("INVALID_CHAIN_IMPORT", "版本不属于导出链路");
      assertDefinitionShape(version.definition, "导入版本");
      const report = validateDefinition(version.definition);
      if (!report.valid) throw chainError("INVALID_CHAIN_IMPORT", "导入版本未通过结构校验", 400, { errors: report.errors });
      return createVersion(version);
    });
    const document = this._commit((next) => {
      next.assets.push(clone(input.asset));
      next.drafts.push(...clone(drafts));
      next.versions.push(...clone(versions));
      this._appendAudit(next, "asset.imported", {
        chainId,
        targetType: "asset",
        targetId: chainId,
        actor: input.actor,
        metadata: { drafts: drafts.length, versions: versions.length },
      });
    });
    return clone(this._asset(document, chainId));
  }
}

module.exports = { ChainStore };
