import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    const tasks: any[] = [];
    const memories: any[] = [];
    const events = new EventTarget();
    const posts: Array<{ path: string; body: any }> = [];
    const agent = {
      meta: async () => ({ dev: true, projectId: "prj_0123456789ab", projectDir: "D:/demo" }),
      ready: async () => ({ ok: true }),
      listProjects: async () => ({ projects: [{ id: "prj_0123456789ab", name: "demo", path: "D:/demo", pinned: true, createdAt: 1, lastOpenedAt: 1 }], activeProjectId: "prj_0123456789ab", connected: true }),
      listAllSessions: async () => ({ ok: true, sessions: [] }),
      listRecentFiles: async () => [
        { path: "docs/readme.md", name: "readme.md", ext: "md", size: 1024, mtime: Date.now() },
        { path: "data/report.csv", name: "report.csv", ext: "csv", size: 512, mtime: Date.now() - 1000 },
      ],
      openFile: async (path: string) => ({
        ok: true,
        file: {
          path,
          name: path.split("/").pop(),
          dir: path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "",
          kind: path.endsWith(".md") ? "markdown" : "csv",
          mime: path.endsWith(".md") ? "text/markdown" : "text/csv",
          size: 1024,
          previewUrl: null,
          text: path.endsWith(".md") ? "# 预览标题\n\n正文内容" : "名称,数量\n苹果,12",
        },
      }),
      openFileExternal: async () => ({ ok: true }),
      openExternal: async () => ({ ok: true }),
      onBrowserOpen: () => () => {},
      attachBrowser: async () => ({ ok: true }),
      replyToolApproval: async () => ({ ok: true }),
      get: async (path: string) => ({
        ok: true,
        status: 200,
        data: path === "/config/providers"
          ? { connected: ["provider"], default: { provider: "model" }, providers: [{ id: "provider", name: "Provider", models: { model: { name: "Model", limit: { context: 1000 } } } }] }
          : path === "/agent" ? [{ name: "build", mode: "primary" }] : [],
      }),
      post: async (path: string, body: any) => {
        posts.push({ path, body });
        if (path === "/session") {
          const session = { id: "ses_0123456789ab", title: body.title, directory: "D:/demo", time: { created: Date.now(), updated: Date.now() } };
          events.dispatchEvent(new MessageEvent("engine", { data: { type: "session.created", properties: { info: session } } }));
          return { ok: true, status: 200, data: session };
        }
        if (path.endsWith("/message")) return { ok: false, status: 500, data: "模型服务暂时不可用" };
        return { ok: true, status: 200, data: {} };
      },
      del: async () => ({ ok: true, status: 200, data: {} }),
      request: async () => ({ ok: true, status: 200, data: {} }),
      onEvent: (callback: (event: unknown) => void) => {
        const listener = (event: Event) => callback((event as MessageEvent).data);
        events.addEventListener("engine", listener);
        return () => events.removeEventListener("engine", listener);
      },
      emit: (event: unknown) => events.dispatchEvent(new MessageEvent("engine", { data: event })),
      setTheme: async () => ({ ok: true }),
      listTasks: async () => tasks,
      createTask: async (input: any) => {
        const waiting = input.goal.includes("approval");
        const task = {
          ...input,
          id: `task-${tasks.length + 1}`,
          status: waiting ? "waiting_permission" : "queued",
          plan: [],
          planVersion: 1,
          maxReplans: input.maxReplans ?? 1,
          acceptanceCriteria: input.acceptanceCriteria ?? [],
          usage: { steps: 0, tokens: 0, cost: 0, durationMs: 0 },
          checkpoint: {
            planVersion: 1,
            completedStepIds: [],
            updatedAt: Date.now(),
            pendingPermission: waiting ? { id: "permission-1", permission: "bash", patterns: ["npm test"] } : undefined,
          },
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        tasks.unshift(task);
        return task;
      },
      pauseTask: async (id: string) => ({ ...tasks.find((task) => task.id === id), status: "paused" }),
      resumeTask: async (id: string) => ({ ...tasks.find((task) => task.id === id), status: "running" }),
      cancelTask: async (id: string) => ({ ...tasks.find((task) => task.id === id), status: "cancelled" }),
      decideTask: async (id: string, action: string, _body: any) => {
        const task = tasks.find((item) => item.id === id);
        const updated = { ...task, status: action === "reject" ? "cancelled" : "running", checkpoint: { ...task.checkpoint, pendingPermission: undefined } };
        tasks.splice(tasks.indexOf(task), 1, updated);
        return updated;
      },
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
      posts,
    };
    (window as any).agent = agent;
  });
});

test("autonomous task permission can be approved from the task page", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "任务", exact: true }).click();
  await page.getByPlaceholder("任务标题").fill("Approval task");
  await page.getByPlaceholder("目标与完成条件").fill("approval required");
  await page.getByRole("button", { name: "创建并运行" }).click();
  await expect(page.getByText("等待授权：bash")).toBeVisible();
  await page.getByRole("button", { name: "允许一次", exact: true }).click();
  await expect(page.getByText("等待授权：bash")).toHaveCount(0);
});

