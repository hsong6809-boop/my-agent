# 1.2 实施进度

> 更新时间：2026-12-05
>
> 当前状态：1.2.0 已发布并打标签；工作树进入 1.3.0（链路 P0 修复 + 会话折叠）；APK、设备与 NSIS 验收仍未完成
>
> 版本：工作树 `1.3.0`（开发中）；HEAD `1.2.0`；最新标签 `v1.2.0`（指向 `4238f49`）

## 0. 当前检查点

- 工作区位于 `feat/chain-merge`，已合入 `feat/chain-mode` 的完整链路实现。不得执行 `reset --hard`、`clean` 或覆盖式清理。
- 本轮新鲜验证：`npm run check`（typecheck、lint、51 个测试文件 / 555 项、生产 build）、链路 renderer E2E（7/7）、真实 Electron `ui-flows`（3/3，含链路库 IPC 冒烟）均通过。
- 本轮新增真实 Electron E2E：`npm run test:e2e:electron` 6/6 通过，覆盖启动、聊天、文件预览、sidecar 崩溃恢复、退出落盘、引擎授权审批；sandbox 用临时 userData 与临时自由会话目录，不读写真实用户数据。
- 用户批准移除有 High advisory 且无上游修复的 `xlsx`，关闭 Excel 预览；CSV/TSV 预览保留。
- 远程访问普通设置不再返回令牌；令牌通过 Electron `safeStorage` 加密保存并迁移历史明文配置和备份；移动配对默认为当前项目只读，可显式允许会话写入；撤销设备会关闭现存 SSE 连接。
- Chain 已作为一级模式恢复到主导航：前端接 `src/renderer/src/components/chain`（接 `chains:*` IPC 的完整实现），后端接 `src/main/chains`；E2E 覆盖链路库→运行→设计→测试→固定全流程。
- 引擎级授权请求已补上到渲染层的转发（此前 adapter 只更新内部状态，普通聊天里的权限条不会出现）。
- 本轮在 Windows/JDK 17 上新鲜执行 `:app:testDebugUnitTest :app:assembleDebug --no-daemon --offline` 成功；仍没有模拟器/真机 smoke，也没有 1.2.0 NSIS/标签/发布 manifest。
- 唯一正式标签是 `v1.0.0`；历史 1.1.0 只有本地安装演练产物。

## 1. 已完成

| 领域 | 状态 | 说明 |
| --- | --- | --- |
| 自主任务 Runtime | 已集成 | 计划、预算、取消/超时、权限、checkpoint、launch key、验收标准、结果验收与有限重规划 |
| 任务审批与可观测性 | 已集成 | 任务页权限审批、步骤结果、验收状态、主导航指标与最近任务 |
| 多 Agent | 已集成 | 独立子任务/会话、ACL、取消/重试、父子成本汇总 |
| 记忆/RAG | 已集成 | SQLite FTS5 + 可选向量检索、actor 隔离、本地 embedding |
| Workflow 后端 | 已集成 | 模型/存储/runner、DAG、并行、预算、重试、恢复、人工确认 |
| Workflow 生产入口 | 已集成 | AppServices、10 个 IPC、preload/类型、WorkflowsPage；默认开启 |
| 技能市场后端 | 已集成 | Ed25519 验签、下载校验、事务安装/更新/回滚/卸载、恢复 |
| 技能市场生产入口 | 已集成 | AppServices、8 个 IPC、SkillsPage 市场视图；默认开启，真实源待配置 |
| 启动进度 | 已集成 | StartupCoordinator、11 阶段、IPC、StartupPanel、失败重试 |
| 桌面远程/手机 | 已加固但未设备验收 | LAN HTTPS、SPKI pin、当前项目只读配对默认值、撤销断流；Android/真机仍未验收 |
| Android 安全代码 | 代码已集成、版本待发布 | EncryptedSharedPreferences、HTTPS pin、拒绝 HTTP/v1；JVM 不等于 APK/设备验证 |
| 浏览器/文件预览 | 已集成 | BrowserController、WebSocket 过滤、`preview://` 消费时重新校验项目路径 |
| Chain 执行 | 已开启，本轮收敛 | 一级导航入口；前端 `components/chain`、后端 `src/main/chains`，10 类执行器与版本/测试门禁；运行终态、超时取消、恢复确认、失败修复、项目隔离、运行历史与存储恢复已按优化方案 Phase 0–5 落地 |
| Excel 预览 | 未实现 | 只有 CSV/TSV 预览；`SheetPreview` 空壳已清理，未引入表格解析依赖 |
| 真实 Electron E2E | 已建立 | 主进程 + preload + IPC + fake sidecar；启动/聊天/预览/断线恢复/退出落盘/权限审批 6 场景 |
| 核心质量门禁 | 已通过 | `npm run check:release`：typecheck/lint/436 tests/Edge E2E/fixture eval/secrets/audit/SBOM/build |

