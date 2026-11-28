const path = require("path");
const { app, BrowserWindow, screen, shell } = require("electron");
const { APP_URL } = require("./app-protocol");
const { AtomicJsonStore } = require("./lib/atomic-json");

const DEV_SERVER_URL = "http://127.0.0.1:5173";
const DEFAULT_BOUNDS = { width: 1440, height: 920 };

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
  const bounds = {
    width: Math.max(saved?.width ?? DEFAULT_BOUNDS.width, 1000),
    height: Math.max(saved?.height ?? DEFAULT_BOUNDS.height, 640),
    ...(saved?.x !== undefined ? { x: saved.x, y: saved.y } : {}),
  };

  const win = new BrowserWindow({
    ...bounds,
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
    },
  });

  if (saved?.maximized) win.maximize();

  const guardNavigation = (event, url) => {
    if (isOwnUrl(url, dev)) return;
    event.preventDefault();
    if (isExternalUrl(url)) void shell.openExternal(url);
  };

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isExternalUrl(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", guardNavigation);
  win.webContents.on("will-redirect", guardNavigation);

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
