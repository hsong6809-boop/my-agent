# 1.2 实施进度

> 更新时间：2026-12-01
>
> 当前状态：核心优化与 release check 已通过；真实 Electron、APK/设备和 NSIS 验收仍未完成
>
> 版本：工作树 `1.2.0`；HEAD `1.1.0`；最新标签 `v1.0.0`

## 0. 当前检查点

- 工作区位于 `fix/full-review`，包含未提交的 1.2 实现和本次文档整理。不得执行 `reset --hard`、`clean` 或覆盖式清理。
- 本轮新鲜验证：`npm run check:release` 完成（43 个 Vitest 文件/436 个测试、Edge renderer E2E 6/6、fixture eval、全仓文本 secret scan、官方 npm registry 依赖审计 0 vulnerabilities、CycloneDX SBOM、renderer build）。
- 用户批准移除有 High advisory 且无上游修复的 `xlsx`，关闭 Excel 预览；CSV/TSV 预览保留。
- 远程访问普通设置不再返回令牌；令牌通过 Electron `safeStorage` 加密保存并迁移历史明文配置和备份；移动配对默认为当前项目只读，可显式允许会话写入；撤销设备会关闭现存 SSE 连接。
- Chain 执行入口从核心发行版导航中隐藏，E2E 验证 `?view=chain` 回落到聊天；Chain 完整执行仍待修复并单独验收。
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
| Workflow 生产入口 | 已集成 | AppServices、10 个 IPC、preload/类型、WorkflowsPage；默认关闭 |
| 技能市场后端 | 已集成 | Ed25519 验签、下载校验、事务安装/更新/回滚/卸载、恢复 |
| 技能市场生产入口 | 已集成 | AppServices、8 个 IPC、SkillsPage 市场视图；默认关闭，真实源待配置 |
| 启动进度 | 已集成 | StartupCoordinator、11 阶段、IPC、StartupPanel、失败重试 |
| 桌面远程/手机 | 已加固但未设备验收 | LAN HTTPS、SPKI pin、当前项目只读配对默认值、撤销断流；Android/真机仍未验收 |
| Android 安全代码 | 代码已集成、版本待发布 | EncryptedSharedPreferences、HTTPS pin、拒绝 HTTP/v1；JVM 不等于 APK/设备验证 |
| 浏览器/文件预览 | 已集成 | BrowserController、WebSocket 过滤、`preview://` 消费时重新校验项目路径 |
| Chain 执行 | 核心发行版已关闭 | 导航入口隐藏；内置执行器调用/超时/CSP 缺陷未修复，不能作为交付能力 |
| Excel 预览 | 已关闭 | 移除存在 High advisory 的 `xlsx`，保留 CSV/TSV |
| 核心质量门禁 | 已通过 | `npm run check:release`：typecheck/lint/436 tests/Edge E2E/fixture eval/secrets/audit/SBOM/build |

## 2. 未完成与阻塞

| 事项 | 状态 | 退出条件 |
| --- | --- | --- |
| 1.2 发布提交与标签 | 未完成 | 工作区干净、审查完成、合入 `main`、创建 annotated `v1.2.0` |
| Chain 架构收敛 | 延后 | 不在 1.2 核心发行版暴露执行入口；修复执行器契约、超时与报告后另行验收 |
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
5. Chain、官方技能市场生产源、自动更新分别继续关闭，直到完成自己的真实执行/验签/feed 验收。
6. 在通过门禁的同一提交生成 release manifest（commit、工具链、测试、SBOM、artifact hashes、签名状态与未运行项）。
7. 只有门禁齐全、提交干净、文档同步后才合入 `main` 并创建 annotated `v1.2.0`。

## 4. 已知限制

- renderer E2E 使用 mock bridge，不能证明真实 Electron/preload/sidecar 链路。
- Workflow 真实引擎行为主要由 fake launcher/queryTask 覆盖。
- 技能市场尚未验证真实 HTTPS 下载和生产密钥。
- Android debug APK 与 JVM 测试本轮已构建通过，但尚未做真机 HTTPS 配对。
- 历史 1.1.0 安装包未签名；自动更新源未实际托管。
- `npm run check:release` 的 Chromium 默认 executable 在本机缺失；本轮使用系统 Edge 完成 6/6 E2E。CI 需要成功下载 Playwright Chromium。
- Vite renderer bundle 仍有大于 500 KiB 的 chunk 警告。
- 真实 OpenCode smoke 已执行，但外部模型遇到地区限制或超时，尚无完整成功证据。

## 5. 历史说明

早期检查点、审计修复清单和旧 TODO 不再作为当前状态来源。需要追溯时查看 Git 历史和 `verification.md` 的历史记录；本文件只维护当前事实。
