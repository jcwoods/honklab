// On-disk cache of raw Overpass responses, keyed by bounding box. Each
// region keeps only its newest download; a small sidecar file holds the
// metadata so the recent-regions list doesn't read every response.

import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** @param {{south:number, west:number, north:number, east:number}} b */
export const cacheKey = (b) => [b.south, b.west, b.north, b.east].map((v) => v.toFixed(5)).join('_');

/**
 * @typedef {{ key: string, name: string, bbox: {south:number, west:number, north:number, east:number},
 *             fetchedAt: string, endpoint: string, bytes: number }} RegionMeta
 */

/** Write atomically so a crash never leaves a half-written cache file. */
async function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, text);
  await rename(tmp, file);
}

/**
 * @param {string} dir
 * @param {{ name: string, bbox: RegionMeta['bbox'], endpoint: string, data: any, fetchedAt?: string }} entry
 * @returns {Promise<RegionMeta>}
 */
export async function saveRegion(dir, entry) {
  await mkdir(dir, { recursive: true });
  const key = cacheKey(entry.bbox);
  const body = JSON.stringify(entry.data);
  /** @type {RegionMeta} */
  const meta = {
    key, name: entry.name, bbox: entry.bbox, endpoint: entry.endpoint,
    fetchedAt: entry.fetchedAt ?? new Date().toISOString(), bytes: Buffer.byteLength(body),
  };
  await writeAtomic(path.join(dir, `${key}.osm.json`), body);
  await writeAtomic(path.join(dir, `${key}.meta.json`), JSON.stringify(meta));
  return meta;
}

/**
 * @param {string} dir
 * @param {RegionMeta['bbox']} bbox
 * @returns {Promise<{ meta: RegionMeta, data: any } | null>}
 */
export async function loadRegion(dir, bbox) {
  const key = cacheKey(bbox);
  try {
    const [meta, data] = await Promise.all([
      readFile(path.join(dir, `${key}.meta.json`), 'utf8'),
      readFile(path.join(dir, `${key}.osm.json`), 'utf8'),
    ]);
    return { meta: JSON.parse(meta), data: JSON.parse(data) };
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/** @param {string} dir @returns {Promise<RegionMeta[]>} newest first */
export async function listRegions(dir) {
  let files;
  try {
    files = await readdir(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const metas = [];
  for (const f of files.filter((x) => x.endsWith('.meta.json'))) {
    try {
      metas.push(JSON.parse(await readFile(path.join(dir, f), 'utf8')));
    } catch { /* ignore a corrupt sidecar */ }
  }
  return metas.sort((a, b) => b.fetchedAt.localeCompare(a.fetchedAt));
}
