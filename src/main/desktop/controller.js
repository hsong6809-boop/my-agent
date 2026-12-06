const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { AppError } = require("../lib/errors");
const { WinHelper, parseKeyCombo } = require("./win-helper");

const MAX_TEXT_CHARS = 8_000;
const MAX_DRAG_STEPS = 200;
const MAX_WINDOW_LIMIT = 200;
const MAX_SCROLL_NOTCHES = 100;
const MAX_CLICKS = 3;
const WHEEL_NOTCH = 120;
const SCREENSHOT_DIR = "desktop-screenshots";
const BUTTONS = Object.freeze(["left", "right", "middle"]);
// 非 ASCII（含中文）走剪贴板粘贴通道，纯 ASCII 直接 SendInput 注入 Unicode。
const NEEDS_CLIPBOARD = /[^\t\n\r\u0020-\u007e]/;

function invalid(message, details) {
  return new AppError("DESKTOP_INVALID_INPUT", message, { status: 400, details });
}

/**
 * @param {any} value
 * @param {{ field: string, min: number, max: number, fallback?: number }} options
 */
function integerArg(value, { field, min, max, fallback }) {
  if (value === undefined || value === null) {
    if (fallback === undefined) throw invalid(`${field} 必填`, { field });
    return fallback;
  }
  if (!Number.isSafeInteger(value)) throw invalid(`${field} 必须是整数`, { field });
  if (value < min || value > max) throw invalid(`${field} 超出范围 ${min}..${max}`, { field, value });
  return value;
}

function textArg(value, { field, max = MAX_TEXT_CHARS }) {
  if (typeof value !== "string") throw invalid(`${field} 必须是字符串`, { field });
  if (value.length > max) throw invalid(`${field} 最多 ${max} 字符`, { field, length: value.length });
  return value;
}

function buttonArg(value) {
  if (value === undefined || value === null) return "left";
  if (!BUTTONS.includes(value)) throw invalid("button 只能是 left/right/middle", { button: String(value) });
  return value;
}

/** 把 helper 的物理像素显示器信息补上 DIP 视图（对外暴露的是 boundsDip）。 */
function describeDisplay(raw, aware) {
  const dpi = Number.isFinite(raw.dpi) && raw.dpi > 0 ? raw.dpi : 96;
  const scaleFactor = aware === false ? 1 : dpi / 96;
  const bounds = { x: raw.x, y: raw.y, width: raw.width, height: raw.height };
  return {
    id: String(raw.id),
    name: String(raw.name ?? ""),
    primary: raw.primary === true,
    scaleFactor,
    bounds,
    boundsDip: {
      x: Math.round(bounds.x / scaleFactor),
      y: Math.round(bounds.y / scaleFactor),
      width: Math.round(bounds.width / scaleFactor),
      height: Math.round(bounds.height / scaleFactor),
    },
  };
}

/**
 * 截图像素坐标 → 物理像素坐标。
 * 比例来自「截图实际宽高 / display.boundsDip」，再乘 scaleFactor 回到物理像素，
 * 因此 125%/150% 缩放和异常退化（截图被系统虚拟化）都走同一套公式。
 */
function toPhysical(offset, display, image) {
  const ratioX = image.width / display.boundsDip.width;
  const ratioY = image.height / display.boundsDip.height;
  return {
    x: Math.round((display.boundsDip.x + offset.x / ratioX) * display.scaleFactor),
    y: Math.round((display.boundsDip.y + offset.y / ratioY) * display.scaleFactor),
  };
}

class DesktopController {
  /**
   * @param {{ helper?: WinHelper, userDataDir?: string, platform?: NodeJS.Platform }} [options]
   */
  constructor({ helper, userDataDir, platform = process.platform } = {}) {
    this.platform = platform;
    this.helper = helper ?? new WinHelper({ platform });
    this.screenshotDir = path.join(userDataDir || path.join(os.tmpdir(), "lian-desktop"), SCREENSHOT_DIR);
    this.displays = new Map();
    this.captures = new Map();
    this.primaryId = null;
  }

  ensureSupported() {
    if (this.platform !== "win32") {
      throw new AppError("DESKTOP_UNSUPPORTED", "桌面自动化目前只支持 Windows", {
        status: 501,
        details: { platform: this.platform },
      });
    }
  }

