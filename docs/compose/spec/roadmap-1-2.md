---
feature: roadmap-1-2
status: in-progress
updated: 2026-11-29
source: fix/full-review
---

# 1.2 可靠闭环

> 设计/验收基线：本文保留批准时的范围与任务定义，不单独代表当前完成状态。当前结论见 [../../roadmap-1.2/README.md](../../roadmap-1.2/README.md)。

## Report

实现已集成到当前工作树；发布标签、真实 Electron E2E、Android 设备 smoke、1.2 NSIS 演练和部分生产源验证仍未完成。详见 [../../roadmap-1.2/progress.md](../../roadmap-1.2/progress.md)。

## [S1] Problem

当前工作树已有大量 1.2 实现，但 Workflow 调度器存在语法错误、Android 仍保留明文 token 副本和 HTTP、技能市场未接生产、启动进度未实现，最终工作区不能通过 `npm run check`，也不具备发布证据。需要把已有改动收敛为可验证、可回滚的完整 1.2。

## [S2] Design

### S2.1 工作区与基线

- Workspace 使用当前 `D:\mimo code\my-agent` 检出的 `fix/full-review` 分支，不新建 linked worktree。
- Base/HEAD 均为 `c887487740073b299de87f7675dc88484b0f401d`，与 `origin/main` 一致。
- 保留所有既有未提交改动；不执行 reset、clean、stash 或覆盖式清理。
- 本次交付只提交与 1.2 明确相关的文件，排除 `ui*.xml` 等无关临时产物。

### S2.2 交付范围

- 正式支持平台：Windows x64 桌面端 + Android 客户端。
- 发布方式：内部未签名 Windows NSIS 与 Android debug APK，本机安装/升级/卸载/回滚演练；不对外 canary/stable。
- P0：Runtime、远程/手机/浏览器安全、Android 凭据与 HTTPS 指纹绑定、真实 Electron 整链。
- Workflow：静态 DAG MVP 的模型、存储、调度、生产 IPC/UI、WF-01～12。
- 技能市场：lian-code 自建唯一官方源、Ed25519 签名目录、纯 Markdown、默认关闭、生产 IPC/UI、SM-01～10。
- 启动：真实阶段事件、状态拆分、真正重试、watchdog、StartupPanel、ST-01～10。
- 发布：单元/类型/lint/build、renderer E2E、真实 Electron E2E、Android JVM/设备 smoke、NSIS smoke、迁移/回滚证据。

### S2.3 外部信任边界

- OpenCode 官方文档只定义本地目录与任意 HTTP `index.json` 目录，不提供官方签名市场；不得把社区源冒充官方。
- lian-code 官方源由本仓库维护，目录原始字节由 Ed25519 签名，应用只内置公钥。
- 生产私钥不在仓库生成、保存或提交；签名工具要求调用方显式提供私钥路径。
- 真实公网托管 URL 未确定前，市场功能开关保持关闭；验收使用临时密钥和受控 HTTPS fixture，不宣称已上线公共市场。

### S2.4 功能开关

- `runtime.workflows.enabled` 默认 `false`。
- `skills.market.enabled` 默认 `false`。
- `ui.startupProgress.enabled` 默认 `true`。
- `ui.enhancedMotion.enabled` 默认 `true`，但必须尊重 `prefers-reduced-motion`。
- 关闭 Workflow 时拒绝新启动并取消运行中实例；关闭市场时拒绝新操作并允许恢复/清理已持久化事务。

### S2.5 顺序与门禁

1. P0 与绿色基线。
2. Workflow 后端测试和生产装配。
3. 技能市场生产接入与官方源工具。
4. 启动进度与 UI。
5. Electron/Android/安装包验证。
6. 独立复审、修复复审发现、最终验证。

## [S3] Out of Scope

- 团队群聊、分布式工作流、动态 DAG、条件/循环、可视化拖拽编排。
- 任意第三方技能源、ZIP/TAR、脚本、依赖、二进制附件。
- 公网 canary/stable、代码签名证书、应用商店上架。
- macOS/Linux 正式支持承诺。
- 外部工具 exactly-once 承诺。

## Tasks

- [ ] T1: 交付 P0 安全与 Runtime 闭环 — acceptance: P0 负向/恢复/生产入口测试通过，Android 无明文 token 副本且仅 HTTPS 指纹连接 (covers: S2.2)
- [ ] T2: 交付 Workflow MVP — acceptance: WF-01～12 通过，AppServices/IPC/preload/UI 可创建、运行、重试、取消和恢复 (depends: T1, covers: S2.2)
- [ ] T3: 交付官方技能市场 — acceptance: SM-01～10 通过，官方源签名工具、生产 IPC/UI/sidecar 刷新完成，默认关闭 (depends: T1, covers: S2.2, S2.3)
- [ ] T4: 交付真实启动进度 — acceptance: ST-01～10 通过，启动重试不调用 resync，旧 attempt 不覆盖新状态 (depends: T1, covers: S2.2)
- [ ] T5: 交付发布证据 — acceptance: Electron/Android/NSIS/迁移/回滚命令有真实结果，未执行项明确标为阻断 (depends: T1, T2, T3, T4, covers: S2.2)
- [ ] T6: 独立复审与收尾 — acceptance: 严重发现全部修复并复验，规格、README、进度和 verification 同步 (depends: T5, covers: S2.1, S2.5)

## Journey log

- 用户选择保留当前脏工作树；因此不创建会遗漏未提交实现的干净 worktree。
- 核查官方技能源后确认 OpenCode 无现成签名市场；用户选择自建 lian-code 官方源。
- 用户选择 Windows x64 + Android、HTTPS 指纹绑定、内部构建与本机演练。
- 2026-11-29 检查点：Workflow 语法已修复；官方目录签名 9/9、远程/手机回归 27/27；StartupCoordinator 草稿阻断 typecheck，Workflow 模型 2 个失败，Electron 二进制缺失，Android 未开始改。下次先恢复绿色基线。
