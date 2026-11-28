---
feature: tool-extension-platform
status: delivered
updated: 2026-11-27
source: feature/general-agent-runtime
---

# 工具、MCP、Skills 与插件平台

## Report

**What was built** — ToolRegistry（Schema/权限/预算/超时/重试/输出上限）、带 Bearer token 的 loopback MCP 原生工具、MCP/Skills/插件配置与审计门禁、HTTP SSRF 防护、opencode 1.x inline config、MCP/Skills 管理 UI。

**Verification** — `tools-*.test.js` 23 tests PASS；真实 opencode `/mcp` 能发现 `my-agent-native`；typecheck/lint/test/build/smoke PASS。

## [S1] Problem

当前工具 registry 只负责 React 卡片渲染，MCP/Skills 页面只读，模型无法使用应用原生任务、记忆和连接器能力。需要建立可校验、可授权、可审计的工具平台，并让 opencode 能发现这些工具。

## [S2] Design

### S2.1 工具契约与注册表

工具定义包含名称、版本、JSON Schema、风险等级、超时、重试、并发、输出上限和执行 handler。主进程 `ToolRegistry` 在注册时校验 Schema，在执行前校验参数、权限与预算，在执行后截断输出并记录 trace。未知工具和 schema 不匹配直接拒绝。

### S2.2 应用原生 MCP 工具

主进程启动仅监听 loopback 的 MCP Streamable HTTP 服务，使用随机 token 认证，向 opencode 暴露：任务查询/控制、记忆写入/检索、通用 HTTP 请求、应用诊断。HTTP 工具只允许用户配置的域名，禁止 loopback、云元数据地址和重定向绕过；高风险写操作必须经过应用权限审批。

### S2.3 MCP 配置管理

MCP 配置保存在 userData，不在项目中散落密钥。每个 sidecar 启动时通过 `OPENCODE_CONFIG_CONTENT` 注入合并后的 `mcp.servers`、权限与压缩配置。页面支持新增、编辑、删除、启停、重连、OAuth/令牌状态查看；密钥只写环境变量引用或安全存储，不明文回显。

### S2.4 Skills 管理

应用级 Skills 存放在 userData 的版本化目录，通过 `OPENCODE_CONFIG_DIR` 注入 opencode。页面支持创建、编辑、删除、启停、版本与显式执行。Skill 文件使用 `SKILL.md` 约定，路径与文件名严格校验，禁止越界读取。

### S2.5 浏览器、桌面与 API 连接器

工具目录提供 Playwright MCP、computer-use MCP、GitHub MCP 等模板；安装后写入统一配置并重启对应 sidecar。通用 HTTP 连接器支持 GET/POST 等明确方法、超时、响应上限、认证头引用和 SSRF 防护。桌面自动化默认关闭，启用时展示风险并要求一次确认。

### S2.6 插件机制

插件以 npm 包名、版本、启用状态和权限声明形式管理。主进程只把已启用插件写入 opencode inline config；安装/更新前执行依赖审计，拒绝未声明权限的脚本。提供本地插件目录加载，不运营公共插件市场。

## [S3] Out of Scope

- 不实现插件商业市场、支付或审核后台。
- 不内置浏览器或桌面自动化引擎；通过 MCP 模板接入。
- 不存储第三方 OAuth 明文令牌；复用 opencode 的凭证机制。

## Tasks

- [x] T1: 实现 ToolRegistry、Schema 校验、权限/预算/超时/输出限制 — acceptance: 非法参数和超预算工具调用在执行前被拒绝并记录原因。
- [x] T2: 实现带 token 的 loopback MCP HTTP 服务与原生工具 — acceptance: opencode 可发现 memory/task/http 工具，未授权请求返回 401。
- [x] T3: 实现 MCP 配置存储、inline config 注入与生命周期管理 — acceptance: 页面增删启停后重启 sidecar，`/mcp` 返回一致状态。
- [x] T4: 实现应用级 Skills CRUD、版本与显式执行 — acceptance: 新建 skill 后 opencode `/skill` 可见，删除后不可见，越界路径被拒绝。
- [x] T5: 实现 MCP/Skills 管理 UI 与连接器模板 — acceptance: 用户可完成新增、编辑、启停、重连和风险确认。
- [x] T6: 实现插件配置与依赖审计 — acceptance: 未审计或权限声明不合法的插件不能启用。

## Journey log

- 本地锁定 opencode 1.3.13 使用 `mcp.<服务器名>` 配置；当前文档中的 `mcp.servers` 会导致 `ConfigInvalidError`。`buildOpencodeConfig` 已按 1.x 生成，并兼容把旧 `mcp.servers` 迁移为直接映射。
- 复审发现并修复：`HttpConnector` 的 `pinnedLookup` 只支持单地址回调，Node 以 `{ all: true }` 调用时会抛 `ERR_INVALID_IP_ADDRESS`，默认 transport 全部不可用；现同时支持单地址与地址数组两种契约并补单测。
- 复审发现并修复：原生 MCP 高风险工具固定 `approve: () => false`，`memory_write`/`task_control`/`http_request` 永远无法执行；现由 `tools.nativeAutoApprove` 配置与设置页开关控制，默认仍为拒绝。
- 复审发现并修复：MCP `${VAR}` 引用原样输出，opencode 1.x 只识别 `{env:VAR}`；现生成配置时统一转换并更新测试。
- 复审发现并修复：MCP 服务器列表状态取自本地缓存，远程状态不真实；现 `listMcpServers()` 合并 `/mcp` 的运行时状态、工具列表和错误。
