import { expect, test } from "@playwright/test";
import fs from "node:fs";
import {
  chatInput,
  closeApp,
  createSandbox,
  diagnose,
  launchApp,
  readSidecarPort,
  waitForReady,
} from "./helpers";

test("sidecar 崩溃后主进程重启并恢复收发", async () => {
  const sandbox = createSandbox();
  const { app, page, mainLogs } = await launchApp(sandbox);
  try {
    await waitForReady(page);

    await chatInput(page).fill("before crash");
    await page.keyboard.press("Enter");
    await expect(page.getByText(/fake reply: before crash/)).toBeVisible({ timeout: 60_000 });

    const firstPort = await readSidecarPort(sandbox);
    const killed = await fetch(`http://127.0.0.1:${firstPort}/__shutdown`, { method: "POST" }).catch(
      () => null,
    );
    expect(killed?.ok ?? false).toBe(true);

    // 崩溃后主进程应自行重新拉起 sidecar。断言落在"还能不能收发"上，
    // 不比对端口：findFreePort 有可能把同一端口再分配回来，端口相同不等于没重启。
    await expect
      .poll(
        async () => {
          const port = await readSidecarPort(sandbox, 2_000).catch(() => 0);
          if (!port) return false;
          const response = await fetch(`http://127.0.0.1:${port}/provider`, {
            headers: { Authorization: `Basic ${Buffer.from("opencode:unused").toString("base64")}` },
          }).catch(() => null);
          // 端口有新进程在听就说明已重建（认证失败也算活着）
          return Boolean(response) && response?.status !== undefined;
        },
        { timeout: 90_000 },
      )
      .toBe(true);

    await chatInput(page).fill("after recovery");
    await page.keyboard.press("Enter");
    await expect(page.getByText(/fake reply: after recovery/)).toBeVisible({ timeout: 90_000 });
  } catch (error) {
    throw new Error(`${String(error)}\n\n${await diagnose(sandbox, page)}\n\n主进程日志:\n${mainLogs.join("")}`);
  } finally {
    await closeApp(app);
  }
});

test("退出后重启仍能看到上一轮会话内容", async () => {
  const sandbox = createSandbox();

  const first = await launchApp(sandbox);
  try {
    await waitForReady(first.page);
    await chatInput(first.page).fill("persist me");
    await first.page.keyboard.press("Enter");
    await expect(first.page.getByText(/fake reply: persist me/)).toBeVisible({ timeout: 60_000 });
  } finally {
    await closeApp(first.app);
  }

  expect(fs.existsSync(sandbox.engineStore), "引擎侧应留下会话存档").toBe(true);
  const stored = JSON.parse(fs.readFileSync(sandbox.engineStore, "utf8")) as {
    messages: Array<[string, unknown[]]>;
  };
  expect(stored.messages.length).toBeGreaterThan(0);

  const second = await launchApp(sandbox);
  try {
    await waitForReady(second.page);
    await expect(second.page.getByText(/fake reply: persist me/)).toBeVisible({ timeout: 90_000 });
  } catch (error) {
    throw new Error(
      `${String(error)}\n\n${await diagnose(sandbox, second.page)}\n\n主进程日志:\n${second.mainLogs.join("")}`,
    );
  } finally {
    await closeApp(second.app);
  }
});
