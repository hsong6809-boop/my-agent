import {
  ChainAsset,
  ChainDefinition,
  ChainDraft,
  ChainRun,
  ChainVersion,
  NodeRun,
  TestCase,
  clone,
  createId,
  deepFreeze,
  isoNow,
} from "../core/chain-model.js";
import { validateChainDefinition, validateValue } from "../core/chain-validation.js";

function validationError(validation) {
  const error = new Error(validation.errors[0]?.message ?? "链路校验失败");
  error.code = "CHAIN_VALIDATION_FAILED";
  error.errors = validation.errors;
  error.warnings = validation.warnings;
  return error;
}

function validateInput(definition, input) {
  const errors = validateValue(input, definition.inputSchema ?? { type: "object" });
  if (errors.length) {
    const error = new Error(errors[0].message);
    error.code = "INPUT_SCHEMA_MISMATCH";
    error.errors = errors;
    throw error;
  }
}

function validateRunShape(run) {
  if (!run || typeof run.id !== "string" || !run.id) throw new Error("运行记录无效");
  if (!RUN_STATUS_SHAPE.has(run.status)) throw new Error(`运行状态无效: ${run.id}`);
  if (!run.definition || !Array.isArray(run.definition.nodes) || !Array.isArray(run.definition.edges)) {
    throw new Error(`运行定义形状无效: ${run.id}`);
  }
  if (!run.nodeRuns || typeof run.nodeRuns !== "object" || Array.isArray(run.nodeRuns)) throw new Error(`运行节点状态无效: ${run.id}`);
  for (const [nodeId, nodeRun] of Object.entries(run.nodeRuns)) {
    if (!nodeRun || typeof nodeRun !== "object" || nodeRun.nodeId !== nodeId || !NODE_STATUS_SHAPE.has(nodeRun.status)) {
      throw new Error(`运行节点状态无效: ${run.id}:${nodeId}`);
    }
  }
}

const RUN_STATUS_SHAPE = new Set(["idle", "running", "paused", "waiting_input", "waiting_permission", "succeeded", "failed", "cancelled", "blocked"]);
const NODE_STATUS_SHAPE = new Set(["pending", "running", "waiting_input", "waiting_permission", "paused", "succeeded", "failed", "cancelled", "blocked", "skipped"]);

export class ChainRegistry {
  constructor({ now = isoNow, idFactory = createId, maxParallel = null } = {}) {
    this.assets = new Map();
    this.drafts = new Map();
    this.versions = new Map();
    this.runs = new Map();
    this.auditLog = [];
    this.now = now;
    this.idFactory = idFactory;
    this.maxParallel = maxParallel;
  }

  createAsset(input = {}) {
    const asset = new ChainAsset({ ...clone(input), id: input.id ?? this.idFactory("asset") });
    if (this.assets.has(asset.id)) throw new Error(`链路资产已存在: ${asset.id}`);
    this.assets.set(asset.id, asset);
    this.audit("asset.created", asset.id);
    return clone(asset);
  }

  getAsset(assetId) {
    const asset = this.assets.get(assetId);
    return asset ? clone(asset) : null;
  }

  listAssets({ includeArchived = true } = {}) {
    return [...this.assets.values()]
      .filter((asset) => includeArchived || asset.status !== "archived")
      .map(clone);
  }

  createDraft(assetId, input = {}) {
    const asset = this.requireAsset(assetId);
    const definition = input.definition instanceof ChainDefinition
      ? clone(input.definition)
      : new ChainDefinition(input.definition ?? input);
    const draft = new ChainDraft({
      ...clone(input),
      id: input.id ?? this.idFactory("draft"),
      chainId: assetId,
      definition,
      parentVersionId: input.parentVersionId ?? asset.defaultVersionId,
      updatedAt: this.now(),
    });
    this.drafts.set(draft.id, draft);
    asset.currentDraftId = draft.id;
    asset.status = "draft";
    asset.updatedAt = this.now();
    this.audit("draft.created", draft.id, { chainId: assetId });
    return clone(draft);
  }

