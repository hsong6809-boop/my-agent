const { ipcMain } = require("electron");
const { IPC } = require("../shared/constants");

function registerIpc({ sidecar, meta }) {
  ipcMain.handle(IPC.REQUEST, async (_event, { method = "GET", path, body }) =>
    sidecar.request(method, path, body),
  );
  ipcMain.handle(IPC.META, () => meta);
}

module.exports = { registerIpc };
