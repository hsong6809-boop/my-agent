# 1.2 实施进度

> 记录时间：2026-11-30（工作区整理与最终回归）
>
> 当前状态：恢复顺序 1-5 + 生产装配 + UI + E2E 全部完成；已通过独立审计并修复 3 个 P0 / 7 个 P1
>
> 提交状态：以 Git 历史为准

## 0. 最新检查点（2026-11-30 工作区整理，下次从此恢复）

### 0.0 本轮整理

- 从 `stash@{0}` 恢复被重置的 55 个已修改文件，与现有新增文件配套；原 stash 保留未删除。
- 修复 Chain Map 子流程输入封装和取消 rejection，`chain-mode` 21/21 通过。
- `.zcode/` 与根目录 `ui*.xml` 加入 `.gitignore`，原有忽略规则保留。
- 最终回归：typecheck / lint / 41 文件 393 单元测试 / renderer E2E 4/4 / build / Android JVM 13/13 / secret scan 全部通过。
- E2E 必须冷启动独立端口；复用旧 Vite 服务会加载到其它工作树并造成假失败。

### 0.1 已确定决策（不变）

- Workspace：`D:\mimo code\my-agent` / `fix/full-review`，不新建 worktree，不清理既有未提交改动。
- 范围：完整 1.2；正式支持 Windows x64 + Android；内部未签名 NSIS/debug APK。
- 技能市场：自建唯一官方源，Ed25519 签名，默认关闭（`skills.market.enabled`）；源 URL/公钥经配置带外注入（`skills.market.sources`），私钥不生成、不提交。
- Android：HTTPS + SPKI SHA-256 指纹绑定；QR/mDNS v2；拒绝 HTTP、无指纹、v1 二维码。
- Workflow：`runtime.workflows.enabled` 默认关闭。

### 0.2 本轮已完成（按恢复顺序 1→5）

1. **StartupCoordinator 修复 + 测试**：4 个类型错误修复（Error cast、`phaseHandlers?`、resolve/reject JSDoc）；新增 `tests/unit/startup-coordinator.test.js` 14/14 通过（构造校验、阶段顺序、事件序、degradable、可选阶段 skipped、blocking 失败+abort、watchdog、并发去重、supersede、retry 恢复、快照克隆、观察者异常）。
2. **Workflow 模型/runner 修复 + 测试**：
   - `workflow-models.test.js` 22/22：状态机补 `cancelled → pending`（fail-fast 兄弟节点重跑所需）、`pending → failed`（启动前失败干净落地）；两处 Ajv 加 `strictRequired: false`（`required` 不带 `properties` 是合法 JSON Schema，定义期与运行期一致）。
   - 新增 `tests/unit/workflow-runner.test.js` 10/10：有界并行、依赖屏障+输入快照、瞬时重试+新 launchKey、非重试不重跑、输出 schema 失败阻断下游、预算预占/耗尽干净失败、取消传播+预订释放、崩溃恢复重挂 child task、launchKey 状态不明→needs_confirmation、deadline 失败。
   - **修复 runner 三个真实缺陷**：① 并行启动时 `workflow.node.launched` 写回用过期 eventSeq → 并行节点随机 CAS 失败（写回前重读）；② `_cancelEntries` 把 promise 当 entry 用，`cancelRun`/`_finishRun` 必崩 TypeError（改用 entries map）；③ needs_confirmation 检查会把本进程正在启动中的节点误判为状态不明（跳过在飞 entry）；④ `_finishRun`/`cancelRun` 在 `_cancelEntries` await 期间与并发节点事件写产生 CAS 冲突（有界重试直到获胜）。
   - `AppError` 增加 `retryable` 选项（此前任务上报的不可重试错误会被 Workflow 自动重试）。
