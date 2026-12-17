// Fixed-time signal plans (spec 4): phases with movement checklists, green,
// yellow and all-red per phase, an offset from the scenario start, turn on
// red per approach and left on red (one-way to one-way) per signal.

import { mphToMps } from '../../shared/units.js';
import { junctionMovesConflict } from './junction.js';

/**
 * @typedef {object} Phase
 * @property {number} green
 * @property {number} yellow
 * @property {number} allRed
 * @property {string[]} movements  Keys "approachLinkId:turn", e.g. "12:left".
 *
 * @typedef {object} ApproachSettings
 * @property {boolean} turnOnRed  False marks the approach "no turn on red".
 * @property {'permissive'|'protected'} leftMode
 *
 * @typedef {object} SignalPlan
 * @property {number} offset  Seconds from the scenario start.
 * @property {boolean} leftOnRed  Left on red from a one-way onto a one-way.
 * @property {Record<string, ApproachSettings>} approaches  Keyed by approach link id.
 * @property {Phase[]} phases
 *
 * @typedef {object} SignalState
 * @property {number} phase     Index of the current phase.
 * @property {'green'|'yellow'|'allRed'} interval
 * @property {number} remaining Seconds until the interval changes.
 * @property {number} cycle     Cycle number (changes when the cycle restarts).
 * @property {number} length    Cycle length in seconds.
 */

/** Movement key used in phase checklists. */
export const moveKey = (approach, turn) => `${approach}:${turn}`;

/** @param {SignalPlan} plan */
export const cycleLength = (plan) => plan.phases.reduce((s, p) => s + p.green + p.yellow + p.allRed, 0);

/**
 * State of a plan at time t (seconds since the scenario start), or null if
 * the plan has no usable cycle.
 * @param {SignalPlan} plan @param {number} t
 * @param {number} [offset]  Cycle start reference (default: the plan's offset).
 * @returns {SignalState|null}
 */
export function signalState(plan, t, offset = plan.offset) {
  const length = cycleLength(plan);
  if (!(length > 0) || plan.phases.some((p) => p.green < 0 || p.yellow < 0 || p.allRed < 0)) return null;
  const rel = t - offset;
  const cycle = Math.floor(rel / length + 1e-9);
  let tc = rel - cycle * length;
  if (tc < 0) tc = 0;
  for (let i = 0; i < plan.phases.length; i++) {
    const p = plan.phases[i];
    if (tc < p.green - 1e-9) return { phase: i, interval: 'green', remaining: p.green - tc, cycle, length };
    tc -= p.green;
    if (tc < p.yellow - 1e-9) return { phase: i, interval: 'yellow', remaining: p.yellow - tc, cycle, length };
    tc -= p.yellow;
    if (tc < p.allRed - 1e-9) return { phase: i, interval: 'allRed', remaining: p.allRed - tc, cycle, length };
    tc -= p.allRed;
  }
  const last = plan.phases.length - 1;
  return { phase: last, interval: 'allRed', remaining: 0, cycle, length };
}

/**
 * Color a movement sees: green in its phase, yellow and then red as the
 * phase ends, unless the next phase also serves it (it stays green).
 * @param {SignalPlan} plan @param {SignalState|null} st @param {string} key
 * @returns {'green'|'yellow'|'red'}
 */
export function movementColor(plan, st, key) {
  if (!st) return 'red';
  const n = plan.phases.length;
  const ph = plan.phases[st.phase];
  if (!ph.movements.includes(key)) return 'red';
  if (st.interval === 'green') return 'green';
  if (n > 1 && plan.phases[(st.phase + 1) % n].movements.includes(key)) return 'green';
  return st.interval === 'yellow' ? 'yellow' : 'red';
}

/**
 * Starting plan (spec 4): one phase per axis, north/south first, then
 * east/west, each serving every movement of its approaches with permissive
 * lefts. Yellow is 4 s up to 35 mph and 5 s above.
 * @param {any} net
 * @param {any} cfg  config/defaults.json
 * @param {number[]} approaches
 * @param {Map<number, {exit:number, turn:string}[]>} exits  From junctionExits.
 * @returns {SignalPlan}
 */
