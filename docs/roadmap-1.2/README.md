# 1.2 实施档案

> 状态：Compose Next 已批准，实现中；恢复顺序 1-5 完成，生产装配（Workflow/市场/启动）+ 启动面板 + renderer E2E 已落地并通过最终全量回归；剩余为真实 Electron E2E、Android 设备 smoke 与发布链路
>
> 基线：1.1.0 + 当前工作树 / `fix/full-review`
>
> 更新时间：2026-11-30（工作区整理与最终回归）

本文件夹用于保存 1.2 的细化方案、实施进度和验证记录。下次恢复先看 `progress.md` 第 0 节与 `verification.md` 第 0 节。

## 文件索引

- `plan.md`：可执行的 1.2 实施方案，包含范围、架构、工作流、技能市场、启动进度、里程碑、验收与回滚。
- `progress.md`：当前检查点、已完成/部分完成/未开始、下次恢复顺序。
- `verification.md`：实际执行过的命令、结果和未验证项。
- `../compose/spec/roadmap-1-2.md`：已批准的 Compose 总规格；子规格位于 `../compose/spec/roadmap-1-2/`。
- `../roadmap.md`：早期完整评审稿，保留作为设计背景；实施时以本文件夹和最新代码为准。

## 当前结论

1. 已批准完整 1.2：Windows x64 + Android、HTTPS 指纹配对、自建官方技能源、真实启动进度和内部发布演练。
2. 最终回归通过：typecheck / lint（0 warning）/ 41 文件 393 单元测试 / renderer E2E 4/4 / renderer build；Android JVM 测试 13/13。
3. Workflow 已接入生产（AppServices 装配 + 10 个 IPC + WorkflowsPage + 启动恢复），端到端装配测试通过；runner 三个并行/取消缺陷已修复。
4. 桌面 LAN 远程访问强制自签 HTTPS（SPKI 指纹），QR/mDNS v2 下发指纹；Android 客户端已完成 HTTPS+指纹绑定+加密存储+禁 cleartext。
5. 技能市场服务层/IPC/SkillsPage 市场视图已接入（默认关闭，源经配置注入）；官方源 URL/公钥与真实下载验证未完成。
6. 启动已按 11 阶段经 StartupCoordinator 驱动，`app:startup-status/retry` + StartupPanel（失败重试、reduced-motion）已落地；真实引擎下 ST 验收未做。
7. E2E 以系统 Edge 作为执行器通过；Playwright 官方 CFT 包在镜像 404、官方 CDN 停滞，CI 需自行安装浏览器。
8. Windows NSIS `1.1.0` 已生成并静默安装验证，核心文件哈希与当前提交一致；待办：真实 Electron E2E、Android APK/设备 smoke、升级/卸载/N-1 发布演练、SM/WF/ST 正式验收记录。
9. 整理时已从 `stash@{0}` 恢复被重置的 55 个已修改文件，临时 `.zcode/` 与 `ui*.xml` 已加入忽略规则，原 stash 保留未删除；提交状态以 Git 历史为准。
