import { expect, test } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { chatInput, closeApp, createSandbox, diagnose, launchApp, waitForReady } from "./helpers";

test("右侧文件面板能真实预览项目内的 markdown", async () => {
  const sandbox = createSandbox();
  fs.writeFileSync(path.join(sandbox.projectDir, "readme.md"), "# 预览标题\n\n正文一行。\n", "utf8");

  const { app, page, mainLogs } = await launchApp(sandbox);
  try {
    await waitForReady(page);

    const panel = page.getByRole("complementary", { name: "右侧面板" });
    await panel.getByRole("button", { name: "文件面板", exact: true }).click();
    await expect(panel.getByText("readme.md", { exact: true })).toBeVisible({ timeout: 60_000 });

    await panel.getByText("readme.md", { exact: true }).click();
    await expect(panel.locator(".md-body h1")).toHaveText("预览标题", { timeout: 60_000 });
  } catch (error) {
    throw new Error(`${String(error)}\n\n${await diagnose(sandbox, page)}\n\n主进程日志:\n${mainLogs.join("")}`);
  } finally {
    await closeApp(app);
  }
});

test("链路库在真实 Electron + IPC 下可打开并读取数据", async () => {
  const sandbox = createSandbox();
  const { app, page, mainLogs } = await launchApp(sandbox);
  try {
    await waitForReady(page);

    await page.getByRole("button", { name: "链路", exact: true }).click();
    await expect(page.getByRole("heading", { name: "链路库" })).toBeVisible({ timeout: 30_000 });

    const library = await page.evaluate(async () => {
      const bridge = (window as unknown as { agent: { listChains: () => Promise<unknown> } }).agent;
      return bridge.listChains();
    }) as { assets: unknown[]; drafts: unknown[]; versions: unknown[]; runs: unknown[] };
    expect(library.assets).toEqual([]);
    expect(library.drafts).toEqual([]);
    expect(library.versions).toEqual([]);
    expect(library.runs).toEqual([]);
    await expect(page.getByText("还没有固定链路")).toBeVisible();
  } catch (error) {
    throw new Error(`${String(error)}\n\n${await diagnose(sandbox, page)}\n\n主进程日志:\n${mainLogs.join("")}`);
  } finally {
    await closeApp(app);
  }
});

test("专家库能读取内置专家并带入会话选择器", async () => {
  const sandbox = createSandbox();
  const { app, page, mainLogs } = await launchApp(sandbox);
  try {
    await waitForReady(page);

    await page.getByRole("button", { name: "专家", exact: true }).click();
    await expect(page.getByRole("heading", { name: "专家", exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/公文写作专家/).first()).toBeVisible({ timeout: 30_000 });

    await page.getByRole("button", { name: "使用", exact: true }).first().click();
    await expect(page.getByTitle("选择专家、团队或 Agent 模式")).toHaveValue(/^expert:/, { timeout: 30_000 });
    await expect(page.getByPlaceholder(/输入消息/)).toBeVisible();
  } catch (error) {
    throw new Error(`${String(error)}\n\n${await diagnose(sandbox, page)}\n\n主进程日志:\n${mainLogs.join("")}`);
  } finally {
    await closeApp(app);
  }
});

test("专家团队可创建并带入会话选择器", async () => {
  const sandbox = createSandbox();
  const { app, page, mainLogs } = await launchApp(sandbox);
  try {
    await waitForReady(page);

    await page.evaluate(async () => {
      const bridge = (window as unknown as {
        agent: {
          saveExpertTeam: (input: Record<string, unknown>) => Promise<unknown>;
        };
      }).agent;
      await bridge.saveExpertTeam({
        id: "e2e-team",
        name: "E2E 团队",
        description: "端到端测试团队",
        category: "general",
        leaderExpertId: "code-review",
        memberExpertIds: ["gov-writing"],
        instructions: "负责人拆题，成员执行。",
        enabled: true,
      });
    });

    await page.getByRole("button", { name: "专家", exact: true }).click();
    await page.getByRole("button", { name: /^团队/ }).click();
    await expect(page.getByText(/E2E 团队/).first()).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: "使用", exact: true }).first().click();
    await expect(page.getByTitle("选择专家、团队或 Agent 模式")).toHaveValue(/^team:/, { timeout: 30_000 });
  } catch (error) {
    throw new Error(`${String(error)}\n\n${await diagnose(sandbox, page)}\n\n主进程日志:\n${mainLogs.join("")}`);
  } finally {
    await closeApp(app);
  }
});

test("引擎请求授权后能在界面批准并回传到 sidecar", async () => {
  const sandbox = createSandbox();
  const { app, page, mainLogs } = await launchApp(sandbox);
  try {
    await waitForReady(page);

    await chatInput(page).fill("trigger approval");
    await page.keyboard.press("Enter");

    await expect(page.getByText("等待授权：bash")).toBeVisible({ timeout: 90_000 });
    await page.getByRole("button", { name: "允许一次", exact: true }).click();

    // 批准后应回到引擎：日志里出现权限回复请求，且提示条消失。
    await expect
      .poll(
        () => {
          const logPath = path.join(sandbox.userData, "fake-sidecar.log");
          if (!fs.existsSync(logPath)) return false;
          return /POST \/session\/[^/]+\/permissions\//.test(fs.readFileSync(logPath, "utf8"));
        },
        { timeout: 60_000 },
      )
      .toBe(true);

    await expect(page.getByText("等待授权：bash")).toHaveCount(0, { timeout: 30_000 });
  } catch (error) {
    throw new Error(`${String(error)}\n\n${await diagnose(sandbox, page)}\n\n主进程日志:\n${mainLogs.join("")}`);
  } finally {
    await closeApp(app);
  }
});
