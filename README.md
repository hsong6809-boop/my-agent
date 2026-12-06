# lian code（链）

自用的桌面通用 Agent：Electron 提供界面和可控 runtime，外部 `opencode serve` 负责模型推理与工具执行。应用自身提供项目与会话管理、自主任务、预算与恢复、长期记忆/RAG、MCP/Skills、子 Agent、Workflow、链路工作区、浏览器/文件预览、手机远程查看与审批。

> 当前状态：桌面 **1.3.0 已发布**（annotated 标签 `v1.3.0`）。1.3.0 的内容：会话折叠、运行状态细化、右侧子代理面板，以及引擎与请求链路的可靠性修复（取消请求配额、长任务不再被超时截断、引擎重启后不再留在僵尸运行态）。分支、标签和产物现状见 [docs/versioning.md](docs/versioning.md)。

## 快速开始

前置条件：

- Node.js 22.12+（CI 使用 Node 22；本机验证使用 Node 26.13.1）与 npm。
- OpenCode CLI 1.x。默认路径为 `D:\OpenCode\opencode-cli.exe`，可用 `OPENCODE_CLI` 覆盖。
- OpenCode 已配置模型凭证；本应用不单独保存模型 API Key。
- Android 开发额外需要 JDK 17 和 Android SDK。

```powershell
npm ci
npm run dev
```

`npm run dev` 会同时启动 Vite（`127.0.0.1:5173`）和 Electron 开发窗口。只构建渲染层或启动未打包的生产模式：

```powershell
npm run build
npm start
```

指定应用打开的项目目录：

```powershell
npx electron . --project "D:\你的项目"
```

## 日常使用

- 已安装 NSIS 版本时，直接使用开始菜单或桌面快捷方式。
- 源码工作树可使用 `scripts/launch.ps1`：渲染层变化时先重建，再启动或聚焦 Electron。它是开发机启动器，不包含在安装包中。
- 常用快捷键：`Ctrl+K` 命令面板，`Ctrl+P` 项目切换，`Ctrl+Alt+A` 全局唤起，`Esc` 中断当前发送。

## 常用命令

| 命令 | 作用 |
| --- | --- |
| `npm run dev` | Vite 热更新 + Electron 开发模式 |
| `npm run build` | 只构建 renderer 到 `src/renderer/dist` |
| `npm start` | 构建 renderer 后以生产模式启动未打包 Electron |
| `npm run check` | typecheck + lint + Vitest + renderer build |
| `npm run test:unit` | 只运行 Vitest 单元/集成测试 |
| `npm run test:e2e` | Playwright renderer E2E，使用 mock bridge，不启动 Electron/OpenCode |
| `npm run eval:agent` | 运行本地 fixture Agent 评测 |
| `npm run eval:agent:real` | 显式运行真实 OpenCode Agent smoke，会消耗模型额度 |
| `npm run typecheck` | renderer 与主进程 TypeScript 检查 |
| `npm run lint` | ESLint |
| `npm run scan:secrets` | 扫描源码、脚本、文档和 CI 中的密钥 |
| `npm run audit:deps` | 生产依赖安全审计 |
| `npm run sbom` | 生成 CycloneDX SBOM |
| `npm run dist` | 完整检查 + electron-builder + 生成 `release/SHA256SUMS.txt` |
| `npm run dist:dir` | 只构建免安装目录，不执行完整检查，也不生成校验清单 |

E2E 默认使用 Playwright Chromium。本机没有可用 Chromium 时，可指定 Edge：

```powershell
$env:CI = "1"
$env:E2E_PORT = "5187"
$env:PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
npm run test:e2e
```

## Agent 评测

`npm run eval:agent` 只使用本地 fixture，不启动 OpenCode、不消耗模型额度。回归预期为 2/3 任务成功、retry 任务执行 2 次、总计 5 次引擎调用；任一预期不满足都会非零退出。

真实 OpenCode smoke 必须显式开启，并会产生一次模型调用和对应的 OpenCode session：

