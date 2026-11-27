---
feature: production-release
status: in-progress
updated: 2026-11-27
source: feature/general-agent-runtime
---

# 测试、可观测性与发布生产化

## Report

[Not finalized yet]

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

- [ ] T1: 建立 Vitest 单元/集成测试与 fake sidecar fixture — acceptance: `npm test` 覆盖核心 runtime 且不依赖真实模型。
- [ ] T2: 补主进程 TypeScript 检查、ESLint 和 CI — acceptance: 任一检查失败时 CI 明确失败并输出可定位报告。
- [ ] T3: 实现引擎版本/契约探针与可配置路径 — acceptance: 未知版本和不兼容端点被拦截并给出修复提示。
- [ ] T4: 配置多平台构建、签名钩子、更新源、SBOM/审计/密钥扫描 — acceptance: 有证书时启用签名，无证书时明确提示；生成 SHA256、SBOM 和审计报告。
- [ ] T5: 实现数据保留/删除/脱敏与隐私设置 — acceptance: 用户可删除指定范围数据，日志和诊断包不包含明文密钥。
- [ ] T6: 实现默认关闭的远程任务查看与审批网关 — acceptance: 无 token 请求返回 401，关闭远程访问后端口不可达。

## Journey log

- npmmirror 的 npm audit 接口返回 404；临时使用官方 registry 完成审计。升级 electron-updater 并覆盖 KaTeX 后，生产依赖审计为 0 vulnerabilities。
- Playwright 主包与 headless shell 的安装在下载后因环境超时未完成；本地使用已存在的 Chromium headless shell 完成 UI 冒烟，CI 仍按标准 `playwright install` 执行。
