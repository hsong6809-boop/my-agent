# 1.2 验证记录

> 环境：Windows 11 / Node 26.13.1 / npm 11.20.0 / JDK 17 / Edge（renderer E2E）
>
> 更新时间：2026-12-01（最终 release gate 复验）
>
> 原则：只记录实际执行过的命令；未执行写 `NOT_RUN`，不把设计目标写成通过

## 0. 链路优化轮次（2026-12-01）

命令与结果（实际执行）：

- `npm run check`：通过（typecheck + lint + 51 个测试文件 / 555 项 + 生产 build）。
- `npm test`：51 个测试文件 / 555 项通过。
- `npm run test:e2e -- tests/e2e/chain-workspace.spec.ts`：7/7 通过（系统 Edge，`CI=1`，独立端口 5198）；覆盖链路库/能力卡/运行/设计/测试/固定、失败修复、取消确认、重启恢复确认、路径产物安全打开、重复等待表单重置、跨项目事件过滤。
- `npx playwright test -c playwright.electron.config.ts tests/e2e-electron/ui-flows.spec.ts`：3/3 通过；含真实主进程 + preload + IPC 的链路库打开、`listChains()` 空库断言。
- `npm run build`：通过；仍有既有大 chunk 警告。
- 本轮未运行：`npm run test:e2e:electron` 全量套件（仅运行 `ui-flows` 文件）；真实模型成功生成仍为 `BLOCKED`（外部 provider 地区限制/超时）。

### 0.0 历史 2026-12-01 优化后 `npm run check:release`

### 2026-12-01 优化后 `npm run check:release`

结果：通过（在系统 Edge 上运行 renderer E2E）。

- `npm run typecheck`：通过（renderer + main）。
- `npm run lint`：通过。
- `npm test`：**43 个文件 / 436 个测试全部通过**。
- `npm run test:e2e`：**6/6 通过**；`CI=1`、独立端口、系统 Edge。仍为 renderer + mock bridge，不覆盖 Electron/preload/sidecar。
- `npm run eval:agent`：通过；fixture success rate 2/3、retry attempts=2、engineCalls=5、safetyViolations=0。
- `npm run scan:secrets`：通过，扫描仓库文本文件。
- `npm run audit:deps`：官方 npm registry 返回 **0 vulnerabilities**；原 `xlsx` high 项已随依赖移除。
- `npm run sbom`：成功，基于 package-lock 生成 CycloneDX SBOM（本地产物被 `.gitignore` 排除）。
- `npm run build`：通过；移除 Excel 预览与按需加载主视图后，主 JS chunk 约 **1.10 MB / gzip 331 kB**，仍有其它演示/语言 chunk 超过 500 KiB 警告。
- `git diff --check`：通过；Git 仅报告既有 CRLF 转换提示。

### Renderer E2E

命令：

```powershell
$env:CI = "1"
$env:E2E_PORT = "5187"
$env:PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
npm run test:e2e
```

结果：**6/6 通过**。使用系统 Edge，冷启动独立 Vite 端口。新增自主任务审批与可观测性导航用例。该测试使用 mock `window.agent`，不启动 Electron 或真实 OpenCode。

### Android JVM

命令：

```powershell
cd android
.\gradlew.bat :app:testDebugUnitTest --no-daemon
```

结果：`BUILD SUCCESSFUL`；`SecurityPolicyTest` 报告 **13 个测试，0 failure，0 error**。Gradle 提示 compileSdk 35 高于当前 AGP 官方测试范围，属于警告，本次未阻断。

### Android debug APK

命令：

```powershell
cd android
.\gradlew.bat :app:testDebugUnitTest :app:assembleDebug --no-daemon --offline
```

结果：`BUILD SUCCESSFUL`；本轮从源码完成 compile、debug APK 打包和 JVM 测试。Gradle 对 AGP 8.5.2 + compileSdk 35 发出兼容性警告。没有安装到模拟器或真机，也没有验证真实 HTTPS 握手、SSE 重连与撤销。该命令未包含在随后 `npm run check:release` 中，作为独立 Android 验证记录。

### Agent 评测

- `npm run eval:agent`：通过，exit 0；fixture 任务成功率 2/3、retry attempts=2、engineCalls=5、safetyViolations=0。
- 复审修复回归：真实 OpenCode 1.3.13 只读 Agent 配置、独立验收会话、逐条验收检查与真实工具证据、验收/重规划预算、定时任务验收保留、验收权限会话路由、暂停/取消中止、本次工具调用证据绑定、无关/历史/空输出/混合消息证据拒绝、IPC 审批负向用例、评测精确路径/JSON 判定均通过。
- `npm run eval:agent:real`：真实 OpenCode 1.3.13 smoke 已执行，但未获得完整成功路径。`beam-free` 返回 403 地区不可用；`hungerg-free` 与 `mimo-v2.6-flash` 完成真实 `read` 工具调用后分别在任务预算内超时。报告记录了真实工具、模型、session、用量和 latency，结果均为 `passed=false`。

