import { test, expect } from "@playwright/test";

const now = "2026-11-29T12:00:00.000Z";
const definition = {
  name: "漫剧剧本流水线",
  description: "从需求到剧本成品，经过写作与一致性验收。",
  inputSchema: {
    type: "object",
    properties: { requirement: { type: "string", description: "本次需求" } },
    required: ["requirement"],
    additionalProperties: true,
  },
  outputSchema: {
    type: "object",
    properties: { text: { type: "string" } },
    additionalProperties: true,
  },
  nodes: [
    {
      id: "writer",
      name: "编剧",
      type: "agent",
      config: { role: "编剧", prompt: "根据需求写剧本：{{input.requirement}}" },
      inputSchema: { type: "object", additionalProperties: true },
      outputSchema: { type: "object", additionalProperties: true },
      dependsOn: [],
      timeout: 120000,
      retries: 1,
      permissions: {},
      position: { x: 80, y: 120 },
    },
    {
      id: "checker",
      name: "一致性验收",
      type: "validator",
      config: { schema: { type: "object" }, rules: [], minScore: 0.7 },
      inputSchema: { type: "object", additionalProperties: true },
      outputSchema: { type: "object", additionalProperties: true },
      dependsOn: ["writer"],
      timeout: 30000,
      retries: 0,
      permissions: {},
      position: { x: 340, y: 120 },
    },
  ],
  edges: [
    { id: "writer-checker", from: "writer", to: "checker", kind: "depends" },
  ],
  tests: [{
    id: "case-1",
    name: "基础剧本",
    input: { requirement: "写一个悬疑开场" },
    repeatRuns: 1,
    minPassRate: 1,
    enabled: true,
  }],
  acceptance: { minQualityScore: 0.7, requireHumanReview: false },
  permissions: {},
  maxParallel: 2,
};

const validation = {
  valid: true,
  errors: [],
  warnings: [],
  nodeCount: 2,
  typeCounts: { agent: 1, validator: 1 },
  checkedAt: now,
};

const fixedAsset = {
  id: "chain-fixed",
  name: "漫剧剧本流水线",
  description: definition.description,
  status: "fixed",
  tags: ["剧本", "漫剧"],
  defaultVersionId: "version-1",
  currentDraftId: null,
  createdAt: now,
  updatedAt: now,
  archivedAt: null,
  reuseCount: 4,
  lastRunAt: now,
  lastRunStatus: "succeeded",
};

const draftAsset = {
  ...fixedAsset,
  id: "chain-draft",
  name: "知识卡生成草稿",
  description: "把一段资料整理成结构化知识卡。",
  status: "draft",
  defaultVersionId: null,
  currentDraftId: "draft-1",
  reuseCount: 0,
  lastRunStatus: null,
};

const version = {
  id: "version-1",
  chainId: fixedAsset.id,
  versionNo: 3,
  definition,
  validationReport: validation,
  pinnedDependencies: { modelVersions: [], skillVersions: [], scriptVersions: [], toolVersions: [], executorVersions: {} },
  fixedAt: now,
  fixedBy: "local-user",
  parentVersionId: null,
};

const draft = {
  id: "draft-1",
  chainId: draftAsset.id,
  parentVersionId: null,
  definition: { ...definition, name: "知识卡生成草稿", description: draftAsset.description },
  conversationId: null,
  sourceAgentSessionId: null,
  sourceSkillId: null,
  messages: [
    { id: "m1", role: "user" as const, content: "把资料整理成知识卡", createdAt: now },
    { id: "m2", role: "architect" as const, content: "已拆为写作、结构化与验收三个节点。", createdAt: now, changedNodeIds: ["writer"] },
  ],
  testReports: [],
  validationReport: validation,
  architect: {
    repairRounds: 0,
    maxRepairRounds: 3,
    noImprovementRounds: 0,
    budget: {},
    usage: { tokens: 0, costUsd: 0, durationMs: 0 },
    stopReason: null,
  },
  createdAt: now,
  updatedAt: now,
};

