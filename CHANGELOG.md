# 更新记录

本文件只记录可追溯的版本变化。没有 Git 标签和发布证据的本地安装包不列为正式发布。

## [Unreleased] — 1.2.0 工作树

- 接入主进程 Workflow MVP：静态 DAG、有界并行、预算预占、重试/恢复、IPC 与页面，默认开启。
- 接入官方技能市场服务、IPC 与页面；Ed25519 验签、事务安装/更新/回滚/卸载，默认开启，真实官方源待配置。
- 接入 StartupCoordinator、11 阶段启动状态、失败重试与 StartupPanel。
- 桌面局域网远程访问改为 HTTPS + SPKI 指纹配对；Android 改用加密凭据并拒绝明文 HTTP。
- 新增右侧文件/浏览器面板、`preview://` 文件预览与浏览器安全策略。
- 链路作为一级模式开放：前端接 `src/renderer/src/components/chain` 完整实现、后端接 `src/main/chains`，链路库/设计/测试/固定全流程可用；`prototypes/chain-workspace` 退回设计原型地位，主应用不再依赖它。
- 补齐引擎级授权请求到渲染层的转发，普通聊天中的权限条可正常出现并回传。
- 新增真实 Electron E2E（`npm run test:e2e:electron`）：以 fake sidecar 驱动主进程 + preload + IPC，覆盖启动、聊天、文件预览、sidecar 崩溃恢复、退出落盘与权限审批；sandbox 使用临时 userData 与临时自由会话目录，不触碰真实用户数据。
- 清理死代码：删除 `SheetPreview` 空壳、第一代链路的 `components/`、旧 `App.jsx`/`data.js`/`styles.css` 与旧 core/runtime 实现及其测试。
- 自主任务新增验收标准、独立只读验收会话、逐条验收检查和本次工具调用证据绑定；只读步骤使用 `lian-readonly` Agent 与逐次工具覆盖，验收与重规划计入预算；任务页支持权限审批与步骤结果查看。
- 可观测性页面接入主导航，展示请求、延迟、重试、sidecar、预算和最近任务。
- 修复 fixture Agent 评测，并新增显式真实 OpenCode smoke 模式；真实 smoke 当前仍受外部模型地区限制/超时影响。
- 重整 README、架构、文档索引、版本规则和 1.2 实施档案。

状态：实现已集成并通过 `npm run check`（50 个 Vitest 文件 / 528 项单测）、7 条 renderer E2E、6 条真实 Electron E2E、13 个 Android JVM 测试；尚未形成 1.2.0 发布标签或安装包。

## [1.0.0] — 2026-11-28

- 首个带 annotated tag 的版本：`v1.0.0`，提交 `c887487`。
- 完成 lian code 更名、图标和桌面启动器修复。
- 建立主进程/渲染进程/共享层拆分与基础架构文档。

## 本地演练，未发布

- 本地生成过 1.1.0 NSIS 安装包并完成静默安装、启动冒烟；没有 `v1.1.0` 标签或远端 Release 证据。
- 相关产物和哈希见 [docs/roadmap-1.2/verification.md](docs/roadmap-1.2/verification.md)。
