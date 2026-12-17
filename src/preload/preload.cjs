// Preload: the renderer's only bridge to the main process. Sandboxed
// preloads must be CommonJS. Keep this API narrow: one function per
// IPC channel, no generic invoke.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('trafficApi', {
  /** @returns {Promise<{name:string,version:string,electron:string,chrome:string,node:string,platform:string}>} */
  getAppInfo: () => ipcRenderer.invoke('app:info'),
});