```powershell
$env:EVAL_AGENT_PROJECT_DIR = "D:\你的项目"
$env:EVAL_AGENT_MODEL = "provider-id/model-id"  # 替换为已连接 provider 的实际模型
npm run eval:agent:real
```

`eval:agent:real` 会设置 `EVAL_AGENT_REAL=1`；直接运行 `node scripts/eval-agent.js` 时默认为 fixture，只有 `--real` 或 `EVAL_AGENT_REAL=1` 才进入真实模式。

| 环境变量 | 默认值 | 作用 |
| --- | --- | --- |
| `OPENCODE_CLI` | `D:\OpenCode\opencode-cli.exe` | OpenCode 1.x 可执行文件 |
| `EVAL_AGENT_PROJECT_DIR` | 当前工作目录 | sidecar 和评测任务使用的真实项目目录 |
| `EVAL_AGENT_MODEL` | 已连接的 `opencode-go` 默认模型，否则第一个已连接模型 | 固定评测模型，格式为 `providerID/modelID` |
| `EVAL_AGENT_CHECK_FILE` | `package.json` | 项目相对路径；文件必须是含非空 `name` 的 JSON |
| `EVAL_AGENT_TIMEOUT_MS` | `180000` | 引擎启动、SSE、单步和任务超时 |
| `EVAL_AGENT_MAX_COST_USD` | `1` | 任务费用预算 |
| `EVAL_AGENT_MAX_TOKENS` | `100000` | 任务 Token 预算 |

真实任务要求模型只读指定文件，并返回 `EVAL_RESULT:<package name>`；脚本通过 OpenCode 权限配置和逐次工具白名单限制为只读，遇到权限请求会直接失败。报告记录实际引擎版本、请求模型与 observed model、工具调用、任务状态、成功判定、Token、费用和 latency；用量来自最终 OpenCode session messages，未报告的字段为 `null`。通过条件为任务成功、响应标记精确匹配、至少一次真实读取工具返回了评测文件内容且没有权限请求。缺少引擎、凭证、模型或审计证据时明确失败并非零退出，不会跳过当真评测通过。

Android JVM 测试：

```powershell
cd android
.\gradlew.bat :app:testDebugUnitTest --no-daemon
```

## 项目结构

```text
src/
  main/                 Electron 主进程与 runtime 组合根
    runtime/            自主任务、计划、预算、调度、checkpoint
    workflows/          主进程 Workflow MVP（默认关闭）
    memory/             SQLite/FTS5/sqlite-vec 与 embedding
    tools/              ToolRegistry、MCP、Skills、插件、技能市场
    agents/             子 Agent 委派与成本汇总
    browser/            内置浏览器控制与 URL 安全策略
    mobile/             手机配对、HTTPS、mDNS 与设备授权
  preload/              contextBridge 白名单 API
  renderer/             React 界面、zustand 状态与事件投影
  shared/               IPC 频道、限制与默认路径常量
android/                Compose 手机客户端
prototypes/
  chain-workspace/      链路设计原型与交互参考，不参与生产构建
tools/skill-market/     官方技能市场目录、签名工具配套资源
tests/                   Vitest 与 Playwright 测试
scripts/                 启动、评测、探针、签名与校验脚本
docs/                    架构、版本规则、实施档案和设计基线
build/                   electron-builder 资源目录（图标，不是构建输出）
release/                 当前本地打包输出，已被 Git 忽略
```

注意：链路生产实现是 `src/renderer/src/components/chain`（接 `chains:*` IPC）与 `src/main/chains`；`ChainPage` 只转调 `ChainModePage`。`prototypes/chain-workspace` 仅保留设计原型、交互参考和旧测试，不能被当成当前实现的事实源。

## 当前能力

