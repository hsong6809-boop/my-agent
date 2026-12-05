import { afterEach, describe, expect, it, vi } from "vitest";
import { ChainService, LOCAL_ACTOR, RECOVERY_MESSAGE } from "../../src/main/chains/service";
import { createAsset, createAuditEntry, createDefinition, createDraft, createRun, createVersion, clone, iso, normalizeDefinition } from "../../src/main/chains/models";

const silentLogger = { child() { return this; }, info() {}, warn() {}, error() {}, debug() {} };

class FakeStore {
  constructor() {
    this.document = { schemaVersion: 2, assets: [], drafts: [], versions: [], runs: [], audit: [] };
    this.logger = silentLogger;
  }

  _load() {
    return this.document;
  }

  _commit(mutator) {
    const next = structuredClone(this.document);
    mutator(next);
    this.document = next;
    return next;
  }

  _appendAudit(document, action, options = {}) {
    document.audit.push(createAuditEntry({ ...options, action }));
  }

  listLibrary(filters = {}) {
    const options = typeof filters === "string" ? { status: filters } : filters;
    return this.document.assets
      .filter((asset) => (!options.status || asset.status === options.status) && (!options.chainId || asset.id === options.chainId))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map(clone);
  }

  getAsset(id) {
    return clone(this.document.assets.find((item) => item.id === id) ?? null);
  }

  getDraft(id) {
    return clone(this.document.drafts.find((item) => item.id === id) ?? null);
  }

  getVersion(id) {
    return clone(this.document.versions.find((item) => item.id === id) ?? null);
  }

  getRun(id) {
    return clone(this.document.runs.find((item) => item.id === id) ?? null);
  }

  createDraft(input = {}) {
    const draft = createDraft(input);
    this._commit((document) => {
      let asset = document.assets.find((item) => item.id === draft.chainId);
      if (!asset) {
        asset = createAsset({
          id: draft.chainId,
          name: input.name ?? draft.definition.name,
          description: input.description ?? draft.definition.description,
          tags: input.tags ?? [],
          currentDraftId: draft.id,
          projectId: draft.projectId,
        });
        document.assets.push(asset);
      } else {
        asset.currentDraftId = draft.id;
        asset.updatedAt = iso();
      }
      document.drafts.push(clone(draft));
      this._appendAudit(document, "draft.created", { chainId: draft.chainId, targetType: "draft", targetId: draft.id, actor: input.actor });
    });
    return clone(draft);
  }

  updateDraft(id, patch) {
    let updated;
    this._commit((document) => {
      const index = document.drafts.findIndex((item) => item.id === id);
      if (index < 0) throw Object.assign(new Error("草稿不存在"), { code: "DRAFT_NOT_FOUND" });
      const current = document.drafts[index];
      const definition = patch.definition === undefined ? current.definition : createDefinition(patch.definition);
      const definitionChanged = patch.definition !== undefined && JSON.stringify(definition) !== JSON.stringify(current.definition);
      updated = createDraft({
        ...current,
        ...patch,
        definition,
        updatedAt: iso(),
        ...(definitionChanged ? { validationReport: null, testReports: [] } : {}),
      });
      document.drafts[index] = updated;
      const asset = document.assets.find((item) => item.id === current.chainId);
      if (asset) {
        asset.currentDraftId = id;
        asset.updatedAt = updated.updatedAt;
      }
      this._appendAudit(document, "draft.updated", { chainId: current.chainId, targetType: "draft", targetId: id, actor: patch.actor });
    });
    return clone(updated);
  }

  createVersion(input = {}) {
    const draft = input.draft ?? this.getDraft(input.draftId ?? input.sourceDraftId);
    if (!draft) throw Object.assign(new Error("草稿不存在"), { code: "DRAFT_NOT_FOUND" });
    const version = createVersion({
      ...input,
      chainId: draft.chainId,
      draftId: draft.id,
      versionNo: input.versionNo ?? Math.max(0, ...this.document.versions.filter((item) => item.chainId === draft.chainId).map((item) => item.versionNo)) + 1,
      definition: input.definition ?? draft.definition,
      fixedBy: input.fixedBy ?? "tester",
    });
    this._commit((document) => {
      document.versions.push(clone(version));
      const asset = document.assets.find((item) => item.id === draft.chainId);
      if (asset) asset.defaultVersionId = version.id;
      this._appendAudit(document, "version.fixed", { chainId: draft.chainId, targetType: "version", targetId: version.id, actor: version.fixedBy });
    });
    return clone(version);
  }

