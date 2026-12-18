// Serves the renderer, the simulation core, config, Leaflet and map tiles
// over a custom app:// scheme instead of file://. This gives the renderer a
// real origin (needed for ES-module Web Workers and a strict CSP) while
// exposing only the folders listed in ROOTS. The renderer never reaches the
// network directly: tiles are proxied through the main process.

import { net, protocol } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseTilePath } from './tiles.js';

export const SCHEME = 'app';
export const HOST = 'bundle';

/** Top-level folders the renderer may load. */
const ROOTS = ['src/renderer', 'src/sim', 'src/shared', 'config', 'node_modules/leaflet/dist'];

/** Must run before app 'ready'. */
export function registerSchemePrivileges() {
  protocol.registerSchemesAsPrivileged([
    { scheme: SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);
}

/**
 * Map a request URL to a file under appRoot, or null if not allowed.
 * Exported for tests.
 * @param {string} url
 * @param {string} appRoot
 * @returns {string | null}
 */
export function resolveRequest(url, appRoot) {
  const u = new URL(url);
  if (u.protocol !== `${SCHEME}:` || u.host !== HOST) return null;
  const decoded = decodeURIComponent(u.pathname);
  // A backslash (%5C) is a path separator on Windows: it would hide ".."
  // segments from the POSIX check below. No served file name contains one.
  if (decoded.includes('\\') || decoded.includes('\0')) return null;
  const rel = path.posix.normalize(decoded).replace(/^\/+/, '');
  if (rel.startsWith('..')) return null;
  if (!ROOTS.some((r) => rel === r || rel.startsWith(`${r}/`))) return null;
  const full = path.resolve(appRoot, rel);
  if (!full.startsWith(path.resolve(appRoot) + path.sep)) return null;
  return full;
}

/**
 * @param {string} appRoot
 * @param {{ get: (t: {z:number,x:number,y:number}) => Promise<Response> }} tiles
 */
export function registerProtocolHandler(appRoot, tiles) {
  protocol.handle(SCHEME, (request) => {
    const u = new URL(request.url);
    if (u.host === HOST && u.pathname.startsWith('/tiles/')) {
      const t = parseTilePath(u.pathname);
      return t ? tiles.get(t) : new Response('Bad tile', { status: 400 });
    }
    const file = resolveRequest(request.url, appRoot);
    if (!file) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
}
