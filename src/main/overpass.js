// Overpass API client (main process only). No Electron imports so it can be
// unit-tested and used by the fixture script.

import { DEVICE_TAGS, DRIVABLE_CLASSES } from '../sim/network/osm-tags.js';

export const USER_AGENT = 'TrafficFlowSimulator/0.1 (Electron desktop traffic simulator)';

/**
 * @param {{south:number, west:number, north:number, east:number}} b
 * @param {number} timeoutSeconds
 */
export function buildQuery(b, timeoutSeconds = 90) {
  const bb = `${b.south},${b.west},${b.north},${b.east}`;
  const classes = `^(${DRIVABLE_CLASSES.join('|')}|(motorway|trunk|primary|secondary|tertiary)_link)$`;
  return [
    `[out:json][timeout:${timeoutSeconds}];`,
    `way["highway"~"${classes}"](${bb})->.roads;`,
    'node(w.roads)->.roadnodes;',
    `node["highway"~"^(${DEVICE_TAGS.join('|')})$"](${bb})->.devices;`,
    'rel(bw.roads)["type"="restriction"]->.restrictions;',
    '(.roads; .roadnodes; .devices; .restrictions;);',
    'out body qt;',
  ].join('\n');
}

export class OverpassError extends Error {}

/**
 * Check a response body and parse it. Overpass sometimes answers 200 with
 * an HTML error page, or JSON carrying a "remark" with a runtime error.
 * @param {number} status
 * @param {string} body
 */
export function parseOverpassResponse(status, body) {
  if (status === 429) throw new OverpassError('Overpass is rate-limiting requests (HTTP 429). Wait a minute and try again.');
  if (status === 504 || status === 502) throw new OverpassError(`Overpass is overloaded or timed out (HTTP ${status}).`);
  if (status !== 200) throw new OverpassError(`Overpass returned HTTP ${status}.`);
  let json;
  try {
    json = JSON.parse(body);
  } catch {
    const text = body.replace(/<[^>]*>/g, '');
    const msg = /Error: ([^\n]+)/.exec(text)?.[1];
    throw new OverpassError(`Overpass returned an error page${msg ? `: ${msg.trim()}` : ''}.`);
  }
  if (typeof json.remark === 'string' && /error|timed out/i.test(json.remark)) {
    throw new OverpassError(`Overpass: ${json.remark}`);
  }
  if (!Array.isArray(json.elements)) throw new OverpassError('Overpass response has no elements.');
  if (json.elements.length === 0) throw new OverpassError('Overpass returned no data for this area.');
  return json;
}

/**
 * Fetch the region, trying each endpoint in turn.
 * @param {{south:number, west:number, north:number, east:number}} bbox
 * @param {{ endpoints: string[], timeoutSeconds: number, fetchImpl?: typeof fetch, onProgress?: (msg: string) => void }} opts
 * @returns {Promise<{ data: any, endpoint: string }>}
 */
export async function fetchRegion(bbox, opts) {
  const doFetch = opts.fetchImpl ?? fetch;
  const query = buildQuery(bbox, opts.timeoutSeconds);
  const errors = [];
  for (const endpoint of opts.endpoints) {
    opts.onProgress?.(`Downloading from ${new URL(endpoint).host}…`);
    try {
      const res = await doFetch(endpoint, {
        method: 'POST',
        headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ data: query }).toString(),
        signal: AbortSignal.timeout((opts.timeoutSeconds + 15) * 1000),
      });
      const data = parseOverpassResponse(res.status, await res.text());
      return { data, endpoint };
    } catch (err) {
      const msg = err?.name === 'TimeoutError' ? 'request timed out' : err.message;
      errors.push(`${new URL(endpoint).host}: ${msg}`);
    }
  }
  throw new OverpassError(`Could not download map data.\n${errors.join('\n')}`);
}
