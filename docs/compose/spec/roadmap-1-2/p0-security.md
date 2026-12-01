---
feature: roadmap-1-2-p0-security
status: in-progress
updated: 2026-11-29
source: fix/full-review
---

# 1.2 P0：Runtime 与桌面/Android 安全

> 设计/验收基线：P0 代码与专项测试已集成，真实生产整链证据仍未完成。当前状态见 [../../../roadmap-1.2/progress.md](../../../roadmap-1.2/progress.md)。

## Report

核心 Runtime、桌面远程/手机/浏览器和 Android 安全改造已集成；真实 Electron E2E 与设备 smoke 仍待补齐。

## [S1] Problem

现有 P0 改动已有大量单测，但缺少最终回归与真实 Electron 证据；Android 仍把含 token 的 `PairedDesktop` 写入普通 prefs，仍使用 HTTP 和 cleartext，也没有证书校验。Workflow 语法错误同时阻断主进程类型检查。

## [S2] Design

### S2.1 Runtime 正确性

- 保持并验证 memory actor 的 owner/tenant/project/agent 隔离。
- 消息允许 CR/LF/Tab，拒绝 NUL 等危险控制字符。
- 显式空 plan 在用户任务与 Workflow 节点均拒绝。
- 取消与 timeout 必须传到实际 sidecar HTTP 请求。
- `permission.replied` 统一结束 `waiting_permission`，审批等待不计入执行超时。
- renderer 按 eventId/seq/updatedAt 丢弃重复与旧快照。
- launchKey/executionKey 持久化去重；非幂等副作用不自动重试；补偿失败显式暴露。
- 停用技能在 UI、IPC、service、MCP 执行入口统一返回 `SKILL_DISABLED`。

### S2.2 桌面远程与浏览器

- 设备 token 保持 project/action/capability scope；关闭审批时剥离审批能力。
- 所有配对路径统一限速；手机审批复用网关授权。
- 浏览器审批身份固定为 tool + origin + callId + 精确参数范围；快照脱敏。
- 浏览器 URL 持续执行 HTTPS/DNS/SSRF/重定向与 webview 导航拦截。

### S2.3 Android 凭据

- `PairedDesktop` 不再序列化 token；token 只存 `EncryptedSharedPreferences`。
- 普通 prefs 只保存设备 ID、桌面元数据和安全连接所需证书指纹。
- 旧版本普通 prefs 中的 token 副本在迁移时删除。
- 提供 JVM 测试证明普通 prefs 不包含 token，且加密存储可恢复。

### S2.4 HTTPS 与证书指纹绑定

- 桌面远程网关支持 TLS；首次启用生成配对专用自签证书和私钥，持久化于 userData，权限受限。
- 证书 SAN 包含当前 LAN IPv4 与 localhost；指纹为证书 SPKI 的 SHA-256，base64url 编码。
- 二维码 `liancode://pair?v=2` 增加 `scheme=https` 与 `certSha256`；mDNS TXT 增加 `scheme` 与 `certSha256`。
- Android 仅接受 v2 + HTTPS + 合法指纹；旧 v1/HTTP/无指纹连接拒绝并提示重新配对。
- OkHttp 同时校验证书链/主机名和 SPKI pin；SSE 与 REST 使用同一安全客户端。
- 证书轮换使旧 pin 失效，用户必须重新配对；不提供“忽略证书错误”开关。
- Android Manifest 设置 `usesCleartextTraffic="false"`，不配置明文网络安全配置。

### S2.5 生产整链

- 使用真实 Electron 主进程、真实 preload、fake sidecar HTTP/SSE 验证 IPC 和启动。
- 覆盖正常路径、越权/负向、失败注入、重启恢复。
- `npm run check` 必须从语法、类型、lint、单测到 renderer build 全绿。

## [S3] Out of Scope

- 公网域名、企业 CA、VPN/反向代理。
- Android 商店签名与上架。
- 外部工具 exactly-once。

## Tasks

- [ ] T1: 修复 Workflow 语法并恢复类型检查 — acceptance: `node --check src/main/workflows/runner.js` 与 `npm run typecheck` 通过 (covers: S2.1)
- [ ] T2: 补 P0 Runtime 回归与停用技能门禁 — acceptance: 现有 P0 测试全绿，新增缺失的负向/恢复/生产入口测试 (covers: S2.1)
- [ ] T3: 实现桌面 TLS 与 v2 配对契约 — acceptance: 二维码/mDNS 返回 HTTPS 和 SPKI 指纹，无证书时拒绝启动移动配对 (covers: S2.4)
- [ ] T4: 修复 Android 凭据与安全客户端 — acceptance: 普通 prefs 无 token，REST/SSE 仅 HTTPS 且 pin 不匹配时失败 (covers: S2.3, S2.4)
- [ ] T5: 补 Android JVM 测试与 Gradle 构建 — acceptance: `:app:testDebugUnitTest` 与 `:app:assembleDebug` 通过 (covers: S2.3, S2.4)
- [ ] T6: 建立真实 Electron fake-sidecar E2E — acceptance: 真实 preload/IPC 正常路径、越权与失败注入通过 (covers: S2.5)

## Journey log

- `npm ci` 后 npm 11 报告 5 个安装脚本未执行；验证时需确认 better-sqlite3/esbuild/Electron 原生工具链可用，不能把安装完成等同于可运行。