3. **桌面 TLS 接线**：`AppServices.applyRemoteAccess` LAN 模式强制自签 HTTPS（`ensureMobileCertificate`，hosts=当前 LAN 地址，持久化 userData/runtime/mobile-tls）+ 127.0.0.1 保持 HTTP；QR 升级 v2（scheme + fp）；mDNS TXT 升级 v2（scheme + fp，bonjour 工厂可注入）；`/mobile/info` 透传 scheme/fingerprint；`startMobilePairing` 返回 scheme/fp 并更新警告文案。专项 35/35（mobile-bridge + mobile-mdns + app-services TLS + remote-gateway）。
4. **Android 安全改造**（P0-07 代码层面完成）：`PairedDesktop` 增加 `certificateSha256/scheme`，整条配对记录（含 token）迁入 EncryptedSharedPreferences（含旧明文副本迁移清除）；`DesktopApi.baseUrl` 强制 https；`Https.pinned(host, fp, sse)` 信任锚=SPKI 指纹（TrustManager 仅要求链非空 + CertificatePinner 强制 + 无忽略开关）+ base64url→base64 pin 转换；Manifest `usesCleartextTraffic=false`；QrParser 严格 v2（v1/http/缺指纹拒绝）；mDNS TXT 解析 scheme/fp 进发现条目；ConnectScreen/AppViewModel 全链传递指纹、无指纹拒绝配对；`SecurityPolicyTest.kt` 10/10（Gradle `:app:testDebugUnitTest` 通过）。
5. **Electron 工具链修复**：`ELECTRON_MIRROR=npmmirror node node_modules/electron/install.js` → Electron 45.5.0 二进制就位，`npx electron --version` 正常。
6. **Workflow 生产装配**：AppServices 构造装配（开关 `runtime.workflows.enabled`，默认关闭）；`launchWorkflowNode`（每节点独立 child Task + workflow launchKey 幂等 + 上游结果只读注入 prompt）、`queryWorkflowChildTask`（成功取最后步骤结果并尝试 JSON 解析）、启动恢复 `recoverWorkflowRuns`、close 时 `runner.stop()`；人工重试（失败节点+受影响下游，含 fail-fast 连带 cancelled）与 needs_confirmation 人工确认→failed→可重试；IPC 10 个频道（`workflows:list/create/update/archive/start/get-run/cancel/retry/confirm/events`）；preload + `agent.d.ts` 类型；`WorkflowsPage`（定义 JSON 导入、启动、运行轮询、节点表、事件、取消/重试/确认）+ ViewRail "工作流"入口；端到端装配测试（定义→运行→子任务→依赖注入→succeeded）在 reliability-app-services.test.js 通过。
7. **技能市场生产接入**：AppServices 装配 `SkillMarket`（root=userData/tools、共享 skillsStore、`skills.market.enabled` 默认关闭、`skills.market.sources` 配置注入、refreshEngine=重启活跃 sidecar）；`saveSettings` 变更重建实例；8 个 IPC 频道（sources/catalog/content/install/update/operation/rollback/uninstall）；preload + 类型。UI 市场视图未做。
8. **StartupCoordinator 生产接线**：AppServices `init()` 重构为经协调器的 11 个阶段 handler（与原步骤一一对应；providers 拉取+默认模型移入 `workspace.catalog` 并支持 partial 降级；remote 改为 optional 降级）；`app.startup` 事件经 emit 下发；`app:startup-status/retry` IPC + preload + 类型（`startupStatus/retryStartup`）。
9. 其他：`config-store` 增加 `runtime.workflows.enabled` 与 `skills.market.{enabled,sources}` 默认值；eslint ignore 增加 `android/**`、`prototypes/**`（此前 lint 扫到 android 构建报告导致 1127 个假错误）；preload 契约测试同步新 API 清单。

### 0.3 全面核验与独立审计修复（2026-11-29 第三次检查点）

独立只读代理逐文件审计了本轮全部改动（含复现脚本），发现并已修复：

- **P0**：① 移动证书 IP SAN 编码错误（`type:7` 应用 `ip` 而非 `value`）导致每次启动重签、指纹漂移、手机永久失配；② 工作流人工重试完全失效（run 未回 recovering、节点运行期字段未清、cancelled 兄弟未覆盖、预占未释放）——已重写并有服务级回归测试；③ Android 不可信 QR/深链可导致进程崩溃（host/port 未校验、IllegalArgumentException 未捕获、mDNS IPv6 地址）——已加严格校验与异常兜底。
- **P1**：launch 窗口取消泄漏子任务（晚到 taskId 补取消）；needs_confirmation 不回收在飞 entry（先停后标，confirm 清理节点/预占）；启动重试无法恢复 manager.init 失败（失败不再缓存 + reinit + engine.start 重试）；工作流恢复时机过早（移到 ready 阶段）；导入定义默认 draft 不可见（默认 active）；Android pin host 大小写导致 pin 静默跳过（统一小写）；confirm/retry 写回缺 CAS（加 expectedStatus/EventSeq）。
- **P2 快修**：StartupPanel 计时（顶层 running）、attemptId 去重；WorkflowsPage 事件累积/终态停轮询/disabled 文案识别；market 源摘要字段；HTTPS 文案；withDeadline unhandled rejection；boot 兜底；d.ts 类型对齐。
- 已知限制（记录不修）：getSettings 返回 remote token 给本机渲染层；watchdog 为整 attempt；手动配对失败计数；SSE 背压；SkillsPage 轮询取消；xlsx advisory（无 fix）。