## 2. 未完成与阻塞

| 事项 | 状态 | 退出条件 |
| --- | --- | --- |
| 1.2 发布提交与标签 | 未完成 | 工作区干净、审查完成、合入 `main`、创建 annotated `v1.2.0` |
| Chain 缺陷收敛 | 本轮完成 | 按 [链路系统优化方案](../chain-system-optimization-plan.md) 完成 Phase 0–5 本轮范围；真实模型成功生成仍受外部 provider 限制，未作为已完成项 |
| Android 版本映射 | 阻塞 | 明确 `versionName/versionCode` 规则；debug APK 已构建，但设备 smoke 待完成 |
| 真实 Electron E2E | 未完成 | 打包版 Electron + preload + IPC + fake sidecar 可重复运行 |
| Android 设备 smoke | 未完成 | 已构建 debug APK；模拟器/真机完成 HTTPS 配对、REST/SSE/审批测试 |
| 1.2 NSIS 发布演练 | 未完成 | 安装、升级、卸载、N-1 回滚在隔离 userData 中通过 |
| 官方技能市场生产源 | 未完成 | HTTPS URL、生产公钥、真实下载/验签/安装验证 |
| WF/ST/SM 正式验收 | 部分完成 | 按验收编号逐项整理证据，不用单测数量代替验收 |
| 发布 feed | 有问题 | `latest.yml` 文件名、URL、SHA-512、size 与真实制品一致 |
| 依赖审计/SBOM | 本轮通过 | 官方 npm registry audit 0 vulnerabilities；CycloneDX SBOM 成功，生成文件被忽略不提交 |

## 3. 下一步顺序

1. 保留当前工作树改动并完成 diff review；不执行 reset/clean/stash，也不在工作树未提交时打 tag。
2. 对 packaged Electron + preload + fake sidecar 增加真实 E2E；验证启动、聊天、审批、预览、断线恢复和退出落盘。
3. 固定 Android 版本映射并构建新 APK；完成设备 HTTPS pin、REST/SSE 重连、撤销和权限 smoke。
4. 从最终候选提交构建 Windows NSIS，安装、升级、卸载保留数据、N-1 回滚都在隔离 userData 中验证。
5. Chain 已开启并作为一级模式；运行生命周期与失败修复按优化方案 Phase 1–3 完成验收，官方技能市场生产源与自动更新仍需完成真实验签 / feed 验收后才能配置启用。
6. 在通过门禁的同一提交生成 release manifest（commit、工具链、测试、SBOM、artifact hashes、签名状态与未运行项）。
7. 只有门禁齐全、提交干净、文档同步后才合入 `main` 并创建 annotated `v1.2.0`。

## 4. 已知限制

- renderer E2E 使用 mock bridge；真实主进程链路由 `tests/e2e-electron` 覆盖（fake sidecar，不连真实模型）。
- Workflow 真实引擎行为主要由 fake launcher/queryTask 覆盖。
- 技能市场尚未验证真实 HTTPS 下载和生产密钥。
- Android debug APK 与 JVM 测试本轮已构建通过，但尚未做真机 HTTPS 配对。
- 历史 1.1.0 安装包未签名；自动更新源未实际托管。
- `npm run check:release` 的 Chromium 默认 executable 在本机缺失；本轮使用系统 Edge 完成 6/6 E2E。CI 需要成功下载 Playwright Chromium。
- Vite renderer bundle 仍有大于 500 KiB 的 chunk 警告。
- 真实 OpenCode smoke 已执行，但外部模型遇到地区限制或超时，尚无完整成功证据。

## 5. 历史说明

早期检查点、审计修复清单和旧 TODO 不再作为当前状态来源。需要追溯时查看 Git 历史和 `verification.md` 的历史记录；本文件只维护当前事实。