  listVersions(chainId) {
    return this.document.versions.filter((item) => !chainId || item.chainId === chainId).map(clone);
  }

  createRun(input = {}) {
    const version = input.versionId ?? input.chainVersionId ? this.getVersion(input.versionId ?? input.chainVersionId) : null;
    const draft = !version ? this.getDraft(input.draftId) : null;
    if (!version && !draft) throw Object.assign(new Error("运行需要版本或草稿"), { code: "INVALID_RUN" });
    const run = createRun({
      ...input,
      chainId: version?.chainId ?? draft.chainId,
      chainVersionId: version?.id ?? null,
      draftId: version ? input.draftId ?? null : draft.id,
      definitionSnapshot: input.definitionSnapshot ?? version?.definition ?? draft.definition,
      mode: input.mode ?? (version ? "use" : "test"),
    });
    this._commit((document) => {
      document.runs.push(clone(run));
      this._appendAudit(document, "run.created", { chainId: run.chainId, targetType: "run", targetId: run.id });
    });
    return clone(run);
  }

  updateRun(id, patch) {
    let updated;
    this._commit((document) => {
      const index = document.runs.findIndex((item) => item.id === id);
      if (index < 0) throw Object.assign(new Error("运行不存在"), { code: "RUN_NOT_FOUND" });
      const current = document.runs[index];
      const value = typeof patch === "function" ? patch(clone(current)) : patch;
      updated = createRun({ ...current, ...value, updatedAt: iso() });
      document.runs[index] = updated;
    });
    return clone(updated);
  }

