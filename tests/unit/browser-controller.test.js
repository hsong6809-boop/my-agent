/* global describe, it, expect, beforeAll, afterAll */
const vm = require("vm");
const { EventEmitter } = require("events");
const guests = new Map();

const electronPath = require.resolve("electron");
const previousElectron = require.cache[electronPath];
require.cache[electronPath] = {
  id: electronPath,
  filename: electronPath,
  loaded: true,
  exports: {
    webContents: {
      fromId: (id) => guests.get(id) ?? null,
    },
  },
};

afterAll(() => {
  if (previousElectron) require.cache[electronPath] = previousElectron;
  else delete require.cache[electronPath];
});

const { BrowserController, normalizeUrl, SNAPSHOT_SCRIPT } = require("../../src/main/browser/browser-controller");
const { BrowserUrlGuard, secureGuest } = require("../../src/main/browser/browser-url-guard");
const { registerBrowserTools } = require("../../src/main/browser/browser-tools");
const { ToolRegistry } = require("../../src/main/tools/registry");

const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

function makeController(options = {}) {
  return new BrowserController({ urlGuard: new BrowserUrlGuard({ dnsLookup: publicDns }), ...options });
}

function makeGuest(overrides = {}) {
  const listeners = new Map();
  return {
    destroyed: false,
    loading: false,
    url: "https://example.com/",
    title: "Example",
    isDestroyed() {
      return this.destroyed;
    },
    isLoading() {
      return this.loading;
    },
    getURL() {
      return this.url;
    },
    getTitle() {
      return this.title;
    },
    getType() {
      return "webview";
    },
    async loadURL(next) {
      this.url = next;
    },
    async executeJavaScript() {
      return { ok: true };
    },
    once(event, handler) {
      listeners.set(event, handler);
    },
    removeListener(event) {
      listeners.delete(event);
    },
    navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    ...overrides,
  };
}

beforeAll(() => {
  guests.clear();
});

describe("browser normalizeUrl", () => {
  it("补全协议并拒绝非 http 协议", () => {
    expect(normalizeUrl("example.com")).toBe("https://example.com");
    expect(normalizeUrl("http://a.test/x")).toBe("http://a.test/x");
    expect(() => normalizeUrl("file:///etc/passwd")).toThrow(/只允许 http\/https/);
    expect(() => normalizeUrl("   ")).toThrow(/不能为空/);
  });
});

describe("BrowserUrlGuard", () => {
  it("复用 SSRF 规则拒绝私网地址凭证和混合 DNS 结果", async () => {
    const guard = new BrowserUrlGuard({ dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }] });
    for (const url of ["http://127.0.0.1/admin", "http://10.0.0.1/", "http://169.254.169.254/latest", "http://[::1]/", "https://user:pass@example.com/"]) {
      await expect(guard.resolve(url, { fresh: true })).rejects.toMatchObject({ code: "HTTP_SSRF_BLOCKED" });
    }
    await expect(guard.resolve("https://metadata.google.internal/", { fresh: true })).rejects.toMatchObject({ code: "HTTP_SSRF_BLOCKED" });
    const mixed = new BrowserUrlGuard({
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }, { address: "192.168.1.2", family: 4 }],
    });
    await expect(mixed.resolve("https://rebind.test/", { fresh: true })).rejects.toMatchObject({ code: "HTTP_SSRF_BLOCKED" });
  });
});

