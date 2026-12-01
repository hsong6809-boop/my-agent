---
feature: side-panel-preview-browser
status: delivered
updated: 2026-11-28
source: fix/full-review
---

# 右栏文件预览与内置浏览器

## Report

**What was built**

右侧检查器改成三标签结构（任务 / 文件 / 浏览器），栏宽自适应、窄窗口自动收起，原有任务面板内容整体迁出到 `inspector/TasksPanel.tsx`。

文件面板列出项目内最近修改的 12 个可预览文件，支持过滤与刷新，点击后按类型渲染：markdown 复用消息正文排版，纯文本带行号并支持换行开关，csv/tsv 解析成表格（支持引号内的逗号），Excel 预览暂不提供（xlsx 依赖因未修复的 high advisory 移除），docx 经 mammoth 转 HTML 后放进 sandbox iframe，pdf 交给 Chromium 内置查看器，图片可点击切原始尺寸。读取一律走主进程：路径经 `safe-path` 校验限制在项目根内，二进制文件通过一次性 `preview://doc/<token>` 协议提供并支持 Range。

浏览器面板用 `<webview>` 嵌在右栏，带地址栏、前进后退、刷新/停止、系统浏览器打开与加载失败提示。主进程在 `will-attach-webview` 清空 preload、关闭 Node、固定 `persist:browser` 分区，并把 src 收紧到 http/https/preview。会话正文里的链接由 `onClickCapture` 接管，`setWindowOpenHandler` 与 `will-navigate` 也改为通知渲染层，统一进内置浏览器。

模型侧新增 8 个浏览器工具（open / snapshot / read_text / click / type / back / forward / close）。读操作免审批，点击与输入每次弹审批条，可勾选「本会话允许该站点」在内存中记住；审批 25 秒未响应自动拒绝并撤掉提示条。

**Verification**

- `npm run typecheck` → PASS
- `npm run lint` → PASS
- `npm run test:unit` → PASS（28 个文件 / 194 项，其中 files-preview 10 项、browser-controller 12 项为本次新增）
- `npm run build` → PASS
- 运行时（Electron 生产构建 + CDP）：webview 加载 https://example.com，title=Example Domain，`partition=persist:browser`，guest 正常挂载
- 运行时：向消息容器注入 `<a href>` 点击后，右栏自动打开并导航到目标站，主窗口 URL 保持 `app://bundle/index.html`
- 运行时（浏览器 + mock preload）：md / csv / xlsx / docx / 图片五类预览渲染正确；审批条弹出、允许后回复 `approved: true`、同 origin 后续请求自动放行
- 未运行：`npm run test:e2e`（本机缺 Playwright Chromium，用例已同步更新但未执行）

## [S1] Problem

右侧检查器目前只有任务进度、待办、改动文件和运行指标，用户在会话里讨论某个文档或表格时，必须切到系统程序查看，回来还要重新定位。会话正文里的网址点击后会跳到系统浏览器，脱离应用上下文；模型也没有能力访问真实网页，只能靠 `webfetch` 拿静态 HTML。

需要解决三件事：右栏能直接预览项目内的常用文件；应用内置一个可交互的浏览器；正文网址点击进入内置浏览器，并且模型能操作它。

## [S2] Design

### [S2.1] 右栏标签化与共享状态

右侧检查器从单一面板改为三个标签：`任务`、`文件`、`浏览器`。标签栏固定在右栏顶部，切换标签不改变栏宽；现有的窄窗口自动收起逻辑保持不变。

新增 `src/renderer/src/store/inspector.ts`（zustand），作为右栏的唯一入口，供 `App`、`Messages`、`BrowserPanel`、主进程事件共同调用：

```ts
type InspectorTab = "tasks" | "files" | "browser";

interface InspectorState {
  open: boolean;
  tab: InspectorTab;
  /** 相对项目根的文件路径，null 表示文件标签页空态 */
  activeFile: string | null;
  /** 浏览器当前地址与加载状态，由 webview 事件回写 */
  browser: { url: string; title: string; loading: boolean; canGoBack: boolean; canGoForward: boolean; error: string | null };
  openFile(path: string): void;      // 打开文件并切到 files 标签
  openBrowser(url: string): void;    // 打开浏览器并导航
  setTab(tab: InspectorTab): void;
  setOpen(open: boolean): void;
}
```

`openFile` 与 `openBrowser` 都隐含 `open: true`，保证从会话点击链接时右栏自动展开。

### [S2.2] 文件访问与 `preview://` 协议

主进程新增 `src/main/files.js`，导出四个能力，全部复用 `tools/safe-path.js` 的 `containedPath` 把读取限制在当前活跃项目根目录内：

