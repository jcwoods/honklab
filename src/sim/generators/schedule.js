// Arrival schedules for traffic generators (spec section 5). Pure and
// deterministic: the same generator and seed always give the same plan.

import { createRng } from '../rng.js';

/** Seconds per flow unit. */
export const UNIT_SECONDS = { second: 1, minute: 60, hour: 3600 };

/**
 * @typedef {object} RateInterval
 * @property {number} start  Seconds since the scenario start.
 * @property {number} count  Vehicles in this interval (whole, non-negative).
 *
 * @typedef {object} GeneratorTiming
 * @property {number} start  Window start, seconds since the scenario start.
 * @property {number} stop   Window end (exclusive), seconds since the scenario start.
 * @property {number} count  Constant flow: vehicles per unit.
 * @property {'second'|'minute'|'hour'} unit
 * @property {{ intervalSeconds: number, intervals: RateInterval[] } | null} [series]
 *           Optional rate series; replaces the constant flow when present.
 * @property {Record<string, number>} mix  Percent per vehicle type, totaling 100.
 *
 * @typedef {{ time: number, type: string }} Arrival
 */

/**
 * Derive an independent seed for one stream (e.g. one generator's schedule)
 * so editing one generator never changes another's random numbers.
 * @param {number} seed
 * @param {string} label
 */
export function subSeed(seed, label) {
  // FNV-1a over the label, mixed with the seed.
  let h = 0x811c9dc5 ^ (seed >>> 0);
  for (let i = 0; i < label.length; i++) {
    h ^= label.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  return h >>> 0;
}

/**
 * Intervals the flow is defined over, clipped to the window. Each has the
 * full-interval count and the covered fraction.
 * @param {GeneratorTiming} g
 * @returns {{ start: number, end: number, count: number, fraction: number }[]}
 */
export function flowIntervals(g) {
  const out = [];
  if (g.series && g.series.intervals.length > 0) {
    const len = g.series.intervalSeconds;
    for (const iv of g.series.intervals) {
      const a = Math.max(iv.start, g.start);
      const b = Math.min(iv.start + len, g.stop);
      if (b > a) out.push({ start: a, end: b, count: iv.count, fraction: (b - a) / len });
    }
    return out;
  }
  const len = UNIT_SECONDS[g.unit];
  // Intervals are aligned to the generator's own start time.
  for (let a = g.start; a < g.stop; a += len) {
    const b = Math.min(a + len, g.stop);
    out.push({ start: a, end: b, count: g.count, fraction: (b - a) / len });
  }
  return out;
}

/**
 * Exact per-type counts by largest-remainder rounding.
 * Types are processed in the mix's key order; ties go to the earlier type.
 * @param {number} total
 * @param {Record<string, number>} mix  Percentages totaling 100.
 * @returns {Record<string, number>}
 */
export function allocateMix(total, mix) {
  const types = Object.keys(mix);
  const sum = types.reduce((s, t) => s + mix[t], 0);
  const exact = types.map((t) => (sum > 0 ? (total * mix[t]) / sum : 0));
  const counts = exact.map(Math.floor);
  let left = total - counts.reduce((a, b) => a + b, 0);
  const order = types.map((_, i) => i).sort((i, j) => (exact[j] - counts[j]) - (exact[i] - counts[i]) || i - j);
  for (const i of order) {
    if (left <= 0) break;
    if (mix[types[i]] > 0) { counts[i]++; left--; }
  }
  return Object.fromEntries(types.map((t, i) => [t, counts[i]]));
}

/**
 * Build the arrival plan for one generator.
 * - Each full interval gets exactly its count, at uniform random times.
 * - A partial interval gets count x fraction, rounded up or down at random
 *   with that probability.
 * - Vehicle types match the mix exactly over the whole window, then are
 *   shuffled across the arrival times.
 * @param {GeneratorTiming} g
 * @param {number} seed  Already specific to this generator (see subSeed).
 * @returns {Arrival[]} sorted by time
 */
export function buildSchedule(g, seed) {
  const rng = createRng(seed);
  /** @type {number[]} */
  const times = [];
  for (const iv of flowIntervals(g)) {
    let n = iv.count;
    if (iv.fraction < 1) {
      const expected = iv.count * iv.fraction;
      n = Math.floor(expected);
      if (rng.next() < expected - n) n++;
    }
    for (let i = 0; i < n; i++) times.push(rng.uniform(iv.start, iv.end));
  }
  times.sort((a, b) => a - b);
  const counts = allocateMix(times.length, g.mix);
  const types = Object.entries(counts).flatMap(([t, c]) => Array(c).fill(t));
  rng.shuffle(types);
  return times.map((time, i) => ({ time, type: types[i] }));
}
