import { defineConfig } from "@playwright/test";

/**
 * Electron E2E 与 renderer E2E 形态不同：这里启动的是真实主进程 + preload + IPC，
 * 渲染层走 app://bundle（读 src/renderer/dist），因此不需要 webServer。
 *
 * 前置：npm run build 先生成 renderer/dist。
 * 打包版验证：ELECTRON_E2E_PACKAGED=1 且已执行 npm run dist:dir。
 */
export default defineConfig({
  testDir: "./tests/e2e-electron",
  timeout: 180_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  // 涉及进程重启的用例（sidecar 崩溃、退出后重启）存在时序竞态，
  // 首次经历启动/关闭窗口期时偶发超时，允许一次重试。
  retries: 1,
  reporter: [["list"]],
  use: {
    trace: "retain-on-failure",
  },
});
