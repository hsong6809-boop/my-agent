const { app } = require("electron");
const { Sidecar } = require("./sidecar");
const { createWindow } = require("./window");
const { registerIpc } = require("./ipc");

const dev = process.argv.includes("--dev");
const projectArgIndex = process.argv.indexOf("--project");
const projectDir =
  (projectArgIndex > -1 && process.argv[projectArgIndex + 1]) ||
  process.env.MY_AGENT_PROJECT ||
  process.cwd();

const sidecar = new Sidecar({ cwd: projectDir });
const meta = { projectDir, dev };

app.whenReady().then(async () => {
  try {
    await sidecar.start();
  } catch (err) {
    console.error("[sidecar] 启动失败", err);
  }
  registerIpc({ sidecar, meta });
  createWindow({ dev });
});

app.on("window-all-closed", () => {
  sidecar.stop();
  app.quit();
});

app.on("before-quit", () => sidecar.stop());
