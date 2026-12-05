import { test, expect, type Page } from "@playwright/test";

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

type MockLibrary = {
  assets: unknown[];
  drafts: unknown[];
  versions: unknown[];
  runs: unknown[];
  report?: unknown;
  run?: unknown;
};

async function installChainMock(page: Page, library: MockLibrary) {
  await page.addInitScript(({ library }) => {
    const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value));
    const state = window as unknown as {
      __chainCalls: { control: unknown[]; fix: unknown[]; openExternal: unknown[] };
      __chainEmit?: (event: unknown) => void;
    };
    state.__chainCalls = { control: [], fix: [], openExternal: [] };
    const report = (library as unknown as { report?: unknown }).report;
    const run = (library as unknown as { run?: unknown }).run;
    const findRun = (id: string) => library.runs.find((item) => (item as { id?: string }).id === id) ?? run ?? library.runs[0];
    const api = {
      meta: async () => ({ projectDir: "D:/chain-project", projectId: "project-1", dev: true }),
      ready: async () => ({ ok: true }),
      onEvent: (callback: (event: unknown) => void) => {
        state.__chainEmit = callback;
        return () => {};
      },
      listProjects: async () => ({ projects: [], activeProjectId: "project-1", connected: true }),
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
      getChainDraft: async (id: string) => clone(library.drafts.find((item) => (item as { id?: string }).id === id)),
      createChain: async () => clone(library.drafts[0]),
      updateChainDraft: async (id: string) => clone(library.drafts.find((item) => (item as { id?: string }).id === id)),
      validateChainDraft: async () => clone((library.versions[0] as { validationReport: unknown }).validationReport),
      sendChainArchitectMessage: async (id: string) => ({ draft: clone(library.drafts.find((item) => (item as { id?: string }).id === id)), changeSummary: "已更新" }),
      runChainTests: async () => clone(report),
      fixChainDraft: async (id: string, input?: unknown) => {
        state.__chainCalls.fix.push(input);
        const item = library.drafts.find((draft) => (draft as { id?: string }).id === id) as Record<string, unknown> | undefined;
        return { draft: { ...clone(item), testReports: [clone(report)] }, report: clone(report) };
      },
      confirmChainFix: async () => clone(library.versions[0]),
      startChainRun: async () => clone(run ?? library.runs[0]),
      getChainRun: async (id: string) => clone(findRun(id)),
      controlChainRun: async (id: string, action: string, confirmedBy?: string) => {
        state.__chainCalls.control.push({ id, action, confirmedBy });
        return clone(findRun(id));
      },
      respondChainRun: async (id: string) => clone(findRun(id)),
      createChainDraftFromVersion: async () => clone(library.drafts[0]),
      setDefaultChainVersion: async () => clone(library.assets[0]),
      archiveChain: async () => clone(library.assets[0]),
      deleteChain: async () => ({ ok: true }),
      importChain: async () => clone(library.assets[0]),
      exportChain: async () => "{}",
      exportFile: async () => ({ ok: true, canceled: true }),
      openFileExternal: async (filePath: string) => {
        state.__chainCalls.openExternal.push(filePath);
        return { ok: true };
      },
    };
    Object.defineProperty(window, "agent", { value: api, configurable: true });
  }, { library });
}

