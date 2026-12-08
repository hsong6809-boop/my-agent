import { defineConfig, devices } from "@playwright/test";

// 本机可能并行跑其它 worktree 的 vite（占用 5173）：E2E_PORT 可指定独立端口
const port = process.env.E2E_PORT ?? "5173";
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: "./tests/e2e",
  // 本机可能同时跑 Electron E2E/真实引擎，首屏加载偶尔超过 30s。
  timeout: 60_000,
  fullyParallel: false,
  use: {
    baseURL,
    headless: true,
    ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
      ? { launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } }
      : {}),
    ...devices["Desktop Chrome"],
  },
  webServer: {
    command: `npm run vite -- --host 127.0.0.1 --port ${port}`,
    url: baseURL,
    // 本地开发常有 vite 在跑：复用；CI 必须冷启动，避免测到陈旧服务
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
  projects: [{
    name: "chromium",
    use: {
      ...devices["Desktop Chrome"],
      ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
        ? { launchOptions: { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } }
        : {}),
    },
  }],
});
