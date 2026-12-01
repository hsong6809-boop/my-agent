---
feature: roadmap-1-2-release-verification
status: in-progress
updated: 2026-11-29
source: fix/full-review
---

# 1.2 发布与验证

> 设计/验收基线：当前新鲜结果见 [../../../roadmap-1.2/verification.md](../../../roadmap-1.2/verification.md)。本文的任务定义不代表执行状态。

## Report

静态门禁、renderer E2E 和 Android JVM 测试已有新鲜结果；真实 Electron、Android 设备、1.2 NSIS 和最终 manifest 未完成。

## [S1] Problem

现有 E2E 使用伪造 bridge，Chromium 安装曾超时；没有真实 Electron/preload/fake-sidecar E2E、Android 设备证据、NSIS 安装/升级/卸载/N-1 回滚，也没有最终 verification manifest。

## [S2] Design

### S2.1 自动化门禁

- `npm run check`：typecheck、lint、全部单测、renderer build。
- `npm run test:e2e`：真实 Chromium 页面流程。
- `npm run test:integration`：AppServices + fake sidecar。
- `npm run test:electron`：真实 Electron + preload + IPC + fake sidecar。
- `npm run test:android`：Gradle JVM 测试 + debug APK；设备/模拟器 smoke 单独记录。
- `npm run verify:release`：串行执行门禁并生成 manifest。

### S2.2 验证证据

- 每条命令记录环境、退出码、测试数、耗时和日志路径。
- 已知基线失败标 `PRE-EXISTING` 并说明；新失败不得归入基线。
- 未执行项明确 `NOT_RUN`，不得写成通过。
- 真实 opencode 契约与固定模型 eval 作为外部条件；缺少凭证时记录阻断。

### S2.3 Windows 内部构建

- 生成未签名 NSIS 安装包到 `release/`。
- 在隔离 userData 中执行安装、首次启动、升级、卸载和 N-1 回滚。
- 验证 projects/tasks/config/skills/memory 数据保留与兼容。
- 回滚前取消 Workflow 并导出运行记录；Workflow 文件保证旧版忽略。

### S2.4 Android 内部构建

- `:app:testDebugUnitTest`、`:app:assembleDebug`。
- 使用模拟器或真机验证 HTTPS 配对、错误指纹拒绝、REST、SSE、项目/会话/任务与审批。
- 未连接设备时不得声称设备 smoke 通过。

### S2.5 文档同步

- 更新 README、architecture、roadmap-1.2 的 README/progress/verification。
- verification manifest 包含 commit、分支、平台、命令、结果、产物 SHA256 和未验证项。
- 不生成 SBOM/provenance 的“通过”结论，除非命令实际成功。

## [S3] Out of Scope

- 代码签名、公网 canary/stable、应用商店上架。
- macOS/Linux 正式验收。

## Tasks

- [ ] T1: 补 integration/electron 测试命令与 fake sidecar — acceptance: 真实主进程/preload/IPC 路径可重复运行 (covers: S2.1)
- [ ] T2: 跑齐静态门禁与 renderer E2E — acceptance: typecheck/lint/unit/build/E2E 有新鲜结果 (covers: S2.1, S2.2)
- [ ] T3: 完成 Android JVM/APK/设备 smoke — acceptance: Gradle 测试与 APK 构建通过，设备流程有证据或明确阻断 (covers: S2.4)
- [ ] T4: 完成 NSIS 安装/升级/卸载/N-1 演练 — acceptance: 隔离环境演练通过且数据兼容 (covers: S2.3)
- [ ] T5: 生成 verification manifest 并同步文档 — acceptance: 所有完成项有证据，未执行项明确标注 (covers: S2.2, S2.5)
- [ ] T6: 独立复审 — acceptance: 规格符合性、正确性、代码一致性三类结论齐全，严重发现修复并复验 (covers: S2.1)

## Journey log

- npm 11 干净安装后提示部分 install scripts 未执行；原生模块和 Electron 必须实际加载验证，不能仅凭 `npm ci` 退出码判断工具链可用。
