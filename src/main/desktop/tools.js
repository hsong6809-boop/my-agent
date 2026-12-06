const { AppError } = require("../lib/errors");

const objectSchema = (properties, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

const PERMISSION = "desktop.automate";
const COORDINATE_NOTE = "坐标是 desktop_screenshot 返回的截图像素坐标（左上角为 0,0），不要用屏幕物理像素或 DIP。";
const REQUIRED_METHODS = Object.freeze([
  "screenshot",
  "listWindows",
  "focusWindow",
  "click",
  "drag",
  "typeText",
  "key",
  "scroll",
  "readClipboard",
  "writeClipboard",
]);

function assertDesktop(desktop) {
  if (!desktop) {
    throw new AppError("NATIVE_SERVICE_UNAVAILABLE", "桌面自动化不可用", { status: 503 });
  }
  const missing = REQUIRED_METHODS.filter((name) => typeof desktop[name] !== "function");
  if (missing.length) {
    throw new AppError("NATIVE_SERVICE_UNAVAILABLE", `桌面自动化不可用: ${missing.join(",")}`, {
      status: 503,
      details: { missing },
    });
  }
  return desktop;
}

const displayId = { type: "string", maxLength: 32 };
const pointX = { type: "integer", minimum: 0, maximum: 100_000 };
const pointY = { type: "integer", minimum: 0, maximum: 100_000 };

/**
 * 十个桌面工具的定义。风险分级：截图与窗口枚举 low，其余八个 high（registry 只对 high 逐次审批）。
 * @param {*} desktop DesktopController 实例
 */
function desktopToolDefinitions(desktop) {
  const controller = assertDesktop(desktop);
  const handler = (name) => (args, context) => controller[name](args ?? {}, {
    signal: context?.signal,
    traceId: context?.traceId,
    source: context?.source,
  });

  return [
    {
      name: "desktop_screenshot",
      version: "1.0.0",
      description: `截取指定显示器（默认主屏）并保存为 PNG，返回文件路径、像素宽高和显示器 DPI/boundsDip 信息。${COORDINATE_NOTE}`,
      inputSchema: objectSchema({ displayId }),
      risk: "low",
      permissions: [PERMISSION],
      timeoutMs: 30_000,
      maxOutputBytes: 64 * 1024,
      handler: handler("screenshot"),
    },
    {
      name: "desktop_list_windows",
      version: "1.0.0",
      description: "枚举当前桌面上的顶层可见窗口：标题、进程名、屏幕矩形、是否前台、是否最小化",
      inputSchema: objectSchema({ limit: { type: "integer", minimum: 1, maximum: 200, default: 200 } }),
      risk: "low",
      permissions: [PERMISSION],
      timeoutMs: 30_000,
      maxOutputBytes: 128 * 1024,
      handler: handler("listWindows"),
    },
    {
      name: "desktop_focus_window",
      version: "1.0.0",
      description: "把指定窗口置前（窗口 id 来自 desktop_list_windows）；每次调用都需要用户审批",
      inputSchema: objectSchema({ windowId: { type: "integer", minimum: 1 } }, ["windowId"]),
      risk: "high",
      permissions: [PERMISSION],
      timeoutMs: 30_000,
      maxOutputBytes: 32 * 1024,
      handler: handler("focusWindow"),
    },
    {
      name: "desktop_click",
      version: "1.0.0",
      description: `在指定坐标点击（左/右/中键，单击到三击）。${COORDINATE_NOTE}每次调用都需要用户审批`,
      inputSchema: objectSchema({
        x: pointX,
        y: pointY,
        button: { type: "string", enum: ["left", "right", "middle"], default: "left" },
        count: { type: "integer", minimum: 1, maximum: 3, default: 1 },
        displayId,
      }, ["x", "y"]),
      risk: "high",
      permissions: [PERMISSION],
      timeoutMs: 30_000,
      maxOutputBytes: 32 * 1024,
      handler: handler("click"),
    },
    {
      name: "desktop_drag",
      version: "1.0.0",
      description: `从 A 拖到 B（左键按住移动），可指定步数（≤200）与按住时长。${COORDINATE_NOTE}每次调用都需要用户审批`,
      inputSchema: objectSchema({
        fromX: pointX,
        fromY: pointY,
        toX: pointX,
        toY: pointY,
        steps: { type: "integer", minimum: 1, maximum: 200, default: 20 },
        holdMs: { type: "integer", minimum: 0, maximum: 5000, default: 120 },
        displayId,
      }, ["fromX", "fromY", "toX", "toY"]),
      risk: "high",
      permissions: [PERMISSION],
      timeoutMs: 30_000,
      maxOutputBytes: 32 * 1024,
      handler: handler("drag"),
    },
    {
      name: "desktop_type",
      version: "1.0.0",
      description: "向当前焦点窗口输入文本（支持中文，最多 8000 字符）。中文走剪贴板粘贴通道，结束后恢复原剪贴板内容；每次调用都需要用户审批",
      inputSchema: objectSchema({
        text: { type: "string", maxLength: 8_000 },
        channel: { type: "string", enum: ["auto", "unicode", "clipboard"], default: "auto" },
      }, ["text"]),
      risk: "high",
      permissions: [PERMISSION],
      timeoutMs: 30_000,
      maxOutputBytes: 32 * 1024,
      handler: handler("typeText"),
    },
    {
      name: "desktop_key",
      version: "1.0.0",
      description: "按一次组合键，如 ctrl+c、enter、alt+tab、shift+f5；每次调用都需要用户审批",
      inputSchema: objectSchema({ keys: { type: "string", minLength: 1, maxLength: 64 } }, ["keys"]),
      risk: "high",
      permissions: [PERMISSION],
      timeoutMs: 30_000,
      maxOutputBytes: 32 * 1024,
      handler: handler("key"),
    },
    {
      name: "desktop_scroll",
      version: "1.0.0",
      description: "在指定坐标（可省略，用当前光标位置）滚动滚轮，dy>0 向上、dx>0 向右，1 档约 3 行/100 像素；每次调用都需要用户审批",
      inputSchema: objectSchema({
        dy: { type: "integer", minimum: -100, maximum: 100, default: 0 },
        dx: { type: "integer", minimum: -100, maximum: 100, default: 0 },
        x: pointX,
        y: pointY,
        displayId,
      }),
      risk: "high",
      permissions: [PERMISSION],
      timeoutMs: 30_000,
      maxOutputBytes: 32 * 1024,
      handler: handler("scroll"),
    },
    {
      name: "desktop_clipboard_read",
      version: "1.0.0",
      description: "读取剪贴板文本（剪贴板可能含密码等敏感内容）；每次调用都需要用户审批",
      inputSchema: objectSchema({}),
      risk: "high",
      permissions: [PERMISSION],
      timeoutMs: 30_000,
      maxOutputBytes: 64 * 1024,
      handler: handler("readClipboard"),
    },
    {
      name: "desktop_clipboard_write",
      version: "1.0.0",
      description: "把文本（最多 8000 字符）写入剪贴板；每次调用都需要用户审批",
      inputSchema: objectSchema({ text: { type: "string", maxLength: 8_000 } }, ["text"]),
      risk: "high",
      permissions: [PERMISSION],
      timeoutMs: 30_000,
      maxOutputBytes: 32 * 1024,
      handler: handler("writeClipboard"),
    },
  ];
}

function registerDesktopTools(registry, desktop) {
  if (!desktop) return [];
  const definitions = desktopToolDefinitions(desktop);
  registry.registerMany(definitions);
  return definitions.map(({ name }) => name);
}

module.exports = { desktopToolDefinitions, registerDesktopTools, assertDesktop };
