import { _electron as electron, type ElectronApplication, type Page } from "@playwright/test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const ROOT = path.resolve(__dirname, "../..");
export const FAKE_ENGINE = path.join(ROOT, "tests", "e2e", "fixtures", "fake-sidecar.js");

export interface Sandbox {
  userData: string;
  projectDir: string;
  engineStore: string;
  portFile: string;
  freeSessionDir: string;
}

/**
 * 每个用例一套独立沙箱：userData 与项目目录都用临时目录，
 * 绝不触碰真实用户数据（MY_AGENT_SMOKE_DIR 见 src/main/index.js）。
 */
export function createSandbox(): Sandbox {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "lian-e2e-user-"));
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "lian-e2e-proj-"));
  const engineStore = path.join(userData, "fake-sidecar-store.json");
  const portFile = path.join(userData, "fake-sidecar.port");
  const freeSessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "lian-e2e-free-"));

  fs.writeFileSync(
    path.join(userData, "config.json"),
    JSON.stringify({ version: 1, engine: { path: FAKE_ENGINE } }, null, 2),
    "utf8",
  );

  return { userData, projectDir, engineStore, portFile, freeSessionDir };
}

export interface LaunchedApp {
  app: ElectronApplication;
  page: Page;
  sandbox: Sandbox;
  consoleErrors: string[];
  mainLogs: string[];
}

export async function launchApp(sandbox: Sandbox): Promise<LaunchedApp> {
  const packaged = process.env.ELECTRON_E2E_PACKAGED === "1";
  const consoleErrors: string[] = [];
  const mainLogs: string[] = [];

  const app = await electron.launch({
    ...(packaged
      ? { executablePath: path.join(ROOT, "release", "win-unpacked", "lian code.exe") }
      : { args: [ROOT] }),
    env: {
      ...process.env,
      MY_AGENT_SMOKE: "1",
      MY_AGENT_SMOKE_DIR: sandbox.userData,
      MY_AGENT_SMOKE_HEADLESS: "1",
      MY_AGENT_PROJECT: sandbox.projectDir,
      // 默认自由会话目录是 ~/MyAgent/工作台，不隔离会读到真实用户会话
      MY_AGENT_FREE_SESSION_DIR: sandbox.freeSessionDir,
      FAKE_SIDECAR_STORE: sandbox.engineStore,
      FAKE_SIDECAR_LOG: path.join(sandbox.userData, "fake-sidecar.log"),
      FAKE_SIDECAR_PORT_FILE: sandbox.portFile,
    },
  });

  app.process().stdout?.on("data", (chunk) => mainLogs.push(String(chunk)));
  app.process().stderr?.on("data", (chunk) => mainLogs.push(String(chunk)));

  const page = await app.firstWindow();
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => consoleErrors.push(String(error)));
  await page.waitForLoadState("domcontentloaded");

  return { app, page, sandbox, consoleErrors, mainLogs };
}

export function chatInput(page: Page) {
  return page.getByPlaceholder(/输入消息/);
}

/**
 * Electron 退出是异步的，连续用例里上一个实例没退干净会干扰下一个启动。
 * 正常关闭超时后连进程树一起强杀（sidecar 是子进程，只杀父进程会留下孤儿）。
 */
export async function closeApp(app: ElectronApplication) {
  const proc = app.process();
  await app.close().catch(() => {});
  if (proc.exitCode !== null) return;

  const exited = new Promise<void>((resolve) => {
    proc.once("exit", () => resolve());
  });
  const forced = new Promise<void>((resolve) => {
    setTimeout(() => {
      if (proc.exitCode === null && proc.pid) {
        try {
          execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], { stdio: "ignore" });
        } catch {
          /* 进程可能刚好自己退出 */
        }
      }
      resolve();
    }, 5_000);
  });

  await Promise.race([exited, forced]);
}

/**
 * 主进程启动链较长（引擎契约 → MCP → 会话目录）。
 * 输入框在启动阶段就已渲染，不能当作就绪信号；必须等引擎真正连上，
 * 否则会在 sidecar 未就绪时发消息，表现为首次运行超时、重试才通过。
 */
export async function waitForReady(page: Page) {
  await chatInput(page).waitFor({ state: "visible", timeout: 120_000 });
  await page.getByText(/已连接/).first().waitFor({ state: "visible", timeout: 120_000 });
}

/** 失败时把引擎侧收到的请求和页面可见文本一起带出来，避免只有一句 hope-visible 报错。 */
export async function diagnose(sandbox: Sandbox, page: Page): Promise<string> {
  const logPath = path.join(sandbox.userData, "fake-sidecar.log");
  const engineLog = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "(fake sidecar 未收到任何请求)";
  const bodyText = await page
    .evaluate(() => document.body.innerText)
    .catch(() => "(取不到页面文本)");
  return `--- fake sidecar 日志 ---\n${engineLog.trim() || "(空)"}\n--- 页面文本 ---\n${String(bodyText).slice(0, 2000)}`;
}

/** fake sidecar 启动后会把实际端口写进文件，断线场景需要它来主动打掉进程。 */
export async function readSidecarPort(sandbox: Sandbox, timeoutMs = 30_000): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(sandbox.portFile)) {
      const raw = fs.readFileSync(sandbox.portFile, "utf8").trim();
      if (raw) return Number(raw);
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("fake sidecar 未写出端口文件，主进程可能还没拉起 sidecar");
}