describe("BrowserController", () => {
  it("未 attach 时工具报 BROWSER_NOT_READY", async () => {
    const controller = makeController();
    await expect(controller.snapshot()).rejects.toMatchObject({ code: "BROWSER_NOT_READY" });
  });

  it("attach 后能取到 guest", () => {
    const guest = makeGuest();
    guests.set(42, guest);
    const controller = makeController();
    controller.attach(42);
    expect(controller.getGuest()).toBe(guest);
    // 未知 id 直接拒绝，而不是静默把 controller 指向空
    expect(() => controller.attach(999)).toThrow(/只能挂载 webview/);
    expect(controller.getGuest()).toBe(guest);
  });

  it("拒绝挂载非 webview 的 webContents", () => {
    const mainWindow = makeGuest({ getType: () => "window" });
    guests.set(88, mainWindow);
    const controller = makeController();
    expect(() => controller.attach(88)).toThrow(/只能挂载 webview/);
    expect(controller.getGuest()).toBeNull();
  });

  it("guest 不存在时先请求渲染层打开再等待就绪", async () => {
    guests.clear();
    const sent = [];
    const controller = makeController({ sendToRenderer: (payload) => sent.push(payload) });
    const pending = controller.open("example.com");
    await new Promise((resolve) => setTimeout(resolve, 260));
    expect(sent[0]).toMatchObject({ type: "browser.open", url: "https://example.com/" });
    const guest = makeGuest();
    guests.set(7, guest);
    controller.attach(7);
    const result = await pending;
    expect(result.url).toBe("https://example.com/");
  });

  it("click 命中不到元素时抛出可诊断错误", async () => {
    const guest = makeGuest({
      async executeJavaScript() {
        return { ok: false, reason: "元素不存在或页面已刷新，请重新调用 browser_snapshot" };
      },
    });
    guests.set(11, guest);
    const controller = makeController();
    controller.attach(11);
    await controller.prepareToolApproval("browser_click", { ref: "e3" }, { traceId: "click-call" });
    await expect(controller.click("e3", { traceId: "click-call" })).rejects.toMatchObject({ code: "BROWSER_ELEMENT_MISSING" });
  });

  it("readText 截断到上限", async () => {
    const guest = makeGuest({
      url: "https://a.test/",
      async executeJavaScript() {
        return { url: "https://a.test/", title: "A", text: "x".repeat(9000) };
      },
    });
    guests.set(12, guest);
    const controller = makeController();
    controller.attach(12);
    const result = await controller.readText(1000);
    expect(result.text).toHaveLength(1000);
    expect(result.truncated).toBe(true);
  });

  it("open 在请求渲染层或加载前拒绝 SSRF 目标", async () => {
    const sent = [];
    const controller = makeController({ sendToRenderer: (payload) => sent.push(payload) });
    await expect(controller.open("http://127.0.0.1/admin")).rejects.toMatchObject({ code: "HTTP_SSRF_BLOCKED" });
    await expect(controller.open("https://metadata.google.internal/")).rejects.toMatchObject({ code: "HTTP_SSRF_BLOCKED" });
    expect(sent).toEqual([]);
  });

  it("snapshot 重新校验 DNS 且主进程再次过滤敏感字段", async () => {
    let answers = [{ address: "93.184.216.34", family: 4 }];
    const guest = makeGuest({
      async executeJavaScript() {
        return {
          url: "https://rebind.test/",
          title: "Rebind",
          items: [
            { ref: "e1", tag: "input", type: "password", text: "secret-value" },
            { ref: "e2", tag: "input", type: "hidden", text: "hidden-value" },
            { ref: "e3", tag: "button", type: "", text: "Continue" },
          ],
        };
      },
    });
    guest.url = "https://rebind.test/";
    guests.set(13, guest);
    const controller = makeController({ urlGuard: new BrowserUrlGuard({ dnsLookup: async () => answers }) });
    controller.attach(13);
    const first = await controller.snapshot();
    expect(first.items).toEqual([{ ref: "e3", tag: "button", type: "", text: "Continue" }]);
    answers = [{ address: "10.0.0.8", family: 4 }];
    await expect(controller.snapshot()).rejects.toMatchObject({ code: "HTTP_SSRF_BLOCKED" });
  });

  it("guest 持续拦截导航弹窗重定向 DNS 变化和媒体权限", async () => {
    let requestListener;
    let permissionHandler;
    let checkHandler;
    let openHandler;
    const answers = [{ address: "93.184.216.34", family: 4 }];
    const session = {
      webRequest: { onBeforeRequest: (_filter, listener) => { requestListener = listener; } },
      setPermissionRequestHandler: (handler) => { permissionHandler = handler; },
      setPermissionCheckHandler: (handler) => { checkHandler = handler; },
    };
    const guest = Object.assign(new EventEmitter(), makeGuest({ session, setWindowOpenHandler: (handler) => { openHandler = handler; } }));
    const urlGuard = new BrowserUrlGuard({ dnsLookup: async () => answers });
    secureGuest(guest, { urlGuard });
    expect(openHandler({ url: "https://example.com/popup" })).toEqual({ action: "deny" });
    for (const eventName of ["will-navigate", "will-redirect"]) {
      const blocked = { preventDefault: vi.fn() };
      guest.emit(eventName, blocked, "http://192.168.1.10/admin");
      expect(blocked.preventDefault).toHaveBeenCalledOnce();
      const allowed = { preventDefault: vi.fn() };
      guest.emit(eventName, allowed, "https://example.com/next");
      expect(allowed.preventDefault).not.toHaveBeenCalled();
    }
    const first = await new Promise((resolve) => requestListener({ url: "https://rebind.test/", resourceType: "mainFrame" }, resolve));
    expect(first.cancel).toBe(false);
    answers[0] = { address: "127.0.0.1", family: 4 };
    const redirected = await new Promise((resolve) => requestListener({ url: "https://rebind.test/next", resourceType: "mainFrame" }, resolve));
    expect(redirected.cancel).toBe(true);
    const callback = vi.fn();
    permissionHandler(guest, "media", callback);
    expect(callback).toHaveBeenCalledWith(false);
    expect(checkHandler(guest, "media", "https://example.com")).toBe(false);
  });

  it("snapshot 脚本不读取密码隐藏字段和普通输入值", () => {
    const makeElement = ({ tag, type = "", text = "", value = "", attrs = {}, hidden = false }) => ({
      tagName: tag.toUpperCase(),
      hidden,
      innerText: text,
      value,
      getAttribute: (name) => name === "type" ? type || null : attrs[name] ?? null,
      getBoundingClientRect: () => ({ width: 20, height: 10 }),
      setAttribute: vi.fn(),
      closest: () => null,
    });
    const elements = [
      makeElement({ tag: "input", type: "password", value: "password-secret", attrs: { name: "password" } }),
      makeElement({ tag: "input", type: "hidden", value: "hidden-secret" }),
      makeElement({ tag: "input", type: "text", value: "typed-secret", attrs: { autocomplete: "current-password", placeholder: "Password" } }),
      makeElement({ tag: "input", type: "text", value: "alice-private", attrs: { name: "apiToken", placeholder: "Token" } }),
      makeElement({ tag: "input", type: "text", value: "alice-private", attrs: { placeholder: "Search" } }),
      makeElement({ tag: "button", text: "Continue" }),
      makeElement({ tag: "button", text: "Hidden", hidden: true }),
    ];
    const result = vm.runInNewContext(SNAPSHOT_SCRIPT, {
      document: { title: "Test", querySelectorAll: () => elements },
      window: { getComputedStyle: () => ({ visibility: "visible", display: "block", opacity: "1" }) },
      location: { href: "https://example.com/" },
    });
    expect(result.items.map((item) => item.text)).toEqual(["Search", "Continue"]);
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(JSON.stringify(result)).not.toContain("alice-private");
  });
});