  updateDraft(draftId, changes = {}) {
    const draft = this.requireDraft(draftId);
    if (changes.definition !== undefined) {
      draft.definition = changes.definition instanceof ChainDefinition
        ? clone(changes.definition)
        : new ChainDefinition(changes.definition);
      draft.validationReport = null;
    }
    for (const [key, value] of Object.entries(changes)) {
      if (!["id", "chainId", "definition", "updatedAt"].includes(key)) draft[key] = clone(value);
    }
    draft.updatedAt = this.now();
    this.requireAsset(draft.chainId).updatedAt = draft.updatedAt;
    this.audit("draft.updated", draftId);
    return clone(draft);
  }

  validateDraft(draftId) {
    const draft = this.requireDraft(draftId);
    const validation = validateChainDefinition(draft.definition, { maxParallel: this.maxParallel });
    draft.validationReport = { ...clone(validation), validatedAt: this.now() };
    draft.updatedAt = this.now();
    this.audit("draft.validated", draftId, { valid: validation.valid });
    return clone(validation);
  }

  fixDraft(draftId, { fixedBy = "", confirmed = true, pinnedDependencies, testReports, validationReport } = {}) {
    const draft = this.requireDraft(draftId);
    if (typeof fixedBy !== "string" || !fixedBy.trim()) throw new Error("固定链路必须记录 fixedBy");
    if (!confirmed) throw new Error("固定链路必须由用户明确确认");
    const validation = validateChainDefinition(draft.definition, { maxParallel: this.maxParallel });
    if (!validation.valid) throw validationError(validation);
    const reports = testReports ?? draft.testReports;
    if (reports.length > 0) {
      const failed = reports.find((report) => report?.passed !== true
        || report?.canFix === false
        || report?.executionMode === "mock"
        || report?.executionModes?.includes("mock"));
      if (failed) throw new Error("测试报告未全部通过，或仅使用 Mock 执行器，不能固定链路");
    }
    const asset = this.requireAsset(draft.chainId);
    const versionNo = this.listVersions(asset.id).length + 1;
    const version = new ChainVersion({
      id: this.idFactory("version"),
      chainId: asset.id,
      versionNo,
      definition: draft.definition,
      validationReport: validationReport ?? { ...clone(validation), validatedAt: this.now() },
      pinnedDependencies,
      fixedAt: this.now(),
      fixedBy,
      parentVersionId: draft.parentVersionId ?? asset.defaultVersionId,
    });
    deepFreeze(version);
    this.versions.set(version.id, version);
    draft.testReports = clone(reports);
    draft.validationReport = clone(version.validationReport);
    draft.updatedAt = this.now();
    asset.defaultVersionId = version.id;
    asset.currentDraftId = draft.id;
    asset.status = "fixed";
    asset.updatedAt = draft.updatedAt;
    this.audit("version.fixed", version.id, { chainId: asset.id, draftId, fixedBy, versionNo });
    return deepFreeze(clone(version));
  }

  createDefinitionRun(definition, input = {}, { chainId = null, executionMode = "test", parentRunId = null } = {}) {
    const validation = validateChainDefinition(definition, { maxParallel: this.maxParallel });
    if (!validation.valid) throw validationError(validation);
    validateInput(definition, input);
    const now = this.now();
    const nodeRuns = Object.fromEntries(definition.nodes.map((node) => [node.id, new NodeRun({ nodeId: node.id })]));
    const run = new ChainRun({
      id: this.idFactory("run"),
      chainId,
      chainVersionId: null,
      parentRunId,
      definition,
      input,
      nodeRuns,
      executionMode,
      createdAt: now,
      updatedAt: now,
    });
    deepFreeze(run.definition);
    this.runs.set(run.id, run);
    this.audit("run.created", run.id, { chainId, chainVersionId: null, executionMode });
    return run;
  }

