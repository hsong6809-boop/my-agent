# 1.2 验证记录

> 环境：Windows / Node 26.13.1 / npm 11.20.0 / JDK 17 (Microsoft jdk-17.0.19) / Git Bash / Edge（E2E 本地执行器）
>
> 记录时间：2026-11-30（工作区整理与最终回归）
>
> 说明：本文件只记录实际执行过的命令，不把设计目标写成已通过结果

## 0. 最新检查点（2026-11-30 工作区整理与最终回归）

### 工作区整理

- 从 `stash@{0}` 恢复被重置的 55 个已修改文件，原 stash 保留未删除。
- 修复 Chain Map 子流程默认输入封装和取消 rejection，`chain-mode` 21/21 通过。
- `.zcode/` 与根目录 `ui*.xml` 加入 `.gitignore`，原有忽略规则保留。
- E2E 首次复用了旧 Vite 服务，4 条均加载到其它工作树；改用 `CI=1 E2E_PORT=5187` 冷启动后 4/4 通过。

### Windows NSIS 安装包与安装验证（2026-11-30）

- 基线提交：`2162ac3`。
- 常规 `electron-builder` 依赖扫描在当前工作区超时；改用完整 Electron 运行时 + 当前 `resources/app` 的 prepackaged 方式生成 NSIS。
- 安装包：`release-current/lian code Setup 1.1.0.exe`，大小 `301718747` 字节。
- SHA-256：`f01e2064e5fe133bd556f44f4d99e8f04350aa35beb5d9777ee50d69687108eb`。
- SHA-512：`66fd1c6b20be3d71d4f1b837ced5a833f77f5643f09b4484a5b225dc2b2878b361f6489a7e6fb875915c398bbd10fa924207a08ce2fec326dd99ef4968773c5f`。
- 静默安装退出码 `0`，安装路径：`%LOCALAPPDATA%\Programs\lian code`，版本 `1.1.0.0`。
- 安装后的 `app-services.js`、`workflows/runner.js`、`skill-market.js`、preload、shared constants 和 renderer `index.html` 与当前提交逐文件 SHA-256 匹配。
- `selfsigned` 与 `better-sqlite3` Windows x64 原生模块均存在；启动应用后窗口标题为 `lian code`，冒烟通过后正常关闭。
- 未执行：升级覆盖演练、卸载、N-1 数据回滚、真实 Electron/preload/fake-sidecar E2E。

### 独立审计（只读代理 + 复现脚本）

对本轮全部改动做了逐文件审计，输出 3 个 P0 / 7 个 P1 / 若干 P2，全部经实际复现脚本确认。已修复项：

- **P0-1 证书 IP SAN 编码错误**：`tls-certificate.js` 用 `{ type: 7, value }` 生成出 `IP Address:<invalid>`，`load()` 的 `checkIP` 永远失败 → 每次启动重签证书、指纹漂移、已配对手机永久失配。改为 `{ type: 7, ip }`，新增 `tests/unit/mobile-tls.test.js`（3 个测试：同 hosts 两次调用指纹一致、hosts 变化才重签、规范化/非法主机拒绝）。
- **P0-2 工作流人工重试完全失效**：`retryWorkflowRun` 从未把 run 从 failed 拉回 recovering（`_runLoop` 对 failed 直接返回）、不清节点运行期字段（launchKey/childTaskId/inputSnapshot 等会导致重试走"恢复旧任务"分支并状态机报错）、不覆盖 fail-fast 连带 cancelled 的兄弟、不释放残留预占。已重写：run → recovering，所有 failed+cancelled 节点重置为 pending 并清空运行期字段，释放 reserved 预占；新增服务级回归测试（失败 → 人工重试 → 尝试号 2 → 成功，且无 `workflow.node.recovered`）。
- **P0-3 Android 不可信输入崩溃**：QR/深链 host、port 未校验，非法 URL 的 `IllegalArgumentException` 不在捕获范围（深链对外导出可被任意应用触发；mDNS IPv6 链路地址也会触发）。已修：QrParser 校验 port 1–65535、host 仅 IPv4/DNS 名、任一参数解码失败整体拒绝；DesktopApi 把 request 构造纳入 try 并捕获 IllegalArgumentException；mDNS 发现只接受 IPv4。
- **P1-1 launch 窗口取消泄漏子任务**：取消发生在 launcher 未返回期间时，已创建的子任务无人取消。已修：对晚到 launch 结果检测 aborted/stopping 并补取消；新增回归测试。
- **P1-2 needs_confirmation 不回收在飞任务**：run 进入待确认后兄弟节点仍继续写状态、子任务继续运行。已修：`_markNeedsConfirmation` 先 stoppingRuns + 取消在飞 entry；`confirmWorkflowRun` 将其余未完成节点置 cancelled 并释放预占；新增回归测试（断言取消调用、无后续 succeeded 写入）。
- **P1-3 启动重试无法恢复 manager.init 失败**：`ProjectManager.init` 曾把 `{ok:false}` 永久缓存。已修：失败不再缓存 + `reinit()`；`engine.start` 阶段检测失败后重新初始化。
- **P1-4 工作流恢复时机过早**：`recoverWorkflowRuns` 从 `engine.contract` 移到 `ready` 阶段（默认模型目录与 sidecar 重绑之后）。
- **P1-5 导入定义不可见**：`createWorkflow` 未指定 status 时默认 `active`。
- **P1-6 Android pin host 大小写**：`Https.pinned` 统一小写 host 后再构造 CertificatePinner（OkHttp URL host 会小写化，大小写不一致会让 pin 静默跳过）。
- **P1-7 confirm/retry 写回竞态**：两处 updateRun 增加 `expectedStatus + expectedEventSeq` CAS，冲突转 409 友好错误。
- **P2 快修**：StartupPanel 顶层状态含 `running`（计时器恢复）、事件去重改 `(attemptId, seq)`；WorkflowsPage 事件按 seq 累积、终态停止轮询、disabled 文案可识别；`skillMarketSources` 返回真实摘要字段；LAN 警告与设置页文案改为 HTTPS；`withDeadline` 超时不产生 unhandled rejection；driver 结束后清理 cancel/stop 标记；renderer boot 整体兜底；d.ts 类型对齐（MobilePairing/SkillMarketSource/StartupSnapshot/configureRemoteAccess）。

