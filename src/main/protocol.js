// Serves the renderer, the simulation core and config over a custom
// app:// scheme instead of file://. This gives the renderer a real origin
// (needed for ES-module Web Workers and a strict CSP) while exposing only
// the folders listed in ROOTS.

import { net, protocol } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const SCHEME = 'app';
export const HOST = 'bundle';

/** Top-level folders the renderer may load. */
const ROOTS = ['src/renderer', 'src/sim', 'src/shared', 'config'];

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
  const rel = path.posix.normalize(decodeURIComponent(u.pathname)).replace(/^\/+/, '');
  if (rel.startsWith('..')) return null;
  if (!ROOTS.some((r) => rel === r || rel.startsWith(`${r}/`))) return null;
  const full = path.resolve(appRoot, rel);
  if (!full.startsWith(path.resolve(appRoot) + path.sep)) return null;
  return full;
}

/** @param {string} appRoot */
export function registerProtocolHandler(appRoot) {
  protocol.handle(SCHEME, (request) => {
    const file = resolveRequest(request.url, appRoot);
    if (!file) return new Response('Not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
}