const report = {
  id: "report-1",
  draftId: draft.id,
  createdAt: now,
  gates: {
    structure: { passed: true, issues: [] },
    contracts: { passed: true, issues: [] },
    realRun: { passed: true, issues: [] },
    standardCases: { passed: true, issues: [] },
  },
  cases: [{
    testCaseId: "case-1",
    name: "基础剧本",
    passed: true,
    passRate: 1,
    minPassRate: 1,
    repeatRuns: 1,
    runs: [{ runId: "test-run-1", passed: true, score: 0.92, costUsd: 0.01, durationMs: 1200, issues: [] }],
    averageCostUsd: 0.01,
    worstDurationMs: 1200,
    requiresHumanReview: false,
    humanApproved: false,
    issues: [],
  }],
  passRate: 1,
  averageCostUsd: 0.01,
  worstDurationMs: 1200,
  permissionRisks: [],
  eligibleToFix: true,
  fullRegression: true,
  affectedNodeIds: [],
};

const run = {
  id: "run-1",
  chainId: fixedAsset.id,
  chainVersionId: version.id,
  draftId: null,
  mode: "use" as const,
  input: { requirement: "写一个悬疑开场" },
  status: "succeeded" as const,
  definitionSnapshot: definition,
  nodeRuns: {
    writer: {
      nodeId: "writer",
      status: "succeeded" as const,
      attempt: 1,
      iteration: 1,
      input: { requirement: "写一个悬疑开场" },
      output: { text: "雨夜的旧站台，没有列车停靠。" },
      logs: ["Agent 已完成初稿"],
      usage: { tokens: 640, costUsd: 0.01, durationMs: 1200 },
      error: null,
      waiting: null,
      startedAt: now,
      finishedAt: now,
    },
    checker: {
      nodeId: "checker",
      status: "succeeded" as const,
      attempt: 1,
      iteration: 1,
      input: { text: "雨夜的旧站台，没有列车停靠。" },
      output: { text: "雨夜的旧站台，没有列车停靠。", score: 0.92 },
      logs: ["评分 0.92"],
      usage: { tokens: 120, costUsd: 0.001, durationMs: 300 },
      error: null,
      waiting: null,
      startedAt: now,
      finishedAt: now,
    },
  },
  edgeRuns: {
    "writer-checker": { edgeId: "writer-checker", status: "taken", conditionResult: null },
  },
  artifacts: [{
    id: "artifact-1",
    name: "剧本终稿",
    type: "text" as const,
    content: "雨夜的旧站台，没有列车停靠。",
    sourceNodeId: "checker",
    createdAt: now,
  }],
  output: { text: "雨夜的旧站台，没有列车停靠。", score: 0.92 },
  usage: { tokens: 760, costUsd: 0.011, durationMs: 1500, toolCalls: 0 },
  error: null,
  projectId: null,
  startedAt: now,
  finishedAt: now,
};