未修（记录为已知限制，不影响本轮验收）：`getSettings()` 仍向渲染层返回 remote token（本机可信渲染层）；watchdog 为整 attempt 120s 而非阶段级；mobile-hub 手动配对路径失败次数未按码累计；SSE 背压/客户端上限；SkillsPage 操作轮询不可取消；`xlsx` 依赖有 high 级 advisory 且 npm 无 fix（预存在）。

### 审计后验证（2026-11-29，历史记录）

- `npm run typecheck`：通过。
- `npm run lint`：通过（0 警告）。
- `npm run test:unit`：**41 文件 / 393 测试全部通过**。
- `npm run test:e2e`：4/4 通过（系统 Edge，`CI=1 E2E_PORT=5187` 冷启动）。
- `npm run build`：通过。
- Android `:app:testDebugUnitTest`：`SecurityPolicyTest` **13/13**（新增非法 port/host/畸形编码用例）。
- 桌面 TLS + QR 指纹往返冒烟：HTTPS 强制、无凭据 401、明文 HTTP 被拒、QR v2 指纹与网关一致（此前执行，修复后由单测持续覆盖）。
- `npm run scan:secrets`：通过。
- `npm audit --omit=dev --registry=https://registry.npmjs.org`：1 high（`xlsx`，npm 无修复版本，预存在）。

## 0.1 上一检查点（2026-11-29 最终回归，已被本节取代）

### `npm run typecheck`

结果：通过（renderer tsc + main tsc，无错误）。

### `npm run lint`

结果：通过，0 错误 0 警告。

说明：曾出现 1127 个"错误"，定位为 eslint 扫到 `android/app/build/reports`（Gradle 测试报告）与 `prototypes/chain-workspace/dist` 构建产物，已在 `eslint.config.js` ignores 增加 `android/**`、`prototypes/**`，并非源码问题。

### `npm run test:unit`

结果：全部通过。

```text
Test Files  39 passed (39)
Tests       365 passed (365)
```

对比本轮起点（33 文件/282 测试）与本轮中期（38/344）。本轮新增/扩展：startup-coordinator 14、workflow-runner 10、mobile-mdns 2、workflow 装配 e2e 2、TLS/mobile 扩展 3、Android 侧 10（另列），其余为既有文件。

过程中唯一失败为 preload 契约测试的 API 清单过期（新增 25 个 bridge 方法），已同步更新后通过。

### `npm run build`

结果：renderer 构建通过（16.43s，含 StartupPanel/SkillsPage 市场视图/WorkflowsPage 与 reduced-motion）。

提示（既有，非本轮引入）：存在大于 500 KiB 的 chunk。

