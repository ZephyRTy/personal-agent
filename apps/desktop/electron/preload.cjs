const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("harnessDesktop", {
  getConnection: () => ipcRenderer.invoke("harness:getConnection"),
  pickDirectory: () => ipcRenderer.invoke("harness:pickDirectory"),
  openDataDir: () => ipcRenderer.invoke("harness:openDataDir"),
});
