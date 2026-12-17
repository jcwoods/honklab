// OSM raster tile proxy for the region picker. The renderer requests
// app://bundle/tiles/{z}/{x}/{y}.png; tiles are fetched one or two at a time
// with an identifying User-Agent and cached on disk (tile usage policy:
// no bulk downloads, honor caching).

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { USER_AGENT } from './overpass.js';

const TILE_URL = 'https://tile.openstreetmap.org';
const MAX_AGE_MS = 7 * 24 * 3600 * 1000;
const MAX_CONCURRENT = 2;

/**
 * Parse "/tiles/z/x/y.png" into numbers, or null if invalid.
 * @param {string} pathname
 */
export function parseTilePath(pathname) {
  const m = /^\/tiles\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})\.png$/.exec(pathname);
  if (!m) return null;
  const [z, x, y] = m.slice(1).map(Number);
  if (z > 19 || x >= 2 ** z || y >= 2 ** z) return null;
  return { z, x, y };
}

/** @param {string} cacheDir @param {{ fetchImpl?: typeof fetch }} [opts] */
export function createTileSource(cacheDir, opts = {}) {
  const doFetch = opts.fetchImpl ?? fetch;
  let active = 0;
  /** @type {(() => void)[]} */
  const queue = [];
  const acquire = () => new Promise((resolve) => {
    if (active < MAX_CONCURRENT) { active++; resolve(undefined); } else queue.push(() => { active++; resolve(undefined); });
  });
  const release = () => { active--; queue.shift()?.(); };

  /** @returns {Promise<Response>} */
  async function get({ z, x, y }) {
    const file = path.join(cacheDir, String(z), String(x), `${y}.png`);
    try {
      const s = await stat(file);
      if (Date.now() - s.mtimeMs < MAX_AGE_MS) {
        return new Response(await readFile(file), { headers: { 'Content-Type': 'image/png' } });
      }
    } catch { /* not cached */ }
    await acquire();
    try {
      const res = await doFetch(`${TILE_URL}/${z}/${x}/${y}.png`, {
        headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(20000),
      });
      if (!res.ok) return new Response(null, { status: res.status });
      const buf = Buffer.from(await res.arrayBuffer());
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, buf);
      return new Response(buf, { headers: { 'Content-Type': 'image/png' } });
    } catch {
      // Offline: serve a stale tile if we have one.
      try { return new Response(await readFile(file), { headers: { 'Content-Type': 'image/png' } }); }
      catch { return new Response(null, { status: 504 }); }
    } finally {
      release();
    }
  }
  return { get };
}
