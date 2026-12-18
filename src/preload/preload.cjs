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
  // Scenario files (spec 8).
  openScenario: () => ipcRenderer.invoke('scenario:open'),
  /** @param {string} path  Must be in the recent list. */
  openRecentScenario: (path) => ipcRenderer.invoke('scenario:openRecent', path),
  /** @param {{ path: string|null, text: string, saveAs?: boolean, suggestedName?: string }} req */
  saveScenario: (req) => ipcRenderer.invoke('scenario:save', req),
  /** @param {{ dirty: boolean, title: string }} s */
  setScenarioState: (s) => ipcRenderer.invoke('scenario:setState', s),
  closeNow: () => ipcRenderer.invoke('app:closeNow'),
  /** @param {(c: {cmd: string, path?: string}) => void} cb @returns {() => void} unsubscribe */
  onMenuCommand: (cb) => {
    const h = (_e, c) => cb(c);
    ipcRenderer.on('menu:command', h);
    return () => ipcRenderer.removeListener('menu:command', h);
  },
  /** @param {(msg: string) => void} cb @returns {() => void} unsubscribe */
  onRegionProgress: (cb) => {
    const h = (_e, msg) => cb(msg);
    ipcRenderer.on('region:progress', h);
    return () => ipcRenderer.removeListener('region:progress', h);
  },
});
