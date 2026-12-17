// Place search via Nominatim, at most one request per second (usage policy).

import { USER_AGENT } from './overpass.js';

const ENDPOINT = 'https://nominatim.openstreetmap.org/search';

/**
 * @param {{ minIntervalMs: number, fetchImpl?: typeof fetch, now?: () => number,
 *           sleep?: (ms: number) => Promise<void> }} opts
 */
export function createGeocoder(opts) {
  const doFetch = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  let nextAllowed = 0;
  let chain = Promise.resolve();

  /**
   * @param {string} query
   * @returns {Promise<{ name: string, lat: number, lon: number,
   *           bbox: {south:number, west:number, north:number, east:number} }[]>}
   */
  function search(query) {
    const run = async () => {
      const wait = nextAllowed - now();
      if (wait > 0) await sleep(wait);
      nextAllowed = now() + opts.minIntervalMs;
      const url = `${ENDPOINT}?${new URLSearchParams({ q: query, format: 'jsonv2', limit: '8' })}`;
      const res = await doFetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(15000) });
      if (!res.ok) throw new Error(`Place search failed (HTTP ${res.status}).`);
      const rows = await res.json();
      return rows.map((r) => ({
        name: r.display_name,
        lat: Number(r.lat),
        lon: Number(r.lon),
        // Nominatim order: [south, north, west, east]
        bbox: { south: Number(r.boundingbox[0]), north: Number(r.boundingbox[1]), west: Number(r.boundingbox[2]), east: Number(r.boundingbox[3]) },
      }));
    };
    // Serialize requests so the interval holds even for concurrent calls.
    const p = chain.then(run, run);
    chain = p.catch(() => {});
    return p;
  }
  return { search };
}
