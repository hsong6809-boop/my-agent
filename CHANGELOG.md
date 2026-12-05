# 更新记录

本文件只记录可追溯的版本变化。没有 Git 标签和发布证据的本地安装包不列为正式发布。

## [Unreleased] — 1.3.0

### 运行时可靠性

- 取消请求配额：`BudgetService.acquire` 改为永远放行，不再按 session/daily/monthly 卡 token、费用、并发和速率。此前长任务一旦超过单会话上限，该会话的所有请求（含读历史、发终止）都被 429 拒绝且无法自愈。
- 长任务不再被超时截断：`/session/:id/message`、`/command`、`/summarize` 走 `sidecar.longRequestTimeoutMs`（默认 0 = 不限），`Sidecar.request` 支持无限期等待；短请求仍保持 60 秒上限。
- 终止按钮常驻：改由引擎 busy 状态驱动（`sending || busy`），不再依赖那次 POST 的返回值，长任务中不会消失；`Esc` 同理。
- 状态自愈：会话快照能证明上一轮已收尾时自动清 busy，重连后不再永久停在「思考中」；历史加载失败时把引擎给的原因一并显示。终止请求受理后 20 秒内的 idle 兜底收尾。
- 事件流不再 30 分钟强制断流（`events.streamTimeoutMs` 默认 0），存量配置里的旧默认值会迁移为不限；读历史（`GET /messages`）响应上限提到 64 MiB。

### 链路

- 链路架构师输出修复层：未知权限降级丢弃、`path/operator` 条件归一、普通环与非法 Loop 移除、入口/出口兜底、测试用例 id 与元断言归一；修正项写入 warnings 与草稿消息。
- 链路真实执行兼容：不存在的 Agent 模板名自动回退默认 Agent；Validator 无 score 时不再强制 minScore 阻断；Map/Processor/Retrieval 支持节点前缀与 `.result` 路径回退，Map 子流程可用 `{{item.x}}`。
- 链路运行生命周期收敛：拒绝/失败统一中止并行节点，等待态可继续填充并行槽位；测试等待超时先取消底层运行并区分超时/取消；归档链路禁止新运行。
- 链路设计闭环：失败报告直达架构师修复并完整回归；架构师复用会话并带上有界历史，失效时回退；生成失败保留可重试草稿；来源会话按当前项目过滤；输入表单支持整数、数组、对象 JSON。
- 链路治理与规模：运行历史默认 100 条并支持加载更多，返回 runTotal 与基础运行指标；链路库增加“待固定”筛选并修正草稿阶段语义；存储主文件损坏可从原子备份恢复，不支持版本拒绝且不覆盖原文件。
- 链路 E2E：renderer 覆盖扩展到 7 个场景；真实 Electron + IPC 增加链路库冒烟；Subchain 运行产物可跳转子运行。

### 本轮（进行中）

- P0-1 跨项目链路读取隔离：链路库、运行历史与按 id 取用统一按当前项目边界过滤/校验。
- P0-2 链路 IPC 结构化错误信封：`code/status/details` 不再在 Electron 序列化时丢失。
- P0-3 草稿写入前定义校验：未知权限/节点/环等非法定义不再静默落盘。
- 会话折叠：AI 给出结论后，把本轮的思考与工具调用合并为单个最大级折叠。
- 清理证据水分：隔离/删除 `chain-mode` 原型测试，补 P0 单测。

状态：开发中，尚未打标签或生成 1.3.0 安装包。

## [1.2.0] — 2026-12-01

annotated 标签 `v1.2.0`（“1.2.0 全功能版”）指向提交 `4238f49`，已在 `origin/main`。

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

状态：实现已集成并通过 `npm run check`（50 个 Vitest 文件 / 528 项单测）、7 条 renderer E2E、6 条真实 Electron E2E、13 个 Android JVM 测试；已形成 annotated `v1.2.0` 标签，但没有 1.2.0 安装包、APK 或 macOS/Linux 产物证据。

## [1.0.0] — 2026-11-28

- 首个带 annotated tag 的版本：`v1.0.0`，提交 `c887487`。
- 完成 lian code 更名、图标和桌面启动器修复。
- 建立主进程/渲染进程/共享层拆分与基础架构文档。

## 本地演练，未发布

- 本地生成过 1.1.0 NSIS 安装包并完成静默安装、启动冒烟；没有 `v1.1.0` 标签或远端 Release 证据。
- 相关产物和哈希见 [docs/roadmap-1.2/verification.md](docs/roadmap-1.2/verification.md)。