// 入口按 1.2 发布门禁隐藏，?view=chain 回落到聊天（守卫见 runtime-pages.spec.ts）。
// 执行器调用、超时与 CSP 缺陷修复并单独验收后，去掉 .skip 恢复本用例。
test.skip("链路库、能力卡、运行时间线和三阶段设计工作台可实际点击", async ({ page }) => {
  await page.addInitScript(({ library }) => {
    const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
    const api = {
      meta: async () => ({ projectDir: "", projectId: null, dev: true }),
      ready: async () => ({ ok: true }),
      onEvent: () => () => {},
      listProjects: async () => ({ projects: [], activeProjectId: null, connected: true }),
      listAllSessions: async () => ({ ok: true, sessions: [] }),
      listTasks: async () => [],
      setTheme: async () => ({ ok: true }),
      get: async (path: string) => ({
        ok: true,
        status: 200,
        data: path === "/config/providers" ? { providers: [], default: {}, connected: [] } : [],
      }),
      post: async () => ({ ok: true, status: 200, data: {} }),
      del: async () => ({ ok: true, status: 200, data: {} }),
      request: async () => ({ ok: true, status: 200, data: {} }),
      listChains: async () => clone(library),
      getChainDraft: async (id: string) => clone(library.drafts.find((item: { id: string }) => item.id === id)),
      createChain: async () => clone(library.drafts[0]),
      updateChainDraft: async (id: string) => clone(library.drafts.find((item: { id: string }) => item.id === id)),
      validateChainDraft: async () => clone(library.versions[0].validationReport),
      sendChainArchitectMessage: async (id: string) => ({ draft: clone(library.drafts.find((item: { id: string }) => item.id === id)), changeSummary: "已更新" }),
      runChainTests: async () => clone((library as unknown as { report: unknown }).report),
      fixChainDraft: async (id: string) => ({ draft: clone(library.drafts.find((item: { id: string }) => item.id === id)), report: clone((library as unknown as { report: unknown }).report) }),
      confirmChainFix: async () => clone(library.versions[0]),
      startChainRun: async () => clone((library as unknown as { run: unknown }).run),
      getChainRun: async () => clone((library as unknown as { run: unknown }).run),
      controlChainRun: async () => clone((library as unknown as { run: unknown }).run),
      respondChainRun: async () => clone((library as unknown as { run: unknown }).run),
      createChainDraftFromVersion: async () => clone(library.drafts[0]),
      setDefaultChainVersion: async () => clone(library.assets[0]),
      archiveChain: async () => clone(library.assets[0]),
      deleteChain: async () => ({ ok: true }),
      importChain: async () => clone(library.assets[0]),
      exportChain: async () => "{}",
      exportFile: async () => ({ ok: true, canceled: true }),
    };
    Object.defineProperty(window, "agent", { value: api, configurable: true });
  }, { library: { assets: [fixedAsset, draftAsset], drafts: [draft], versions: [version], runs: [run], report, run } });

  await page.goto("/");
  await expect(page.getByText("lian code")).toBeVisible();
  await page.getByRole("button", { name: "链路", exact: true }).click();
  await expect(page.getByRole("heading", { name: "链路库" })).toBeVisible();
  await expect(page.getByText("漫剧剧本流水线").first()).toBeVisible();
  await expect(page.getByText("知识卡生成草稿").first()).toBeVisible();

  await page.getByRole("button", { name: /使用链路/ }).first().click();
  await expect(page.getByText("这是使用链路的地方")).toBeVisible();
  await page.getByPlaceholder("描述这次要完成的任务、目标受众和特殊要求…").fill("写一个悬疑开场");
  await page.getByRole("button", { name: "开始运行这条链路" }).click();
  await expect(page.getByText("运行摘要").first()).toBeVisible();
  await expect(page.getByText("剧本终稿").first()).toBeVisible();

  await page.getByRole("button", { name: "链路库" }).click();
  await expect(page.getByText("知识卡生成草稿").first()).toBeVisible();
  await page.getByRole("button", { name: /继续设计/ }).first().click();
  await expect(page.getByLabel("链路设计工作台")).toBeVisible();
  await expect(page.getByRole("button", { name: "设计", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "测试", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "固定", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "测试", exact: true }).click();
  await expect(page.getByRole("heading", { name: "测试与验收" })).toBeVisible();
  await page.getByRole("button", { name: "配置测试输入" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: "开始真实测试" }).click();
  await expect(page.getByRole("heading", { name: "通过固定门槛" }).first()).toBeVisible();
  await page.getByRole("button", { name: "固定", exact: true }).click();
  await expect(page.getByRole("heading", { name: "固定检查清单" })).toBeVisible();
  await page.getByRole("checkbox", { name: /我已查看以上权限与脚本风险/ }).check();
  await page.getByRole("button", { name: "固定为链路" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("button", { name: /确认固定为 v/ }).click();
  await expect(page.getByRole("heading", { name: "链路库" })).toBeVisible();
});
