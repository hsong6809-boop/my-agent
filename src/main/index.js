const { app, dialog, globalShortcut } = require("electron");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { createWindow } = require("./window");
const { registerIpc } = require("./ipc");
const { registerAppProtocol, installAppProtocol, installPreviewProtocol } = require("./app-protocol");
const files = require("./files");
const { ProjectStore, ensureWorkbench } = require("./projects");
const { SidecarPool } = require("./sidecar-pool");
const { ProjectManager } = require("./project-manager");
const { AppServices } = require("./app-services");
const { Logger } = require("./lib/logger");
const { IPC, DEFAULT_OPENCODE_CLI } = require("../shared/constants");

const APP_DIR_NAME = "lian-code";
const LEGACY_APP_DIR_NAME = "my-agent";

const dev = process.argv.includes("--dev");
const smoke = process.env.MY_AGENT_SMOKE === "1";

app.setName(APP_DIR_NAME);
// Windows 靠 AppUserModelID 归组任务栏图标，不设的话开发模式会归到 electron.exe
if (process.platform === "win32") app.setAppUserModelId("com.hsong.liancode");

/**
 * 改名后 userData 默认指向新目录，历史会话、任务和记忆库都还留在旧目录里。
 * 首次启动把旧目录整体复制过去；复制失败就继续用旧目录——宁可目录名不统一，也不能丢数据。
 */
function resolveUserDataDir() {
  const appData = app.getPath("appData");
  const target = path.join(appData, APP_DIR_NAME);
  const legacy = path.join(appData, LEGACY_APP_DIR_NAME);
  if (fs.existsSync(target) || !fs.existsSync(legacy)) return target;
  try {
    fs.cpSync(legacy, target, { recursive: true });
    console.log(`[data] 已迁移用户数据：${legacy} -> ${target}`);
    return target;
  } catch (err) {
    console.error("[data] 用户数据迁移失败，继续使用旧目录", err);
    return legacy;
  }
}

// 开发/调试时用独立 userData，避免读写已安装实例的数据。默认不设 = 正常行为。
const userDataOverride = process.env.LIAN_USER_DATA_DIR;
if (userDataOverride) {
  const dir = path.resolve(userDataOverride);
  fs.mkdirSync(dir, { recursive: true });
  app.setPath("userData", dir);
} else if (smoke) {
  const smokeDir = process.env.MY_AGENT_SMOKE_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "lian-code-smoke-"));
  app.setPath("userData", smokeDir);
} else {
  app.setPath("userData", resolveUserDataDir());
}
if (dev) process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = "true";

const projectArgIndex = process.argv.indexOf("--project");

/**
 * 打包后 cwd 是安装目录，拿它当项目目录毫无意义。
 * 优先级：--project > 环境变量 > 上次用的目录 > 家目录（仅打包版）/ 当前目录（开发）。
 */
function resolveProjectDir() {
  const fromArg =
    projectArgIndex > -1 ? process.argv[projectArgIndex + 1] : undefined;
  if (fromArg) return fromArg;
  if (process.env.MY_AGENT_PROJECT) return process.env.MY_AGENT_PROJECT;

  const memoFile = path.join(app.getPath("userData"), "last-project.txt");
  if (app.isPackaged) {
    try {
      const saved = fs.readFileSync(memoFile, "utf8").trim();
      if (saved && fs.existsSync(saved)) return saved;
    } catch {}
    return app.getPath("home");
  }
  return process.cwd();
}

const defaultProjectDir = resolveProjectDir();

// 必须在 app ready 之前注册 scheme 权限
registerAppProtocol();

let win = null;
let manager = null;
let services = null;
let quitting = false;

// 与 ProjectManager 默认日志同址：构造期就挂掉时也能落到同一个文件
const MAIN_LOG_PATH = path.join(app.getPath("userData"), "logs", "main.jsonl");
/** services 还没建起来时的兜底 logger */
let fallbackLogger = null;

function fatalLogger() {
  if (services?.logger) return services.logger;
  if (!fallbackLogger) fallbackLogger = new Logger({ filePath: MAIN_LOG_PATH, level: "info" });
  return fallbackLogger;
}

function logFilePath() {
  return services?.logger?.filePath ?? MAIN_LOG_PATH;
}

function flushLogs() {
  try {
    services?.logger?.flush?.();
  } catch {}
  try {
    fallbackLogger?.flush?.();
  } catch {}
}

/** 启动失败状态：走与 startup coordinator 相同的事件形状，渲染层能直接显示 */
function sendStartupFailure(message) {
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send(IPC.EVENT, {
      type: "runtime.event",
      properties: {
        event: {
          id: `startup-failed-${Date.now()}`,
          type: "app.startup",
          projectId: null,
          timestamp: Date.now(),
          properties: {
            attemptId: "startup-failed",
            seq: 1,
            status: "failed",
            phase: null,
            error: { code: "STARTUP_FAILED", message },
            phases: [],
          },
        },
      },
    });
  } catch {}
}

/** 启动失败兜底：写 fatal 日志 → 通知窗口 → 弹错误框（含日志路径）→ 退出 */
function reportStartupFailure(error) {
  const message = String(error?.message ?? error);
  try {
    fatalLogger().error("startup failed", {
      event: "app.startup_failed",
      status: 500,
      error: message,
      stack: error?.stack,
    });
    flushLogs();
  } catch {}
  sendStartupFailure(message);
  try {
    dialog.showErrorBox("Lian code 启动失败", `应用启动时出错：${message}\n\n日志：${logFilePath()}`);
  } catch {}
  app.exit(1);
}

