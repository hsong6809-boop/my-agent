# lian code（链）

自用的桌面通用 Agent：Electron 做界面，本地 `opencode serve` 做模型与工具执行引擎；应用自身提供自主任务、预算、checkpoint、长期记忆/RAG、MCP/Skills 管理、子 Agent 编排、可观测性和远程任务查看。模型走 OpenCode Go 套餐，权限、文件编辑、diff、MCP、技能继续继承自 opencode。

## 运行

**日常使用**：双击桌面上的 `lian code` 快捷方式即可，不用开终端。

快捷方式调用 `scripts/launch.ps1`，行为：

- 渲染层源码比构建产物新时，先自动重建（约 10 秒），避免打开旧代码
- 无需重建时约 4 秒启动
- 出错会弹窗提示，不会静默失败；构建日志在 `%TEMP%\lian-code-build.log`
- 想让它启动时指向别的项目目录，可给快捷方式加参数：`-File "...\launch.ps1" -ProjectDir "D:\某项目"`

**开发**：

```powershell
npm run dev         # Vite 热更新 + Electron（自动开 DevTools）
npm run build       # 只构建渲染层
npm start           # 构建后以生产模式启动
```

**打包安装包**：

```powershell
npm run dist        # 构建 + 生成 NSIS 安装包到 release\
npm run dist:dir    # 只生成免安装目录，不打包
```

产物是 `release\lian code Setup 0.3.0.exe`（约 150 MB），双击安装即可，会建开始菜单和桌面快捷方式。安装后首次启动的项目目录取用户主目录；之后会记住上次用的目录。

> 国内打包若卡在下载工具链，先设置镜像再跑：
> ```powershell
> $env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
> $env:ELECTRON_BUILDER_BINARIES_MIRROR = "https://npmmirror.com/mirrors/electron-builder-binaries/"
> ```

**快捷键**：`Ctrl+K` 命令面板，`Ctrl+Alt+A` 从任意位置唤起窗口。

指定项目目录（默认开发模式用当前目录）：

```powershell
npx electron . --project "D:\AI协作自动化项目\七猫网游文"
```

## 前置条件

- **Node.js**：已装在 `C:\Users\24345\nodejs`（v26.13.1 / npm 11.20.0）并加入用户 PATH。装完**要新开终端**（或重启 MiMo Desktop）才生效。PATH 若被改坏，原值备份在环境变量 `PATH_BAK_20261126`。
- `opencode-cli` 可执行文件，默认找 `D:\OpenCode\opencode-cli.exe`，可用环境变量 `OPENCODE_CLI` 覆盖
- opencode 里已配好模型凭证（`~/.local/share/opencode/auth.json`），本项目的模型列表和额度都来自那里

## 结构

```
src/
  main/           应用入口、sidecar 托管、SSE 事件桥、窗口、IPC、自定义协议
    runtime/      自主任务、计划、预算、调度、checkpoint 与恢复
    memory/       SQLite/FTS5/sqlite-vec 记忆与本地 embedding worker
    tools/        ToolRegistry、原生 MCP、MCP/Skills/插件配置、HTTP 连接器
    agents/       子 Agent 委派、子会话、取消/重试与成本汇总
  preload/        sandbox 兼容的 contextBridge 桥接（含事件订阅）
  renderer/
    index.html
    src/
      components/ 界面组件
      store/      状态与事件投影
      lib/        类型与工具
  shared/         主进程常量
docs/
  plan.md           完整方案：选型、设计、能力清单、实施计划
  architecture.md   分层、约定、扩展点
scripts/
  probe-events.js   事件流探针，排查引擎行为用
```

## 现在能做什么

- **会话**：列表（按项目目录隔离）、新建、切换、重命名、删除、多 tab 并行、切换项目目录
- **对话**：流式渲染、markdown + 代码高亮、思考块折叠、工具卡片（bash / apply_patch / read / todowrite / grep / glob / webfetch / task）、diff 视图、子会话卡片
- **输入**：`/` 斜杠命令、`@` 引用文件、拖拽或粘贴附件（图片 / PDF / 文本）、`↑` 召回上一条、`Esc` 中断
- **自主任务**：目标、计划版本、依赖步骤、预算、暂停/继续/取消、定时/事件触发、checkpoint 与重启恢复
- **记忆/RAG**：用户/项目/Agent 隔离，SQLite FTS5 + 可选 sqlite-vec 混合检索，本地 Transformers.js embedding，文本目录与允许域名 URL 索引
- **工具平台**：动态 ToolRegistry、原生 MCP 工具、MCP/Skills CRUD、HTTP SSRF 防护、插件审计门禁
- **多 Agent**：独立子会话、委派、取消/重试、上下文/记忆/权限隔离、父子成本汇总
- **可靠性**：sidecar Basic Auth、健康重启、硬超时、SSE 游标重放、IPC allowlist、renderer sandbox、结构化日志与预算限流
- **其它**：可观测性面板、远程任务查看、数据导出/删除、明暗主题、`Ctrl+K` 命令面板、`Ctrl+Alt+A` 全局唤起

## 仍需外部条件

- 代码签名证书、自动更新发布源、公网 TLS/VPN 需要自行配置。
- 本地向量检索需要预置 embedding 模型；没有模型时自动降级为 FTS5 关键词检索。
- Windows sidecar OS 级沙箱、商业插件市场和完整多租户 RBAC 未实现。