  createRun(assetOrVersionId, input = {}, { versionId, executionMode = "test" } = {}) {
    let resolvedVersionId = versionId;
    let chainId = assetOrVersionId;
    if (!resolvedVersionId && this.versions.has(assetOrVersionId)) {
      resolvedVersionId = assetOrVersionId;
      chainId = this.versions.get(assetOrVersionId).chainId;
    }
    if (!resolvedVersionId) {
      const asset = this.requireAsset(assetOrVersionId);
      resolvedVersionId = asset.defaultVersionId;
      chainId = asset.id;
    }
    const version = this.versions.get(resolvedVersionId);
    if (!version) throw new Error(`固定版本不存在: ${resolvedVersionId}`);
    validateInput(version.definition, input);
    const now = this.now();
    const nodeRuns = Object.fromEntries(version.definition.nodes.map((node) => [node.id, new NodeRun({ nodeId: node.id })]));
    const run = new ChainRun({
      id: this.idFactory("run"),
      chainId,
      chainVersionId: version.id,
      definition: version.definition,
      pinnedDependencies: version.pinnedDependencies,
      input,
      nodeRuns,
      executionMode,
      createdAt: now,
      updatedAt: now,
    });
    deepFreeze(run.definition);
    deepFreeze(run.pinnedDependencies);
    this.runs.set(run.id, run);
    this.audit("run.created", run.id, { chainId, chainVersionId: version.id, executionMode });
    return run;
  }

  exportState() {
    return {
      schemaVersion: 1,
      assets: [...this.assets.values()].map(clone),
      drafts: [...this.drafts.values()].map(clone),
      versions: [...this.versions.values()].map(clone),
      runs: [...this.runs.values()].map(clone),
      auditLog: this.auditLog.map(clone),
    };
  }

  loadState(state) {
    if (!state || typeof state !== "object" || Array.isArray(state) || state.schemaVersion !== 1) {
      throw new Error("链路状态格式或 schemaVersion 无效");
    }
    for (const key of ["assets", "drafts", "versions", "runs", "auditLog"]) {
      if (!Array.isArray(state[key])) throw new Error(`链路状态 ${key} 必须是数组`);
    }
    const records = {};
    for (const key of ["assets", "drafts", "versions", "runs"]) {
      const ids = new Set();
      for (const record of state[key]) {
        if (!record || typeof record !== "object" || Array.isArray(record) || typeof record.id !== "string" || !record.id) {
          throw new Error(`链路状态 ${key} 包含无效记录`);
        }
        if (ids.has(record.id)) throw new Error(`链路状态 ${key} 包含重复 ID: ${record.id}`);
        ids.add(record.id);
      }
      records[key] = state[key].map(clone);
    }
    const assets = new Map(records.assets.map((asset) => [asset.id, asset]));
    const drafts = new Map(records.drafts.map((draft) => [draft.id, draft]));
    const versions = new Map(records.versions.map((version) => [version.id, deepFreeze(version)]));
    const runs = new Map(records.runs.map((run) => [run.id, run]));
    for (const asset of assets.values()) {
      if (asset.defaultVersionId && !versions.has(asset.defaultVersionId)) throw new Error(`资产默认版本不存在: ${asset.defaultVersionId}`);
      if (asset.currentDraftId && !drafts.has(asset.currentDraftId)) throw new Error(`资产当前草稿不存在: ${asset.currentDraftId}`);
    }
    for (const draft of drafts.values()) {
      if (!assets.has(draft.chainId)) throw new Error(`草稿资产不存在: ${draft.chainId}`);
      if (!draft.definition || !Array.isArray(draft.definition.nodes) || !Array.isArray(draft.definition.edges)) {
        throw new Error(`草稿定义形状无效: ${draft.id}`);
      }
    }
    for (const version of versions.values()) {
      if (!assets.has(version.chainId)) throw new Error(`版本资产不存在: ${version.chainId}`);
      if (!Number.isInteger(version.versionNo) || version.versionNo < 1) throw new Error(`版本号无效: ${version.id}`);
      if (!version.definition || !Array.isArray(version.definition.nodes) || !Array.isArray(version.definition.edges)) {
        throw new Error(`版本定义形状无效: ${version.id}`);
      }
    }
    for (const run of runs.values()) {
      if (run.chainVersionId !== null && !versions.has(run.chainVersionId)) throw new Error(`运行版本不存在: ${run.chainVersionId}`);
      if (run.parentRunId && !runs.has(run.parentRunId)) throw new Error(`父运行不存在: ${run.parentRunId}`);
      validateRunShape(run);
      deepFreeze(run.definition);
      deepFreeze(run.pinnedDependencies);
    }
    for (const entry of state.auditLog) {
      if (!entry || typeof entry !== "object" || typeof entry.action !== "string" || typeof entry.subjectId !== "string") {
        throw new Error("审计日志包含无效记录");
      }
    }
    this.assets = assets;
    this.drafts = drafts;
    this.versions = versions;
    this.runs = runs;
    this.auditLog = state.auditLog.map(clone);
    return this;
  }