- **会话与项目**：项目注册、项目切换、会话新建/切换/重命名/删除、流式消息、Markdown/代码高亮、diff、工具卡片、附件与权限确认。
- **自主任务**：计划版本、依赖步骤、预算、暂停/继续/取消、定时触发、checkpoint、验收标准、结果验收与有限重规划；任务页可直接处理权限审批。
- **记忆/RAG**：用户/项目/Agent 隔离，SQLite FTS5 + 可选 sqlite-vec 混合检索，本地 embedding；无模型时降级为关键词检索。
- **工具平台**：动态 ToolRegistry、原生 MCP、MCP/Skills/插件管理、HTTP 域名 allowlist 与 SSRF 防护。
- **多 Agent**：独立子任务/子会话、委派、取消/重试、上下文与权限隔离、父子成本汇总。
- **Workflow**：主进程静态 DAG、有界并行、依赖屏障、预算预占、重试/恢复、IPC 与页面；`runtime.workflows.enabled` 默认关闭。
- **链路工作区**：与 Agent 并列的一级模式；链路库、设计/测试/固定三阶段、十类节点执行器、版本与运行时间线。前端在 `src/renderer/src/components/chain`，后端在 `src/main/chains`；`prototypes/chain-workspace` 仅为设计原型。
- **技能市场**：单官方源、Ed25519 目录签名、纯 Markdown、安装后默认停用；`skills.market.enabled` 默认关闭，真实官方源尚未配置。
- **启动反馈**：11 阶段 StartupCoordinator、状态 IPC、失败重试与 StartupPanel。
- **浏览器与文件**：右侧任务/文件/浏览器面板，`preview://` 文件预览，webview 安全约束。
- **手机远程**：局域网 HTTPS + SPKI 指纹配对、加密凭据、REST/SSE、项目/会话/任务与审批；默认关闭。
- **可靠性**：sidecar Basic Auth、健康重启、SSE 游标重放、IPC allowlist、renderer sandbox、结构化日志与预算限流。
- **可观测性**：主导航提供请求、延迟、重试、sidecar 健康、预算和最近任务概况。

## 打包

Windows x64 安装包：

```powershell
npm run dist
```

输出位于 `release/`。当前安装包未签名，更新源也未实际托管；不要仅凭本地存在安装包就宣称自动更新可用。macOS/Linux 虽有 electron-builder 配置，但没有正式验收证据。

历史 1.1.0 安装演练记录见 [docs/roadmap-1.2/verification.md](docs/roadmap-1.2/verification.md)。当前工作树还没有 1.2.0 安装包。

## 数据与安全边界

- 应用数据默认在 Windows `%APPDATA%\lian-code`；历史 `my-agent` 数据会在首次启动时尝试迁移。
- 项目注册、任务、Workflow、记忆、Skills、日志和远程令牌都保存在应用 userData，不提交到仓库。
- 模型凭证仍由 OpenCode 管理，本应用只读取其 provider/model 信息。
- renderer 不直连 sidecar，统一走 IPC；生产界面使用 `app://`，文件预览使用 `preview://`。
- 安装包不包含 OpenCode CLI，也不包含源码开发启动器。

## 文档入口

- [文档索引](docs/README.md)
- [架构说明](docs/architecture.md)
- [版本与分支规则](docs/versioning.md)
- [1.2 实施档案](docs/roadmap-1.2/README.md)
- [更新记录](CHANGELOG.md)

## 已知边界

- 真实 Electron/preload/fake-sidecar E2E 尚未完成；现有 E2E 是 renderer + mock bridge。
- Android JVM 测试已通过，但 APK 构建、模拟器/真机配对 smoke 尚未完成。
- 官方技能市场还没有真实 HTTPS 托管地址与生产公钥。
- Windows NSIS 只做过历史 1.1.0 安装/启动冒烟；1.2.0 升级、卸载和 N-1 回滚未验证。
- `xlsx` 依赖在历史审计中有 high advisory 且 npm 暂无修复版本；本轮未重新执行依赖审计。
- 真实 OpenCode smoke 已接入，但当前外部模型遇到地区限制或超时，尚无完整成功证据。