### `npm run test:e2e`（renderer E2E，首次真正执行并通过）

结果：4/4 通过（11.9s）。

执行方式：

```text
E2E_PORT=5174 \
PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH="C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" \
npm run test:e2e
```

背景与修正：

- Playwright 官方浏览器未装成：Playwright 1.58 需要 Chrome for Testing 145（`builds/cft/...`），npmmirror 镜像不托管该路径（404）；官方 CDN 下载多次停滞（下载任务 20 分钟无字节增长后终止）。因此本地用系统 Edge 作为 Chromium 兼容执行器（配置已支持 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`）。CI 必须在有正常网络的机器上 `npx playwright install chromium`。
- 首次运行发现 5173 端口被 `.worktrees/chain-mode` 的 vite 占用，E2E 测到了另一个 worktree 的应用；`playwright.config.ts` 增加 `E2E_PORT` 覆盖并把 webServer 移到独立端口，`reuseExistingServer: !process.env.CI`。
- 用例与当前 UI 漂移修正 3 处：
  1. 命令面板按钮可访问名含 "Ctrl+K"，`exact: true` 改为正则；
  2. 右侧栏收起后 `aria-hidden=true` 会从可访问性树移除，role 查询改 CSS `aside[aria-label="右侧面板"]`；
  3. E2E 假桥把事件直接 emit，而真实管线要求 `{type:"engine.event", properties:{event}}` 包装（session.error/session.status 断言依赖此）；
  4. 布局用例删除了"视口变窄后主区变宽"这一逻辑错误断言（保留 inspector 自动收起与 composer 边界断言）。

### 专项（本轮逐项执行，均通过）

- `startup-coordinator.test.js`：14/14。
- `workflow-models.test.js`：22/22；`workflow-runner.test.js`：10/10。
- mobile/TLS：`mobile-bridge` + `mobile-mdns` + `reliability-app-services` + `remote-gateway` 35/35（含 HTTPS 网关真实请求 401、QR v2、mDNS TXT v2、LAN 强制 HTTPS）。
- `reliability-app-services` 终态 6/6，含 workflow 端到端装配（定义→运行→子任务→依赖注入→succeeded）。
- 技能市场 + IPC：63/63。
- `reliability-window-preload`：6/6（契约清单含新 API）。

### Android

`JAVA_HOME=<JDK17> ./gradlew :app:testDebugUnitTest`（android/）：通过。

- `SecurityPolicyTest`：10/10（QrParser v2 严格策略 + SPKI pin 转换）。
- Kotlin daemon 出现一次 "terminated unexpectedly on startup attempt #1" 警告后重试成功，exit 0。
- APK 构建/设备 smoke 未执行。

### 工具链

- Electron 二进制：`ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node node_modules/electron/install.js` → `npx electron --version` 输出 `v45.5.0`。
- Playwright：官方 CFT 包未获取（见上）；本地 E2E 以 Edge 通过。

### 未执行（保持未验证状态）

- 真实 Electron + preload + fake sidecar E2E。
- Android debug APK 构建、模拟器/真机配对 smoke。
- Windows NSIS 安装/升级/卸载/N-1 回滚。
- 真实 opencode 契约、固定模型 eval、覆盖率阈值。
- SM-01～10 / ST-01～10 / WF-01～12 正式验收记录。

## 1. 历史检查点（第一次，2026-11-29 上午）

首轮实施记录（npm ci 工具链问题、StartupCoordinator 4 个类型错误、workflow-models 2 个失败、Chromium 120s 超时等）已在第二轮全部解决：类型错误修复、状态机与 Ajv 修正（22/22）、Electron 安装、Android 改造+测试、E2E 环境搭建。早期基线 `npm run check` 29 文件/202 测试，与本轮记录合并理解。

## 2. 仍未验证的能力边界（如实声明）

- Workflow runner 的真实引擎行为只被 fake launcher/queryTask 覆盖；与真实 opencode 子任务的集成未验证。
- 技能市场只验证到服务层、IPC 契约与 UI 编译；生产官方源未配置，真实 HTTPS 下载/验签/安装未执行。
- 启动协调器的阶段 handler 在单测中用假 manager 覆盖；真实引擎下 ST-01～10 未验收；StartupPanel 仅被 E2E 冒烟覆盖（fake ready 快速成功路径）。
- Android 的 OkHttp 指纹绑定逻辑有纯 JVM 测试，但未在真机对真实 HTTPS 网关做配对验证。
- 发布链路（NSIS/N-1）完全未动；提交状态以 Git 历史为准。
