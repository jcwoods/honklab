// Preload: the renderer's only bridge to the main process. Sandboxed
// preloads must be CommonJS. Keep this API narrow: one function per
// IPC channel, no generic invoke.

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('trafficApi', {
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  /** @param {string} query */
  searchPlaces: (query) => ipcRenderer.invoke('region:search', query),
  listCachedRegions: () => ipcRenderer.invoke('region:list'),
  /** @param {{ bbox: object, name: string, refresh?: boolean }} req */
  loadRegion: (req) => ipcRenderer.invoke('region:load', req),
  /** @param {{ title?: string, extensions?: string[] }} req @returns {Promise<{name: string, text: string} | null>} */
  openTextFile: (req) => ipcRenderer.invoke('file:openText', req),
  /** @param {(msg: string) => void} cb @returns {() => void} unsubscribe */
  onRegionProgress: (cb) => {
    const h = (_e, msg) => cb(msg);
    ipcRenderer.on('region:progress', h);
    return () => ipcRenderer.removeListener('region:progress', h);
  },
});