  rememberDisplays(displays, aware) {
    if (!Array.isArray(displays) || !displays.length) return;
    this.displays.clear();
    for (const raw of displays) {
      const described = describeDisplay(raw, aware);
      this.displays.set(described.id, described);
    }
    const primary = displays.find((item) => item.primary === true);
    this.primaryId = String(primary ? primary.id : displays[0].id);
  }

  async ensureGeometry(context) {
    if (this.displays.size) return;
    const probe = await this.helper.screenshot({ probe: true }, context);
    this.rememberDisplays(probe.displays, probe.aware);
    if (!this.displays.size) throw invalid("枚举不到任何显示器");
  }

  /** 解析目标显示器 + 该显示器截图的实际像素尺寸。 */
  async displayState(displayId, context) {
    await this.ensureGeometry(context);
    const wanted = displayId === undefined || displayId === null ? null : String(displayId);
    const display = wanted ? this.displays.get(wanted) : this.displays.get(this.primaryId);
    if (!display) {
      throw invalid(`未知显示器: ${wanted}`, { displayId: wanted, available: [...this.displays.keys()] });
    }
    const capture = this.captures.get(display.id);
    const image = capture
      ? { width: capture.width, height: capture.height }
      : { width: display.bounds.width, height: display.bounds.height };
    return { display, image };
  }

  async pointIn(displayId, x, y, context) {
    const { display, image } = await this.displayState(displayId, context);
    const offsetX = integerArg(x, { field: "x", min: 0, max: image.width - 1 });
    const offsetY = integerArg(y, { field: "y", min: 0, max: image.height - 1 });
    return { display, image, offset: { x: offsetX, y: offsetY }, physical: toPhysical({ x: offsetX, y: offsetY }, display, image) };
  }

  async screenshot(args = {}, context = {}) {
    this.ensureSupported();
    const displayId = args.displayId === undefined || args.displayId === null ? null : String(args.displayId);
    const name = `shot-${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(3).toString("hex")}.png`;
    const target = path.join(this.screenshotDir, name);
    const raw = await this.helper.screenshot({ displayId, path: target }, context);
    this.rememberDisplays(raw.displays, raw.aware);
    let bytes = 0;
    try {
      bytes = fs.statSync(raw.path).size;
    } catch {
      throw new AppError("DESKTOP_SCREENSHOT_FAILED", "截图文件没有落盘", { status: 500, details: { path: raw.path } });
    }
    if (!(raw.width > 0 && raw.height > 0) || bytes <= 0) {
      throw new AppError("DESKTOP_SCREENSHOT_FAILED", "截图结果无效", {
        status: 500,
        details: { width: raw.width, height: raw.height, bytes },
      });
    }
    const display = this.displays.get(String(raw.display.id)) ?? describeDisplay(raw.display, raw.aware);
    this.captures.set(display.id, { width: raw.width, height: raw.height });
    return {
      path: raw.path,
      width: raw.width,
      height: raw.height,
      bytes,
      display,
      displays: [...this.displays.values()],
      dpiAware: raw.aware,
      dpiNotes: raw.notes,
      coordinateSpace: "screenshot",
    };
  }

  async listWindows(args = {}, context = {}) {
    this.ensureSupported();
    const limit = integerArg(args.limit, { field: "limit", min: 1, max: MAX_WINDOW_LIMIT, fallback: MAX_WINDOW_LIMIT });
    const result = await this.helper.listWindows({ limit }, context);
    return { count: result.count, foregroundWindowId: result.foregroundWindowId, windows: result.windows };
  }

  async focusWindow(args = {}, context = {}) {
    this.ensureSupported();
    const windowId = integerArg(args.windowId, { field: "windowId", min: 1, max: Number.MAX_SAFE_INTEGER });
    const result = await this.helper.focusWindow({ windowId }, context);
    return { windowId, foregroundWindowId: result.foregroundWindowId };
  }

  async click(args = {}, context = {}) {
    this.ensureSupported();
    const point = await this.pointIn(args.displayId, args.x, args.y, context);
    const button = buttonArg(args.button);
    const count = integerArg(args.count, { field: "count", min: 1, max: MAX_CLICKS, fallback: 1 });
    const result = await this.helper.click({ x: point.physical.x, y: point.physical.y, button, count }, context);
    return {
      displayId: point.display.id,
      x: point.offset.x,
      y: point.offset.y,
      physicalX: point.physical.x,
      physicalY: point.physical.y,
      button: result.button,
      count: result.count,
    };
  }