describe("browser 工具审批", () => {
  function setup() {
    const guest = makeGuest();
    guests.set(21, guest);
    const controller = makeController();
    controller.attach(21);
    const registry = new ToolRegistry();
    registerBrowserTools(registry, controller);
    return { controller, registry, guest };
  }

  it("注册了读与写两组工具", () => {
    const { registry } = setup();
    const names = registry.list().map((tool) => tool.name);
    expect(names).toContain("browser_open");
    expect(names).toContain("browser_snapshot");
    expect(names).toContain("browser_click");
    expect(registry.list().find((tool) => tool.name === "browser_click").risk).toBe("high");
  });

  it("写操作未审批时被拒", async () => {
    const { registry } = setup();
    await expect(
      registry.execute("browser_click", { ref: "e1" }, { permissions: ["browser:read", "browser:control"] }),
    ).rejects.toMatchObject({ code: "TOOL_APPROVAL_REQUIRED" });
  });

  it("审批通过后写操作可执行且审批身份包含 callId origin 和精确参数", async () => {
    const { registry } = setup();
    let approvalRequest;
    const result = await registry.execute(
      "browser_click",
      { ref: "e1" },
      {
        permissions: ["browser:read", "browser:control"],
        approve: async (request) => { approvalRequest = request; return true; },
      },
    );
    expect(result.ok).toBe(true);
    expect(approvalRequest).toMatchObject({
      tool: "browser_click",
      args: { ref: "e1" },
      origin: "https://example.com",
      parameterScope: { mode: "exact", args: { ref: "e1" } },
      browser: true,
    });
    expect(approvalRequest.callId).toEqual(expect.any(String));
  });

  it("审批等待期间 origin 变化后拒绝执行", async () => {
    const { registry, guest } = setup();
    const execute = vi.fn(async () => ({ ok: true }));
    guest.executeJavaScript = execute;
    await expect(registry.execute("browser_click", { ref: "e1" }, {
      permissions: ["browser:control"],
      approve: async () => { guest.url = "https://other.test/"; return true; },
    })).rejects.toMatchObject({ code: "BROWSER_APPROVAL_STALE" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("审批等待期间参数变化后拒绝执行", async () => {
    const { registry, guest } = setup();
    const execute = vi.fn(async () => ({ ok: true }));
    guest.executeJavaScript = execute;
    const args = { ref: "e1" };
    await expect(registry.execute("browser_click", args, {
      permissions: ["browser:control"],
      approve: async () => { args.ref = "e2"; return true; },
    })).rejects.toMatchObject({ code: "BROWSER_APPROVAL_STALE" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("browser_type 的默认 submit 也纳入精确参数范围", async () => {
    const { registry } = setup();
    let approvalRequest;
    const result = await registry.execute("browser_type", { ref: "e1", text: "hello" }, {
      permissions: ["browser:control"],
      approve: async (request) => { approvalRequest = request; return true; },
    });
    expect(result.ok).toBe(true);
    expect(approvalRequest.parameterScope).toEqual({ mode: "exact", args: { ref: "e1", text: "hello", submit: false } });
  });

  it("读操作不需要审批", async () => {
    const { registry } = setup();
    const result = await registry.execute("browser_snapshot", {}, { permissions: ["browser:read"] });
    expect(result.ok).toBe(true);
  });
});

describe("browser 工具 schema", () => {
  it("拒绝非法 ref", async () => {
    const guest = makeGuest();
    guests.set(31, guest);
    const controller = makeController();
    controller.attach(31);
    const registry = new ToolRegistry();
    registerBrowserTools(registry, controller);
    await expect(
      registry.execute("browser_click", { ref: "no-such-ref" }, { permissions: ["browser:read", "browser:control"], approve: async () => true }),
    ).rejects.toBeTruthy();
  });
});
