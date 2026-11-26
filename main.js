const { app, BrowserWindow, ipcMain } = require("electron");
const path = require("path");
const net = require("net");
const { spawn, execFile } = require("child_process");

const OPENCODE_EXE = "D:\\OpenCode\\opencode-cli.exe";
const PROJECT_DIR = process.env.MY_AGENT_PROJECT || process.cwd();

let sidecar = null;
let sidecarPort = 0;

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitReady(port, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/provider`);
      if (res.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

async function startSidecar() {
  sidecarPort = await findFreePort();
  sidecar = spawn(
    OPENCODE_EXE,
    ["serve", "--port", String(sidecarPort), "--hostname", "127.0.0.1"],
    { cwd: PROJECT_DIR, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  sidecar.stderr.on("data", (d) => process.stderr.write(`[sidecar] ${d}`));
  sidecar.on("exit", (code) => console.log(`[sidecar] exited ${code}`));
  const ok = await waitReady(sidecarPort);
  if (!ok) throw new Error("sidecar 启动超时");
  return sidecarPort;
}

function stopSidecar() {
  if (!sidecar || sidecar.killed) return;
  execFile("taskkill", ["/PID", String(sidecar.pid), "/T", "/F"], () => {});
  sidecar = null;
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 820,
    minHeight: 560,
    backgroundColor: "#0f1115",
    titleBarStyle: "hidden",
    titleBarOverlay: { color: "#0f1115", symbolColor: "#9aa4b2", height: 38 },
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile("index.html");
  return win;
}

// 渲染进程不直连 sidecar：file:// 源会被 CORS 挡住，统一走主进程代理
ipcMain.handle("api", async (_event, { method = "GET", path: p, body }) => {
  try {
    const res = await fetch(`http://127.0.0.1:${sidecarPort}${p}`, {
      method,
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = text;
    try {
      data = JSON.parse(text);
    } catch {}
    return { ok: res.ok, status: res.status, data };
  } catch (err) {
    return { ok: false, status: 0, data: String(err) };
  }
});

ipcMain.handle("meta", () => ({ projectDir: PROJECT_DIR, port: sidecarPort }));

app.whenReady().then(async () => {
  try {
    await startSidecar();
  } catch (err) {
    console.error(err);
  }
  createWindow();
});

app.on("window-all-closed", () => {
  stopSidecar();
  app.quit();
});

app.on("before-quit", stopSidecar);