  async drag(args = {}, context = {}) {
    this.ensureSupported();
    const from = await this.pointIn(args.displayId, args.fromX, args.fromY, context);
    const to = await this.pointIn(args.displayId, args.toX, args.toY, context);
    const steps = integerArg(args.steps, { field: "steps", min: 1, max: MAX_DRAG_STEPS, fallback: 20 });
    const holdMs = integerArg(args.holdMs, { field: "holdMs", min: 0, max: 5_000, fallback: 120 });
    await this.helper.drag({
      fromX: from.physical.x,
      fromY: from.physical.y,
      toX: to.physical.x,
      toY: to.physical.y,
      steps,
      holdMs,
    }, context);
    return {
      displayId: from.display.id,
      from: { x: from.offset.x, y: from.offset.y, physicalX: from.physical.x, physicalY: from.physical.y },
      to: { x: to.offset.x, y: to.offset.y, physicalX: to.physical.x, physicalY: to.physical.y },
      steps,
      holdMs,
    };
  }

  async typeText(args = {}, context = {}) {
    this.ensureSupported();
    const text = textArg(args.text, { field: "text" });
    const requested = args.channel === undefined || args.channel === null ? "auto" : String(args.channel);
    if (!["auto", "unicode", "clipboard"].includes(requested)) {
      throw invalid("channel 只能是 auto/unicode/clipboard", { channel: requested });
    }
    const channel = requested === "auto" ? (NEEDS_CLIPBOARD.test(text) ? "clipboard" : "unicode") : requested;
    if (channel === "unicode") {
      const result = await this.helper.typeText({ text }, context);
      return { channel, length: text.length, typed: result.length, clipboardRestored: null };
    }
    // 剪贴板通道：先快照，无论成功失败都要在 finally 恢复原内容。
    const snapshot = await this.helper.readClipboard(context);
    let restoreError = null;
    try {
      await this.helper.writeClipboard({ text }, context);
      await this.helper.key({ combo: "ctrl+v" }, context);
    } finally {
      try {
        await this.helper.writeClipboard({ text: snapshot.text }, context);
      } catch (err) {
        restoreError = err;
      }
    }
    if (restoreError) throw restoreError;
    return { channel, length: text.length, clipboardRestored: true };
  }

  async key(args = {}, context = {}) {
    this.ensureSupported();
    const parsed = parseKeyCombo(args.keys);
    await this.helper.key({ combo: parsed.label }, context);
    return { keys: parsed.label, virtualKeys: parsed.virtualKeys };
  }

  async scroll(args = {}, context = {}) {
    this.ensureSupported();
    const dy = integerArg(args.dy, { field: "dy", min: -MAX_SCROLL_NOTCHES, max: MAX_SCROLL_NOTCHES, fallback: 0 });
    const dx = integerArg(args.dx, { field: "dx", min: -MAX_SCROLL_NOTCHES, max: MAX_SCROLL_NOTCHES, fallback: 0 });
    if (dy === 0 && dx === 0) throw invalid("dy 与 dx 不能同时为 0");
    const hasX = args.x !== undefined && args.x !== null;
    const hasY = args.y !== undefined && args.y !== null;
    if (hasX !== hasY) throw invalid("x 与 y 必须同时提供");
    const point = hasX ? await this.pointIn(args.displayId, args.x, args.y, context) : null;
    const position = point ? { x: point.physical.x, y: point.physical.y } : { x: -1, y: -1 };
    if (dy !== 0) {
      await this.helper.scroll({ ...position, delta: dy * WHEEL_NOTCH, horizontal: false }, context);
    }
    if (dx !== 0) {
      await this.helper.scroll({ ...position, delta: dx * WHEEL_NOTCH, horizontal: true }, context);
    }
    return { dy, dx, position: point ? { x: point.offset.x, y: point.offset.y, physicalX: position.x, physicalY: position.y } : null };
  }

  async readClipboard(_args = {}, context = {}) {
    this.ensureSupported();
    const result = await this.helper.readClipboard(context);
    return { text: result.text, length: result.length };
  }

  async writeClipboard(args = {}, context = {}) {
    this.ensureSupported();
    const text = textArg(args.text, { field: "text" });
    const result = await this.helper.writeClipboard({ text }, context);
    return { length: result.length, verified: result.verified };
  }
}

module.exports = {
  DesktopController,
  MAX_TEXT_CHARS,
  MAX_DRAG_STEPS,
  MAX_SCROLL_NOTCHES,
  toPhysical,
  describeDisplay,
};
