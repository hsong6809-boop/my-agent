const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { AsyncLocalStorage } = require("node:async_hooks");
const { AppError } = require("../lib/errors");
const { ChainStore } = require("./store");
const { ChainRunner } = require("./runner");
const { createExecutorRegistry } = require("./executors/executor-registry");
const { ArchitectService } = require("./architect");
const { TestService } = require("./test-service");
const { McpToolBroker } = require("./mcp-broker");
const { validateDefinition } = require("./validation");
const { repairTests } = require("./repair");
const { createAsset, createAuditEntry, createDraft, clone, iso, normalizeDefinition } = require("./models");

const LOCAL_ACTOR = Object.freeze({ ownerId: "local", tenantId: "local" });
const TERMINAL_RUN_STATUSES = new Set(["succeeded", "failed", "cancelled"]);
const INTERRUPTED_RUN_STATUSES = ["running", "paused", "waiting_input", "waiting_permission"];
const RECOVERY_MESSAGE = "应用重启，需要确认恢复";
const DEFAULT_RUN_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_SUBCHAIN_DEPTH = 5;
const silentLogger = {
  child() { return this; },
  info(..._args) {},
  warn(..._args) {},
  error(..._args) {},
  debug(..._args) {},
};

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function serviceError(code, message, status = 400, details) {
  return new AppError(code, message, { status, details });
}

function repairNote(warnings) {
  if (!Array.isArray(warnings) || !warnings.length) return "";
  const items = [...new Set(warnings.map((item) => item?.message).filter(Boolean))].slice(0, 5);
  return `\n\n已自动修正架构师输出中的 ${warnings.length} 项结构问题：${items.join("；")}${warnings.length > items.length ? " 等" : ""}`;
}

function errorRecord(error) {
  return {
    code: error?.code ?? "CHAIN_SERVICE_ERROR",
    message: String(error?.message ?? error),
    ...(error?.details === undefined ? {} : { details: clone(error.details) }),
  };
}

function diffSensitiveChanges(current, next) {
  const changes = [];
  const beforeIds = new Set((current?.nodes ?? []).map((node) => node.id));
  const afterIds = new Set((next?.nodes ?? []).map((node) => node.id));
  const deleted = [...beforeIds].filter((id) => !afterIds.has(id));
  if (deleted.length) changes.push(`删除节点：${deleted.join("、")}`);
  const beforeDefinitionPermissions = new Set(normalizedPermissions(current?.permissions));
  const afterDefinitionPermissions = new Set(normalizedPermissions(next?.permissions));
  const addedPermissions = [...afterDefinitionPermissions].filter((item) => !beforeDefinitionPermissions.has(item));
  if (addedPermissions.length) changes.push(`提升链路权限：${addedPermissions.join("、")}`);
  const beforeNodes = new Map((current?.nodes ?? []).map((node) => [node.id, node]));
  for (const node of next?.nodes ?? []) {
    const previous = beforeNodes.get(node.id);
    if (node.type === "script" && (!previous || previous.type !== "script" || previous.config?.script !== node.config?.script || previous.config?.code !== node.config?.code)) {
      changes.push(`新增或修改脚本节点：${node.name ?? node.id}`);
    }
    const beforePermissions = new Set(normalizedPermissions(previous?.permissions));
    const added = normalizedPermissions(node.permissions).filter((item) => !beforePermissions.has(item));
    if (added.length) changes.push(`提升节点 ${node.name ?? node.id} 权限：${added.join("、")}`);
  }
  return changes;
}

function normalizedPermissions(value) {
  if (Array.isArray(value)) return value.filter((item) => typeof item === "string");
  if (!isRecord(value)) return [];
  const permissions = [];
  if (value.network === true) permissions.push("network.fetch");
  if (value.environment === true) permissions.push("env.read");
  if (value.fileRead === true) permissions.push("fs.read");
  if (value.fileWrite === true || value.projectWrite === true) permissions.push("fs.write");
  if (Array.isArray(value.tools) && value.tools.length) permissions.push("mcp.use");
  if (value.mcp === true) permissions.push("mcp.use");
  for (const [key, granted] of Object.entries(value)) {
    if (granted === true && !["network", "environment", "fileRead", "fileWrite", "projectWrite", "mcp", "tools"].includes(key)) permissions.push(key);
  }
  return [...new Set(permissions)];
}

