import { test } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { _electron as electron } from "@playwright/test";
import { ROOT, closeApp } from "./helpers";

/**
 * 真实 opencode 验收（默认跳过，避免 CI 依赖本机引擎/模型）。
 * 运行：REAL_ENGINE_SMOKE=1 npx playwright test -c playwright.electron.config.ts tests/e2e-electron/real-engine.spec.ts
 */
test.skip(process.env.REAL_ENGINE_SMOKE !== "1", "需要显式开启真实引擎验收");

async function waitForAgent(page: import("@playwright/test").Page, name: string, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    let result: { ok: boolean; data?: unknown; status?: number };
    try {
      result = await page.evaluate(async () => {
        const bridge = (window as unknown as { agent: { get: (path: string) => Promise<{ ok: boolean; data?: unknown; status?: number }> } }).agent;
        if (!bridge?.get) return { ok: false, status: 0 };
        return bridge.get("/agent");
      });
    } catch {
      // 启动阶段页面可能重载一次，等下一轮再取。
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      continue;
    }
    if (result.ok) {
      const names = (Array.isArray(result.data) ? result.data : []).map((item: { name?: string }) => item.name);
      if (names.includes(name)) return names;
      last = names.join(", ");
    } else {
      last = `HTTP ${result.status}`;
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`等待 agent ${name} 超时；当前：${last}`);
}

test("真实 opencode 能注册专家和专家团队", async () => {
  test.setTimeout(240_000);
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "lian-real-user-"));
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "lian-real-proj-"));
  const freeSessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "lian-real-free-"));
  fs.writeFileSync(
    path.join(userData, "config.json"),
    JSON.stringify({ version: 1, engine: { path: process.env.REAL_ENGINE_PATH || "D:\\OpenCode\\opencode-cli.exe" } }, null, 2),
    "utf8",
  );
  // 启动前播种团队，避免把「保存团队」触发的 sidecar 重启混进这次验收。
  fs.mkdirSync(path.join(userData, "experts"), { recursive: true });
  fs.writeFileSync(
    path.join(userData, "experts", "teams.json"),
    JSON.stringify({
      version: 1,
      teams: [{
        id: "smoke-team",
        name: "真实引擎验收团队",
        description: "验证 mode all 注册",
        category: "general",
        leaderExpertId: "code-review",
        memberExpertIds: ["gov-writing"],
        instructions: "负责人拆题，成员执行。",
        enabled: true,
        version: "1.0.0",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }],
    }, null, 2),
    "utf8",
  );

  const app = await electron.launch({
    args: [ROOT],
    env: {
      ...process.env,
      LIAN_USER_DATA_DIR: userData,
      MY_AGENT_PROJECT: projectDir,
      MY_AGENT_FREE_SESSION_DIR: freeSessionDir,
    },
  });
  const page = await app.firstWindow();
  page.on("pageerror", (error) => console.error("[real-engine pageerror]", error));
  try {
    await page.waitForLoadState("domcontentloaded");
    await page.waitForFunction(() => Boolean((window as unknown as { agent?: unknown }).agent), undefined, { timeout: 120_000 });
    await waitForAgent(page, "expert-gov-writing");
    await waitForAgent(page, "expert-code-review");
    await waitForAgent(page, "expert-team-smoke-team");

    // 再保存一个团队，验证真实 sidecar 重启后仍能就绪并重新注册 agent。
    await page.evaluate(async () => {
      const bridge = (window as unknown as { agent: { saveExpertTeam: (input: Record<string, unknown>) => Promise<unknown> } }).agent;
      await bridge.saveExpertTeam({
        id: "restart-team",
        name: "重启验收团队",
        description: "验证 sidecar restart",
        category: "general",
        leaderExpertId: "code-review",
        memberExpertIds: ["gov-writing"],
        instructions: "负责人拆题，成员执行。",
        enabled: true,
      });
    });
    await waitForAgent(page, "expert-team-restart-team");
  } finally {
    await closeApp(app);
  }
});