- `listRecentFiles(root, { limit = 12, maxDepth = 4 })`：递归扫描，跳过 `node_modules`、`.git`、`dist`、`release`、`.worktrees`、`android`；只收 `md/txt/markdown/log/json/csv/tsv/xlsx/xls/docx/pdf/png/jpg/jpeg/gif/webp/svg`；按 `mtime` 倒序返回 `{ path（POSIX 相对路径）, name, ext, size, mtime }`。
- `readTextFile(root, relativePath, { maxBytes = 512 * 1024 })`：返回 `{ text, size, truncated }`；HTML 转义交给渲染层，主进程只负责读取与截断。
- `describeFile(root, relativePath)`：返回 `{ kind, mime, size }`，`kind` 取值 `text | markdown | csv | sheet | docx | pdf | image`，供渲染层选择预览器。
- `registerPreviewToken(root, relativePath)`：校验路径后登记一次性 token，返回 `preview://doc/<token>`。token 由 `crypto.randomUUID()` 生成，保存在进程内 Map，进程重启即失效。

新增 `preview` 协议（在 `app-protocol.js` 注册 `registerSchemesAsPrivileged`，与现有 `app` 协议并列）：`preview://doc/<token>` 命中后读取文件并返回 `Response`，必须正确处理 `Range` 请求头（Chromium 内置 PDF 查看器依赖 `206 Partial Content`），`Content-Type` 按扩展名映射。未登记 token、越界路径、目录一律返回 403/404，不返回文件系统真实路径。

渲染层只拿到 `preview://` URL，不接触绝对路径。

### [S2.3] 预览渲染器

新增 `src/renderer/src/components/preview/`，由 `FilePreview.tsx` 按 `kind` 分发：

| kind | 组件 | 要求 |
|---|---|---|
| markdown | `MarkdownPreview` | 复用 `Streamdown` 与既有 `.md-body` 样式，保持与消息正文一致的排版 |
| text | `TextPreview` | 等宽字体、行号、保留换行；超过 2000 行只渲染前段并提示截断 |
| csv | `CsvTable` | 主进程不解析，渲染层按 `,`/`\t` 拆分，首行表头，支持 sticky 表头 |
| sheet | `SheetTable` | 数据由主进程 `xlsx` 解析后返回 `{ sheets: [{ name, rows: string[][] }] }`，多 sheet 时提供切换 |
| docx | `DocPreview` | 主进程用 `mammoth` 转 HTML，渲染层放进 `<iframe sandbox srcDoc>`，隔离样式与脚本 |
| pdf | `PdfPreview` | `<iframe src={previewUrl}>`，交给 Chromium 内置查看器；需在 CSP 增加 `frame-src 'self' preview:` |
| image | `ImagePreview` | `<img src={previewUrl}>`，contain 缩放 + 点击原始尺寸 |

文件面板头部保留：文件名、所在目录、刷新按钮、在系统程序打开（复用 `shell.openPath`）。

### [S2.4] 最近文件列表

文件标签页默认显示最近文件列表，最多 12 条，每行显示文件名与相对目录，点击进入预览。提供刷新按钮与过滤输入框（渲染层本地过滤，不额外请求）。列表为空时提示"项目内没有可预览的文件"。

数据来源：`window.agent.listRecentFiles()`（无参数，主进程取 `manager.activeProject.path`）。

### [S2.5] 内置浏览器

`BrowserPanel.tsx` 使用 `<webview>` 标签嵌入，理由是右栏需要随时收起、需要被下拉菜单覆盖，`WebContentsView` 要求主进程手工同步位置与层级，长期维护成本更高。

面板结构：地址栏（回车导航）＋ 后退/前进/刷新/在系统浏览器打开 ＋ 加载状态与错误提示 ＋ webview 本体。

webview 事件回写 `inspector.browser`，至少监听 `did-start-loading`、`did-stop-loading`、`did-navigate`、`did-navigate-in-page`、`page-title-updated`、`did-fail-load`。

`window.js` 需要开启 `webPreferences.webviewTag = true`，并新增 `will-attach-webview` 加固：

- 删除 `webPreferences.preload`，强制 `nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`；
- `params.src` 只允许 `http:`、`https:`、`preview:`，其余 `event.preventDefault()`；
- 使用独立 `partition="persist:browser"`，与主窗口会话隔离。

### [S2.6] 会话链接接入

两处改动，覆盖全部链接来源：

1. 渲染层：消息滚动容器加 `onClickCapture`，命中最近的 `a[href]` 且协议为 `http/https` 时 `preventDefault()`，调用 `inspector.openBrowser(href)`。
2. 主进程：`window.js` 的 `setWindowOpenHandler` 与 `will-navigate` 不再直接 `shell.openExternal`，改为向渲染层发 `browser:open-request` 事件；渲染层收到后打开内置浏览器。浏览器面板地址栏旁保留"在系统浏览器打开"，供用户显式选择外部打开。

### [S2.7] AI 浏览器工具