class ChainService {
  constructor({ userData, engine, manager, memoryStore, skills, experts = null, expertTeams = null, mcpConfig, toolRegistry, emit, logger = silentLogger, defaultModel, store = null }) {
    this.userData = userData;
    this.engine = engine;
    this.manager = manager;
    this.memoryStore = memoryStore;
    this.skills = skills;
    this.experts = experts;
    this.expertTeams = expertTeams;
    this.mcpConfig = mcpConfig;
    this.toolRegistry = toolRegistry;
    this.mcpBroker = mcpConfig ? new McpToolBroker({ configStore: mcpConfig, logger }) : null;
    this.logger = logger;
    this.defaultModel = defaultModel;
    this.emit = typeof emit === "function" ? emit : () => {};
    this.closed = false;
    this.runEvents = new EventEmitter();
    this.runEvents.setMaxListeners(0);
    this.nodeExecution = new AsyncLocalStorage();
    this.auditedTerminalRuns = new Set();
    this.store = store ?? new ChainStore({ filePath: path.join(userData, "runtime", "chains-v2.json"), logger });
    this.services = { engine, manager, memoryStore, skills, experts: this.experts, expertTeams: this.expertTeams, toolRegistry };
    this.context = {
      engine,
      manager,
      memory: memoryStore,
      skills,
      toolRegistry,
      services: this.services,
      projectId: this.currentProjectId,
      runId: null,
      permissions: [],
      maxSubchainDepth: DEFAULT_SUBCHAIN_DEPTH,
      emit: (type, payload) => this.emit(type, payload),
      executeNode: (node, input, executionContext, signal) => this.executeNode(node, input, executionContext, signal),
      invokeTool: (name, args, options) => this.invokeTool(name, args, options),
      searchMemory: (options, executionContext) => this.searchMemory(options, executionContext),
      loadSession: (sessionId, options) => this.loadSession(sessionId, options),
      startSubchain: (options, executionContext) => this.startSubchain(options, executionContext),
    };
    this.executorRegistry = createExecutorRegistry();
    this.executors = new Map([...this.executorRegistry.executors.entries()].map(([type]) => [type, {
      execute: (node, input, executionContext, signal) => this.executeNode(node, input, executionContext, signal),
    }]));
    this.runner = new ChainRunner({
      store: this.store,
      executors: this.executors,
      onEvent: (event) => this.handleRunnerEvent(event),
    });
    this.onEngineEvent = (event) => this.handleEngineEvent(event);
    this.engine?.on?.("event", this.onEngineEvent);
    this.sessionIndex = new Map();
    this.testStore = this.createTestStoreAdapter();
    this.testRunner = {
      run: async (options = {}) => {
        const startOptions = /** @type {Record<string, any>} */ ({ ...options });
        const timeoutMs = startOptions.timeoutMs;
        delete startOptions.timeoutMs;
        delete startOptions.versionId;
        let run = this.runner.start(startOptions);
        const deadline = Date.now() + (timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS);
        try {
          while (true) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) throw serviceError("CHAIN_RUN_WAIT_TIMEOUT", `等待运行 ${run.id} 超时`, 408, { runId: run.id });
            run = await this.waitForRun(run.id, { timeoutMs: remaining, includeWaiting: true });
            if (TERMINAL_RUN_STATUSES.has(run.status)) return run;
            const nodeId = run.waitingNodeId ?? Object.values(run.nodeRuns).find((nodeRun) => ["waiting_input", "waiting_permission"].includes(nodeRun.status))?.nodeId;
            if (!nodeId) throw serviceError("CHAIN_RUN_WAITING_INVALID", "运行处于等待态但没有等待节点", 500, { runId: run.id });
            const node = run.definitionSnapshot.nodes.find((item) => item.id === nodeId);
            if (run.status === "waiting_permission") {
              this.runner.rejectWaitingNode(run.id, nodeId, "测试运行需要人工权限确认，无法自动继续");
              continue;
            }
            const configured = startOptions.responses?.[nodeId];
            const fallback = node?.type === "human"
              ? { approved: true, decision: "approved", ...(startOptions.input ?? {}) }
              : { ...(startOptions.input ?? {}) };
            this.runner.respond(run.id, nodeId, configured ?? fallback);
          }
        } catch (error) {
          if (error?.code !== "CHAIN_RUN_WAIT_TIMEOUT") throw error;
          // 测试等待超时不能留下仍在后台执行的运行：先请求取消，再等它真正收敛。
          try {
            this.runner.cancel(run.id);
            await this.waitForRun(run.id, { timeoutMs: 5_000 });
          } catch { /* 已终态或取消失败时仍把超时原因交给上层 */ }
          throw serviceError("CHAIN_TEST_RUN_TIMEOUT", `测试运行 ${run.id} 等待超时，已请求取消`, 408, { runId: run.id, cancelled: true });
        }
      },
    };
    this.architect = new ArchitectService({ engine, defaultModel, store: this.store, logger });
    if (typeof this.architect.generate !== "function") {
      const receiver = Object.create(this.architect);
      receiver.generate = undefined;
      this.architect.generate = (options = {}) => ArchitectService.prototype.generate.call(receiver, options);
    }
    this.testService = new TestService({ store: this.testStore, runner: this.testRunner, architect: this.architect });
    this.recover();
  }

  get currentProjectId() {
    return this.manager?.activeProject?.id ?? null;
  }

  setDefaultModel(model) {
    this.defaultModel = model;
    if (this.architect) this.architect.defaultModel = model;
  }

  /** 架构师只能引用启用中的专家；这里只给 id/名称/描述，避免把完整提示词灌进规划上下文。 */
  expertCatalog() {
    try {
      return [
        ...(this.experts?.summaries?.() ?? []),
        ...(this.expertTeams?.summaries?.() ?? []),
      ].filter((item) => item.enabled !== false);
    } catch {
      return [];
    }
  }

  async ensureDefaultModel() {
    if (this.defaultModel?.providerID && this.defaultModel?.modelID) return this.defaultModel;
    const providers = await this.manager.request("GET", "/config/providers");
    if (!providers?.ok || !isRecord(providers.data)) {
      throw serviceError("CHAIN_MODEL_UNAVAILABLE", "未找到可用模型，无法启动链路架构师", 503);
    }
    const defaults = providers.data.default ?? {};
    const list = Array.isArray(providers.data.providers) ? providers.data.providers : [];
    const preferred = list.find((provider) => provider.id === "opencode-go") ?? list[0];
    const preferredModel = preferred?.models?.[defaults[preferred?.id]]
      ? defaults[preferred.id]
      : Object.keys(preferred?.models ?? {})[0];
    if (!preferred || !preferredModel) {
      throw serviceError("CHAIN_MODEL_UNAVAILABLE", "模型目录为空，无法启动链路架构师", 503);
    }
    const model = {
      providerID: preferred.id,
      modelID: preferredModel,
      limit: preferred.models?.[preferredModel]?.limit,
    };
    this.setDefaultModel(model);
    return model;
  }

  createTestStoreAdapter() {
    return {
      getDraft: (draftId) => this.store.getDraft(draftId),
      updateDraft: (draftId, patch) => this.store.updateDraft(draftId, patch),
      createVersion: (input) => this.store.createVersion({
        ...input,
        draftId: input.draftId ?? input.sourceDraftId,
        executors: this.executorRegistry.list(),
      }),
      updateAsset: (chainId, patch) => this.patchAsset(chainId, patch),
      writeAudit: (entry) => this.writeAudit(entry),
    };
  }

  autoLayout(definition) {
    const nodes = Array.isArray(definition.nodes) ? definition.nodes : [];
    if (!nodes.length) return definition;
    const needsLayout = nodes.some((node) => !isRecord(node.position) || (node.position.x === 0 && node.position.y === 0));
    if (!needsLayout) return definition;
    const ids = new Set(nodes.map((node) => node.id));
    const dependencies = new Map(nodes.map((node) => [node.id, new Set()]));
    const dependents = new Map(nodes.map((node) => [node.id, new Set()]));
    const add = (from, to) => {
      if (!ids.has(from) || !ids.has(to) || from === to) return;
      dependencies.get(to).add(from);
      dependents.get(from).add(to);
    };
    for (const edge of definition.edges ?? []) {
      if (isRecord(edge) && edge.kind !== "loop") add(edge.from, edge.to);
    }
    for (const node of nodes) {
      for (const from of node.dependsOn ?? []) add(from, node.id);
    }
    const remaining = new Set(ids);
    const positions = new Map();
    let layer = 0;
    while (remaining.size) {
      const ready = [...remaining].filter((id) => [...dependencies.get(id)].every((from) => !remaining.has(from)));
      if (!ready.length) break;
      ready.forEach((id, index) => {
        positions.set(id, { x: 80 + layer * 300, y: 80 + index * 160 });
        remaining.delete(id);
      });
      layer += 1;
    }
    let fallbackIndex = 0;
    for (const id of remaining) {
      positions.set(id, { x: 80 + layer * 300, y: 80 + fallbackIndex * 160 });
      fallbackIndex += 1;
    }
    return {
      ...definition,
      nodes: nodes.map((node) => ({ ...node, position: positions.get(node.id) ?? node.position ?? { x: 0, y: 0 } })),
    };
  }

  prepareDefinition(definition) {
    const normalized = normalizeDefinition(definition ?? {});
    if (!isRecord(normalized)) return normalized;
    const value = this.autoLayout({
      ...normalized,
      edges: Array.isArray(normalized.edges)
        ? normalized.edges.map((edge) => isRecord(edge) && edge.kind === "default" ? { ...edge, kind: "depends" } : edge)
        : normalized.edges,
    });
    if (!Array.isArray(value.tests) || value.tests.length === 0) {
      const input = {};
      const properties = isRecord(value.inputSchema?.properties) ? value.inputSchema.properties : {};
      const required = Array.isArray(value.inputSchema?.required) ? value.inputSchema.required : Object.keys(properties);
      for (const field of required) {
        const schema = isRecord(properties[field]) ? properties[field] : {};
        if (schema.default !== undefined) input[field] = clone(schema.default);
        else if (Array.isArray(schema.enum) && schema.enum.length) input[field] = clone(schema.enum[0]);
        else if (schema.type === "number" || schema.type === "integer") input[field] = 0;
        else if (schema.type === "boolean") input[field] = false;
        else if (schema.type === "array") input[field] = [];
        else if (schema.type === "object") input[field] = {};
        else input[field] = "";
      }
      const agentHeavy = value.nodes.some((node) => node.type === "agent");
      value.tests = [{
        id: "smoke",
        name: "基础样例",
        input,
        repeatRuns: agentHeavy ? 3 : 1,
        minPassRate: agentHeavy ? 2 / 3 : 1,
        enabled: true,
      }];
    }
    return value;
  }

  validationReport(definition) {
    return { ...validateDefinition(definition, { executors: this.executorRegistry.list() }), checkedAt: iso() };
  }

  assertProject(entity, label = "链路") {
    const current = this.currentProjectId;
    if (current && entity?.projectId && entity.projectId !== current) {
      throw serviceError("CHAIN_PROJECT_MISMATCH", `${label}不属于当前项目`, 403, { projectId: current });
    }
    return entity;
  }

  requireDraft(draftId) {
    const draft = this.store.getDraft(draftId);
    if (!draft) throw serviceError("DRAFT_NOT_FOUND", `草稿不存在: ${draftId}`, 404);
    return this.assertProject(draft, "草稿");
  }

  requireVersion(versionId) {
    const version = this.store.getVersion(versionId);
    if (!version) {
      if (this.store.getDraft(versionId)) throw serviceError("CHAIN_VERSION_REQUIRED", "只能运行已固定版本，不能运行草稿", 409);
      throw serviceError("VERSION_NOT_FOUND", `版本不存在: ${versionId}`, 404);
    }
    return this.assertProject(version, "版本");
  }

  saveDraft(draftId, patch) {
    if (patch.definition === undefined || patch.validationReport === undefined) return this.store.updateDraft(draftId, patch);
    const { validationReport, ...definitionPatch } = patch;
    this.store.updateDraft(draftId, definitionPatch);
    return this.store.updateDraft(draftId, { validationReport });
  }

  decorateAsset(asset) {
    if (!asset) return asset;
    const value = clone(asset);
    if (value.archivedAt || value.status === "archived") return { ...value, status: "archived" };
    if (value.defaultVersionId) return { ...value, status: "fixed" };
    const draft = this.store._load().drafts
      .filter((item) => item.chainId === value.id)
      .sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))[0];
    if (draft?.testReports?.[0]?.eligibleToFix) return { ...value, status: "ready" };
    if (draft?.testReports?.length) return { ...value, status: "testing" };
    return { ...value, status: "draft" };
  }

  emitEntity(type, key, entity, extra = {}) {
    const value = key === "asset" ? this.decorateAsset(entity) : entity;
    this.emit(type, { [key]: clone(value), projectId: entity?.projectId ?? this.currentProjectId, ...extra });
  }

  writeAudit(input = {}) {
    const entry = createAuditEntry({ ...input, at: input.at ?? input.createdAt ?? new Date() });
    this.store._commit((document) => {
      this.store._appendAudit(document, entry.action, {
        chainId: entry.chainId,
        targetType: input.targetType ?? null,
        targetId: input.targetId ?? null,
        actor: entry.actor,
        metadata: { ...input, ...entry.metadata },
      });
    });
    this.emitEntity("chain.audit.appended", "audit", entry);
    return entry;
  }

  emitStoredAudit(chainId, action) {
    const entry = this.store.audit({ chainId, action }).at(-1);
    if (entry) this.emitEntity("chain.audit.appended", "audit", entry);
  }

  patchAsset(chainId, patch) {
    let updated;
    this.store._commit((document) => {
      const asset = document.assets.find((item) => item.id === chainId);
      if (!asset) throw serviceError("CHAIN_NOT_FOUND", `链路不存在: ${chainId}`, 404);
      if (patch.defaultVersionId !== undefined) asset.defaultVersionId = patch.defaultVersionId;
      if (patch.currentDraftId !== undefined) asset.currentDraftId = patch.currentDraftId;
      if (patch.name !== undefined) asset.name = patch.name;
      if (patch.description !== undefined) asset.description = patch.description;
      if (patch.tags !== undefined) asset.tags = clone(patch.tags);
      if (patch.status === "archived") {
        asset.status = "archived";
        asset.archivedAt = patch.archivedAt ?? iso();
      } else if (patch.status !== undefined && patch.status !== "fixed") {
        asset.status = patch.status;
      }
      for (const field of ["reuseCount", "lastRunAt", "lastRunStatus"]) {
        if (patch[field] !== undefined) asset[field] = patch[field];
      }
      asset.updatedAt = iso();
      updated = clone(asset);
    });
    return updated;
  }

  listLibrary(filters = {}) {
    const options = isRecord(filters) ? filters : {};
    const projectId = this.currentProjectId;
    const assets = this.store.listLibrary(projectId ? { ...options, projectId } : options)
      .filter((asset) => !projectId || !asset.projectId || asset.projectId === projectId);
    const visibleChainIds = options.chainId || options.status ? new Set(assets.map((asset) => asset.id)) : null;
    const document = this.store._load();
    const inScope = (item) => (!visibleChainIds || visibleChainIds.has(item.chainId))
      && (!projectId || !item.projectId || item.projectId === projectId);
    const allRuns = this.store.listRuns({
      ...(options.chainId ? { chainId: options.chainId } : {}),
      ...(projectId ? { projectId } : {}),
    })
      .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
    const runsLimit = Number.isInteger(options.runsLimit) ? Math.min(Math.max(options.runsLimit, 1), 500) : 100;
    const runsOffset = Number.isInteger(options.runsOffset) ? Math.max(options.runsOffset, 0) : 0;
    const judged = allRuns.filter((run) => run.status === "succeeded" || run.status === "failed");
    const succeeded = judged.filter((run) => run.status === "succeeded").length;
    const finishedDurations = allRuns
      .filter((run) => run.finishedAt && run.startedAt)
      .map((run) => Date.parse(run.finishedAt) - Date.parse(run.startedAt))
      .filter((value) => Number.isFinite(value) && value >= 0);
    const metrics = {
      totalRuns: allRuns.length,
      succeededRuns: succeeded,
      failedRuns: judged.length - succeeded,
      activeRuns: allRuns.filter((run) => ["idle", "running", "paused", "waiting_input", "waiting_permission", "blocked"].includes(run.status)).length,
      successRate: judged.length ? succeeded / judged.length : null,
      totalCostUsd: allRuns.reduce((total, run) => total + (Number(run.usage?.costUsd) || 0), 0),
      averageDurationMs: finishedDurations.length
        ? finishedDurations.reduce((total, value) => total + value, 0) / finishedDurations.length
        : null,
    };
    return {
      assets: assets.map((asset) => this.decorateAsset(asset)),
      drafts: document.drafts.filter(inScope).map((draft) => this.decorateDraft(draft)),
      versions: document.versions.filter(inScope).map(clone),
      runs: allRuns.slice(runsOffset, runsOffset + runsLimit),
      runTotal: allRuns.length,
      runsLimit,
      runsOffset,
      metrics,
    };
  }

  decorateDraft(draft) {
    if (!draft) return draft;
    const copy = clone(draft);
    copy.definition.tests = repairTests(copy.definition?.tests ?? [], []);
    return copy;
  }

  getDraft(draftId) {
    return this.decorateDraft(this.requireDraft(draftId));
  }

  async createChain(input = {}) {
    if (!isRecord(input) || typeof input.requirement !== "string" || !input.requirement.trim()) {
      throw serviceError("CHAIN_REQUIREMENT_REQUIRED", "创建链路需要需求描述");
    }
    const requirement = input.requirement.trim();
    const currentProjectId = this.currentProjectId;
    if (input.projectId && currentProjectId && input.projectId !== currentProjectId) {
      throw serviceError("CHAIN_PROJECT_MISMATCH", "不能为其他项目创建链路", 403, { projectId: currentProjectId });
    }
    const projectId = currentProjectId ?? input.projectId ?? null;
    const asset = createAsset({
      name: input.name?.trim() || requirement.slice(0, 80),
      description: input.description ?? "",
      tags: input.tags ?? [],
      status: "active",
      projectId,
    });
    const draft = createDraft({
      chainId: asset.id,
      definition: { name: asset.name, description: asset.description, nodes: [], edges: [] },
      projectId: asset.projectId,
      requirement,
      sourceAgentSessionId: input.source?.type === "session" ? input.source.id : null,
      sourceSkillId: input.source?.type === "skill" ? input.source.id : null,
      messages: [{ id: randomUUID(), role: "user", content: requirement, createdAt: iso() }],
    });
    const savedDraft = this.store.createDraft({ ...draft, name: asset.name, description: asset.description, tags: asset.tags, actor: input.actor });
    const savedAsset = this.store.getAsset(asset.id);
    this.emitEntity("chain.asset.updated", "asset", savedAsset);
    this.emitEntity("chain.draft.updated", "draft", savedDraft);
    this.emitStoredAudit(asset.id, "asset.created");

    let source;
    try {
      source = await this.loadSource(input.source, asset.projectId);
    } catch (error) {
      this.writeAudit({ action: "chain.source_failed", chainId: asset.id, actor: input.actor, metadata: { draftId: savedDraft.id, source: input.source, error: errorRecord(error) } });
      throw serviceError("CHAIN_SOURCE_LOAD_FAILED", `链路来源读取失败: ${error.message}`, error?.status ?? 400, {
        chainId: asset.id,
        draftId: savedDraft.id,
        stage: "source",
        source: input.source,
        cause: errorRecord(error),
      });
    }

    try {
      this.architect.resetRepairBudget?.();
      const generated = await this.architect.generate({
        requirement,
        currentDefinition: savedDraft.definition,
        source,
        experts: this.expertCatalog(),
        projectId: asset.projectId,
        model: input.model ?? await this.ensureDefaultModel(),
        signal: input.signal,
        timeoutMs: input.timeoutMs,
      });
      const definition = this.prepareDefinition(generated?.definition ?? generated);
      const report = this.validationReport(definition);
      report.warnings = [...(report.warnings ?? []), ...(generated?.warnings ?? [])];
      if (!report.valid) {
        this.store.updateDraft(savedDraft.id, { validationReport: report });
        throw serviceError("CHAIN_DEFINITION_INVALID", `架构师生成的链路未通过校验：${report.errors.slice(0, 3).map((item) => item.message).join("；")}`, 400, { errors: report.errors, warnings: report.warnings });
      }
      const changedNodeIds = generated?.changedNodeIds ?? definition.changedNodeIds ?? [];
      const changeSummary = `${generated?.summary ?? generated?.changeSummary ?? "架构师已生成链路"}${repairNote(generated?.warnings)}`;
      const architectMessage = {
        id: randomUUID(),
        role: "architect",
        content: changeSummary,
        createdAt: iso(),
        changedNodeIds: clone(changedNodeIds),
        changeSummary,
      };
      const updated = this.saveDraft(savedDraft.id, {
        definition,
        messages: [...(savedDraft.messages ?? []), architectMessage],
        validationReport: report,
        conversationId: generated?.sessionId ?? savedDraft.conversationId,
        source,
        changedNodeIds: clone(changedNodeIds),
        changeSummary,
      });
      const namedAsset = this.patchAsset(asset.id, {
        name: input.name?.trim() || definition.name,
        description: definition.description,
        tags: definition.tags ?? asset.tags,
      });
      this.emitEntity("chain.asset.updated", "asset", namedAsset);
      this.emitEntity("chain.draft.updated", "draft", updated);
      this.emitStoredAudit(asset.id, "draft.updated");
      return clone(updated);
    } catch (error) {
      // 草稿已经持久化：把失败阶段写回对话，用户可以从库里继续设计或重试，而不是被迫重建资产。
      const failureMessage = {
        id: randomUUID(),
        role: "system",
        content: `架构师生成失败（${error?.code ?? "CHAIN_GENERATION_FAILED"}）：${error?.message ?? String(error)}。草稿已保留，可直接继续描述需求或重试。`,
        createdAt: iso(),
      };
      this.store.updateDraft(savedDraft.id, {
        messages: [...(savedDraft.messages ?? []), failureMessage],
        changeSummary: failureMessage.content,
      });
      const failedDraft = this.store.getDraft(savedDraft.id);
      if (failedDraft) this.emitEntity("chain.draft.updated", "draft", failedDraft);
      this.writeAudit({ action: "chain.generation_failed", chainId: asset.id, actor: input.actor, metadata: { draftId: savedDraft.id, error: errorRecord(error) } });
      throw serviceError("CHAIN_GENERATION_FAILED", `链路生成失败: ${error.message}`, error?.status ?? 502, {
        chainId: asset.id,
        draftId: savedDraft.id,
        stage: "generate",
        cause: errorRecord(error),
      });
    }
  }

  async loadSource(source, projectId) {
    if (!source) return null;
    if (!isRecord(source) || !["session", "skill"].includes(source.type) || typeof source.id !== "string" || !source.id) {
      throw serviceError("CHAIN_SOURCE_INVALID", "来源必须是带 id 的 session 或 skill");
    }
    if (source.type === "session") {
      const messages = await this.loadSession(source.id, { projectId });
      return { type: "session", id: source.id, messages };
    }
    const skill = await this.skills.get(source.id, { includeContent: true });
    if (!skill || typeof skill.content !== "string") throw serviceError("CHAIN_SKILL_CONTENT_REQUIRED", `Skill 缺少内容: ${source.id}`, 404);
    return { type: "skill", id: source.id, content: skill.content, name: skill.name, version: skill.currentVersion };
  }

  updateDraft(draftId, patch = {}) {
    const current = this.requireDraft(draftId);
    if (!isRecord(patch)) throw serviceError("INVALID_DRAFT_UPDATE", "草稿更新必须是对象");
    const allowed = new Set(["definition", "messages", "architect", "validationReport", "testReports", "conversationId", "changedNodeIds", "changeSummary", "humanReview", "humanReviews", "humanReviewApprovals", "requirement", "source", "projectId"]);
    const next = Object.fromEntries(Object.entries(patch).filter(([key]) => allowed.has(key)));
    if (next.definition !== undefined) {
      next.definition = this.prepareDefinition(next.definition);
      const report = this.validationReport(next.definition);
      if (!report.valid) {
        throw serviceError(
          "CHAIN_DEFINITION_INVALID",
          `草稿定义未通过校验：${report.errors.slice(0, 3).map((item) => item.message).join("；")}`,
          400,
          { errors: report.errors, warnings: report.warnings },
        );
      }
    }
    if (next.messages !== undefined && !Array.isArray(next.messages)) throw serviceError("INVALID_DRAFT_UPDATE", "messages 必须是数组");
    if (next.testReports !== undefined && !Array.isArray(next.testReports)) throw serviceError("INVALID_DRAFT_UPDATE", "testReports 必须是数组");
    const updated = this.saveDraft(draftId, { ...next, actor: patch.actor });
    this.emitEntity("chain.draft.updated", "draft", updated);
    this.emitStoredAudit(current.chainId, "draft.updated");
    return clone(updated);
  }

  validateDraft(draftId) {
    const draft = this.requireDraft(draftId);
    const report = this.validationReport(draft.definition);
    const updated = this.store.updateDraft(draftId, { validationReport: report });
    this.emitEntity("chain.draft.updated", "draft", updated);
    return clone(report);
  }

  async sendArchitectMessage(draftId, message, options = {}) {
    if (typeof message !== "string" || !message.trim()) throw serviceError("CHAIN_MESSAGE_REQUIRED", "架构师消息不能为空");
    const current = this.requireDraft(draftId);
    const userMessage = { id: randomUUID(), role: "user", content: message.trim(), createdAt: iso() };
    let draft = this.store.updateDraft(draftId, { messages: [...(current.messages ?? []), userMessage], actor: options.actor });
    this.emitEntity("chain.draft.updated", "draft", draft);
    let generated;
    try {
      this.architect.resetRepairBudget?.();
      generated = await this.architect.generate({
        requirement: message.trim(),
        currentDefinition: draft.definition,
        source: draft.source,
        experts: this.expertCatalog(),
        sessionId: draft.conversationId ?? undefined,
        history: (draft.messages ?? []).slice(0, -1),
        projectId: options.projectId ?? draft.projectId ?? this.currentProjectId,
        model: options.model ?? await this.ensureDefaultModel(),
        signal: options.signal,
        timeoutMs: options.timeoutMs,
      });
    } catch (error) {
      this.writeAudit({ action: "chain.architect_failed", chainId: draft.chainId, actor: options.actor, metadata: { draftId, error: errorRecord(error) } });
      throw serviceError("CHAIN_ARCHITECT_FAILED", `架构师处理失败: ${error.message}`, error?.status ?? 502, { draftId, stage: "architect", cause: errorRecord(error) });
    }
    const definition = this.prepareDefinition(generated?.definition ?? generated);
    const report = this.validationReport(definition);
    report.warnings = [...(report.warnings ?? []), ...(generated?.warnings ?? [])];
    if (!report.valid) {
      draft = this.store.updateDraft(draftId, { validationReport: report });
      this.emitEntity("chain.draft.updated", "draft", draft);
      throw serviceError("CHAIN_DEFINITION_INVALID", `架构师修改未通过校验：${report.errors.slice(0, 3).map((item) => item.message).join("；")}`, 400, { draftId, errors: report.errors, warnings: report.warnings });
    }
    const changedNodeIds = generated?.changedNodeIds ?? definition.changedNodeIds ?? [];
    const changeSummary = `${generated?.summary ?? generated?.changeSummary ?? "架构师已更新链路"}${repairNote(generated?.warnings)}`;
    const sensitiveChanges = diffSensitiveChanges(draft.definition, definition);
    if (sensitiveChanges.length && options.confirmed !== true) {
      const pendingMessage = {
        id: randomUUID(),
        role: "architect",
        content: `${changeSummary}\n\n需要你确认的敏感变更：${sensitiveChanges.join("；")}`,
        createdAt: iso(),
        changedNodeIds: clone(changedNodeIds),
        changeSummary,
        pendingConfirmation: true,
      };
      draft = this.store.updateDraft(draftId, {
        messages: [...(draft.messages ?? []), pendingMessage],
        validationReport: report,
        pendingChange: {
          definition,
          changeSummary,
          changedNodeIds: clone(changedNodeIds),
          sensitiveChanges,
          createdAt: iso(),
        },
        changeSummary,
      });
      this.emitEntity("chain.draft.updated", "draft", draft);
      this.writeAudit({ action: "chain.change.pending", chainId: draft.chainId, actor: options.actor, metadata: { draftId, sensitiveChanges } });
      return { draft: clone(draft), changeSummary, pendingConfirmation: true, sensitiveChanges };
    }
    const architectMessage = {
      id: randomUUID(),
      role: "architect",
      content: changeSummary,
      createdAt: iso(),
      changedNodeIds: clone(changedNodeIds),
      changeSummary,
    };
    draft = this.saveDraft(draftId, {
      definition,
      messages: [...(draft.messages ?? []), architectMessage],
      validationReport: report,
      conversationId: generated?.sessionId ?? draft.conversationId,
      changedNodeIds: clone(changedNodeIds),
      changeSummary,
      pendingChange: null,
    });
    const asset = this.store.getAsset(draft.chainId);
    if (asset && asset.description !== definition.description) {
      const namedAsset = this.patchAsset(draft.chainId, { description: definition.description });
      this.emitEntity("chain.asset.updated", "asset", namedAsset);
    }
    this.emitEntity("chain.draft.updated", "draft", draft);
    this.emitStoredAudit(draft.chainId, "draft.updated");
    return { draft: clone(draft), changeSummary };
  }

  confirmChange(draftId, approved) {
    const draft = this.requireDraft(draftId);
    const pending = draft.pendingChange;
    if (!pending?.definition) throw serviceError("CHAIN_NO_PENDING_CHANGE", "没有等待确认的架构师变更", 409);
    if (approved !== true) {
      const updated = this.store.updateDraft(draftId, {
        pendingChange: null,
        messages: [...(draft.messages ?? []), {
          id: randomUUID(),
          role: "system",
          content: "已取消本次敏感变更。",
          createdAt: iso(),
        }],
      });
      this.emitEntity("chain.draft.updated", "draft", updated);
      this.writeAudit({ action: "chain.change.rejected", chainId: draft.chainId, actor: "local-user", metadata: { draftId } });
      return clone(updated);
    }
    const definition = this.prepareDefinition(pending.definition);
    const report = this.validationReport(definition);
    if (!report.valid) throw serviceError("CHAIN_DEFINITION_INVALID", "待确认变更未通过校验", 400, { errors: report.errors });
    const updated = this.saveDraft(draftId, {
      definition,
      validationReport: report,
      changedNodeIds: pending.changedNodeIds,
      changeSummary: pending.changeSummary,
      pendingChange: null,
    });
    this.emitEntity("chain.draft.updated", "draft", updated);
    this.writeAudit({ action: "chain.change.confirmed", chainId: draft.chainId, actor: "local-user", metadata: { draftId, sensitiveChanges: pending.sensitiveChanges } });
    return clone(updated);
  }

  async runTests(draftId, input = {}) {
    const draft = this.requireDraft(draftId);
    const report = await this.testService.runTests(draftId, input);
    let current = this.requireDraft(draftId);
    if (!(current.testReports ?? []).some((item) => item.id === report.id)) {
      current = this.store.updateDraft(draftId, { testReports: [report, ...(current.testReports ?? [])] });
    }
    this.writeAudit({ action: "chain.tests_completed", chainId: draft.chainId, targetType: "draft", targetId: draftId, metadata: { reportId: report.id, eligibleToFix: report.eligibleToFix } });
    this.emitEntity("chain.draft.updated", "draft", current);
    return clone(report);
  }

  submitRunFeedback(runId, feedback) {
    const run = this.getRun(runId);
    if (!feedback || typeof feedback !== "object" || Array.isArray(feedback)) {
      throw serviceError("CHAIN_FEEDBACK_INVALID", "反馈必须是对象");
    }
    const entry = {
      id: randomUUID(),
      category: typeof feedback.category === "string" ? feedback.category.slice(0, 100) : "其他问题",
      comment: typeof feedback.comment === "string" ? feedback.comment.trim().slice(0, 4000) : "",
      createdAt: iso(),
    };
    if (!entry.comment) throw serviceError("CHAIN_FEEDBACK_REQUIRED", "反馈内容不能为空");
    const updated = this.store.updateRun(runId, (current) => {
      current.feedback = [...(current.feedback ?? []), entry];
      current.updatedAt = iso();
      return current;
    });
    this.emitEntity("chain.run.updated", "run", updated);
    this.writeAudit({ action: "chain.run.feedback", chainId: run.chainId, targetType: "run", targetId: runId, actor: "local-user", metadata: { feedbackId: entry.id, category: entry.category } });
    return clone(entry);
  }

  async reviewTest(draftId, testCaseId, approved) {
    const draft = this.requireDraft(draftId);
    if (typeof testCaseId !== "string" || !testCaseId) throw serviceError("CHAIN_TEST_CASE_REQUIRED", "必须指定测试用例");
    if (typeof approved !== "boolean") throw serviceError("CHAIN_REVIEW_DECISION_REQUIRED", "人工抽检必须明确批准或拒绝");
    const testCase = (draft.definition.tests ?? []).find((item) => item.id === testCaseId);
    if (!testCase) throw serviceError("TEST_CASE_NOT_FOUND", `测试用例不存在: ${testCaseId}`, 404);
    if (testCase.requiresHumanReview !== true) throw serviceError("CHAIN_REVIEW_NOT_REQUIRED", "该用例不需要人工抽检", 409);
    const updated = this.store.updateDraft(draftId, {
      humanReviewApprovals: {
        ...(draft.humanReviewApprovals ?? {}),
        [testCaseId]: {
          approved,
          confirmedBy: "local-user",
          confirmedAt: iso(),
        },
      },
    });
    this.emitEntity("chain.draft.updated", "draft", updated);
    this.writeAudit({
      action: "chain.test.human_review",
      chainId: draft.chainId,
      targetType: "draft",
      targetId: draftId,
      actor: "local-user",
      metadata: { testCaseId, approved },
    });
    return this.runTests(draftId, { fullRegression: true });
  }

  async fixDraft(draftId, input = {}) {
    const draft = this.requireDraft(draftId);
    const result = await this.testService.fixDraft(draftId, input);
    let current = this.requireDraft(draftId);
    if (result?.report && !(current.testReports ?? []).some((item) => item.id === result.report.id)) {
      current = this.store.updateDraft(draftId, { testReports: [result.report, ...(current.testReports ?? [])] });
    }
    this.writeAudit({ action: "chain.repaired", chainId: draft.chainId, targetType: "draft", targetId: draftId, metadata: { reportId: result?.report?.id, changedNodeIds: result?.repair?.changedNodeIds ?? [] } });
    this.emitEntity("chain.draft.updated", "draft", current);
    return { ...result, draft: clone(current) };
  }

  async confirmFix(draftId, confirmation) {
    const confirmedBy = typeof confirmation === "string" ? confirmation : confirmation?.confirmedBy;
    if (typeof confirmedBy !== "string" || !confirmedBy.trim()) throw serviceError("CHAIN_CONFIRMATION_REQUIRED", "固定链路需要明确 confirmedBy");
    const draft = this.requireDraft(draftId);
    const result = await this.testService.confirmFix(draftId, { confirmedBy: confirmedBy.trim() });
    const version = result?.version ?? result;
    const asset = this.store.getAsset(draft.chainId);
    this.emitEntity("chain.asset.updated", "asset", asset, { version });
    this.emitStoredAudit(draft.chainId, "chain.confirm_fix");
    return clone(version);
  }

  startRun(versionId, input = {}, options = {}) {
    return this.startFixedRun(versionId, input, options);
  }

  startFixedRun(versionId, input, options = {}) {
    const version = this.requireVersion(versionId);
    const asset = this.store.getAsset(version.chainId);
    if (asset?.status === "archived") throw serviceError("CHAIN_ARCHIVED", "已归档链路不能启动新运行", 409);
    const parentRunId = options.parentRunId ?? null;
    const parentRun = parentRunId ? this.store.getRun(parentRunId) : null;
    const projectId = options.projectId ?? parentRun?.projectId ?? this.currentProjectId;
    const run = this.runner.start({
      versionId: version.id,
      chainId: version.chainId,
      input: input ?? {},
      mode: "use",
      projectId,
      parentRunId,
      depth: options.depth ?? 0,
      actor: options.actor,
    });
    if (asset) {
      const updatedAsset = this.patchAsset(version.chainId, { reuseCount: (asset.reuseCount ?? 0) + 1, lastRunAt: iso(), lastRunStatus: run.status });
      this.emitEntity("chain.asset.updated", "asset", updatedAsset);
    }
    this.emitEntity("chain.run.updated", "run", run);
    this.emitStoredAudit(version.chainId, "run.created");
    return clone(run);
  }

  getRun(runId) {
    const run = this.store.getRun(runId);
    if (!run) throw serviceError("RUN_NOT_FOUND", `运行不存在: ${runId}`, 404);
    return clone(this.assertProject(run, "运行"));
  }

  findRunBySession(sessionId) {
    if (!sessionId) return null;
    const indexed = this.sessionIndex?.get(sessionId);
    if (indexed) {
      const run = this.store.getRun(indexed.runId);
      if (run && Object.values(run.nodeRuns).some((nodeRun) => nodeRun.sessionId === sessionId)) return run;
      this.sessionIndex.delete(sessionId);
    }
    return this.store.listRuns({ statuses: ["running", "waiting_permission", "waiting_input"] })
      .find((run) => Object.values(run.nodeRuns).some((nodeRun) => nodeRun.sessionId === sessionId)) ?? null;
  }

  handleEngineEvent(event) {
    try {
      const properties = event?.properties ?? event ?? {};
      if ((event?.type ?? properties.type) !== "permission.asked") return;
      const sessionId = properties.sessionID ?? properties.sessionId ?? properties.info?.sessionID;
      const permissionId = properties.id ?? properties.permissionID ?? properties.permissionId;
      if (!sessionId || !permissionId) return;
      const run = this.findRunBySession(sessionId);
      if (!run) return;
      const nodeRun = Object.values(run.nodeRuns).find((item) => item.sessionId === sessionId && ["running", "waiting_permission"].includes(item.status));
      if (!nodeRun) return;
      const updated = this.store.updateRun(run.id, (current) => {
        const target = current.nodeRuns[nodeRun.nodeId];
        if (!target || !["running", "waiting_permission"].includes(target.status)) return current;
        target.status = "waiting_permission";
        target.waiting = {
          kind: "permission",
          title: "等待权限确认",
          description: properties.permission ?? properties.title ?? "Agent 请求额外权限",
          config: {
            permission: properties.permission ?? properties.type,
            permissionId,
            sessionId,
            patterns: clone(properties.patterns ?? []),
            always: clone(properties.always ?? []),
          },
        };
        target.updatedAt = iso();
        current.status = "waiting_permission";
        current.waitingNodeId = target.nodeId;
        current.updatedAt = target.updatedAt;
        return current;
      });
      this.emitEntity("chain.run.updated", "run", updated);
      this.runEvents.emit(run.id, updated);
    } catch (error) {
      this.logger.warn("chain permission event failed", { error: error.message });
    }
  }

  handleRunnerEvent(event) {
    const run = event?.run ?? (event?.runId ? this.store.getRun(event.runId) : null);
    if (!run) return;
    for (const nodeRun of Object.values(run.nodeRuns)) {
      if (nodeRun.sessionId) this.sessionIndex?.set(nodeRun.sessionId, { runId: run.id, nodeId: nodeRun.nodeId });
    }
    this.emitEntity("chain.run.updated", "run", run);
    this.runEvents.emit(run.id, run);
    if (!TERMINAL_RUN_STATUSES.has(run.status) || this.auditedTerminalRuns.has(run.id)) return;
    this.auditedTerminalRuns.add(run.id);
    this.writeAudit({ action: `chain.run.${run.status}`, chainId: run.chainId, targetType: "run", targetId: run.id, metadata: { mode: run.mode, versionId: run.chainVersionId } });
    const asset = this.store.getAsset(run.chainId);
    if (asset) {
      const updatedAsset = this.patchAsset(run.chainId, { lastRunAt: run.finishedAt ?? run.updatedAt, lastRunStatus: run.status });
      this.emitEntity("chain.asset.updated", "asset", updatedAsset);
    }
  }

  /**
   * @param {string} runId
   * @param {{ timeoutMs?: number, signal?: AbortSignal, includeWaiting?: boolean }} [options]
   */
  waitForRun(runId, { timeoutMs = DEFAULT_RUN_TIMEOUT_MS, signal, includeWaiting = false } = {}) {
    const current = this.store.getRun(runId);
    if (!current) return Promise.reject(serviceError("RUN_NOT_FOUND", `运行不存在: ${runId}`, 404));
    const settled = (run) => TERMINAL_RUN_STATUSES.has(run.status)
      || (includeWaiting && ["waiting_input", "waiting_permission"].includes(run.status));
    if (settled(current)) return Promise.resolve(clone(current));
    if (!Number.isFinite(timeoutMs) || timeoutMs < 1) return Promise.reject(serviceError("CHAIN_WAIT_TIMEOUT_INVALID", "等待超时必须为正有限毫秒数"));
    if (signal?.aborted) return Promise.reject(signal.reason ?? serviceError("CHAIN_WAIT_ABORTED", "等待运行已取消", 499));
    return new Promise((resolve, reject) => {
      let timer;
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        this.runEvents.removeListener(runId, onUpdate);
        signal?.removeEventListener("abort", onAbort);
      };
      const finish = (run, error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve(clone(run));
      };
      const onUpdate = (run) => {
        if (TERMINAL_RUN_STATUSES.has(run.status)
          || (includeWaiting && ["waiting_input", "waiting_permission"].includes(run.status))) finish(run);
      };
      const onAbort = () => finish(null, signal.reason ?? serviceError("CHAIN_WAIT_ABORTED", "等待运行已取消", 499));
      this.runEvents.on(runId, onUpdate);
      signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => finish(null, serviceError("CHAIN_RUN_WAIT_TIMEOUT", `等待运行 ${runId} 超时`, 408, { runId, timeoutMs })), timeoutMs);
      const latest = this.store.getRun(runId);
      if (latest && (TERMINAL_RUN_STATUSES.has(latest.status)
        || (includeWaiting && ["waiting_input", "waiting_permission"].includes(latest.status)))) finish(latest);
    });
  }

  async controlRun(runId, action, options = {}) {
    const current = this.store.getRun(runId);
    if (!current) throw serviceError("RUN_NOT_FOUND", `运行不存在: ${runId}`, 404);
    let run;
    if (action === "pause") run = this.runner.pause(runId);
    else if (action === "resume") {
      const interruptedByRestart = current.status === "blocked"
        && ["APP_RESTART", "RUN_INTERRUPTED"].includes(current.blockedReason?.code);
      if (interruptedByRestart && (typeof options.confirmedBy !== "string" || !options.confirmedBy.trim())) {
        throw serviceError("CHAIN_RECOVERY_CONFIRMATION_REQUIRED", "恢复重启前运行需要明确确认");
      }
      if (current.status === "blocked") {
        this.store.updateRun(runId, (latest) => {
          for (const nodeRun of Object.values(latest.nodeRuns)) {
            const interrupted = nodeRun.status === "blocked"
              || (nodeRun.status === "pending" && ["APP_RESTART", "RUN_INTERRUPTED"].includes(nodeRun.error?.code));
            if (!interrupted) continue;
            nodeRun.status = "pending";
            nodeRun.error = null;
            nodeRun.startedAt = null;
            nodeRun.finishedAt = null;
            nodeRun.waiting = null;
          }
          return latest;
        });
      }
      run = this.runner.resume(runId);
    } else if (action === "cancel") run = this.runner.cancel(runId);
    else if (action === "retry") run = this.runner.retry(runId, options.nodeId);
    else throw serviceError("CHAIN_CONTROL_INVALID", `不支持运行操作: ${action}`);
    this.writeAudit({ action: `chain.run.${action}`, chainId: run.chainId, targetType: "run", targetId: runId, actor: options.confirmedBy ?? options.actor, metadata: { nodeId: options.nodeId } });
    this.emitEntity("chain.run.updated", "run", run);
    return clone(run);
  }

  async respondRun(runId, nodeId, response, options = {}) {
    const current = this.store.getRun(runId);
    if (!current) throw serviceError("RUN_NOT_FOUND", `运行不存在: ${runId}`, 404);
    const waiting = current.nodeRuns[nodeId]?.waiting;
    let run;
    if (waiting?.kind === "permission" && waiting.config?.approvalType === "tool") {
      if (response === false || response === "reject" || response?.approved === false) {
        run = this.runner.rejectWaitingNode(runId, nodeId, "用户拒绝了工具调用");
      } else {
        run = this.runner.approveNode(runId, nodeId);
      }
    } else if (waiting?.kind === "permission") {
      const sessionId = waiting.config?.sessionId ?? current.nodeRuns[nodeId]?.sessionId;
      const permissionId = waiting.config?.permissionId;
      if (!sessionId || !permissionId) throw serviceError("CHAIN_PERMISSION_STALE", "权限请求信息不完整，请重试节点", 409);
      if (!this.engine || typeof this.engine.replyPermission !== "function") throw serviceError("CHAIN_ENGINE_UNAVAILABLE", "权限回复需要可用引擎", 503);
      const engineResponse = typeof response === "string"
        ? response
        : response?.approved === false || response?.decision === "rejected" ? "reject" : "once";
      await this.engine.replyPermission(sessionId, permissionId, engineResponse, { projectId: current.projectId });
      run = this.runner.resumeWaiting(runId, nodeId);
    } else {
      run = this.runner.respond(runId, nodeId, response);
    }
    this.writeAudit({ action: "chain.run.responded", chainId: run.chainId, targetType: "run", targetId: runId, actor: options.actor, metadata: { nodeId } });
    this.emitEntity("chain.run.updated", "run", run);
    return clone(run);
  }

  createDraftFromVersion(versionId) {
    const version = this.requireVersion(versionId);
    const draft = this.store.createDraft({
      chainId: version.chainId,
      parentVersionId: version.id,
      definition: clone(version.definition),
      projectId: this.currentProjectId,
      messages: [{ id: randomUUID(), role: "system", content: `从版本 v${version.versionNo} 创建修改草稿`, createdAt: iso() }],
    });
    this.emitEntity("chain.draft.updated", "draft", draft);
    this.emitStoredAudit(version.chainId, "draft.created");
    return clone(draft);
  }

  setDefaultVersion(chainId, versionId) {
    const asset = this.store.setDefaultVersion(chainId, versionId);
    this.emitEntity("chain.asset.updated", "asset", asset);
    this.emitStoredAudit(chainId, "version.default_changed");
    return clone(asset);
  }

  archive(chainId) {
    const asset = this.store.archiveAsset(chainId);
    this.emitEntity("chain.asset.updated", "asset", asset);
    this.emitStoredAudit(chainId, "asset.archived");
    return clone(asset);
  }

  async delete(chainId) {
    const removed = this.store.deleteAsset(chainId);
    this.emit("chain.asset.updated", { asset: null, deletedAssetId: chainId, projectId: this.currentProjectId });
    this.emitStoredAudit(chainId, "asset.deleted");
    return { ok: removed };
  }

  validateBundle(bundle) {
    if (!isRecord(bundle) || bundle.format !== "lian.chain" || bundle.schemaVersion !== 1) {
      throw serviceError("INVALID_CHAIN_IMPORT", "链路导出格式或 schemaVersion 无效");
    }
    if (!isRecord(bundle.asset) || typeof bundle.asset.id !== "string" || !bundle.asset.id
      || typeof bundle.asset.name !== "string" || !bundle.asset.name
      || !["active", "archived"].includes(bundle.asset.status)
      || !Array.isArray(bundle.drafts) || !Array.isArray(bundle.versions)) {
      throw serviceError("INVALID_CHAIN_IMPORT", "链路导出内容缺少有效资产、草稿或版本");
    }
    const drafts = bundle.drafts.map((draft) => {
      if (!isRecord(draft) || typeof draft.id !== "string" || draft.chainId !== bundle.asset.id) {
        throw serviceError("INVALID_CHAIN_IMPORT", "导入草稿不属于导出链路");
      }
      const definition = this.prepareDefinition(draft.definition);
      if (!Array.isArray(definition?.nodes) || !Array.isArray(definition?.edges)) throw serviceError("INVALID_CHAIN_IMPORT", "草稿定义缺少 nodes 或 edges");
      if (definition.nodes.length) {
        const report = this.validationReport(definition);
        if (!report.valid) throw serviceError("INVALID_CHAIN_IMPORT", "导入草稿未通过结构校验", 400, { draftId: draft.id, errors: report.errors });
      }
      return { ...draft, definition };
    });
    const versions = bundle.versions.map((version) => {
      if (!isRecord(version) || typeof version.id !== "string" || version.chainId !== bundle.asset.id) {
        throw serviceError("INVALID_CHAIN_IMPORT", "导入版本不属于导出链路");
      }
      const definition = this.prepareDefinition(version.definition);
      const report = this.validationReport(definition);
      if (!report.valid) throw serviceError("INVALID_CHAIN_IMPORT", "导入版本未通过结构校验", 400, { versionId: version.id, errors: report.errors });
      return { ...version, definition, validationReport: report };
    });
    return { ...bundle, asset: createAsset(bundle.asset), drafts, versions };
  }

  async importChain(payload) {
    let bundle = payload;
    if (typeof payload === "string") {
      try { bundle = JSON.parse(payload); }
      catch (error) { throw serviceError("INVALID_CHAIN_IMPORT", `导入内容不是有效 JSON: ${error.message}`); }
    }
    const validated = this.validateBundle(bundle);
    const asset = this.store.importChain(validated);
    this.emitEntity("chain.asset.updated", "asset", asset);
    this.emitStoredAudit(asset.id, "asset.imported");
    return clone(asset);
  }

  exportChain(chainId) {
    const bundle = this.validateBundle(this.store.exportChain(chainId));
    return JSON.stringify(bundle, null, 2);
  }

  recover() {
    const recovered = [];
    for (const run of this.store.listRuns({ statuses: [...INTERRUPTED_RUN_STATUSES, "blocked"] })) {
      if (run.status === "blocked" && !["APP_RESTART", "RUN_INTERRUPTED"].includes(run.blockedReason?.code)) continue;
      const updated = this.store.updateRun(run.id, (current) => {
        current.resumeStatus = current.status;
        current.status = "blocked";
        current.blockedReason = { code: "APP_RESTART", message: RECOVERY_MESSAGE };
        current.error = { code: "APP_RESTART", message: RECOVERY_MESSAGE };
        current.updatedAt = iso();
        for (const nodeRun of Object.values(current.nodeRuns)) {
          const interrupted = ["running", "paused", "waiting_input", "waiting_permission", "blocked"].includes(nodeRun.status)
            || (nodeRun.status === "pending" && ["APP_RESTART", "RUN_INTERRUPTED"].includes(nodeRun.error?.code));
          if (!interrupted) continue;
          nodeRun.status = "blocked";
          nodeRun.error = { code: "APP_RESTART", message: RECOVERY_MESSAGE };
          nodeRun.finishedAt = null;
          nodeRun.updatedAt = current.updatedAt;
        }
        return current;
      });
      recovered.push(updated);
      this.writeAudit({ action: "chain.run.recovered", chainId: run.chainId, targetType: "run", targetId: run.id, metadata: { previousStatus: run.status, message: RECOVERY_MESSAGE } });
      this.emitEntity("chain.run.updated", "run", updated);
    }
    return { recovered: recovered.length, runs: clone(recovered) };
  }

  async executeNode(node, input, executionContext = {}, signal) {
    const context = { ...this.context, ...executionContext, defaultModel: this.defaultModel, services: this.services };
    return this.nodeExecution.run({ node, context }, () => this.executorRegistry.execute(node, input, context, signal));
  }

  /** @param {string} name @param {any} [args] @param {any} [options] */
  async invokeTool(name, args = {}, options = {}) {
    if (typeof name !== "string" || !name) throw serviceError("CHAIN_TOOL_NAME_REQUIRED", "工具名称不能为空");
    const execution = this.nodeExecution.getStore();
    const node = options.node ?? execution?.node ?? null;
    const config = isRecord(node?.config) ? node.config : {};
    const permissions = normalizedPermissions(options.permissions ?? node?.permissions ?? config.permissions ?? execution?.context?.permissions);
    if (Array.isArray(config.tools) && config.tools.length && !config.tools.includes(name)) {
      throw serviceError("CHAIN_TOOL_NOT_ALLOWED", `节点未声明工具: ${name}`, 403);
    }
    const definition = typeof this.toolRegistry?.get === "function" ? this.toolRegistry.get(name) : null;
    const required = Array.isArray(definition?.permissions) ? definition.permissions : [];
    const missing = required.filter((permission) => !permissions.includes(permission));
    if (missing.length) throw serviceError("CHAIN_TOOL_PERMISSION_DENIED", "节点权限不足，无法调用工具", 403, { tool: name, missing });
    const requireApproval = options.requireApproval ?? config.requireApproval ?? node?.requireApproval ?? false;
    const highRisk = ["high", "critical"].includes(definition?.risk);
    let approved = options.approved === true
      || (options.approvals instanceof Set && options.approvals.has(name))
      || (Array.isArray(options.approvals) && options.approvals.includes(name));
    if (!approved && typeof options.approve === "function") {
      approved = await options.approve({ tool: name, args, risk: definition?.risk, permissions, nodeId: node?.id }) === true;
    }
    if ((requireApproval || highRisk) && !approved) {
      throw serviceError("CHAIN_APPROVAL_REQUIRED", highRisk ? "高风险工具需要明确审批" : "工具需要明确审批", 403, { tool: name });
    }
    const mcpServerId = options.mcpServerId ?? config.mcpServerId ?? (String(name).startsWith("mcp:") ? String(name).split(":")[1] : null);
    if (mcpServerId) {
      if (!permissions.includes("mcp.use")) throw serviceError("CHAIN_TOOL_PERMISSION_DENIED", "MCP 调用需要 mcp.use 权限", 403, { tool: name, permission: "mcp.use" });
      if (!this.mcpBroker) throw serviceError("CHAIN_MCP_UNAVAILABLE", "MCP 配置或连接器不可用", 503);
      const mcpTool = String(name).startsWith("mcp:") ? String(name).split(":").slice(2).join(":") : name;
      const result = await this.mcpBroker.call(mcpServerId, mcpTool, args, {
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? node?.timeout ?? 30_000,
        onprogress: options.onprogress,
      });
      return result?.structuredContent ?? result?.content ?? result;
    }
    if (!this.toolRegistry) throw serviceError("CHAIN_TOOL_UNAVAILABLE", "工具注册表不可用", 503);
    return this.toolRegistry.execute(name, args, {
      ...(execution?.context ?? {}),
      ...options,
      permissions,
      approved,
      projectId: options.projectId ?? execution?.context?.projectId ?? this.currentProjectId,
      runId: options.runId ?? execution?.context?.runId ?? null,
      nodeId: options.nodeId ?? node?.id ?? null,
    });
  }

  async searchMemory(options = {}, executionContext = {}) {
    if (typeof options.query !== "string" || !options.query.trim()) throw serviceError("CHAIN_MEMORY_QUERY_REQUIRED", "记忆检索需要查询文本");
    return this.memoryStore.search({
      query: options.query,
      topK: options.topK ?? options.limit ?? 5,
      scope: options.scope,
      projectId: options.projectId ?? executionContext.projectId ?? this.currentProjectId,
      agentId: options.agentId,
    }, LOCAL_ACTOR);
  }

  async loadSession(sessionId, options = {}) {
    if (typeof sessionId !== "string" || !sessionId) throw serviceError("CHAIN_SESSION_ID_REQUIRED", "会话 id 不能为空");
    const projectId = options.projectId ?? this.currentProjectId;
    const response = await this.manager.request("GET", `/session/${encodeURIComponent(sessionId)}/message`, undefined, {
      projectId,
      sessionId,
      runId: options.runId ?? null,
    });
    if (!response?.ok) {
      throw serviceError(response?.status === 404 ? "SESSION_NOT_FOUND" : "SESSION_LOOKUP_FAILED", response?.data ?? "会话读取失败", response?.status ?? 502, { sessionId, projectId });
    }
    const messages = Array.isArray(response.data) ? response.data : Array.isArray(response.data?.messages) ? response.data.messages : [response.data];
    const project = this.manager.activeProject;
    for (const item of messages) {
      if (!isRecord(item)) continue;
      if (item.sessionID && item.sessionID !== sessionId) throw serviceError("SESSION_PROJECT_MISMATCH", "会话消息归属不匹配", 403, { sessionId, projectId });
      if (projectId && item.projectID && item.projectID !== projectId) throw serviceError("SESSION_PROJECT_MISMATCH", "会话不属于当前项目", 403, { sessionId, projectId });
      if (projectId && project?.id === projectId && typeof item.directory === "string" && typeof project.path === "string") {
        const samePath = path.resolve(item.directory).toLowerCase() === path.resolve(project.path).toLowerCase();
        if (!samePath) throw serviceError("SESSION_PROJECT_MISMATCH", "会话目录不属于当前项目", 403, { sessionId, projectId });
      }
    }
    return clone(messages);
  }

  /** @param {any} [options] @param {any} [executionContext] */
  async startSubchain(options = {}, executionContext = {}) {
    if (!isRecord(options)) throw serviceError("CHAIN_SUBCHAIN_INVALID", "子链路参数必须是对象");
    const chainId = options.chainId;
    const depth = options.depth ?? executionContext.depth ?? executionContext.subchainDepth ?? 0;
    const maxDepth = options.maxDepth ?? executionContext.maxSubchainDepth ?? DEFAULT_SUBCHAIN_DEPTH;
    if (!Number.isSafeInteger(depth) || depth < 0 || !Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > 20) {
      throw serviceError("CHAIN_SUBCHAIN_DEPTH_INVALID", "子链路深度必须是有限非负整数，maxDepth 必须为 1–20");
    }
    if (depth > maxDepth) throw serviceError("CHAIN_SUBCHAIN_DEPTH_EXCEEDED", `子链路深度超过上限 ${maxDepth}`, 400, { depth, maxDepth });
    let versionId = options.versionId;
    if (!versionId && chainId) versionId = this.store.getAsset(chainId)?.defaultVersionId;
    const version = this.requireVersion(versionId);
    if (chainId && version.chainId !== chainId) throw serviceError("CHAIN_SUBCHAIN_VERSION_MISMATCH", "子链路版本不属于指定链路", 400);
    const run = this.startFixedRun(version.id, options.input ?? {}, {
      projectId: options.projectId ?? executionContext.projectId,
      parentRunId: options.parentRunId ?? executionContext.runId,
      depth,
      actor: options.actor,
    });
    try {
      return await this.waitForRun(run.id, { timeoutMs: options.timeoutMs ?? DEFAULT_RUN_TIMEOUT_MS, signal: options.signal ?? executionContext.signal });
    } catch (error) {
      if (options.signal?.aborted || executionContext.signal?.aborted || error?.code === "CHAIN_RUN_WAIT_TIMEOUT") {
        try { this.runner.cancel(run.id); } catch { /* Preserve the subchain wait error. */ }
      }
      throw error;
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.engine?.off?.("event", this.onEngineEvent);
    this.runEvents.removeAllListeners();
    this.nodeExecution.disable();
    for (const resource of [this.runner, this.testService, this.architect, this.executorRegistry, this.mcpBroker, this.store]) {
      if (typeof resource?.close === "function") resource.close();
    }
  }
}

module.exports = { ChainService, LOCAL_ACTOR, RECOVERY_MESSAGE, TERMINAL_RUN_STATUSES };