export function defaultSignalPlan(net, cfg, approaches, exits) {
  const sc = cfg.signals;
  const ns = [];
  const ew = [];
  for (const a of approaches) {
    const h = (net.links[a].headingEnd * Math.PI) / 180;
    (Math.abs(Math.sin(h)) >= Math.abs(Math.cos(h)) ? ns : ew).push(a);
  }
  const limit = mphToMps(35) + 1e-6;
  const phases = [ns, ew].filter((g) => g.length > 0).map((g) => {
    const fast = g.some((a) => net.links[a].speed > limit);
    const movements = [];
    for (const a of g) {
      const turns = new Set((exits.get(a) ?? []).map((x) => x.turn));
      for (const t of turns) movements.push(moveKey(a, t));
    }
    return {
      green: sc.greenSeconds,
      yellow: fast ? sc.yellowSecondsAbove35Mph : sc.yellowSecondsUpTo35Mph,
      allRed: sc.allRedSeconds,
      movements: movements.sort(),
    };
  });
  /** @type {Record<string, ApproachSettings>} */
  const appr = {};
  for (const a of approaches) appr[a] = { turnOnRed: sc.rightOnRedAllowed, leftMode: 'permissive' };
  return { offset: sc.offsetSeconds, leftOnRed: sc.leftOnRedOneWayAllowed, approaches: appr, phases };
}

/**
 * Editor validation (spec 4): a movement in no phase, two conflicting
 * protected movements in one phase, a zero or negative duration.
 * @param {any} net
 * @param {SignalPlan} plan
 * @param {Map<number, {exit:number, turn:string}[]>} exits
 * @returns {string[]} Error messages; empty when the plan is valid.
 */
export function validateSignalPlan(net, plan, exits) {
  const errors = [];
  if (plan.phases.length === 0) errors.push('The signal has no phases.');
  plan.phases.forEach((p, i) => {
    for (const k of /** @type {const} */ (['green', 'yellow', 'allRed'])) {
      if (!(Number.isFinite(p[k]) && p[k] > 0)) {
        errors.push(`Phase ${i + 1}: ${k === 'allRed' ? 'all-red' : k} time must be more than 0 s.`);
      }
    }
  });
  if (!Number.isFinite(plan.offset)) errors.push('Offset must be a number of seconds.');
  const served = new Set(plan.phases.flatMap((p) => p.movements));
  for (const [a, list] of exits) {
    for (const t of new Set(list.map((x) => x.turn))) {
      if (!served.has(moveKey(a, t))) errors.push(`${approachLabel(net, a)} ${t} is in no phase.`);
    }
  }
  plan.phases.forEach((p, i) => {
    const prot = [];
    for (const key of p.movements) {
      const [a, turn] = splitKey(key);
      const isLeft = turn === 'left' || turn === 'uturn';
      if (isLeft && plan.approaches[a]?.leftMode !== 'protected') continue;
      for (const x of exits.get(a) ?? []) if (x.turn === turn) prot.push({ approach: a, exit: x.exit, turn, key });
    }
    const reported = new Set();
    for (let x = 0; x < prot.length; x++) {
      for (let y = x + 1; y < prot.length; y++) {
        const pa = prot[x];
        const pb = prot[y];
        const pair = [pa.key, pb.key].sort().join('|');
        if (pa.key === pb.key || reported.has(pair)) continue;
        if (junctionMovesConflict(net, pa, pb)) {
          reported.add(pair);
          errors.push(`Phase ${i + 1}: protected ${approachLabel(net, pa.approach)} ${pa.turn} conflicts with protected ${approachLabel(net, pb.approach)} ${pb.turn}.`);
        }
      }
    }
  });
  return errors;
}

/** @param {string} key @returns {[number, string]} */
export function splitKey(key) {
  const i = key.lastIndexOf(':');
  return [Number(key.slice(0, i)), key.slice(i + 1)];
}

const COMPASS = ['eastbound', 'northeastbound', 'northbound', 'northwestbound', 'westbound', 'southwestbound', 'southbound', 'southeastbound'];

/**
 * Human label for an approach: road name and travel direction, e.g.
 * "Peachtree St northbound".
 * @param {any} net @param {number} link
 */
export function approachLabel(net, link) {
  const L = net.links[link];
  const e = net.edges[L.edge];
  const dir = COMPASS[Math.round((((L.headingEnd % 360) + 360) % 360) / 45) % 8];
  return `${e.name ? shortName(e.name) : `unnamed ${e.highway}`} ${dir}`;
}

const ABBREV = [
  ['Northeast', 'NE'], ['Northwest', 'NW'], ['Southeast', 'SE'], ['Southwest', 'SW'],
  ['Street', 'St'], ['Avenue', 'Ave'], ['Road', 'Rd'], ['Boulevard', 'Blvd'], ['Drive', 'Dr'],
  ['Place', 'Pl'], ['Parkway', 'Pkwy'], ['Highway', 'Hwy'], ['Lane', 'Ln'], ['Circle', 'Cir'], ['Court', 'Ct'],
];

/** Road name with common suffixes abbreviated ("10th Street Northeast" -> "10th St NE"). @param {string} name */
export function shortName(name) {
  let n = name;
  for (const [long, short] of ABBREV) n = n.replace(new RegExp(`\\b${long}\\b`, 'g'), short);
  return n;
}
