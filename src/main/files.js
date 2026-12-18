// Scenario files in the main process (spec 8): the File menu, open and save
// dialogs, the recent-files list, and the unsaved-changes guard on close.
// The renderer builds and checks the document; main only moves text to and
// from disk, and only for paths the user chose in a dialog or the recent list.

import { BrowserWindow, Menu, app, dialog, ipcMain } from 'electron';
import { readFile, rename, stat, writeFile, mkdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const EXT = 'trafficsim.json';
const FILTERS = [{ name: 'Traffic scenario', extensions: [EXT, 'json'] }, { name: 'All files', extensions: ['*'] }];
const MAX_BYTES = 300 * 1024 * 1024;
const MAX_RECENT = 10;

/**
 * @param {{ isMac: boolean }} opts
 * @returns {{ buildMenu: () => void, guardWindow: (win: BrowserWindow) => void }}
 */
export function setupScenarioFiles(opts) {
  const recentFile = path.join(app.getPath('userData'), 'recent.json');
  /** @type {string[]} */
  let recent = [];
  try { recent = JSON.parse(readFileSync(recentFile, 'utf8')).filter((p) => typeof p === 'string'); } catch { recent = []; }
  /** Per window: unsaved changes, and whether a close is already confirmed. */
  const state = new WeakMap();

  const send = (cmd, extra = {}) => {
    const win = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    win?.webContents.send('menu:command', { cmd, ...extra });
  };

  async function remember(file) {
    recent = [file, ...recent.filter((p) => p !== file)].slice(0, MAX_RECENT);
    await mkdir(path.dirname(recentFile), { recursive: true });
    await writeFile(recentFile, JSON.stringify(recent, null, 2));
    buildMenu();
  }

  async function readScenario(file) {
    const st = await stat(file);
    if (st.size > MAX_BYTES) throw new Error(`The file is larger than ${MAX_BYTES / 1024 / 1024} MB.`);
    const text = await readFile(file, 'utf8');
    await remember(file);
    return { path: file, name: path.basename(file), text };
  }

  ipcMain.handle('scenario:open', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
    const res = await dialog.showOpenDialog(win, { title: 'Open scenario', properties: ['openFile'], filters: FILTERS });
    if (res.canceled || res.filePaths.length === 0) return null;
    return readScenario(res.filePaths[0]);
  });

  // Only files from the recent list (chosen by the user before) can be opened by path.
  ipcMain.handle('scenario:openRecent', async (_e, file) => {
    if (typeof file !== 'string' || !recent.includes(file)) throw new Error('That file is not in the recent list.');
    try {
      return await readScenario(file);
    } catch (err) {
      recent = recent.filter((p) => p !== file);
      buildMenu();
      throw err;
    }
  });

  /** Save: to `path` if it is the file the scenario came from (or was saved to), else ask. */
  const known = new Set();
  ipcMain.handle('scenario:save', async (event, req) => {
    const { text, saveAs, suggestedName } = req ?? {};
    let file = typeof req?.path === 'string' ? req.path : null;
    if (typeof text !== 'string') throw new Error('Nothing to save.');
    if (file && !known.has(file) && !recent.includes(file)) file = null;
    if (!file || saveAs) {
      const win = BrowserWindow.fromWebContents(event.sender) ?? undefined;
      const base = String(suggestedName ?? 'scenario').replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || 'scenario';
      const res = await dialog.showSaveDialog(win, {
        title: 'Save scenario',
        defaultPath: file ?? path.join(app.getPath('documents'), `${base}.${EXT}`),
        filters: FILTERS,
      });
      if (res.canceled || !res.filePath) return null;
      file = res.filePath.endsWith('.json') ? res.filePath : `${res.filePath}.${EXT}`;
    }
    // Write next to the target, then rename: a failed save never leaves half a file.
    const tmp = `${file}.saving`;
    await writeFile(tmp, text, 'utf8');
    await rename(tmp, file);
    known.add(file);
    await remember(file);
    return { path: file, name: path.basename(file) };
  });

  ipcMain.handle('scenario:setState', (event, s) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    const st = state.get(win) ?? { dirty: false, closing: false };
    st.dirty = !!s?.dirty;
    state.set(win, st);
    if (typeof s?.title === 'string') win.setTitle(s.title.slice(0, 200));
    if (opts.isMac) win.setDocumentEdited(st.dirty);
  });

  // The renderer saved (or chose not to) after a close request: close now.
  ipcMain.handle('app:closeNow', (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    state.set(win, { dirty: false, closing: true });
    win.close();
  });

  /** Ask before closing a window with unsaved changes. */
  function guardWindow(win) {
    win.on('close', (e) => {
      const st = state.get(win);
      if (!st || !st.dirty || st.closing) return;
      e.preventDefault();
      const choice = dialog.showMessageBoxSync(win, {
        type: 'warning',
        buttons: ['Save', "Don't save", 'Cancel'],
        defaultId: 0,
        cancelId: 2,
        message: 'Save changes to this scenario before closing?',
        detail: 'Your changes will be lost if you do not save them.',
      });
      if (choice === 0) win.webContents.send('menu:command', { cmd: 'saveThenClose' });
      else if (choice === 1) { state.set(win, { dirty: false, closing: true }); win.close(); }
    });
  }

  function buildMenu() {
    const isMac = opts.isMac;
    /** @type {Electron.MenuItemConstructorOptions[]} */
    const recentItems = recent.length === 0
      ? [{ label: 'No recent files', enabled: false }]
      : [
        ...recent.map((p) => ({ label: p, click: () => send('openRecent', { path: p }) })),
        { type: 'separator' },
        { label: 'Clear recent files', click: async () => { recent = []; await writeFile(recentFile, '[]').catch(() => {}); buildMenu(); } },
      ];
    /** @type {Electron.MenuItemConstructorOptions[]} */
    const template = [
      ...(isMac ? [{ role: /** @type {const} */ ('appMenu') }] : []),
      {
        label: 'File',
        submenu: [
          { label: 'New scenario', accelerator: 'CmdOrCtrl+N', click: () => send('new') },
          { label: 'Open…', accelerator: 'CmdOrCtrl+O', click: () => send('open') },
          { label: 'Open recent', submenu: recentItems },
          { type: 'separator' },
          { label: 'Save', accelerator: 'CmdOrCtrl+S', click: () => send('save') },
          { label: 'Save as…', accelerator: 'CmdOrCtrl+Shift+S', click: () => send('saveAs') },
          { label: 'Save without map data…', click: () => send('saveNoMap') },
          { type: 'separator' },
          isMac ? { role: 'close' } : { role: 'quit' },
        ],
      },
      { role: 'editMenu' },
      { role: 'viewMenu' },
      { role: 'windowMenu' },
      { role: 'help', submenu: [{ label: 'About Traffic Flow Simulator', click: () => send('about') }] },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  }

  return { buildMenu, guardWindow };
}
