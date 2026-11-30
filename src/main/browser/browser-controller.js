const crypto = require("crypto");
const { webContents } = require("electron");
const { AppError } = require("../lib/errors");
const { BrowserUrlGuard, normalizeUrl, secureGuest } = require("./browser-url-guard");

const BROWSER_CONTROL_TOOLS = new Set(["browser_click", "browser_type"]);
const SENSITIVE_FIELD = /(?:password|passwd|token|secret|credential|one-time-code|credit-card|cvv)/i;
const SENSITIVE_TYPES = new Set(["password", "hidden", "file"]);

const SNAPSHOT_SCRIPT = `(() => {
  const selector = 'a,button,input,textarea,select,[role="button"],[role="link"],[contenteditable="true"]';
  const items = [];
  let index = 0;
  for (const el of document.querySelectorAll(selector)) {
    if (index >= 120) break;
    const tag = el.tagName.toLowerCase();
    const type = String(el.getAttribute("type") || "").toLowerCase();
    const labels = [el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("title"), el.getAttribute("name"), el.getAttribute("id")];
    const label = labels.find(Boolean) || "";
    if (${JSON.stringify([...SENSITIVE_TYPES])}.includes(type) || /${SENSITIVE_FIELD.source}/i.test(type) || /${SENSITIVE_FIELD.source}/i.test(String(el.getAttribute("autocomplete") || "")) || labels.some((value) => /${SENSITIVE_FIELD.source}/i.test(String(value)))) continue;
    if (el.hidden || el.getAttribute("aria-hidden") === "true" || el.closest("[hidden],[aria-hidden='true']")) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    const style = window.getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none" || style.opacity === "0") continue;
    const ref = "e" + (++index);
    el.setAttribute("data-lian-ref", ref);
    const editable = ["input", "textarea", "select"].includes(tag) || el.getAttribute("contenteditable") === "true";
    const button = tag === "input" && ["button", "submit", "reset", "image"].includes(type);
    const text = String((editable ? label : el.innerText) || (button ? el.value : "") || "").trim().slice(0, 80);
    items.push({ ref, tag, type, text, href: el.getAttribute("href") || "" });
  }
  return { url: location.href, title: document.title, items };
})()`;

const READ_TEXT_SCRIPT = `(() => {
  const text = document.body ? document.body.innerText : "";
  return { url: location.href, title: document.title, text };
})()`;

function sensitiveGuardScript() {
  return `const type = String(el.getAttribute("type") || "").toLowerCase();
    const labels = [el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("name"), el.getAttribute("id")];
    if (${JSON.stringify([...SENSITIVE_TYPES])}.includes(type) || /${SENSITIVE_FIELD.source}/i.test(type) || /${SENSITIVE_FIELD.source}/i.test(String(el.getAttribute("autocomplete") || "")) || labels.some((value) => /${SENSITIVE_FIELD.source}/i.test(String(value)))) return { ok: false, reason: "敏感字段不允许执行浏览器操作" };`;
}

function clickScript(ref) {
  return `(() => {
    const el = document.querySelector('[data-lian-ref=${JSON.stringify(ref)}]');
    if (!el) return { ok: false, reason: "元素不存在或页面已刷新，请重新调用 browser_snapshot" };
    ${sensitiveGuardScript()}
    el.scrollIntoView({ block: "center" });
    el.focus();
    el.click();
    return { ok: true, tag: el.tagName.toLowerCase(), text: String(el.innerText || el.getAttribute("aria-label") || "").trim().slice(0, 80) };
  })()`;
}

function typeScript(ref, text, submit) {
  return `(() => {
    const el = document.querySelector('[data-lian-ref=${JSON.stringify(ref)}]');
    if (!el) return { ok: false, reason: "元素不存在或页面已刷新，请重新调用 browser_snapshot" };
    ${sensitiveGuardScript()}
    if (!(el instanceof HTMLInputElement) && !(el instanceof HTMLTextAreaElement) && !el.isContentEditable) return { ok: false, reason: "目标元素不是可输入字段" };
    el.focus();
    if (el.isContentEditable) {
      el.textContent = ${JSON.stringify(text)};
    } else {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(el, ${JSON.stringify(text)});
      else el.value = ${JSON.stringify(text)};
    }
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    ${submit ? 'el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));' : ""}
    return { ok: true };
  })()`;
}

function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalValue(value[key])]));
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalValue(value));
}

function cloneArgs(args) {
  return JSON.parse(canonicalJson(args ?? {}));
}

function originOf(rawUrl) {
  try {
    const url = new URL(rawUrl);
    return ["http:", "https:"].includes(url.protocol) ? url.origin : null;
  } catch {
    return null;
  }
}

function sanitizeSnapshot(result) {
  if (!result || typeof result !== "object") return result;
  const items = Array.isArray(result.items)
    ? result.items.filter((item) => !SENSITIVE_TYPES.has(String(item?.type ?? "").toLowerCase()) && !SENSITIVE_FIELD.test(String(item?.type ?? "")))
    : [];
  return { ...result, items };
}