process.on("unhandledRejection", (reason) => {
  // 未处理的 Promise 拒绝通常不破坏主进程状态：记录但不退出
  try {
    fatalLogger().error("unhandled promise rejection", {
      event: "process.unhandled_rejection",
      status: 500,
      error: String(/** @type {*} */ (reason)?.message ?? reason),
    });
  } catch {}
});

process.on("uncaughtException", (error) => {
  try {
    fatalLogger().error("uncaught exception", {
      event: "process.uncaught_exception",
      status: 500,
      error: String(error?.stack ?? error?.message ?? error),
    });
    flushLogs();
  } catch {}
  try {
    services?.taskStore?.flushNow?.();
  } catch {}
  try {
    dialog.showErrorBox("Lian code 发生错误", `主进程异常退出：${String(error?.message ?? error)}\n\n日志：${logFilePath()}`);
  } catch {}
  app.exit(1);
});

// 主进程事件出口的旁路监听（手机端 mobile-hub 借此拿到同一份事件流）
const eventListeners = new Set();

function sendToRenderer(payload) {
  for (const listener of eventListeners) {
    try {
      listener(payload);
    } catch (err) {
      console.error("[events] listener failed", err);
    }
  }
  if (win && !win.isDestroyed()) {
    win.webContents.send(IPC.EVENT, payload);
    return true;
  }
  return false;
}

function focusWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  // Windows 会拦截后台进程抢前台；短暂置顶再解除，保证快捷方式双击一定看得到
  win.setAlwaysOnTop(true);
  win.focus();
  setTimeout(() => {
    if (win && !win.isDestroyed()) win.setAlwaysOnTop(false);
  }, 300);
}

/** 启动骨架：构造期任何一步抛错都要变成可见的错误窗口，而不是白屏 */
async function boot() {
    installAppProtocol();
    installPreviewProtocol(() => files);

    app.on("web-contents-created", (_e, contents) => {
      contents.on("did-fail-load", (_ev, code, desc, url) =>
        console.error(`[renderer] 加载失败 ${code} ${desc} ${url}`),
      );
      contents.on("console-message", (event) => {
        if (event.sourceId?.startsWith("devtools://")) return;
        if (event.level === "error" || event.level === "warning") {
          console.error(
            `[renderer] ${event.message} (${event.sourceId}:${event.lineNumber})`,
          );
        }
      });
      contents.on("render-process-gone", (_ev, details) =>
        console.error("[renderer] 进程崩溃", details),
      );
    });

    // 先开窗再启引擎：引擎冷启要几秒，不该让用户对着空白等
    win = createWindow({ dev });

    const userData = app.getPath("userData");
    const store = new ProjectStore(path.join(userData, "projects.json"));
    ensureWorkbench(store);
    // 先建日志再建池：sidecar.* 事件必须落进 main.jsonl，否则进程起停全是黑箱
    const mainLogger = new Logger({ filePath: MAIN_LOG_PATH, level: "info" });
    const pool = new SidecarPool({
      exe: process.env.OPENCODE_CLI || DEFAULT_OPENCODE_CLI,
      logger: mainLogger,
      environmentProvider: (project) => services?.projectEnvironment(project.id) ?? {},
    });
    manager = new ProjectManager({ store, pool, sendToRenderer, logger: mainLogger });
    services = new AppServices({
      manager,
      userData,
      sendToRenderer,
      getWindow: () => win,
      registerEventListener: (listener) => {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
    });

    if (!fs.existsSync(DEFAULT_OPENCODE_CLI)) {
      console.error(
        `[sidecar] opencode 可执行文件不存在：${DEFAULT_OPENCODE_CLI}（可用环境变量 OPENCODE_CLI 指定）`,
      );
    }

    registerIpc({ manager, services, getWindow: () => win, dev });

    // 兼容启动脚本和旧版记忆文件
    try {
      fs.writeFileSync(
        path.join(userData, "last-project.txt"),
        defaultProjectDir,
        "utf8",
      );
    } catch {}

    const shortcutOk = globalShortcut.register("CommandOrControl+Alt+A", focusWindow);
    if (!shortcutOk) {
      console.error("[shortcut] Ctrl+Alt+A 注册失败，可能已被其他程序占用");
    }

    // 引擎与 runtime 服务在后台初始化，渲染层通过 IPC.READY 等完整就绪
    const smoke = process.env.MY_AGENT_SMOKE === "1";
    void manager.init(defaultProjectDir).then(() => services?.init()).then(() => {
      if (smoke) {
        console.log("[smoke] runtime ready");
        app.quit();
      }
    }).catch((err) => {
      console.error("[runtime] 初始化失败", err);
      if (smoke) app.exit(1);
    });
}

function startApp() {
  app.whenReady().then(async () => {
    try {
      await boot();
    } catch (error) {
      reportStartupFailure(error);
    }
  });

  app.on("second-instance", () => focusWindow());

  app.on("window-all-closed", () => app.quit());

  app.on("before-quit", (event) => {
    globalShortcut.unregisterAll();
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    void (async () => {
      try {
        await services?.close();
      } catch (error) {
        console.error("[shutdown] service cleanup failed", error);
      }
      try {
        await manager?.stopAll();
      } catch (error) {
        console.error("[shutdown] sidecar cleanup failed", error);
      }
      // 退出前把批量队列里的日志落盘，否则最后几行会随进程消失
      flushLogs();
      app.quit();
    })();
  });
}

if (smoke || app.requestSingleInstanceLock()) {
  startApp();
} else {
  app.quit();
}