修复后全量验证：typecheck ✓ / lint ✓ / **40 文件 372 测试** ✓ / E2E 4/4 ✓ / build ✓ / Android 13/13 ✓ / scan:secrets ✓ / npm audit 仅 xlsx（预存在）。

### 0.4 当前验证状态（2026-11-30 最终回归）

- `npm run typecheck`：通过。
- `npm run lint`：通过（0 warning）。
- `npm run test:unit`：41 个文件 393/393 通过。
- `npm run test:e2e`：4/4 通过（系统 Edge，`CI=1 E2E_PORT=5187` 冷启动）。
- `npm run build`：renderer 构建通过（chunk>500kB 警告为既有问题）。
- Android `:app:testDebugUnitTest --no-daemon`（JDK17）：SecurityPolicyTest 13/13 通过。
- `npm run scan:secrets`：通过；`git diff --check`：通过。
- Playwright 官方 CFT 二进制未能下载（npmmirror 无该包，官方 CDN 停滞）；本地以系统 Edge 通过，CI 需自行 `npx playwright install chromium`。
- 未运行：真实 Electron E2E、Android APK/设备 smoke、NSIS 链路。

### 0.5 本轮新增收尾（在 0.2 基础上）

- **SkillsPage 市场视图**：源状态提示（未启用/未配置源）、目录浏览、完整 SKILL.md 预览（含 SHA-256/密钥指纹）、安装/更新/卸载 + 操作阶段轮询（默认停用，提示启用前先预览）。
- **StartupPanel + 动效**：真实阶段列表（11 阶段，running/degraded/skipped/failed 状态与说明）、1Hz 已用时间、attempt 展示、失败错误 code/message + 重试启动按钮（调用真正的 `app:startup-retry`）；成功事件驱动重新走 boot；全局 reduced-motion 规则（只保留 opacity/transform 过渡）。
- **startup 重试语义**：`startupRetry()` 清空 `readyPromise` 失败缓存并重新挂接 init；renderer boot 失败不再直接进入主界面（保持未 booted，面板展示并重试）。
- **renderer E2E**：修复 3 处用例与 UI 漂移（事件包装、aria-hidden role 查询、按钮名称含 Ctrl+K、错误的布局断言）；`playwright.config.ts` 增加 `E2E_PORT`、`reuseExistingServer: !CI`；避免误测其它 worktree 的 dev server。

### 0.6 下次恢复顺序（更新）

1. 真实 Electron + preload + fake sidecar E2E（P0-09，使用已装好的 Electron 45.5.0）。
2. Android debug APK 构建 + 模拟器（lian_test 已就绪）HTTPS 指纹配对 smoke。
3. 官方技能源定 URL/公钥后配置 `skills.market.sources`，做 SM-01～10 生产验证（含真实下载/验签/安装）。
4. WF-01～12 / ST-01～10 验收记录逐项核对（单测已覆盖大部分语义，需按验收编号整理证据）。
5. NSIS 安装/升级/卸载/N-1 回滚（发布里程碑）。
6. 如 CI 需要标准 Playwright 浏览器：在可访问 CFT CDN 的环境执行 `npx playwright install chromium`。

### 0.7 本轮修复的缺陷清单（复审重点）

第一轮实现期间发现并修复：

- `src/main/workflows/runner.js`：并行 CAS 竞争、`_cancelEntries` 崩溃、needs_confirmation 误判、收尾/取消 CAS 重试。
- `src/main/lib/errors.js`：AppError 丢 `retryable`。
- `src/main/workflows/models.js`：`cancelled→pending`、`pending→failed`、`strictRequired`。
- `src/main/mobile/mdns-advertiser.js`：bonjour 工厂可注入（可测试性）。

全面核验（独立审计）发现并修复：

- `tls-certificate.js`：IP SAN 字段名错误（`value` → `ip`），修复证书持久化与指纹稳定性。
- `app-services.js`：重试/确认重写（recovering、字段重置、预占释放、CAS）；恢复时机移到 ready；createWorkflow 默认 active；市场源摘要字段；网关启动失败清理；LAN 警告文案。
- `project-manager.js`：init 失败不再永久缓存 + `reinit()`。
- `workflows/runner.js`：launch 窗口晚到任务补取消；needs_confirmation 先停再标；withDeadline 挂 catch；drive 结束清理标记。
- Android `NsdDiscovery.kt` / `DesktopApi.kt` / `EventStreamClient.kt`：QR host/port 严格校验、畸形编码整体拒绝、URL 异常兜底、IPv4-only mDNS、pin host 小写归一。
- renderer：StartupPanel 计时/去重、WorkflowsPage 事件累积/停轮询、Settings 文案、boot 兜底、d.ts 类型。