test("runtime views render and autonomous task creation works", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText("Lian code", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "任务", exact: true }).click();
  await expect(page.getByRole("heading", { name: "自主任务", exact: true })).toBeVisible();
  await page.getByPlaceholder("任务标题").fill("Smoke task");
  await page.getByPlaceholder("目标与完成条件").fill("Verify the runtime UI");
  await page.getByRole("button", { name: "创建并运行" }).click();
  await expect(page.getByRole("heading", { name: "Smoke task", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "记忆", exact: true }).click();
  await expect(page.getByRole("heading", { name: "长期记忆", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "索引当前项目" }).click();
  await expect(page.getByText(/索引完成/)).toBeVisible();

  for (const [label, heading] of [
    ["MCP", "MCP"],
    ["技能", "技能"],
    ["子 Agent", "子 Agent"],
    ["可观测性", "运行可观测性"],
    ["设置与数据", "设置与数据"],
  ] as const) {
    await page.getByRole("button", { name: label, exact: true }).click();
    await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
  }

  // 按钮内含 Ctrl+K 提示，可访问名不是精确文本
  await expect(page.getByRole("button", { name: /打开命令面板/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "查看引擎状态", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "可观测性", exact: true })).toHaveCount(1);
});

test("chain mode is reachable from navigation and by deep link", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 920 });
  await page.goto("/?view=chain");
  await expect(page.getByRole("button", { name: "链路", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "链路库", exact: true })).toBeVisible();

  await page.goto("/");
  await page.getByRole("button", { name: "链路", exact: true }).click();
  await expect(page.getByRole("heading", { name: "链路库", exact: true })).toBeVisible();
});

test("chat layout follows window size and inspector collapses", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 920 });
  await page.goto("/");
  await expect(page.getByPlaceholder(/输入消息/)).toBeVisible();
  await expect(page.getByRole("button", { name: "压缩上下文", exact: true })).toHaveCount(0);
  await expect(page.locator("footer").filter({ hasText: "sidecar connected" }).getByText("demo", { exact: true })).toHaveCount(0);

  // 收起后 aria-hidden=true 会从可访问性树移除，role 查询不再命中；用 CSS 定位
  const inspector = page.locator('aside[aria-label="右侧面板"]');
  const main = page.locator("main");
  const before = await main.boundingBox();
  await page.getByRole("button", { name: "收起右侧栏", exact: true }).first().click();
  await expect(inspector).toHaveAttribute("aria-hidden", "true");
  await expect.poll(async () => (await main.boundingBox())?.width ?? 0).toBeGreaterThan(before?.width ?? 0);
  await page.getByRole("button", { name: "展开右侧栏", exact: true }).click();
  await expect(inspector).toHaveAttribute("aria-hidden", "false");

  await page.setViewportSize({ width: 1120, height: 760 });
  // 窄窗口下右侧栏自动收起（主区宽度随视口变化，不能拿 1440 的宽度做增长断言）
  await expect(inspector).toHaveAttribute("aria-hidden", "true");
  const composer = await page.getByPlaceholder(/输入消息/).boundingBox();
  expect(composer, `composer 应可见: ${JSON.stringify(composer)}`).not.toBeNull();
  expect(composer!.x, `composer 位置: ${JSON.stringify(composer)}`).toBeGreaterThanOrEqual(300);
  expect(composer!.x + composer!.width).toBeLessThanOrEqual(1120);
});

test("file panel previews markdown and csv from the side panel", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 920 });
  await page.goto("/");
  const panel = page.getByRole("complementary", { name: "右侧面板" });
  await panel.getByRole("button", { name: "文件面板", exact: true }).click();
  await expect(panel.getByText("readme.md", { exact: true })).toBeVisible();
  await expect(panel.getByText("report.csv", { exact: true })).toBeVisible();

  await panel.getByText("readme.md", { exact: true }).click();
  await expect(panel.locator(".md-body h1")).toHaveText("预览标题");
  await panel.getByRole("button", { name: "返回文件列表" }).click();

  await panel.getByText("report.csv", { exact: true }).click();
  await expect(panel.locator("th").first()).toHaveText("名称");
  await expect(panel.locator("td", { hasText: "苹果" })).toHaveCount(1);

  await expect(panel.getByRole("button", { name: "浏览器面板", exact: true })).toBeVisible();
});

test("send failures expose retry, reminder and abort feedback", async ({ page }) => {
  await page.goto("/");
  const input = page.getByPlaceholder(/输入消息/);
  await input.fill("请检查这个项目");
  await page.getByRole("button", { name: "发送", exact: true }).click();
  await expect(page.getByText("模型服务暂时不可用", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "重试上一条", exact: true })).toBeVisible();

  await page.evaluate(() => {
    const engine = (event: unknown) => (window as any).agent.emit({ type: "engine.event", properties: { event } });
    engine({ type: "session.error", properties: { sessionID: "ses_0123456789ab", error: { data: { message: "连接中断，请重试" } } } });
    engine({ type: "session.status", properties: { sessionID: "ses_0123456789ab", status: { type: "busy" } } });
  });
  const alert = page.getByRole("alert").filter({ hasText: "连接中断，请重试" });
  await expect(alert).toContainText("连接中断，请重试");
  await expect(alert.getByRole("button", { name: "终止", exact: true })).toBeVisible();
  await alert.getByRole("button", { name: "终止", exact: true }).click();
  await expect.poll(async () => page.evaluate(() => (window as any).agent.posts.some((call: any) => call.path.endsWith("/abort")))).toBe(true);
  await alert.getByRole("button", { name: "提醒", exact: true }).click();
  await expect(page.getByText(/提醒已记录/)).toBeVisible();

  await page.evaluate(() => {
    (window as any).agent.emit({ type: "engine.event", properties: { event: { type: "session.status", properties: { sessionID: "ses_0123456789ab", status: { type: "idle" } } } } });
  });
  await alert.getByRole("button", { name: "重试", exact: true }).click();
  await expect.poll(async () => page.evaluate(() => (window as any).agent.posts.filter((call: any) => call.path.endsWith("/message")).length)).toBeGreaterThan(1);
});
