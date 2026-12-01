---
feature: roadmap-1-2-skill-market
status: in-progress
updated: 2026-11-29
source: fix/full-review
---

# 1.2 官方技能市场

> 设计/验收基线：服务、IPC 和页面已接入，但真实官方源和生产公钥尚未配置。当前状态见 [../../../roadmap-1.2/progress.md](../../../roadmap-1.2/progress.md)。

## Report

生产链路代码已集成且默认关闭；真实 HTTPS 下载、验签和安装仍未验证。

## [S1] Problem

技能市场后端已有 37 个专项测试，但未接配置、AppServices、IPC、UI 和 sidecar 刷新；也没有可用的官方签名源。需要完成生产链路，同时保持默认关闭和单源信任边界。

## [S2] Design

### S2.1 官方源与签名发布

- 仓库维护 `tools/skill-market/sources.json`、`catalog.json`、`.sig` 与纯 Markdown 技能。
- sourceId 固定为 `lian-code-official`；信任信息只包含 keyId、Ed25519 公钥和指纹。
- 签名脚本对 catalog 原始字节签名，并校验制品 SHA-256/size；脚本不生成或保存生产私钥。
- 应用内置公钥；私钥由维护者带外保管，轮换/撤销通过显式发布完成。
- 未配置真实 HTTPS 托管 URL 前 `enabled=false`，UI 显示“官方源待配置”，不请求占位地址。

### S2.2 生产装配

- 配置新增 `skills.market.enabled` 与只读官方源定义；renderer 不能提交任意 URL/公钥。
- AppServices 构造 `SkillMarket`，复用现有 `SkillsStore`，注入恢复与 sidecar 刷新回调。
- sidecar 刷新失败进入可重试 phase，不把已安装技能标成未安装。
- 启动时恢复未完成事务并重建 active 文件。

### S2.3 IPC/UI

- IPC：`tools:skills-market-catalog/install/operation`、`tools:skills-rollback/uninstall`。
- preload/`agent.d.ts` 同步目录、详情、操作进度、安装、更新、回滚、卸载类型。
- SkillsPage 增加“官方市场”视图：源身份、目录浏览、完整 SKILL.md 预览、安装/更新/回滚/卸载和阶段进度。
- 新安装默认停用；启用前必须显示完整内容与来源/版本/哈希/密钥指纹。
- 市场技能只读，不允许本地编辑覆盖来源信任。

### S2.4 安全与生命周期

- 保持原始 UTF-8 SKILL.md、512 KiB 上限、严格 frontmatter、fatal UTF-8。
- 保持 Ed25519 原始字节目录验签、sequence 防回放、sourceId/keyId/撤销校验。
- 保持 HTTPS/公网 DNS/SSRF/重定向/字节/超时/并发限制。
- 安装/更新/回滚/卸载使用现有事务状态机；提交前失败不破坏当前版本，提交后崩溃可恢复。
- 默认保留当前与前两个版本；回滚不重新下载。

### S2.5 验收

- SM-01～10 使用临时 Ed25519 密钥与受控 HTTPS fixture 验证；不把 fixture 当作公共官方源。
- 生产入口测试证明配置关闭、签名错误、越权输入、事务恢复和 sidecar 刷新失败可重试。

## [S3] Out of Scope

- 任意 URL/公钥、第三方源、ZIP/TAR、附件、脚本、依赖、二进制。
- 自动更新、账号、支付、评论、评分。
- 公网市场上线。

## Tasks

- [ ] T1: 建立官方源目录与签名工具 — acceptance: catalog/制品可由显式私钥签名，篡改/错误密钥验证失败，私钥不在仓库 (covers: S2.1)
- [ ] T2: 接入配置与 AppServices — acceptance: 默认关闭、官方源只读、启动恢复和 sidecar 刷新注入通过集成测试 (covers: S2.2)
- [ ] T3: 实现 IPC/preload/类型 — acceptance: 市场频道白名单、输入校验、禁用与错误响应测试通过 (covers: S2.3)
- [ ] T4: 实现 SkillsPage 市场视图 — acceptance: 浏览/预览/安装/更新/回滚/卸载/进度可操作，市场项不可编辑 (covers: S2.3)
- [ ] T5: 完成 SM-01～10 生产验证 — acceptance: 签名、哈希、事务、恢复、路径、私网、只读信任和可重试错误全部有证据 (covers: S2.4, S2.5)

## Journey log

- OpenCode 官方没有现成签名市场；用户选择 lian-code 自建官方源。
- 现有专项测试为 37 个，不是旧进度记录中的 49 个。
