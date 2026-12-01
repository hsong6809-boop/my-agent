const path = require("path");
const { app, BrowserWindow, screen, shell } = require("electron");
const { APP_URL } = require("./app-protocol");
const { IPC } = require("../shared/constants");
const { AtomicJsonStore } = require("./lib/atomic-json");
const { BrowserUrlGuard, secureGuest } = require("./browser/browser-url-guard");

const DEV_SERVER_URL = "http://127.0.0.1:5173";
const DEFAULT_BOUNDS = { width: 1440, height: 920 };
const WEBVIEW_PARTITION = "persist:browser";
const WEBVIEW_PROTOCOLS = new Set(["http:", "https:", "preview:"]);
const WEBVIEW_PATTERNS = /^(https?:\/\/|preview:\/\/)/i;

function stateFile() {
  return path.join(app.getPath("userData"), "window-state.json");
}

function loadBounds() {
  const raw = new AtomicJsonStore(stateFile(), {}).read();
  if (!raw || typeof raw.width !== "number" || typeof raw.height !== "number") return null;
  if (typeof raw.x === "number" && typeof raw.y === "number") {
    const visible = screen.getAllDisplays().some((display) => {
      const bounds = display.workArea;
      return (
        raw.x < bounds.x + bounds.width - 80 &&
        raw.x + raw.width > bounds.x + 80 &&
        raw.y < bounds.y + bounds.height - 40 &&
        raw.y >= bounds.y - 40
      );
    });
    if (!visible) {
      delete raw.x;
      delete raw.y;
    }
  }
  return raw;
}

function saveBounds(win) {
  if (!win || win.isDestroyed()) return;
  const maximized = win.isMaximized();
  const bounds = maximized ? win.getNormalBounds() : win.getBounds();
  try {
    new AtomicJsonStore(stateFile(), {}).write({ ...bounds, maximized });
  } catch {}
}

function isOwnUrl(url, dev = false) {
  try {
    const actual = new URL(url);
    const expected = new URL(dev ? DEV_SERVER_URL : APP_URL);
    return actual.origin === expected.origin && actual.protocol === expected.protocol && actual.host === expected.host;
  } catch {
    return false;
  }
}

function isExternalUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function createWindow({ dev = false } = {}) {
  const saved = loadBounds();
  // 自动化（Electron E2E）时不弹窗，避免抢占用户桌面；页面照常渲染，仍可被驱动。
  const headless = process.env.MY_AGENT_SMOKE_HEADLESS === "1";
  const webviewUrlGuard = new BrowserUrlGuard();
  const bounds = {
    width: Math.max(saved?.width ?? DEFAULT_BOUNDS.width, 1000),
    height: Math.max(saved?.height ?? DEFAULT_BOUNDS.height, 640),
    ...(saved?.x !== undefined ? { x: saved.x, y: saved.y } : {}),
  };

  const win = new BrowserWindow({
    ...bounds,
    show: !headless,
    minWidth: 1000,
    minHeight: 640,
    icon: path.join(__dirname, "assets", "icon.png"),
    backgroundColor: "#ffffff",
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#ffffff", symbolColor: "#525252", height: 44 },
    webPreferences: {
      preload: path.join(__dirname, "..", "preload", "index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: true,
    },
  });

  if (saved?.maximized && !headless) win.maximize();

  // 外链统一交给渲染层的内置浏览器；渲染层不可用时才退回系统浏览器
  const requestOpenInApp = (url) => {
    if (win.isDestroyed()) return;
    try {
      win.webContents.send(IPC.BROWSER_OPEN, url);
    } catch {
      if (isExternalUrl(url)) void shell.openExternal(url);
    }
  };

  const guardNavigation = (event, url) => {
    if (isOwnUrl(url, dev)) return;
    event.preventDefault();
    if (isExternalUrl(url)) requestOpenInApp(url);
  };

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalUrl(url)) requestOpenInApp(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", guardNavigation);
  win.webContents.on("will-redirect", guardNavigation);

  /**
   * webview 的权限不能由渲染层自述：这里统一清掉 preload、关掉 Node、
   * 固定分区，并把 src 协议收紧到白名单，越界直接拒绝挂载。
   */
  win.webContents.on("will-attach-webview", (event, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    webPreferences.partition = WEBVIEW_PARTITION;

    const src = typeof params.src === "string" ? params.src : "";
    let allowed = false;
    try {
      allowed = WEBVIEW_PATTERNS.test(src) && WEBVIEW_PROTOCOLS.has(new URL(src).protocol)
        && webviewUrlGuard.canNavigateSync(src, { allowPreview: true });
    } catch {}
    if (!allowed) {
      console.warn("[webview] 拒绝挂载非白名单地址");
      event.preventDefault();
    }
  });

  win.webContents.on("did-attach-webview", (_event, guest) => {
    if (guest) secureGuest(guest, { urlGuard: webviewUrlGuard });
  });

  let timer = null;
  const touch = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => saveBounds(win), 400);
  };
  win.on("resize", touch);
  win.on("move", touch);
  win.on("maximize", touch);
  win.on("unmaximize", touch);
  win.on("close", () => {
    if (timer) clearTimeout(timer);
    saveBounds(win);
  });

  if (dev) {
    win.loadURL(DEV_SERVER_URL);
    win.webContents.openDevTools({ mode: "detach" });
  } else {
    win.loadURL(APP_URL);
  }
  return win;
}

module.exports = { createWindow, isOwnUrl };
