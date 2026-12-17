// Interpreting OSM tags: drivability, speed limits, one-way, lanes.

import { kmhToMps, mphToMps } from '../../shared/units.js';

export const DRIVABLE_CLASSES = [
  'motorway', 'trunk', 'primary', 'secondary', 'tertiary',
  'unclassified', 'residential', 'living_street', 'service',
];
const DRIVABLE = new Set([
  ...DRIVABLE_CLASSES,
  ...['motorway', 'trunk', 'primary', 'secondary', 'tertiary'].map((c) => `${c}_link`),
]);

export const DEVICE_TAGS = ['traffic_signals', 'stop', 'give_way', 'mini_roundabout'];

/** Higher is more important; used for "minor road" decisions. */
const CLASS_RANK = {
  motorway: 9, trunk: 8, primary: 7, secondary: 6, tertiary: 5,
  unclassified: 3, residential: 3, living_street: 2, service: 1,
};
/** @param {string} highway */
export const classRank = (highway) => CLASS_RANK[highway.replace(/_link$/, '')] ?? 0;

/**
 * Spec 3: drivable highway classes, excluding access=no and motor_vehicle=no.
 * @param {Record<string,string>|undefined} tags
 */
export function isDrivable(tags) {
  if (!tags || !DRIVABLE.has(tags.highway)) return false;
  if (tags.access === 'no' || tags.motor_vehicle === 'no') return false;
  if (tags.area === 'yes') return false;
  return true;
}

/**
 * Parse an OSM maxspeed value to m/s. "35 mph" is mph; a bare number is
 * km/h (OSM convention); "50 km/h"/"50 kmh" is km/h. Others give null.
 * @param {string|undefined} v
 * @returns {number|null}
 */
export function parseMaxspeed(v) {
  if (!v) return null;
  const s = v.trim().toLowerCase();
  let m = /^(\d+(?:\.\d+)?)\s*mph$/.exec(s);
  if (m) return mphToMps(Number(m[1]));
  m = /^(\d+(?:\.\d+)?)\s*(?:km\/h|kmh|kph)?$/.exec(s);
  if (m) return kmhToMps(Number(m[1]));
  return null;
}

/**
 * One-way direction: 1 = forward only, -1 = backward only, 0 = two-way.
 * Roundabouts and motorways are implicitly one-way.
 * @param {Record<string,string>} tags
 */
export function onewayDir(tags) {
  const o = tags.oneway;
  if (o === '-1' || o === 'reverse') return -1;
  if (o === 'yes' || o === 'true' || o === '1') return 1;
  if (o === 'no' || o === 'false' || o === '0') return 0;
  if (tags.junction === 'roundabout' || tags.junction === 'circular') return 1;
  if (tags.highway === 'motorway') return 1;
  return 0;
}

/** @param {string|undefined} v */
const posInt = (v) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * Lanes per direction (spec 3 step 4). Minimum one lane in each direction
 * that is open to traffic; 0 for the closed direction of a one-way.
 * @param {Record<string,string>} tags
 * @param {number} oneway  1, -1 or 0
 * @param {number} classDefault  default lanes per direction for the class
 * @returns {{ forward: number, backward: number, source: 'lanes:dir'|'lanes'|'default' }}
 */
export function lanesPerDirection(tags, oneway, classDefault) {
  const lf = posInt(tags['lanes:forward']);
  const lb = posInt(tags['lanes:backward']);
  const lanes = posInt(tags.lanes);
  let forward;
  let backward;
  /** @type {'lanes:dir'|'lanes'|'default'} */
  let source = 'default';
  if (oneway !== 0) {
    const n = (oneway === 1 ? lf : lb) ?? lanes ?? classDefault;
    source = (oneway === 1 ? lf : lb) ? 'lanes:dir' : lanes ? 'lanes' : 'default';
    forward = oneway === 1 ? Math.max(1, n) : 0;
    backward = oneway === -1 ? Math.max(1, n) : 0;
  } else if (lf || lb) {
    source = 'lanes:dir';
    forward = lf ?? Math.max(1, (lanes ?? 0) - (lb ?? 0)) ?? classDefault;
    backward = lb ?? Math.max(1, (lanes ?? 0) - (lf ?? 0)) ?? classDefault;
    forward = Math.max(1, forward);
    backward = Math.max(1, backward);
  } else if (lanes) {
    source = 'lanes';
    // An odd count usually includes a center turn lane: split the rest.
    forward = backward = Math.max(1, Math.floor(lanes / 2));
  } else {
    forward = backward = Math.max(1, classDefault);
  }
  return { forward, backward, source };
}

/**
 * Split a turn:lanes value into per-lane arrays, or null.
 * "left|through;right" -> [["left"],["through","right"]]
 * @param {string|undefined} v
 */
export function parseTurnLanes(v) {
  if (!v) return null;
  return v.split('|').map((l) => (l.trim() === '' ? ['none'] : l.split(';').map((s) => s.trim())));
}
