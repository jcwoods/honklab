// Electron main process: owns windows, native menus, network and files.

import { app, BrowserWindow, Menu, shell } from 'electron';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerIpcHandlers } from './ipc.js';
import { HOST, SCHEME, registerProtocolHandler, registerSchemePrivileges } from './protocol.js';
import { createTileSource } from './tiles.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..', '..');
const ORIGIN = `${SCHEME}://${HOST}`;

registerSchemePrivileges();
// Lets tests and demos run with an isolated profile and cache.
if (process.env.TRAFFICSIM_USER_DATA) app.setPath('userData', process.env.TRAFFICSIM_USER_DATA);

function createWindow() {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: 'Traffic Flow Simulator',
    backgroundColor: '#1e1f22',
    webPreferences: {
      preload: path.join(appRoot, 'src', 'preload', 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  // No popups; external links open in the system browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) shell.openExternal(url);
    return { action: 'deny' };
  });
  // The renderer never navigates away from the app origin.
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(ORIGIN)) event.preventDefault();
  });

  win.loadURL(`${ORIGIN}/src/renderer/index.html`);

  if (process.env.TRAFFICSIM_SCREENSHOT) setupScreenshot(win);
}

/**
 * Test/demo aid, active only when TRAFFICSIM_SCREENSHOT is set: forward the
 * renderer console, wait until the UI is ready, run TRAFFICSIM_SCRIPT (if
 * any), wait TRAFFICSIM_SCREENSHOT_DELAY_MS, save a PNG and quit.
 * @param {BrowserWindow} win
 */
function setupScreenshot(win) {
  win.webContents.on('console-message', (e) => console.log(`[renderer:${e.level}] ${e.message}`));
  win.webContents.once('did-finish-load', async () => {
    const wc = win.webContents;
    for (let i = 0; i < 100 && !(await wc.executeJavaScript('document.body.dataset.ready === "1"')); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    try {
      if (process.env.TRAFFICSIM_SCRIPT) await wc.executeJavaScript(process.env.TRAFFICSIM_SCRIPT);
    } catch (err) {
      console.log(`[screenshot] script error: ${err.message}`);
    }
    await new Promise((r) => setTimeout(r, Number(process.env.TRAFFICSIM_SCREENSHOT_DELAY_MS ?? 3000)));
    const img = await wc.capturePage();
    const fs = await import('node:fs/promises');
    await fs.writeFile(/** @type {string} */ (process.env.TRAFFICSIM_SCREENSHOT), img.toPNG());
    app.quit();
  });
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  /** @type {Electron.MenuItemConstructorOptions[]} */
  const template = [
    ...(isMac ? [{ role: /** @type {const} */ ('appMenu') }] : []),
    { label: 'File', submenu: [isMac ? { role: 'close' } : { role: 'quit' }] },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  registerProtocolHandler(appRoot, createTileSource(path.join(app.getPath('userData'), 'cache', 'tiles')));
  registerIpcHandlers(appRoot);
  buildMenu();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
