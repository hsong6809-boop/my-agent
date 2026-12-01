---
feature: production-release
status: delivered
updated: 2026-11-27
source: feature/general-agent-runtime
---

# 测试、可观测性与发布生产化

> 历史交付快照：本文记录早期生产化改造，不代表当前依赖审计或发布状态。当前验证见 [../../roadmap-1.2/verification.md](../../roadmap-1.2/verification.md)。

## Report

**What was built** — Vitest/Playwright 测试、主进程 checkJs、ESLint、GitHub Actions、引擎版本/端点契约探针、多平台 electron-builder 配置、签名/更新钩子、SBOM、密钥扫描、SHA256 清单、数据保留/删除/脱敏、默认关闭的远程任务网关与设备配对。

**Historical verification** — typecheck/lint PASS；25 files/161 tests PASS；Playwright 冒烟 PASS；build PASS；当时 `npm audit --omit=dev` 为 0 vulnerabilities；SBOM/secret scan PASS；Electron smoke PASS。后续记录出现 `xlsx` high advisory，发布前必须重新审计。

## [S1] Problem

仓库只有 typecheck/build 和真实引擎手工探针，没有单元、集成、E2E、安全、性能或 Agent 评测；主进程不在 TypeScript 检查范围，发布也缺少固定引擎版本、签名、更新、SBOM 和依赖审计。需要把改造后的 runtime 变成可验证、可发布的产品。

## [S2] Design

### S2.1 自动化测试

使用 Vitest 覆盖纯领域模型、事件投影、任务状态机、预算、SSE 解析、IPC allowlist、存储和工具 Schema。主进程集成测试使用 fake sidecar HTTP/SSE，不依赖真实模型。Playwright 覆盖关键 UI 路径。Agent 评测集使用本地 fixture 与可选真实引擎，记录成功率、成本、延迟、工具准确率和安全违规。

### S2.2 静态检查与 CI

`tsconfig.main.json` 对 main/preload/shared 开启 `checkJs`，renderer 保持 strict。ESLint 覆盖 JS/TS/TSX。`npm test`、`npm run typecheck`、`npm run lint`、`npm run build` 串行门禁；GitHub Actions 在 Windows 上运行并上传测试报告。

### S2.3 引擎版本与兼容性

启动时读取 `opencode --version` 与已支持版本比较，拒绝未知主版本；记录最小/推荐版本。提供引擎契约探针，验证端点、SSE 事件、Basic Auth 和 inline config。安装包默认不硬编码单机路径，支持环境变量、应用配置和随包引擎目录。

### S2.4 发布、更新与供应链

electron-builder 增加 Windows/macOS/Linux 配置、代码签名环境变量钩子、可配置更新源和自动更新。构建产物生成 SHA256、SBOM、依赖审计和密钥扫描报告。没有配置签名证书或更新源时明确降级，不伪装成功；应用内自动回滚依赖发布渠道保留上一版本，当前不内建回滚服务器。

### S2.5 隐私与数据治理

设置页展示数据流说明，支持会话、任务、记忆、日志的保留期和一键删除。导出继续使用系统保存对话框，导入受限大小并校验 Schema。日志与诊断包默认脱敏，远程访问默认关闭。

### S2.6 可选远程访问

实现默认关闭的 loopback/LAN HTTP 网关，使用随机 bearer token 和只读任务列表；远程审批必须显式开启且绑定设备。提供响应式最小网页用于手机查看任务与审批。公网部署需要用户自行配置 TLS/VPN，不在应用内开 arbitrary tunnel。

## [S3] Out of Scope

- 不内置代码签名证书、商业更新服务器、自动回滚服务或公共插件市场。
- 不实现完整多租户 RBAC；存储模型预留 owner/tenant 字段。
- 不默认开放公网访问。

## Tasks

- [x] T1: 建立 Vitest 单元/集成测试与 fake sidecar fixture — acceptance: `npm test` 覆盖核心 runtime 且不依赖真实模型。
- [x] T2: 补主进程 TypeScript 检查、ESLint 和 CI — acceptance: 任一检查失败时 CI 明确失败并输出可定位报告。
- [x] T3: 实现引擎版本/契约探针与可配置路径 — acceptance: 未知版本和不兼容端点被拦截并给出修复提示。
- [x] T4: 配置多平台构建、签名钩子、更新源、SBOM/审计/密钥扫描 — acceptance: 有证书时启用签名，无证书时明确提示；生成 SHA256、SBOM 和审计报告。
- [x] T5: 实现数据保留/删除/脱敏与隐私设置 — acceptance: 用户可删除指定范围数据，日志和诊断包不包含明文密钥。
- [x] T6: 实现默认关闭的远程任务查看与审批网关 — acceptance: 无 token 请求返回 401，关闭远程访问后端口不可达。

## Journey log

- npmmirror 的 npm audit 接口返回 404；临时使用官方 registry 完成审计。升级 electron-updater 并覆盖 KaTeX 后，生产依赖审计为 0 vulnerabilities。
- Playwright 主包与 headless shell 的安装在下载后因环境超时未完成；本地使用已存在的 Chromium headless shell 完成 UI 冒烟，CI 仍按标准 `playwright install` 执行。
- 复审发现并修复：CI 只有单测和构建却上传不存在的 `playwright-report/`，E2E 从未在流水线执行；现在 CI 安装 Chromium 并运行 `npm run test:e2e`。
- 复审发现并修复：`eval-agent.js` 的 `safetyViolations` 硬编码 0；现在按 fixture 引擎调用文本匹配危险指令，非零即让评测失败，`engineCalls` 期望值也改为按 fixture 推导而非固定 5。
- 复审发现并修复：更新源接受任意 URL 且配置变更后不再重配；现在强制 HTTPS、URL 相同则跳过、变更后重新配置，并关闭自动安装避免静默升级。
- 复审发现并修复：`remoteAccess` 允许监听 `0.0.0.0` 但为明文 HTTP，且弱令牌会被接受；现在令牌短于 32 字符即重新生成，`configureRemoteAccess` 返回明文传输告警，`RemoteGateway.stop()` 等连接真正关闭后再重建。