### 密钥与补丁

- `npm run scan:secrets`：通过。
- `git diff --check`：通过。

### 本轮未运行

- Playwright bundled Chromium 缺失；本轮以系统 Edge 完成 6/6 E2E。CI 应使用 `npx playwright install chromium` 下载锁定的浏览器。
- 真实 Electron + preload + fake-sidecar E2E：`NOT_RUN`。
- Android APK 已构建；模拟器/真机 HTTPS 配对、REST/SSE 重连与撤销 smoke：`NOT_RUN`。
- 1.2.0 NSIS 构建、安装、升级、卸载、N-1 回滚：`NOT_RUN`。
- 真实 OpenCode 完整成功路径：`BLOCKED`（此前真实模型 smoke 遇到地区限制/超时）。
- 官方技能市场生产源真实下载/验签/安装：`NOT_RUN`。

## 1. 历史 1.1.0 NSIS 安装演练

以下记录属于历史 1.1.0 产物，**不是 1.2.0 发布证据**。

- 基线提交：`2162ac3`。
- 常规 electron-builder 依赖扫描在当时工作区超时，改用完整 Electron 运行时和当前 `resources/app` 的 prepackaged 方式生成 NSIS。
- 较新安装包：`release-current/lian code Setup 1.1.0.exe`。
- 大小：`301718747` 字节。
- SHA-256：`f01e2064e5fe133bd556f44f4d99e8f04350aa35beb5d9777ee50d69687108eb`。
- SHA-512：`66fd1c6b20be3d71d4f1b837ced5a833f77f5643f09b4484a5b225dc2b2878b361f6489a7e6fb875915c398bbd10fa924207a08ce2fec326dd99ef4968773c5f`。
- 静默安装退出码 `0`，安装路径 `%LOCALAPPDATA%\Programs\lian code`，安装版本 `1.1.0.0`。
- 安装后的 `app-services.js`、Workflow runner、技能市场、preload、shared constants 和 renderer `index.html` 与当时提交逐文件 SHA-256 匹配。
- `selfsigned` 与 `better-sqlite3` Windows x64 原生模块存在；应用窗口启动冒烟通过后正常关闭。
- 未执行：升级覆盖、卸载、N-1 数据回滚、真实 Electron E2E。

另有一份较早的 1.1.0 安装包位于 `release/` 和 `release-1.1.0/`，大小 `285225345` 字节；与 `release-current` 不是同一构建。所有 `release*` 目录都未被 Git 跟踪。

## 2. 历史发布链路问题

- `release/latest.yml` 指向 `lian-code-Setup-1.1.0.exe`，实际文件名为 `lian code Setup 1.1.0.exe`。
- `release/` 当前不完整，`SHA256SUMS.txt` 仍引用已不存在的 `win-unpacked/resources/app.asar`。
- CI 已扩大 push 触发范围并新增 `check:release` 脚本入口；当前 workflow 运行相同的类型检查、lint、测试、E2E、fixture eval、密钥扫描、依赖审计、SBOM 与 build，但仍没有 NSIS/APK 打包、签名、安装升级、tag 发布或制品晋级 job。
- 没有代码签名证书和实际更新源，不能宣称自动更新可用。

## 3. 历史依赖审计

历史 `xlsx` 1 个 high advisory 已由用户批准移除 `xlsx` 依赖及 Excel 预览。本轮 `npm run audit:deps --registry=https://registry.npmjs.org` 新鲜结果为 0 vulnerabilities；`npm run sbom` 成功生成 lockfile 来源的 CycloneDX SBOM。

## 4. 验证边界

- Vitest 覆盖领域模型、存储、安全策略、服务装配和 fake sidecar，不覆盖真实 Electron 窗口。
- Playwright 只覆盖 renderer + mock bridge。
- Android JVM 只覆盖纯逻辑安全策略，不覆盖真机网络。
- 1.1.0 NSIS 只证明当时产物可安装并启动，不证明 1.2.0 可发布或可回滚。

## 5. 发布 manifest 模板

```text
version:
tag:
commit:
platform:
build_command:
verification_commands:
test_counts:
artifact_path:
sha256:
sha512:
signed: true|false
known_risks:
not_run:
```

只有 manifest 中每一项都有真实结果时，才把版本标记为已发布。
