import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const tasks: any[] = [];
    const memories: any[] = [];
    const agent = {
      meta: async () => ({ dev: true, projectId: "prj_0123456789ab", projectDir: "D:/demo" }),
      ready: async () => ({ ok: true }),
      listProjects: async () => ({ projects: [{ id: "prj_0123456789ab", name: "demo", path: "D:/demo", pinned: true, createdAt: 1, lastOpenedAt: 1 }], activeProjectId: "prj_0123456789ab", connected: true }),
      listAllSessions: async () => ({ ok: true, sessions: [] }),
      get: async (path: string) => ({ ok: true, status: 200, data: path === "/config/providers" ? { connected: [], default: {}, providers: [] } : path === "/agent" ? [] : [] }),
      post: async () => ({ ok: true, status: 200, data: {} }),
      del: async () => ({ ok: true, status: 200, data: {} }),
      request: async () => ({ ok: true, status: 200, data: {} }),
      onEvent: () => () => {},
      setTheme: async () => ({ ok: true }),
      listTasks: async () => tasks,
      createTask: async (input: any) => {
        const task = { ...input, id: `task-${tasks.length + 1}`, status: "queued", plan: [], planVersion: 1, usage: { steps: 0, tokens: 0, cost: 0, durationMs: 0 }, checkpoint: { planVersion: 1, completedStepIds: [], updatedAt: Date.now() }, createdAt: Date.now(), updatedAt: Date.now() };
        tasks.unshift(task);
        return task;
      },
      pauseTask: async (id: string) => ({ ...tasks.find((task) => task.id === id), status: "paused" }),
      resumeTask: async (id: string) => ({ ...tasks.find((task) => task.id === id), status: "running" }),
      cancelTask: async (id: string) => ({ ...tasks.find((task) => task.id === id), status: "cancelled" }),
      deleteTask: async () => ({ ok: true }),
      memoryStatus: async () => ({ available: true, mode: "lexical", memories: 0, sources: 0 }),
      listMemories: async () => memories,
      searchMemories: async () => [],
      createMemory: async (input: any) => {
        const memory = { ...input, id: `memory-${memories.length + 1}`, ownerId: "local", tenantId: "local", revision: 1, confidence: 1, sensitivity: "normal", acl: [], createdAt: Date.now(), updatedAt: Date.now() };
        memories.unshift(memory);
        return memory;
      },
      updateMemory: async () => ({}),
      deleteMemory: async () => ({ ok: true }),
      reindexMemories: async () => ({ ok: true, indexed: 0 }),
      listMemorySources: async () => [],
      indexMemorySource: async () => ({ ok: true, indexed: 0, skipped: 0 }),
      listMcpServers: async () => [],
      saveMcpServer: async () => [],
      deleteMcpServer: async () => [],
      toggleMcpServer: async () => [],
      reconnectMcpServer: async () => [],
      listSkills: async () => [],
      saveSkill: async () => [],
      deleteSkill: async () => [],
      runSkill: async () => ({ ok: true }),
      listSubagents: async () => [],
      listSubagentRuns: async () => [],
      delegateTask: async () => ({}),
      cancelSubagent: async () => ({}),
      getMetrics: async () => ({ requests: 0, errors: 0, retries: 0, p95LatencyMs: 0, activeTasks: 0, sidecars: [], budget: { tokensUsed: 0, costUsed: 0 } }),
      getSettings: async () => ({ updateUrl: "", remoteAccess: { enabled: false, host: "127.0.0.1", port: 0, allowApprovals: false } }),
      saveSettings: async (patch: any) => patch,
      configureRemoteAccess: async (settings: any) => settings,
      checkForUpdates: async () => ({ ok: false, reason: "not configured" }),
      exportData: async () => ({ ok: true }),
      deleteData: async () => ({ ok: true }),
    };
    (window as any).agent = agent;
  });
});

test("runtime views render and autonomous task creation works", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText("My Agent", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "任务", exact: true }).click();
  await expect(page.getByRole("heading", { name: "自主任务" })).toBeVisible();
  await page.getByPlaceholder("任务标题").fill("Smoke task");
  await page.getByPlaceholder("目标与完成条件").fill("Verify the runtime UI");
  await page.getByRole("button", { name: "创建并运行" }).click();
  await expect(page.getByRole("heading", { name: "Smoke task", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "记忆", exact: true }).click();
  await expect(page.getByRole("heading", { name: "长期记忆" })).toBeVisible();
  await page.getByRole("button", { name: "索引当前项目" }).click();
  await expect(page.getByText(/索引完成/)).toBeVisible();

  for (const [label, heading] of [
    ["MCP", "MCP"],
    ["技能", "技能"],
    ["子 Agent", "子 Agent"],
    ["可观测性", "运行可观测性"],
    ["设置", "设置与数据"],
  ] as const) {
    await page.getByRole("button", { name: label, exact: true }).click();
    await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
  }
});
