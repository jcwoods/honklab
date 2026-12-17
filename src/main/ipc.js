// IPC handlers. Every channel the renderer can use is registered here and
// mirrored by one function in the preload API. Later milestones add
// Overpass/Nominatim fetches, the map cache and scenario files.

import { app, ipcMain } from 'electron';

export function registerIpcHandlers() {
  ipcMain.handle('app:info', () => ({
    name: app.getName(),
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
  }));
}
