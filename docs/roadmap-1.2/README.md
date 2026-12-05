# 1.2 实施档案

> 状态：核心优化与 release check 已通过；packaged Electron、Android APK/设备和 NSIS 验收仍未完成
>
> 版本：工作树 `1.2.0`；HEAD `1.1.0`；最新标签 `v1.0.0`
>
> 分支：`fix/full-review`，工作区包含未提交改动
>
> 更新时间：2026-12-01

本文件夹是 1.2 的唯一当前实施档案。设计目标看 `plan.md` 和 Compose 规格；是否完成只看 `progress.md`；是否有证据只看 `verification.md`。

## 文件索引

- `plan.md`：1.2 可执行实施方案基线，保留设计与验收范围。
- `progress.md`：当前已完成、未完成、阻塞与下一步。
- `verification.md`：本轮实际验证结果、历史 1.1.0 安装演练、未验证项。
- `../compose/spec/roadmap-1-2.md`：Compose 总规格与子规格入口。
- `../versioning.md`：版本、分支、标签和发布门禁。

## 当前结论

1. 1.2 核心能力仍接入生产组合根；Chain 已作为一级模式接入主导航，Workflow 与技能市场入口保留、真实生产源待配置。
2. 本轮新鲜 `npm run check:release` 通过：43 个 Vitest 文件/436 个测试、Edge E2E 6/6、fixture eval、仓库文本 secret scan、官方 npm audit 0 vulnerabilities、SBOM 和生产 build。
3. 自主任务继续支持验收与有限重规划；补强了非幂等暂停恢复确认、Cron 多次触发、并发调度、父任务预算预留、SSE 完整帧大小限制。
4. Chain 生产实现为 `src/renderer/src/components/chain` + `src/main/chains`，`prototypes/chain-workspace` 仅作设计原型；链路运行生命周期与严格验收按 [优化方案](../chain-system-optimization-plan.md) Phase 1–3 跟踪。
5. 移除了无修复的 High 风险 `xlsx` 依赖，Excel 预览关闭、CSV/TSV 保留；远程凭证使用 Electron safeStorage 加密，普通设置只返回凭证状态。
6. 手机配对默认当前项目只读；可显式允许当前项目会话写入；撤销会立即断开设备 SSE。Android HTTP 重定向已关闭。
7. Renderer E2E 仍是 mock bridge，不是真实 Electron/preload/sidecar 整链测试。Android 只有 JVM 测试证据，APK 与设备 smoke 未完成。
7. 历史 1.1.0 NSIS 安装包做过静默安装和启动冒烟；当前工作树没有 1.2.0 安装包，升级、卸载和 N-1 回滚未验证。
8. Chain 已收敛为单一生产实现：前端 `components/chain` 接 `chains:*` IPC，后端 `src/main/chains`；`prototypes/chain-workspace` 退回设计原型，不再被生产入口引用。
9. 桌面工作树版本是 1.2.0，Android 仍为 1.0.0；版本映射和发布提交尚未完成。
10. 真实 OpenCode smoke 已接入并实际执行，但外部模型遇到地区限制或超时，不能宣称真实评测成功路径已通过。

## 发布前阻塞

- 提交并审查当前 1.2 工作树改动，不能给脏工作树打标签。
- 保留当前用户未提交更改，完成 diff review；最终候选提交前工作区必须干净。
- 补 packaged Electron + preload + fake-sidecar E2E，覆盖生产 `app://`、真实 IPC、审批和关闭落盘。
- 统一 Android versionName/versionCode，构建新 APK 并完成设备 HTTPS 配对、REST/SSE、撤销 smoke。
- 从最终候选提交构建 1.2 NSIS，并验证安装、升级、卸载保留数据与 N-1 回滚。
- 技能市场生产源和自动更新继续关闭，直到各自通过真实集成验收；修正历史 feed 前不启用自动更新。
- Chain 入口已开放；运行生命周期、失败修复与真实 Electron 整链证据按优化方案 Phase 1–3 补齐后才算验收完成。

详细下一步见 [progress.md](progress.md)，验证边界见 [verification.md](verification.md)。