## 1. 总体状态（更新）

| 工作流 | 状态 | 说明 |
| --- | --- | --- |
| M0 基线冻结 | 基本完成 | 决策关闭；默认值入 config；基线 344 tests |
| P0 核心 Runtime | 完成 | 实现+专项测试；exactly-once 表述保持保守 |
| P0 远程/手机/浏览器（桌面侧） | 完成 | scope/审批/限速/SSRF/脱敏 + TLS 接线 |
| P0 Android | 代码完成 | HTTPS+指纹+加密存储+cleartext off；JVM 测试通过；APK/设备 smoke 未跑 |
| P0 生产整链证据 | 未完成 | 需要 AppServices 集成 + 真实 Electron/preload/fake-sidecar E2E |
| Workflow 后端 | 完成 | models/store/runner + models/runner 34 专项测试 + 审计回归 3 项 + 缺陷修复 |
| Workflow 生产装配/IPC/UI | 完成 | AppServices 装配 + 10 IPC + WorkflowsPage + e2e 装配测试；WF-01～12 正式验收未逐项核对 |
| 技能市场后端 | 完成 | 49 专项测试 |
| 技能市场生产集成 | 完成（待源） | AppServices + 8 IPC + SkillsPage 市场视图；官方源未配置，真实下载未验证 |
| 启动进度 | 完成（待真实机） | 协调器 + 11 阶段 + IPC + StartupPanel + retry；真实引擎下 ST-01～10 未验收 |
| 动效 | 基础完成 | StartupPanel 过渡 + 全局 reduced-motion；完整轻量动效清单未逐项做 |
| E2E/发布/回滚 | 部分完成 | renderer E2E 4/4（Edge）；真实 Electron E2E、安装包 smoke、N-1 演练未做 |
| 文档 | 已更新 | 本文件夹三份档案已同步本轮状态 |

## 2. 历史检查点（第一次，2026-11-29 上午）

首轮并行实现完成了 P0 核心 Runtime（memory actor、多行消息、空 plan、取消/超时、权限、launch key、补偿）、桌面侧远程/手机/浏览器安全（设备 scope、审批门禁、限速、浏览器精确授权、脱敏、SSRF、webview 拦截）、Workflow/技能市场/StartupCoordinator 的初版代码与大量专项测试；当时遗留的类型错误、Workflow 测试失败、Electron 二进制缺失、Android 未改造等问题已在本轮（第 0 节）全部解决。详细清单见 git 历史与本文件早期版本；不再重复罗列。

## 3. 当前工作树注意事项

1. 工作树在会话开始前就有大量未提交改动；本轮又在同一批文件上继续实现，不能把全部 `git diff` 归因于本轮。
2. 不要执行 `git reset --hard`、`git clean` 或覆盖式清理。
3. 新增文件（workflows 测试、startup 测试、WorkflowsPage、SecurityPolicyTest 等）均为未跟踪状态。
4. `android/app/build/` 是本轮 Gradle 验证产物，已被 .gitignore 覆盖。
5. `docs/roadmap.md` 是早期评审稿；本文件夹是执行档案。

## 4. 明确未完成项

### P0

- [ ] 真实 Electron/preload/fake-sidecar E2E。
- [ ] renderer E2E（等 Chromium 安装完成）。
- [ ] P0 安全评审和 verification manifest。

### Workflow

- [x] `workflow-models.test.js` / `workflow-runner.test.js` / AppServices 装配 / IPC/preload/类型 / WorkflowsPage。
- [ ] 只读子会话视图、项目过滤明细。
- [ ] WF-01～12 逐项验收记录。

### 技能市场

- [ ] SkillsPage 市场视图。
- [ ] 官方源 URL/公钥配置与 SM-01～10 生产验证。

### 启动与动效

- [x] StartupCoordinator + 领域测试 + init 接线 + startup IPC。
- [ ] StartupPanel、renderer 启动状态拆分、reduced-motion/动效、ST-01～10。

### 发布

- [ ] Chromium 安装完成并跑 renderer E2E。
- [ ] 真实 Electron E2E。
- [ ] Android debug APK + 设备 smoke。
- [ ] Windows x64 安装包 smoke、升级/卸载/N-1 回滚。
- [ ] 文档和发布清单同步。

## 5. 恢复入口

本文件第 0 节是最新检查点，按 0.4 顺序推进；`verification.md` 第 0 节记录了实际执行过的命令与结果。