class BrowserController {
  /**
   * @param {{ sendToRenderer?: (payload: unknown) => boolean, logger?: import("../lib/logger").LoggerLike | null, urlGuard?: BrowserUrlGuard }} [options]
   */
  constructor({ sendToRenderer, logger = null, urlGuard = new BrowserUrlGuard({ logger }) } = {}) {
    this.sendToRenderer = sendToRenderer ?? (() => false);
    this.logger = logger;
    this.urlGuard = urlGuard;
    this.guestId = null;
    this.currentOrigin = null;
    this.pendingApprovals = new Map();
  }

  attach(webContentsId) {
    if (!Number.isSafeInteger(webContentsId)) {
      throw new AppError("INVALID_SCHEMA", "webContentsId 不合法", { status: 400 });
    }
    const guest = webContents.fromId(webContentsId);
    if (!guest || guest.isDestroyed() || guest.getType() !== "webview") {
      throw new AppError("BROWSER_ATTACH_REJECTED", "只能挂载 webview 的 webContents", { status: 403 });
    }
    if (this.guestId !== webContentsId) this.pendingApprovals.clear();
    secureGuest(guest, { urlGuard: this.urlGuard, logger: this.logger });
    this.guestId = webContentsId;
    this.currentOrigin = originOf(guest.getURL?.());
    return { ok: true };
  }

  getGuest() {
    if (!this.guestId) return null;
    const guest = webContents.fromId(this.guestId);
    if (!guest || guest.isDestroyed()) {
      this.guestId = null;
      this.currentOrigin = null;
      this.pendingApprovals.clear();
      return null;
    }
    return guest;
  }

  requireGuest() {
    const guest = this.getGuest();
    if (!guest) {
      throw new AppError("BROWSER_NOT_READY", "内置浏览器尚未打开，请先用 browser_open 打开页面", { status: 503 });
    }
    return guest;
  }

  async requestOpen(url) {
    this.sendToRenderer({ type: "browser.open", url });
  }

  async waitForGuest(timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const guest = this.getGuest();
      if (guest) return guest;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new AppError("BROWSER_NOT_READY", "内置浏览器未在预期时间内就绪", { status: 503 });
  }

  async waitForSettled(guest, timeoutMs = 15_000) {
    if (!guest.isLoading()) return;
    await new Promise((resolve) => {
      const timer = setTimeout(finish, timeoutMs);
      function finish() {
        clearTimeout(timer);
        guest.removeListener("did-stop-loading", finish);
        guest.removeListener("did-fail-load", finish);
        resolve();
      }
      guest.once("did-stop-loading", finish);
      guest.once("did-fail-load", finish);
    });
  }

  async assertSafeUrl(guest, reportedUrl = guest.getURL()) {
    try {
      const resolved = await this.urlGuard.resolve(reportedUrl, { fresh: true });
      this.currentOrigin = resolved.url.origin;
      return resolved.url;
    } catch (err) {
      this.currentOrigin = null;
      throw err;
    }
  }

  async describe(guest) {
    const url = await this.assertSafeUrl(guest);
    return { url: url.toString(), title: guest.getTitle() };
  }

  async prepareToolApproval(tool, args, context = {}) {
    if (!BROWSER_CONTROL_TOOLS.has(tool)) {
      throw new AppError("BROWSER_APPROVAL_INVALID", "只有浏览器写工具需要绑定审批", { status: 403 });
    }
    const guest = this.requireGuest();
    const url = await this.assertSafeUrl(guest);
    const callId = typeof context.traceId === "string" && context.traceId ? context.traceId : crypto.randomUUID();
    const safeArgs = cloneArgs(args);
    const record = {
      callId,
      tool,
      origin: url.origin,
      args: safeArgs,
      parameterScope: { mode: "exact", args: cloneArgs(safeArgs) },
      browser: true,
      guestId: this.guestId,
    };
    this.pendingApprovals.set(callId, record);
    while (this.pendingApprovals.size > 100) this.pendingApprovals.delete(this.pendingApprovals.keys().next().value);
    return this.approvalDescriptor(record);
  }

  approvalDescriptor(record) {
    return {
      callId: record.callId,
      tool: record.tool,
      origin: record.origin,
      args: cloneArgs(record.args),
      parameterScope: { mode: "exact", args: cloneArgs(record.parameterScope.args) },
      browser: true,
    };
  }

  isToolApprovalCurrent(request = {}) {
    const record = this.pendingApprovals.get(request.callId);
    if (!record || record.guestId !== this.guestId || record.tool !== request.tool || record.origin !== request.origin) return false;
    if (canonicalJson(record.args) !== canonicalJson(request.args)) return false;
    if (canonicalJson(record.parameterScope) !== canonicalJson(request.parameterScope)) return false;
    const guest = this.getGuest();
    return Boolean(guest) && originOf(guest.getURL()) === record.origin;
  }

