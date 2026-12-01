import { expect, test } from "@playwright/test";
import { chatInput, closeApp, createSandbox, diagnose, launchApp, waitForReady } from "./helpers";

test("应用在真实主进程中启动并进入就绪态", async () => {
  const sandbox = createSandbox();
  const { app, page, consoleErrors, mainLogs } = await launchApp(sandbox);
  try {
    await waitForReady(page);
    expect(await app.evaluate(({ app: electronApp }) => electronApp.isPackaged)).toBe(
      process.env.ELECTRON_E2E_PACKAGED === "1",
    );
    expect(consoleErrors, `主进程日志:\n${mainLogs.join("")}`).toEqual([]);
  } finally {
    await closeApp(app);
  }
});

test("发送消息后能收到 sidecar 的回复", async () => {
  const sandbox = createSandbox();
  const { app, page, mainLogs } = await launchApp(sandbox);
  try {
    await waitForReady(page);
    await chatInput(page).fill("hello electron e2e");
    await page.keyboard.press("Enter");
    await expect(page.getByText(/fake reply: hello electron e2e/)).toBeVisible({ timeout: 90_000 });
  } catch (error) {
    throw new Error(`${String(error)}\n\n${await diagnose(sandbox, page)}\n\n主进程日志:\n${mainLogs.join("")}`);
  } finally {
    await closeApp(app);
  }
});