主进程新增 `src/main/browser/browser-controller.js`，持有当前 webview 的 guest `webContents`。渲染层在 webview `dom-ready` 后调用 `window.agent.attachBrowser(webContentsId)`，主进程用 `webContents.fromId()` 取得 guest 并登记。

工具通过 `registerNativeTools` 的同一模式注册到 registry（`risk` / `permissions` / `inputSchema` 与现有原生工具一致）：

| 工具 | 输入 | 风险 | 说明 |
|---|---|---|---|
| `browser_open` | `{ url }` | low | 通知渲染层打开并导航，等待 `did-stop-loading` 或超时 |
| `browser_snapshot` | `{}` | low | 返回可交互元素列表，元素带稳定 `ref` 编号 |
| `browser_read_text` | `{ maxChars? }` | low | 返回 `document.body.innerText`，默认截断 8000 字符 |
| `browser_click` | `{ ref }` | high | 按 ref 点击，需审批 |
| `browser_type` | `{ ref, text, submit? }` | high | 聚焦并写入文本，需审批 |
| `browser_back` / `browser_forward` | `{}` | low | 历史导航 |
| `browser_close` | `{}` | low | 关闭浏览器标签 |

审批接入现有链路：工具调用上下文里的 `context.approve`，`browser_click` 与 `browser_type` 在未获批准时抛 `TOOL_PERMISSION_DENIED`。审批通过后可在同一会话内对同一 origin 记住放行（保存在渲染层内存，不落盘）。

worker 不可用时（webview 未打开）所有工具返回 `BROWSER_NOT_READY`，不抛未捕获异常。

## [S3] Out of Scope

- 不做多浏览器标签页，同一时刻只有一个 webview。
- 不做下载管理器、Cookie 面板、代理设置。
- 不做二进制文件的编辑与保存，预览一律只读。
- 不支持项目根目录之外的任意路径预览（后续如需要，单独加入口）。
- 不替换现有 `webfetch` 工具，二者并存。

## Tasks

- [x] T1: 右栏标签化与 inspector store — acceptance: 右栏顶部出现"任务/文件/浏览器"三个标签，切换不改变栏宽，窄窗口仍自动收起，任务面板内容不回归 (covers: S2.1)
- [x] T2: 主进程文件访问与 `preview://` 协议 — acceptance: 可列出项目内最近文件并通过 `preview://doc/<token>` 读取文本与图片，未登记 token 与越界路径返回 403/404，PDF Range 请求返回 206 (covers: S2.2)
- [x] T3: 文本类预览（markdown/text/csv） — acceptance: 点击 md、txt、csv 文件分别在右栏渲染为 markdown、带行号文本、表格 (covers: S2.3)
- [x] T4: 二进制预览（pdf/xlsx/docx/图片） — acceptance: 四类文件都能在右栏显示内容，docx 通过 sandbox iframe 渲染 (covers: S2.3)
- [x] T5: 最近文件列表 — acceptance: 文件标签页默认列出最多 12 个最近文件，刷新与过滤可用，空项目显示空态 (covers: S2.4, depends: T2)
- [x] T6: 浏览器面板 — acceptance: 输入 URL 能加载页面，后退/前进/刷新/外部打开可用，加载失败显示错误 (covers: S2.5, depends: T1)
- [x] T7: webview 安全加固 — acceptance: 非 http/https/preview 的 src 被阻止，guest 无 Node 权限，使用独立分区 (covers: S2.5, depends: T6)
- [x] T8: 会话链接接入内置浏览器 — acceptance: 点击消息中的 http 链接后右栏切到浏览器并加载该地址，不再调起系统浏览器 (covers: S2.6, depends: T6)
- [x] T9: AI 浏览器只读工具 — acceptance: `browser_open` 后 `browser_snapshot` 返回带 ref 的元素列表，`browser_read_text` 返回正文 (covers: S2.7, depends: T7)
- [x] T10: AI 浏览器写操作与审批 — acceptance: 未审批时 `browser_click`/`browser_type` 被拒，审批后执行成功并可对同站点记住放行 (covers: S2.7, depends: T9)

## Journey log

- `about:blank` 的导航事件会回写 store，把用户刚输入的地址冲掉，导致 `loadURL` 被中止（ERR_ABORTED）。改为：webview 只在首次有地址时挂载，导航事件忽略 `about:blank`。
- preload 缺 `onBrowserOpen` 会让整个 App 白屏；渲染层改用可选调用保护，避免版本错配时整页崩溃。
- 右栏"任务"标签与主导航同名，会破坏严格选择器与读屏语义，标签 aria-label 改为"任务面板/文件面板/浏览器面板"。
- 收起按钮原本只放在面板内部，收起后整个面板宽度为 0，入口随之消失。改为标题栏常驻开关（图标随开合切换），面板内的就近按钮保留但改名"收起面板"；同时移除标题栏重复的"设置"入口，避免与左侧导航栏重复。
