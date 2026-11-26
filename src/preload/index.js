const { contextBridge, ipcRenderer } = require("electron");
const { IPC } = require("../shared/constants");

contextBridge.exposeInMainWorld("agent", {
  meta: () => ipcRenderer.invoke(IPC.META),
  request: (method, path, body) => ipcRenderer.invoke(IPC.REQUEST, { method, path, body }),
  get: (path) => ipcRenderer.invoke(IPC.REQUEST, { method: "GET", path }),
  post: (path, body) => ipcRenderer.invoke(IPC.REQUEST, { method: "POST", path, body }),
  del: (path) => ipcRenderer.invoke(IPC.REQUEST, { method: "DELETE", path }),
});