  listRuns(filters = {}) {
    const options = typeof filters === "string" ? { chainId: filters } : filters;
    return this.document.runs
      .filter((run) => (!options.chainId || run.chainId === options.chainId)
        && (!options.status || run.status === options.status)
        && (!options.statuses || options.statuses.includes(run.status))
        && (!options.mode || run.mode === options.mode)
        && (!options.projectId || run.projectId === options.projectId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(clone);
  }

  setDefaultVersion(chainId, versionId) {
    let asset;
    this._commit((document) => {
      asset = document.assets.find((item) => item.id === chainId);
      if (!asset) throw Object.assign(new Error("链路不存在"), { code: "CHAIN_NOT_FOUND" });
      const version = document.versions.find((item) => item.id === versionId && item.chainId === chainId);
      if (!version) throw Object.assign(new Error("版本不存在"), { code: "VERSION_NOT_FOUND" });
      asset.defaultVersionId = versionId;
      this._appendAudit(document, "version.default_changed", { chainId, targetType: "version", targetId: versionId });
    });
    return clone(asset);
  }

  archiveAsset(chainId) {
    let asset;
    this._commit((document) => {
      asset = document.assets.find((item) => item.id === chainId);
      if (!asset) throw Object.assign(new Error("链路不存在"), { code: "CHAIN_NOT_FOUND" });
      asset.status = "archived";
      asset.archivedAt = iso();
      this._appendAudit(document, "asset.archived", { chainId, targetType: "asset", targetId: chainId });
    });
    return clone(asset);
  }

  deleteAsset(chainId) {
    this._commit((document) => {
      const index = document.assets.findIndex((item) => item.id === chainId);
      if (index < 0) throw Object.assign(new Error("链路不存在"), { code: "CHAIN_NOT_FOUND" });
      document.assets.splice(index, 1);
      document.drafts = document.drafts.filter((item) => item.chainId !== chainId);
      document.versions = document.versions.filter((item) => item.chainId !== chainId);
      this._appendAudit(document, "asset.deleted", { chainId, targetType: "asset", targetId: chainId, metadata: { runsPreserved: document.runs.filter((run) => run.chainId === chainId).length } });
    });
    return true;
  }

  audit(filters = {}) {
    const options = typeof filters === "string" ? { chainId: filters } : filters;
    return this.document.audit.filter((entry) => (!options.chainId || entry.chainId === options.chainId)
      && (!options.action || entry.action === options.action)
      && (!options.targetId || entry.targetId === options.targetId)
      && (!options.actor || entry.actor === options.actor)).map(clone);
  }

  exportChain(chainId) {
    const asset = this.getAsset(chainId);
    if (!asset) throw Object.assign(new Error("链路不存在"), { code: "CHAIN_NOT_FOUND" });
    return clone({
      format: "lian.chain",
      schemaVersion: 1,
      exportedAt: iso(),
      asset,
      drafts: this.document.drafts.filter((item) => item.chainId === chainId),
      versions: this.document.versions.filter((item) => item.chainId === chainId),
    });
  }

  importChain(payload) {
    const asset = createAsset(payload.asset);
    this._commit((document) => {
      document.assets.push(clone(asset));
      document.drafts.push(...clone(payload.drafts));
      document.versions.push(...clone(payload.versions));
      this._appendAudit(document, "asset.imported", { chainId: asset.id, targetType: "asset", targetId: asset.id });
    });
    return clone(asset);
  }
}

function testDefinition() {
  return normalizeDefinition({
    name: "测试链路",
    description: "fake processor chain",
    inputSchema: { type: "object", required: ["items"], properties: { items: { type: "array", items: { type: "string" } } } },
    outputSchema: { type: "array", items: { type: "string" } },
    nodes: [{
      id: "work",
      name: "工作",
      type: "processor",
      config: { operation: "map", itemsFrom: "items", mapping: "{{item}}" },
      inputSchema: { type: "array", items: { type: "string" } },
      outputSchema: { type: "array", items: { type: "string" } },
      dependsOn: [],
      timeout: 1000,
      retries: 0,
      permissions: [],
    }],
    edges: [],
    tests: [{ id: "case-1", name: "基础用例", input: { items: ["a"] }, expected: ["a"], repeatRuns: 1, minPassRate: 1 }],
    acceptance: { minPassRate: 1, minQualityScore: 0 },
    permissions: [],
    maxParallel: 1,
  });
}

const openServices = [];

function fixture({ store = new FakeStore(), definition = testDefinition() } = {}) {
  const engine = {
    createSession: vi.fn(async () => ({ id: "architect-session" })),
    sendMessage: vi.fn(async () => ({ text: JSON.stringify(definition) })),
    abortSession: vi.fn(async () => {}),
  };
  const manager = {
    activeProject: { id: "project-1", path: process.cwd() },
    request: vi.fn(async (method, requestPath) => {
      if (method === "GET" && requestPath.endsWith("/message")) {
        return { ok: true, status: 200, data: [{ id: "message-1", sessionID: "session-1", role: "user", parts: [{ type: "text", text: "已完成的会话内容" }] }] };
      }
      return { ok: true, status: 200, data: {} };
    }),
  };
  const memoryStore = { search: vi.fn(async () => [{ memory: { id: "memory-1" }, score: 1 }]) };
  const skills = { get: vi.fn(async () => ({ id: "skill-1", name: "技能", currentVersion: "1.0.0", content: "技能内容" })) };
  const toolRegistry = { get: vi.fn(() => null), execute: vi.fn(async () => ({ ok: true })) };
  const emit = vi.fn();
  const service = new ChainService({
    userData: "C:\\fake-user-data",
    engine,
    manager,
    memoryStore,
    skills,
    toolRegistry,
    emit,
    logger: silentLogger,
    defaultModel: { providerID: "provider", modelID: "model" },
    store,
  });
  openServices.push(service);
  return { service, store, engine, manager, memoryStore, skills, toolRegistry, emit, definition };
}

async function fixedChain(f) {
  const draft = await f.service.createChain({ name: "可运行链路", requirement: "生成一个可运行链路" });
  const version = f.store.createVersion({ draftId: draft.id, definition: draft.definition, fixedBy: "tester" });
  return { draft, version };
}

afterEach(() => {
  for (const service of openServices.splice(0)) service.close();
});

describe("ChainService", () => {
  it("creates an asset and draft before architect generation and persists structured messages", async () => {
    const f = fixture();
    const draft = await f.service.createChain({ name: "创作链路", requirement: "把输入逐项输出" });

    expect(f.store.getAsset(draft.chainId)).toMatchObject({ name: "创作链路", currentDraftId: draft.id });
    expect(draft.definition.nodes).toHaveLength(1);
    expect(draft.messages.map((message) => message.role)).toEqual(["user", "architect"]);
    expect(draft.messages[1]).toMatchObject({ changedNodeIds: ["work"], changeSummary: expect.any(String) });
    expect(draft.validationReport.valid).toBe(true);
    expect(f.engine.sendMessage).toHaveBeenCalledOnce();
    expect(f.emit.mock.calls.some(([type, payload]) => type === "chain.asset.updated" && payload.asset?.id === draft.chainId)).toBe(true);
    expect(f.emit.mock.calls.some(([type, payload]) => type === "chain.draft.updated" && payload.draft?.id === draft.id)).toBe(true);
  });

  it("repairs architect output before failing validation", async () => {
    const f = fixture();
    f.engine.sendMessage.mockResolvedValueOnce({
      text: JSON.stringify({
        name: "需要修复的链路",
        description: "模型自创权限、条件字段和环",
        permissions: ["market_data.read", "fs.read"],
        nodes: [
          { id: "start", type: "input", name: "开始", config: {}, dependsOn: [], permissions: ["market_data.read"] },
          { id: "work", type: "processor", name: "处理", config: {}, dependsOn: ["start"], permissions: ["fs.read", "mcp.use"] },
          { id: "check", type: "validator", name: "校验", config: { minScore: 0.7 }, dependsOn: ["work"], permissions: [] },
        ],
        edges: [
          { id: "e1", from: "start", to: "work", kind: "depends" },
          { id: "e2", from: "work", to: "check", kind: "depends" },
          { id: "e3", from: "check", to: "work", kind: "depends" },
          { id: "e4", from: "start", to: "check", kind: "condition", condition: { path: "result.ok", operator: "==", value: true } },
        ],
      }),
    });

    const draft = await f.service.createChain({ requirement: "自动修复" });

    expect(draft.validationReport.valid).toBe(true);
    expect(draft.definition.permissions).toEqual(["fs.read"]);
    expect(draft.definition.edges.map((edge) => edge.id)).not.toContain("e3");
    expect(draft.definition.edges.find((edge) => edge.id === "e4").condition).toEqual({ field: "result.ok", op: "eq", value: true });
    expect(draft.messages.at(-1).content).toContain("已自动修正");
  });

  it("keeps the located draft when architect generation fails", async () => {
    const f = fixture();
    f.engine.sendMessage.mockRejectedValueOnce(new Error("engine unavailable"));
    const error = await f.service.createChain({ requirement: "失败也要保留草稿" }).catch((value) => value);

    expect(error.code).toBe("CHAIN_GENERATION_FAILED");
    expect(error.details).toMatchObject({ stage: "generate", draftId: expect.any(String), chainId: expect.any(String) });
    const draft = f.store.getDraft(error.details.draftId);
    expect(draft).toBeTruthy();
    expect(draft.definition.nodes).toEqual([]);
    expect(f.store.listVersions(draft.chainId)).toEqual([]);
  });

  it("rejects draft runs and waits for a fixed-version run by events", async () => {
    const f = fixture();
    const { draft, version } = await fixedChain(f);

    expect(() => f.service.startRun(draft.id, { items: ["a"] })).toThrow(expect.objectContaining({ code: "CHAIN_VERSION_REQUIRED" }));
    const run = f.service.startRun(version.id, { items: ["a", "b"] });
    const completed = await f.service.waitForRun(run.id, { timeoutMs: 2000 });
    expect(completed.status).toBe("succeeded");
    expect(completed.output).toEqual(["a", "b"]);
    expect(completed.chainVersionId).toBe(version.id);
  });

  it("cancels a test run that exceeds the wait deadline", async () => {
    const f = fixture();
    const draft = await f.service.createChain({ requirement: "超时取消" });
    const fakeRun = { id: "run-timeout", status: "running", nodeRuns: {}, definitionSnapshot: f.store.getDraft(draft.id).definition };
    const cancel = vi.fn(() => ({ ...fakeRun, status: "cancelled" }));
    f.service.runner.start = vi.fn(() => fakeRun);
    f.service.runner.cancel = cancel;
    const wait = vi.spyOn(f.service, "waitForRun")
      .mockRejectedValueOnce(Object.assign(new Error("等待超时"), { code: "CHAIN_RUN_WAIT_TIMEOUT", details: { runId: fakeRun.id } }))
      .mockResolvedValueOnce({ ...fakeRun, status: "cancelled" });

    const error = await f.service.testRunner.run({ draftId: draft.id, timeoutMs: 50 }).catch((value) => value);

    expect(error.code).toBe("CHAIN_TEST_RUN_TIMEOUT");
    expect(error.details).toMatchObject({ runId: fakeRun.id, cancelled: true });
    expect(cancel).toHaveBeenCalledWith(fakeRun.id);
    expect(wait).toHaveBeenCalledTimes(2);
  });

  it("bounds run history and reports basic run metrics", async () => {
    const f = fixture();
    const { version } = await fixedChain(f);
    const first = f.service.startRun(version.id, { items: ["a"] });
    await f.service.waitForRun(first.id, { timeoutMs: 2000 });
    const second = f.service.startRun(version.id, { items: ["b"] });
    await f.service.waitForRun(second.id, { timeoutMs: 2000 });

    const library = f.service.listLibrary({ runsLimit: 1 });

    expect(library.runs).toHaveLength(1);
    expect(library.runTotal).toBe(2);
    expect(library.metrics).toMatchObject({ totalRuns: 2, succeededRuns: 2, failedRuns: 0, successRate: 1 });
    expect(library.metrics.totalCostUsd).toBeGreaterThanOrEqual(0);
  });

  it("rejects new runs for an archived fixed version", async () => {
    const f = fixture();
    const { draft, version } = await fixedChain(f);
    f.service.archive(draft.chainId);

    expect(() => f.service.startRun(version.id, { items: ["a"] }))
      .toThrow(expect.objectContaining({ code: "CHAIN_ARCHIVED" }));
    expect(f.store.listRuns({ chainId: draft.chainId })).toEqual([]);
  });

  it("stages sensitive architect changes until the user confirms them", async () => {
    const f = fixture();
    const draft = await f.service.createChain({ requirement: "敏感变更确认" });
    f.store.updateDraft(draft.id, {
      definition: {
        ...f.definition,
        nodes: [
          ...f.definition.nodes,
          { id: "extra", name: "待删除", type: "processor", config: {}, inputSchema: { type: "object" }, outputSchema: { type: "object" }, dependsOn: [], timeout: 1000, retries: 0, permissions: [], position: { x: 1, y: 0 } },
        ],
      },
    });

    f.engine.sendMessage.mockResolvedValueOnce({
      text: JSON.stringify({ ...f.definition, deletedNodeIds: ["extra"] }),
    });
    const result = await f.service.sendArchitectMessage(draft.id, "删除待删除节点");
    expect(result.pendingConfirmation).toBe(true);
    expect(result.sensitiveChanges.join(" ")).toContain("删除节点");
    const staged = f.store.getDraft(draft.id);
    expect(staged.definition.nodes.some((node) => node.id === "extra")).toBe(true);
    expect(staged.pendingChange).toBeTruthy();

    const applied = await f.service.confirmChange(draft.id, true);
    expect(applied.definition.nodes.some((node) => node.id === "extra")).toBe(false);
    expect(applied.pendingChange).toBeNull();
  });

  it("auto-responds to Input and Human nodes during test runs instead of hanging", async () => {
    const f = fixture();
    const definition = createDefinition({
      name: "人工节点测试",
      description: "",
      inputSchema: { type: "object" },
      outputSchema: { type: "object" },
      nodes: [
        { id: "input", name: "补充", type: "input", config: { fields: [] }, inputSchema: { type: "object" }, outputSchema: { type: "object" }, dependsOn: [], timeout: 1000, retries: 0, permissions: [], position: { x: 0, y: 0 } },
        { id: "human", name: "审核", type: "human", config: { fields: [] }, inputSchema: { type: "object" }, outputSchema: { type: "object" }, dependsOn: ["input"], timeout: 1000, retries: 0, permissions: [], position: { x: 1, y: 0 } },
      ],
      edges: [{ id: "input-human", from: "input", to: "human", kind: "depends" }],
      tests: [{ id: "case-1", name: "人工", input: {}, repeatRuns: 1, minPassRate: 1 }],
      acceptance: { minQualityScore: 0, requireHumanReview: false },
      permissions: [],
      maxParallel: 1,
    });
    const draft = f.store.createDraft({ definition });
    const completed = await f.service.testRunner.run({ draftId: draft.id, input: {}, mode: "test", testCaseId: "case-1", timeoutMs: 3000 });
    expect(completed.status).toBe("succeeded");
    expect(completed.nodeRuns.input.status).toBe("succeeded");
    expect(completed.nodeRuns.human.status).toBe("succeeded");
  });

  it("loads session material through the project-scoped manager and validates ownership", async () => {
    const f = fixture();
    const draft = await f.service.createChain({ requirement: "沉淀会话", source: { type: "session", id: "session-1" } });

    expect(f.manager.request).toHaveBeenCalledWith("GET", "/session/session-1/message", undefined, expect.objectContaining({ projectId: "project-1", sessionId: "session-1" }));
    expect(f.engine.sendMessage.mock.calls[0][1].text).toContain("已完成的会话内容");
    expect(draft.sourceAgentSessionId).toBe("session-1");
    expect(draft.source).toMatchObject({ type: "session", id: "session-1" });

    f.manager.request.mockResolvedValueOnce({ ok: true, status: 200, data: [{ sessionID: "session-1", projectID: "other-project", role: "user" }] });
    const error = await f.service.createChain({ requirement: "拒绝跨项目", source: { type: "session", id: "session-1" } }).catch((value) => value);
    expect(error.code).toBe("CHAIN_SOURCE_LOAD_FAILED");
    expect(error.details.cause.code).toBe("SESSION_PROJECT_MISMATCH");
  });

  it("rejects tool calls without node permission or explicit approval", async () => {
    const f = fixture();
    f.toolRegistry.get.mockReturnValue({ name: "danger", risk: "high", permissions: ["mcp.use"] });
    const node = { id: "tool", type: "tool", permissions: [], config: { tool: "danger", requireApproval: true } };

    await expect(f.service.context.invokeTool("danger", {}, { node })).rejects.toMatchObject({ code: "CHAIN_TOOL_PERMISSION_DENIED" });
    node.permissions = ["mcp.use"];
    await expect(f.service.context.invokeTool("danger", {}, { node })).rejects.toMatchObject({ code: "CHAIN_APPROVAL_REQUIRED" });
    expect(f.toolRegistry.execute).not.toHaveBeenCalled();

    await expect(f.service.context.invokeTool("danger", {}, { node, approved: true })).resolves.toEqual({ ok: true });
    expect(f.toolRegistry.execute).toHaveBeenCalledWith("danger", {}, expect.objectContaining({ permissions: ["mcp.use"], approved: true, nodeId: "tool" }));
  });

  it("passes the exact memory retrieval parameters and local actor", async () => {
    const f = fixture();
    await f.service.context.searchMemory({ query: "项目记忆", topK: 3, scope: "project", projectId: "project-1", agentId: "agent-1" });

    expect(f.memoryStore.search).toHaveBeenCalledWith({
      query: "项目记忆",
      topK: 3,
      scope: "project",
      projectId: "project-1",
      agentId: "agent-1",
    }, LOCAL_ACTOR);
  });

  it("bounds subchain depth and waits for a valid fixed child run", async () => {
    const f = fixture();
    const { version } = await fixedChain(f);

    await expect(f.service.context.startSubchain({ chainId: version.chainId, versionId: version.id, depth: 6, maxDepth: 5 })).rejects.toMatchObject({ code: "CHAIN_SUBCHAIN_DEPTH_EXCEEDED" });
    const child = await f.service.context.startSubchain({ chainId: version.chainId, versionId: version.id, input: { items: ["child"] }, depth: 1, maxDepth: 5, timeoutMs: 2000 });
    expect(child).toMatchObject({ status: "succeeded", mode: "use", output: ["child"], depth: 1 });
  });

  it("requires explicit confirmation before fixing a version", async () => {
    const f = fixture();
    const draft = await f.service.createChain({ requirement: "固定需要确认" });
    const confirm = vi.spyOn(f.service.testService, "confirmFix");

    await expect(f.service.confirmFix(draft.id)).rejects.toMatchObject({ code: "CHAIN_CONFIRMATION_REQUIRED" });
    expect(confirm).not.toHaveBeenCalled();
  });

  it("records human test review and reruns the full acceptance suite", async () => {
    const f = fixture();
    const draft = await f.service.createChain({ requirement: "人工抽检" });
    f.store.updateDraft(draft.id, {
      definition: {
        ...f.definition,
        tests: [{ ...f.definition.tests[0], requiresHumanReview: true }],
      },
    });
    const rerun = vi.spyOn(f.service, "runTests").mockResolvedValue({ id: "report-after-review", eligibleToFix: false });

    const report = await f.service.reviewTest(draft.id, "case-1", true);

    expect(report.id).toBe("report-after-review");
    expect(f.store.getDraft(draft.id).humanReviewApprovals["case-1"]).toMatchObject({
      approved: true,
      confirmedBy: "local-user",
    });
    expect(rerun).toHaveBeenCalledWith(draft.id, { fullRegression: true });
  });

  it("allows MCP permission objects through validation and dispatch", async () => {
    const f = fixture();
    f.toolRegistry.get.mockReturnValue(null);
    const deniedNode = { id: "tool", type: "tool", timeout: 1000, permissions: {}, config: { toolName: "remote.search", mcpServerId: "docs", requireApproval: false } };
    const allowedNode = { ...deniedNode, permissions: { mcp: true } };
    f.service.mcpBroker = { call: vi.fn(async () => ({ content: [{ type: "text", text: "found" }] })) };

    await expect(f.service.context.invokeTool("remote.search", {}, { node: deniedNode })).rejects.toMatchObject({ code: "CHAIN_TOOL_PERMISSION_DENIED" });

    const result = await f.service.context.invokeTool("remote.search", {}, { node: allowedNode, approved: true });
    expect(result).toEqual([{ type: "text", text: "found" }]);
    expect(f.service.mcpBroker.call).toHaveBeenCalledWith("docs", "remote.search", {}, expect.objectContaining({ timeoutMs: 1000 }));
  });

  it("blocks interrupted runs on restart without launching side effects", async () => {
    const f = fixture();
    const { version } = await fixedChain(f);
    const run = f.store.createRun({ versionId: version.id, input: { items: ["a"] }, mode: "use", status: "running", projectId: "project-1" });
    f.store.updateRun(run.id, (current) => {
      current.nodeRuns.work.status = "running";
      current.nodeRuns.work.startedAt = iso();
      return current;
    });
    f.service.close();

    const restarted = fixture({ store: f.store, definition: f.definition });
    const execute = vi.spyOn(restarted.service.executorRegistry, "execute");
    const blocked = restarted.store.getRun(run.id);
    expect(blocked.status).toBe("blocked");
    expect(blocked.blockedReason.message).toBe(RECOVERY_MESSAGE);
    expect(blocked.nodeRuns.work.status).toBe("blocked");
    expect(execute).not.toHaveBeenCalled();
    await expect(restarted.service.controlRun(run.id, "resume")).rejects.toMatchObject({ code: "CHAIN_RECOVERY_CONFIRMATION_REQUIRED" });
  });

  it("deletes asset metadata while preserving runs, artifacts, and audit", async () => {
    const f = fixture();
    const { draft, version } = await fixedChain(f);
    const run = f.service.startRun(version.id, { items: ["a"] });
    await f.service.waitForRun(run.id, { timeoutMs: 2000 });
    f.store.updateRun(run.id, (current) => {
      current.artifacts.push({ id: "artifact-1", nodeId: "work", type: "text", content: "结果" });
      return current;
    });
    const auditCount = f.store.audit({ chainId: draft.chainId }).length;

    await expect(f.service.delete(draft.chainId)).resolves.toEqual({ ok: true });
    expect(f.store.getAsset(draft.chainId)).toBeNull();
    expect(f.store.getDraft(draft.id)).toBeNull();
    expect(f.store.getVersion(version.id)).toBeNull();
    expect(f.store.getRun(run.id).artifacts).toEqual([expect.objectContaining({ id: "artifact-1", content: "结果" })]);
    expect(f.store.audit({ chainId: draft.chainId }).length).toBeGreaterThan(auditCount);
    expect(f.store.audit({ chainId: draft.chainId, action: "asset.deleted" })).toHaveLength(1);
  });

  it("exports a validated schema bundle and rejects unsupported import versions", async () => {
    const f = fixture();
    const { draft, version } = await fixedChain(f);
    const exported = JSON.parse(f.service.exportChain(draft.chainId));
    expect(exported).toMatchObject({ format: "lian.chain", schemaVersion: 1, asset: { id: draft.chainId } });
    expect(exported.versions[0].id).toBe(version.id);

    await expect(f.service.importChain({ ...exported, schemaVersion: 99 })).rejects.toMatchObject({ code: "INVALID_CHAIN_IMPORT" });
  });
});

describe("ChainService P0 boundaries", () => {
  const thrownError = (fn) => {
    try {
      fn();
      return null;
    } catch (error) {
      return error;
    }
  };

  it("lists only assets, drafts, versions and runs of the active project", () => {
    const f = fixture();
    const mine = f.store.createDraft({ definition: testDefinition(), projectId: "project-1" });
    const other = f.store.createDraft({ definition: testDefinition(), projectId: "project-2" });
    f.store.createRun({ draftId: mine.id, projectId: "project-1", mode: "test", status: "succeeded" });
    f.store.createRun({ draftId: other.id, projectId: "project-2", mode: "test", status: "succeeded" });

    const library = f.service.listLibrary();

    expect(library.assets.map((asset) => asset.id)).toEqual([mine.chainId]);
    expect(library.drafts.map((draft) => draft.id)).toEqual([mine.id]);
    expect(library.versions).toEqual([]);
    expect(library.runs).toHaveLength(1);
    expect(library.runs[0].projectId).toBe("project-1");
  });

  it("rejects creating a chain for a project other than the active one", async () => {
    const f = fixture();
    await expect(f.service.createChain({ requirement: "跨项目建链", projectId: "project-2" }))
      .rejects.toMatchObject({ code: "CHAIN_PROJECT_MISMATCH", status: 403 });
    expect(f.store.listLibrary()).toHaveLength(0);
  });

  it("rejects reading or updating another project's draft and run", () => {
    const f = fixture();
    const other = f.store.createDraft({ definition: testDefinition(), projectId: "project-2" });
    expect(thrownError(() => f.service.getDraft(other.id))).toMatchObject({ code: "CHAIN_PROJECT_MISMATCH", status: 403 });
    expect(thrownError(() => f.service.updateDraft(other.id, { messages: [] }))).toMatchObject({ code: "CHAIN_PROJECT_MISMATCH" });
    const run = f.store.createRun({ draftId: other.id, projectId: "project-2", mode: "test" });
    expect(thrownError(() => f.service.getRun(run.id))).toMatchObject({ code: "CHAIN_PROJECT_MISMATCH" });
  });

  it("refuses to persist an invalid draft definition", async () => {
    const f = fixture();
    const draft = await f.service.createChain({ name: "待校验链路", requirement: "生成一个链路" });
    const invalid = {
      ...draft.definition,
      nodes: draft.definition.nodes.map((node) => ({ ...node, permissions: ["not.a.real.permission"] })),
    };
    const before = JSON.stringify(f.store.getDraft(draft.id).definition);

    const error = thrownError(() => f.service.updateDraft(draft.id, { definition: invalid }));
    expect(error).toMatchObject({ code: "CHAIN_DEFINITION_INVALID" });
    expect(JSON.stringify(f.store.getDraft(draft.id).definition)).toBe(before);
  });
});