test("链路库、能力卡、运行时间线和三阶段设计工作台可实际点击", async ({ page }) => {
  await installChainMock(page, { assets: [fixedAsset, draftAsset], drafts: [draft], versions: [version], runs: [run], report, run });

  await page.goto("/");
  await expect(page.getByText("Lian code")).toBeVisible();
  await page.getByRole("button", { name: "链路", exact: true }).click();
  await expect(page.getByRole("heading", { name: "链路库" })).toBeVisible();
  await page.screenshot({ path: ".playwright-mcp/chain-library.png", fullPage: true });
  await expect(page.getByText("漫剧剧本流水线").first()).toBeVisible();
  await expect(page.getByText("知识卡生成草稿").first()).toBeVisible();

  await page.getByRole("button", { name: /使用链路/ }).first().click();
  await expect(page.getByText("这是使用链路的地方")).toBeVisible();
  await page.screenshot({ path: ".playwright-mcp/chain-capability-card.png", fullPage: true });
  await page.getByPlaceholder("描述这次要完成的任务、目标受众和特殊要求…").fill("写一个悬疑开场");
  await page.getByRole("button", { name: "开始运行这条链路" }).click();
  await expect(page.getByText("运行摘要").first()).toBeVisible();
  await expect(page.getByText("剧本终稿").first()).toBeVisible();
  await page.screenshot({ path: ".playwright-mcp/chain-run.png", fullPage: true });

  // 运行视图 → 运行记录 → 链路库 是两跳导航
  await page.getByRole("button", { name: /返回运行记录/ }).click();
  await page.getByRole("button", { name: /返回链路库/ }).click();
  await expect(page.getByText("知识卡生成草稿").first()).toBeVisible();
  await page.getByRole("button", { name: /继续设计/ }).first().click();
  await expect(page.getByLabel("链路设计工作台")).toBeVisible();
  await page.screenshot({ path: ".playwright-mcp/chain-design.png", fullPage: true });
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

const activeRunFixture = {
  ...run,
  id: "run-active",
  status: "running" as const,
  finishedAt: null,
  nodeRuns: {
    writer: { ...run.nodeRuns.writer, status: "running" as const, finishedAt: null },
    checker: { ...run.nodeRuns.checker, status: "pending" as const },
  },
};

const blockedRunFixture = {
  ...run,
  id: "run-blocked",
  status: "blocked" as const,
  finishedAt: null,
  blockedReason: { code: "APP_RESTART", message: "应用重启，需要确认恢复" },
  error: { code: "APP_RESTART", message: "应用重启，需要确认恢复" },
  nodeRuns: {
    writer: { ...run.nodeRuns.writer, status: "pending" as const, error: { code: "APP_RESTART", message: "节点执行被中断" } },
    checker: { ...run.nodeRuns.checker, status: "pending" as const },
  },
};

const pathArtifactRun = {
  ...run,
  id: "run-artifact",
  artifacts: [{ id: "artifact-path", name: "交付文件", type: "file" as const, path: "artifacts/report.md", sourceNodeId: "checker", createdAt: now }],
};

const gateDefinition = {
  ...definition,
  nodes: [{
    id: "gate",
    name: "补充输入",
    type: "input",
    config: { fields: [{ name: "note", label: "备注", type: "text", required: false }] },
    inputSchema: { type: "object", additionalProperties: true },
    outputSchema: { type: "object", additionalProperties: true },
    dependsOn: [],
    timeout: 60000,
    retries: 0,
    permissions: {},
    position: { x: 80, y: 120 },
  }],
  edges: [],
  tests: [],
  maxParallel: 1,
};

function waitingRunFixture(attempt: number) {
  return {
    ...run,
    id: "run-waiting",
    status: "waiting_input" as const,
    finishedAt: null,
    definitionSnapshot: gateDefinition,
    artifacts: [],
    output: null,
    nodeRuns: {
      gate: {
        nodeId: "gate",
        status: "waiting_input" as const,
        attempt,
        iteration: 1,
        input: {},
        output: null,
        logs: [],
        usage: { tokens: 0, costUsd: 0, durationMs: 0 },
        error: null,
        waiting: {
          kind: "input" as const,
          title: "补充信息",
          fields: [{ name: "note", label: "备注", type: "text", required: false }],
        },
      },
    },
  };
}

const failedReport = {
  ...report,
  id: "report-failed",
  eligibleToFix: false,
  passRate: 0,
  gates: {
    ...report.gates,
    realRun: { passed: false, issues: [{ code: "REAL_RUN_FAILED", message: "编剧节点执行失败", field: "$" }] },
    standardCases: { passed: false, issues: [{ code: "TEST_CASE_FAILED", message: "用例未通过", field: "$" }] },
  },
  cases: [{ ...report.cases[0], passed: false, passRate: 0 }],
};

const repairedReport = { ...report, id: "report-repaired", eligibleToFix: true };

function libraryWithRuns(runs: unknown[]) {
  return { assets: [fixedAsset], drafts: [] as unknown[], versions: [version], runs };
}

test("失败报告可以直接交给架构师修复并完整回归", async ({ page }) => {
  await installChainMock(page, {
    assets: [draftAsset],
    drafts: [{ ...draft, testReports: [failedReport] }],
    versions: [version],
    runs: [],
    report: repairedReport,
  });
  await page.goto("/");
  await page.getByRole("button", { name: "链路", exact: true }).click();
  await page.getByRole("button", { name: /继续设计/ }).first().click();
  await page.getByRole("button", { name: "测试", exact: true }).click();
  await expect(page.getByRole("heading", { name: "尚未通过固定门槛" })).toBeVisible();

  await page.getByRole("button", { name: /让架构师修复并完整回归/ }).click();

  await expect(page.getByRole("heading", { name: "固定检查清单" })).toBeVisible({ timeout: 15_000 });
  const calls = await page.evaluate(() => (window as unknown as { __chainCalls: { fix: unknown[] } }).__chainCalls.fix);
  expect(calls).toEqual([{ fullRegression: true }]);
});

test("取消运行需要二次确认并带用户确认标记", async ({ page }) => {
  await installChainMock(page, libraryWithRuns([activeRunFixture]));
  await page.goto("/");
  await page.getByRole("button", { name: "链路", exact: true }).click();
  await page.getByRole("button", { name: "运行记录" }).first().click();
  await page.getByRole("button", { name: /打开运行详情/ }).click();
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await expect(page.getByRole("heading", { name: "取消这次运行？" })).toBeVisible();
  await page.getByRole("button", { name: "确认取消" }).click();
  const calls = await page.evaluate(() => (window as unknown as { __chainCalls: { control: unknown[] } }).__chainCalls.control);
  expect(calls).toEqual([{ id: "run-active", action: "cancel", confirmedBy: "local-user" }]);
});

test("重启恢复会说明重跑影响并要求确认", async ({ page }) => {
  await installChainMock(page, libraryWithRuns([blockedRunFixture]));
  await page.goto("/");
  await page.getByRole("button", { name: "链路", exact: true }).click();
  await page.getByRole("button", { name: "运行记录" }).first().click();
  await page.getByRole("button", { name: /打开运行详情/ }).click();
  await page.getByRole("button", { name: "继续", exact: true }).click();
  await expect(page.getByRole("heading", { name: "确认恢复运行？" })).toBeVisible();
  await expect(page.getByText(/重跑 1 个受影响节点/)).toBeVisible();
  await page.getByRole("button", { name: "确认恢复" }).click();
  const calls = await page.evaluate(() => (window as unknown as { __chainCalls: { control: unknown[] } }).__chainCalls.control);
  expect(calls).toEqual([{ id: "run-blocked", action: "resume", confirmedBy: "local-user" }]);
});

test("路径型产物通过安全打开接口打开", async ({ page }) => {
  await installChainMock(page, libraryWithRuns([pathArtifactRun]));
  await page.goto("/");
  await page.getByRole("button", { name: "链路", exact: true }).click();
  await page.getByRole("button", { name: "运行记录" }).first().click();
  await page.getByRole("button", { name: /打开运行详情/ }).click();
  await page.getByRole("button", { name: "打开文件" }).click();
  const opened = await page.evaluate(() => (window as unknown as { __chainCalls: { openExternal: unknown[] } }).__chainCalls.openExternal);
  expect(opened).toEqual(["artifacts/report.md"]);
});

test("同一节点再次等待时不会复用上一轮答案", async ({ page }) => {
  await installChainMock(page, libraryWithRuns([waitingRunFixture(1)]));
  await page.goto("/");
  await page.getByRole("button", { name: "链路", exact: true }).click();
  await page.getByRole("button", { name: "运行记录" }).first().click();
  await page.getByRole("button", { name: /打开运行详情/ }).click();
  await page.getByLabel(/备注/).fill("第一轮答案");

  await page.evaluate((nextRun) => {
    (window as unknown as { __chainEmit: (event: unknown) => void }).__chainEmit({
      type: "chain.run.updated",
      properties: { projectId: "project-1", run: nextRun },
    });
  }, waitingRunFixture(2));

  await expect(page.getByLabel(/备注/)).toHaveValue("");
});

test("非当前项目的链路事件不会进入当前运行列表", async ({ page }) => {
  await installChainMock(page, libraryWithRuns([]));
  await page.goto("/");
  await page.getByRole("button", { name: "链路", exact: true }).click();
  await page.getByRole("button", { name: "运行记录" }).first().click();
  await expect(page.getByText("还没有运行记录")).toBeVisible();

  await page.evaluate((foreignRun) => {
    (window as unknown as { __chainEmit: (event: unknown) => void }).__chainEmit({
      type: "chain.run.updated",
      properties: { projectId: "other-project", run: foreignRun },
    });
  }, { ...run, id: "run-foreign" });
  await page.waitForTimeout(150);
  await expect(page.getByText("还没有运行记录")).toBeVisible();

  await page.evaluate((ownRun) => {
    (window as unknown as { __chainEmit: (event: unknown) => void }).__chainEmit({
      type: "chain.run.updated",
      properties: { projectId: "project-1", run: ownRun },
    });
  }, { ...run, id: "run-own" });
  await expect(page.getByRole("button", { name: /打开运行详情：漫剧剧本流水线/ })).toBeVisible();
});