  getRun(runId) {
    const run = this.runs.get(runId);
    return run ? clone(run) : null;
  }

  listRuns(chainId = null) {
    return [...this.runs.values()]
      .filter((run) => !chainId || run.chainId === chainId)
      .map(clone);
  }

  saveRun(run) {
    const existing = this.runs.get(run.id);
    if (!existing) throw new Error(`运行不存在: ${run.id}`);
    if (existing.chainVersionId !== run.chainVersionId) throw new Error("运行不能切换链路版本");
    validateRunShape(run);
    this.runs.set(run.id, run);
    return clone(run);
  }

  getDraft(draftId) {
    const draft = this.drafts.get(draftId);
    return draft ? clone(draft) : null;
  }

  listDrafts(chainId = null) {
    return [...this.drafts.values()]
      .filter((draft) => !chainId || draft.chainId === chainId)
      .map(clone);
  }

  getVersion(versionId) {
    const version = this.versions.get(versionId);
    return version ? deepFreeze(clone(version)) : null;
  }

  listVersions(chainId = null) {
    return [...this.versions.values()]
      .filter((version) => !chainId || version.chainId === chainId)
      .sort((left, right) => left.versionNo - right.versionNo)
      .map((version) => deepFreeze(clone(version)));
  }

  addTestReport(draftId, report) {
    const draft = this.requireDraft(draftId);
    draft.testReports.push(clone(report));
    draft.updatedAt = this.now();
    this.audit("test.reported", draft.id, { reportId: report.id ?? null, passed: report.passed });
    return clone(draft);
  }

  archiveAsset(assetId) {
    const asset = this.requireAsset(assetId);
    asset.status = "archived";
    asset.archivedAt = this.now();
    asset.updatedAt = asset.archivedAt;
    this.audit("asset.archived", asset.id);
    return clone(asset);
  }

  audit(action, subjectId, details = {}) {
    const entry = { id: this.idFactory("audit"), at: this.now(), action, subjectId, details: clone(details) };
    this.auditLog.push(entry);
    return clone(entry);
  }

  requireAsset(assetId) {
    const asset = this.assets.get(assetId);
    if (!asset) throw new Error(`链路资产不存在: ${assetId}`);
    return asset;
  }

  requireDraft(draftId) {
    const draft = this.drafts.get(draftId);
    if (!draft) throw new Error(`链路草稿不存在: ${draftId}`);
    return draft;
  }
}

export function createChainRegistry(options) {
  return new ChainRegistry(options);
}

export { ChainAsset, ChainDefinition, ChainDraft, ChainRun, ChainVersion, NodeRun, TestCase };
