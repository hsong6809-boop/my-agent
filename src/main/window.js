const path = require("path");
const { BrowserWindow } = require("electron");

const RENDERER_ENTRY = path.join(__dirname, "..", "renderer", "index.html");

function createWindow({ dev = false } = {}) {
  const win = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 860,
    minHeight: 560,
    backgroundColor: "#0f1115",
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#0f1115", symbolColor: "#9aa4b2", height: 38 },
    webPreferences: {
      preload: path.join(__dirname, "..", "preload", "index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      // preload 需要 require 共享常量，sandbox 下不允许；渲染层仍被 contextIsolation 隔离
      sandbox: false,
    },
  });

  win.loadFile(RENDERER_ENTRY);
  if (dev) win.webContents.openDevTools({ mode: "detach" });
  return win;
}

module.exports = { createWindow };