  cancelToolApproval(callId) {
    return this.pendingApprovals.delete(callId);
  }

  async consumeToolApproval(tool, args, context = {}) {
    const guest = this.requireGuest();
    await this.assertSafeUrl(guest);
    const request = {
      callId: context.browserApprovalCallId ?? context.traceId,
      tool,
      args,
      origin: originOf(guest.getURL()),
      parameterScope: { mode: "exact", args: cloneArgs(args) },
    };
    if (!this.isToolApprovalCurrent(request)) {
      throw new AppError("BROWSER_APPROVAL_STALE", "浏览器审批已失效，页面或调用参数已变化", { status: 403 });
    }
    this.pendingApprovals.delete(request.callId);
  }

  async open(rawUrl) {
    const resolved = await this.urlGuard.resolve(normalizeUrl(rawUrl), { fresh: true });
    const url = resolved.url.toString();
    let guest = this.getGuest();
    if (!guest) {
      await this.requestOpen(url);
      guest = await this.waitForGuest();
    } else {
      await guest.loadURL(url);
    }
    await this.waitForSettled(guest);
    return this.describe(guest);
  }

  async snapshot() {
    const guest = this.requireGuest();
    const result = await guest.executeJavaScript(SNAPSHOT_SCRIPT, true);
    const actualUrl = await this.assertSafeUrl(guest);
    if (result?.url && originOf(result.url) !== actualUrl.origin) {
      throw new AppError("BROWSER_NAVIGATION_CHANGED", "浏览器页面已在快照期间发生变化", { status: 409 });
    }
    return sanitizeSnapshot(result);
  }

  async readText(maxChars = 8000) {
    const guest = this.requireGuest();
    const result = await guest.executeJavaScript(READ_TEXT_SCRIPT, true);
    const actualUrl = await this.assertSafeUrl(guest);
    if (result?.url && originOf(result.url) !== actualUrl.origin) {
      throw new AppError("BROWSER_NAVIGATION_CHANGED", "浏览器页面已在读取期间发生变化", { status: 409 });
    }
    const limit = Math.min(Math.max(Number(maxChars) || 8000, 200), 40_000);
    return {
      url: actualUrl.toString(),
      title: result?.title ?? guest.getTitle(),
      text: String(result?.text ?? "").slice(0, limit),
      truncated: String(result?.text ?? "").length > limit,
    };
  }

  async click(ref, context = {}) {
    const normalizedRef = String(ref);
    if (!/^e\d{1,4}$/.test(normalizedRef)) throw new AppError("BROWSER_REF_INVALID", "元素 ref 不合法", { status: 400 });
    await this.consumeToolApproval("browser_click", { ref: normalizedRef }, context);
    const guest = this.requireGuest();
    const result = await guest.executeJavaScript(clickScript(normalizedRef), true);
    if (!result?.ok) {
      throw new AppError("BROWSER_ELEMENT_MISSING", result?.reason ?? "元素不存在", { status: 404 });
    }
    await this.waitForSettled(guest, 8000);
    return { ...result, ...await this.describe(guest) };
  }

  async type(ref, text, submit = false, context = {}) {
    const normalizedRef = String(ref);
    if (!/^e\d{1,4}$/.test(normalizedRef)) throw new AppError("BROWSER_REF_INVALID", "元素 ref 不合法", { status: 400 });
    await this.consumeToolApproval("browser_type", { ref: normalizedRef, text: String(text), submit: submit === true }, context);
    const guest = this.requireGuest();
    const result = await guest.executeJavaScript(typeScript(normalizedRef, String(text), submit === true), true);
    if (!result?.ok) {
      throw new AppError("BROWSER_ELEMENT_MISSING", result?.reason ?? "元素不存在", { status: 404 });
    }
    await this.waitForSettled(guest, 8000);
    return { ok: true, ...await this.describe(guest) };
  }

  async back() {
    const guest = this.requireGuest();
    const history = guest.navigationHistory;
    if (!history?.canGoBack()) {
      return { ok: false, reason: "没有上一页" };
    }
    history.goBack();
    await this.waitForSettled(guest);
    return { ok: true, ...await this.describe(guest) };
  }

  async forward() {
    const guest = this.requireGuest();
    const history = guest.navigationHistory;
    if (!history?.canGoForward()) {
      return { ok: false, reason: "没有下一页" };
    }
    history.goForward();
    await this.waitForSettled(guest);
    return { ok: true, ...await this.describe(guest) };
  }

  async close() {
    this.sendToRenderer({ type: "browser.close" });
    this.guestId = null;
    this.currentOrigin = null;
    this.pendingApprovals.clear();
    return { ok: true };
  }
}

module.exports = { BrowserController, normalizeUrl, SNAPSHOT_SCRIPT };
