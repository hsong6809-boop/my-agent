---
feature: 1.3.1-stability
status: delivered
updated: 2026-12-06
source: fix/1.3.1-stability
---

# B4 并行步骤调度与桌面自动化

## Report
[Not finalized yet]

## [S1] Problem

两项能力缺口限制了「桌面通用 agent」的定位：

1. **任务执行始终单步**：`runtime/task-runner.js:1115-1121` 每轮只取 `ready[0]`，依赖图算出的整批就绪步骤只跑第一个。多步骤任务的耗时几乎等于各步串行之和，且与模型速度无关——慢在调度。
2. **agent 无法操作本机应用**：现有 11 个原生工具只覆盖任务、记忆、画像、AGENTS.md、HTTP，浏览器工具只能操作 `<webview>` 内的页面。用户说「帮我在这台机器上点一下/输入一段」时 agent 无能为力。

## [S2] Design

### S2.1 就绪步骤批量调度

`runtime/task-runner.js` 的 `_loop` 改为批次调度：

- 并发度 `stepConcurrency`：`config.runtime.stepConcurrency`，默认 3，合法范围 1–4；为 1 时行为与改造前完全一致。
- 每轮取 `readySteps(task).slice(0, 空闲槽位)`。
- **安全不变式**：同一时刻只允许一个 `readOnly === false` 的步骤在飞。若本轮选中的批次中存在非只读步骤，则该步骤独占本轮（其它步骤延后到它完成）。
- 任务可变状态（checkpoint、plan、budget、step 状态）的所有写入走同一条串行化队列（promise 链），避免并发写竞态。
- 批次内任一步骤失败：中止其余在飞步骤（走现有 controller 的 abort），再进入既有验收/重规划流程，语义与串行时一致。
- 结果按**步骤声明顺序**合并进 `task.steps`，不按完成顺序，保证计划快照可复现。
- 事件仍逐步发 `step.started` / `step.completed`，渲染层已有投影（`runtime-adapter.ts`）无需改动。
- 只读步骤判定沿用现有 `READ_ONLY_PURPOSES` 与 `step.readOnly` 字段。

### S2.2 桌面自动化工具族

新增 `src/main/desktop/` 模块，`app-services.js` 在 `config.desktop.enabled === true` 时构造并注册工具。

工具清单（10 个，风险按 `registry.js` 的 low/medium/high 三档，只有 `high` 触发审批）：

| 工具 | 风险 | 作用 |
| --- | --- | --- |
| `desktop_screenshot` | low | 截取指定显示器（默认主屏），存 PNG 到 userData 并返回路径与尺寸 |
| `desktop_list_windows` | low | 枚举顶层可见窗口：标题、进程名、bounds、是否前台 |
| `desktop_focus_window` | high | 按窗口 id 置前 |
| `desktop_click` | high | 按坐标点击（左/右/中、单/双击） |
| `desktop_drag` | high | 从 A 拖到 B，可指定步数与按住时长 |
| `desktop_type` | high | 输入文本（支持中文，走剪贴板粘贴通道，结束后恢复原剪贴板） |
| `desktop_key` | high | 按键/组合键（`ctrl+c`、`enter`、`alt+tab` 等） |
| `desktop_scroll` | high | 滚轮滚动指定像素/行数 |
| `desktop_clipboard_read` | high | 读取剪贴板文本 |
| `desktop_clipboard_write` | high | 写入剪贴板文本 |

实现分工：

- **截图**：Electron `desktopCapturer` + `nativeImage`，零新增依赖。返回 `{ path, width, height, display: { id, scaleFactor, boundsDip } }`。
- **剪贴板**：Electron `clipboard` 模块，零新增依赖。
- **输入与窗口操作**：`src/main/desktop/win-input.js` 用 PowerShell `-EncodedCommand` 执行内联 C#（`Add-Type` 调 user32 `SendInput` / `EnumWindows` / `SetForegroundWindow`）。不落临时脚本文件、不引原生模块、不做字符串拼接式命令行。
- **DPI**：helper 入口先 `SetProcessDpiAwarenessContext(PER_MONITOR_AWARE_V2)`，避免坐标被系统缩放虚拟化。
- **坐标空间**：对外一律使用**截图像素坐标**；控制器用 `display.boundsDip` 与截图实际宽高算出比例后转成物理像素再交给 helper。工具描述里写明这一约定，并在 `desktop_screenshot` 返回值中给出换算所需的全部信息。

### S2.3 桌面能力的安全边界

- **默认关闭**：`config.desktop.enabled` 默认 `false`；关闭时这些工具根本不注册，agent 看不到它们。
- **只读 agent 隔离**：只读 Agent（`READ_ONLY_AGENT_CONFIG`）用通配符 deny，天然不含桌面工具；不额外放行。
- **审批**：8 个 `high` 工具必须在渲染层审批后执行（`registry.js:271` 现有闸门），审批作用域键为 `tool + 参数签名`（B2 的 S2.5）。
- **输入上限**：文本输入 ≤ 8000 字符；拖拽步数 ≤ 200；坐标必须落在显示器 bounds 内，越界直接报 `DESKTOP_INVALID_INPUT`。
- **剪贴板**：`desktop_type` 走剪贴板通道时必须先快照原内容并在 `finally` 恢复；`desktop_clipboard_read` 记为 `high`（剪贴板可能含密码）。
- **不提供的能力**：不实现进程启动、窗口关闭、注入其他进程、读取其他窗口内容（截图除外），这些留给未来的独立能力评审。

## [S3] Out of Scope

- 不做 macOS / Linux 实现（`win-input.js` 仅在 win32 可用；其它平台工具返回 `DESKTOP_UNSUPPORTED`）。
- 不做 OCR / UI Automation 元素树（只给截图 + 坐标）。
- 不做任务级并行的可视化配置 UI，只提供配置项默认值。
- 不改 `Workflow` 的并行调度（那是独立 DAG 执行器）。
- 不改只读 agent 配置与既有权限模型。

## Tasks

- [x] T4.1: 就绪步骤批量调度与串行化写入 — acceptance: 3 个独立只读步骤并发总耗时接近单步而非三倍；并发 1 时行为与改造前一致；非只读步骤永不并发 (covers: S2.1)
- [x] T4.2: 桌面模块骨架 + 截图/窗口枚举/剪贴板 — acceptance: 在真实桌面上截图成功、枚举到窗口、剪贴板读写正确 (covers: S2.2)
- [x] T4.3: 输入类工具（点击/拖拽/输入/按键/滚动） — acceptance: 在记事本上完成「输入中文 → 点按钮 → 滚动」闭环；坐标换算在 125% 缩放下正确 (covers: S2.2, S2.3)
- [x] T4.4: 注册、配置开关与审批接线 — acceptance: 默认关闭时工具不出现；开启后 high 工具逐次审批；只读 agent 仍看不到 (covers: S2.3)

## Journey log

None
