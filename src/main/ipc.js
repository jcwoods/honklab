// IPC handlers. Every channel the renderer can use is registered here and
// mirrored by one function in the preload API.

import { BrowserWindow, app, dialog, ipcMain } from 'electron';
import { readFileSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { listRegions, loadRegion, saveRegion } from './cache.js';
import { createGeocoder } from './nominatim.js';
import { fetchRegion } from './overpass.js';
import { bboxAreaKm2 } from '../sim/network/projection.js';

/** @param {unknown} b */
function validBBox(b) {
  if (!b || typeof b !== 'object') return false;
  const { south, west, north, east } = /** @type {any} */ (b);
  return [south, west, north, east].every((v) => typeof v === 'number' && Number.isFinite(v)) &&
    south >= -90 && north <= 90 && west >= -180 && east <= 180 && south < north && west < east;
}

/** @param {string} appRoot */
export function registerIpcHandlers(appRoot) {
  const defaults = JSON.parse(readFileSync(path.join(appRoot, 'config', 'defaults.json'), 'utf8'));
  const regionCfg = defaults.region;
  const regionDir = path.join(app.getPath('userData'), 'cache', 'regions');
  const geocoder = createGeocoder({ minIntervalMs: regionCfg.nominatimMinIntervalMs });

  ipcMain.handle('app:info', () => ({
    name: app.getName(),
    version: app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
    platform: process.platform,
  }));

  ipcMain.handle('region:search', async (_e, query) => {
    if (typeof query !== 'string' || !query.trim()) return [];
    return geocoder.search(query.trim().slice(0, 200));
  });

  ipcMain.handle('region:list', () => listRegions(regionDir));

  // Let the user pick a small text file (e.g. a rate-series CSV) and return its text.
  ipcMain.handle('file:openText', async (event, req) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const exts = Array.isArray(req?.extensions) ? req.extensions.filter((x) => /^[a-z0-9]{1,8}$/i.test(x)) : ['csv', 'txt'];
    const res = await dialog.showOpenDialog(win, {
      title: typeof req?.title === 'string' ? req.title : 'Open',
      properties: ['openFile'],
      filters: [{ name: 'Text', extensions: exts }, { name: 'All files', extensions: ['*'] }],
    });
    if (res.canceled || res.filePaths.length === 0) return null;
    const file = res.filePaths[0];
    if ((await stat(file)).size > 1_000_000) throw new Error('The file is larger than 1 MB.');
    return { name: path.basename(file), text: await readFile(file, 'utf8') };
  });

  /**
   * Load a region: from the cache unless refresh is set or nothing is cached.
   * Progress messages go to 'region:progress'.
   */
  ipcMain.handle('region:load', async (event, req) => {
    const { bbox, name, refresh } = req ?? {};
    if (!validBBox(bbox)) throw new Error('Invalid bounding box.');
    const area = bboxAreaKm2(bbox);
    if (area > regionCfg.maxAreaKm2) {
      throw new Error(`Region is ${area.toFixed(1)} km², above the ${regionCfg.maxAreaKm2} km² limit.`);
    }
    const progress = (msg) => { if (!event.sender.isDestroyed()) event.sender.send('region:progress', msg); };
    if (!refresh) {
      const cached = await loadRegion(regionDir, bbox);
      if (cached) {
        progress('Loaded from cache.');
        return { meta: cached.meta, data: cached.data, fromCache: true };
      }
    }
    const { data, endpoint } = await fetchRegion(bbox, {
      endpoints: regionCfg.overpassEndpoints,
      timeoutSeconds: regionCfg.overpassTimeoutSeconds,
      onProgress: progress,
    });
    progress('Saving to cache…');
    const meta = await saveRegion(regionDir, { name: typeof name === 'string' ? name : 'Region', bbox, endpoint, data });
    return { meta, data, fromCache: false };
  });
}
