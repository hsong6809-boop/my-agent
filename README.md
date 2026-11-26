# My Agent

自用的桌面 agent：Electron 做界面，本地 `opencode serve` 做引擎。模型走 OpenCode Go 套餐，权限、文件编辑、diff、MCP、技能全部继承自 opencode。

## 运行

```powershell
npm start           # 正常启动
npm run dev         # 带 DevTools
```

指定项目目录（默认用当前工作目录）：

```powershell
npx electron . --project "D:\AI协作自动化项目\七猫网游文"
```

## 前置条件

- `opencode-cli` 可执行文件，默认找 `D:\OpenCode\opencode-cli.exe`，可用环境变量 `OPENCODE_CLI` 覆盖
- opencode 里已配好模型凭证（`~/.local/share/opencode/auth.json`），本项目的模型列表和额度都来自那里

## 结构

```
src/
  main/       应用入口、sidecar 托管、窗口、IPC
  preload/    contextBridge 桥接
  renderer/   界面（js 按模块拆，styles 分基础与布局）
  shared/     主进程常量
docs/
  architecture.md   分层、约定、扩展点
```

详细设计见 `docs/architecture.md`。

## 现在能做什么

聊天、多会话（按项目目录隔离）、模型切换。

## 还不能做什么

- 流式输出（要等整段回复结束才显示）
- 权限确认弹窗（让 agent 改文件或跑命令时会卡住，因为没人应答 opencode 的权限请求）
- 项目切换、会话重命名/删除
