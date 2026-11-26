const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("agent", {
  call: (method, path, body) => ipcRenderer.invoke("api", { method, path, body }),
  meta: () => ipcRenderer.invoke("meta"),
  get: (path) => ipcRenderer.invoke("api", { method: "GET", path }),
  post: (path, body) => ipcRenderer.invoke("api", { method: "POST", path, body }),
  del: (path) => ipcRenderer.invoke("api", { method: "DELETE", path }),
});
