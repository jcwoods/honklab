// Generator settings as the user edits them, their conversion to engine
// definitions, rate-series CSV import, and pre-run validation (spec 5).

import { isLocalDateTime, toSimSeconds } from './time.js';
import { mixIsValid, mixTotal } from './mix.js';
import { destTargets, destinationProblems } from '../sim/routing.js';

/**
 * @typedef {object} GeneratorSettings
 * @property {string} id
 * @property {string} name
 * @property {number} link        Directed link id.
 * @property {number} s           Position along the link (m).
 * @property {boolean} enabled
 * @property {number} count       Vehicles per unit (constant flow).
 * @property {'second'|'minute'|'hour'} unit
 * @property {string} start       Local "YYYY-MM-DDTHH:MM".
 * @property {string} stop        Local "YYYY-MM-DDTHH:MM".
 * @property {{ intervalMinutes: number, rows: { start: string, count: number }[] } | null} series
 * @property {Record<string, number>} mix  Percent per vehicle type.
 * @property {'random'|'destinations'} [routing]  Default 'random'.
 * @property {{left:number, through:number, right:number} | null} [turnProbs]  Own turn probabilities (random mode); null: road-class defaults.
 * @property {Record<string, number>} [destWeights]  Weight per destination id (destination mode).
 */

/**
 * Parse "start,count" CSV rows. start is a local date-time
 * (YYYY-MM-DDTHH:MM) or a time of day (HH:MM) on the scenario start date.
 * A header row is skipped.
 * @param {string} text @param {string} scenarioStart
 * @returns {{ rows: {start: string, count: number}[], errors: string[] }}
 */
export function parseRateCsv(text, scenarioStart) {
  const rows = [];
  const errors = [];
  const date = scenarioStart.slice(0, 10);
  text.split(/\r?\n/).forEach((line, i) => {
    const t = line.trim();
    if (!t || t.startsWith('#')) return;
    const [a, b] = t.split(/[,;\t]/).map((x) => x.trim());
    if (i === 0 && !/\d/.test(b ?? '')) return; // header
    let start = a;
    if (/^\d{1,2}:\d{2}$/.test(a)) start = `${date}T${a.padStart(5, '0')}`;
    const count = Number(b);
    if (!isLocalDateTime(start)) errors.push(`Line ${i + 1}: "${a}" is not a time (HH:MM) or date-time (YYYY-MM-DDTHH:MM).`);
    else if (!Number.isInteger(count) || count < 0) errors.push(`Line ${i + 1}: count "${b}" must be a whole number ≥ 0.`);
    else rows.push({ start: start.slice(0, 16), count });
  });
  rows.sort((x, y) => x.start.localeCompare(y.start));
  return { rows, errors };
}

/**
 * Problems that block a run, each naming the generator (spec 5, "Validation before a run").
 * @param {GeneratorSettings[]} gens
 * @param {any} network
 * @param {string} scenarioStart
 * @param {import('../sim/routing.js').Destination[]} [destinations]
 * @returns {string[]}
 */
export function validateGenerators(gens, network, scenarioStart, destinations = []) {
  const errs = [];
  for (const g of gens) {
    if (!g.enabled) continue;
    const who = `Generator "${g.name}"`;
    if (!isLocalDateTime(g.start) || !isLocalDateTime(g.stop)) errs.push(`${who}: start and stop times are required.`);
    else if (toSimSeconds(g.start, g.stop) <= 0) errs.push(`${who}: stop must be after start.`);
    if (!Number.isInteger(g.count) || g.count < 0) errs.push(`${who}: the count must be a whole number ≥ 0.`);
    if (g.series) {
      if (!(g.series.intervalMinutes > 0)) errs.push(`${who}: the rate series interval must be positive.`);
      for (const r of g.series.rows) {
        if (!Number.isInteger(r.count) || r.count < 0) errs.push(`${who}: rate series counts must be whole numbers ≥ 0.`);
      }
    }
    if (!mixIsValid(g.mix)) errs.push(`${who}: the vehicle mix totals ${mixTotal(g.mix)}%, not 100%.`);
    const link = network?.links[g.link];
    if (!link) errs.push(`${who}: its location is not on a drivable road.`);
    else if (!(g.s >= 0 && g.s <= link.length)) errs.push(`${who}: its location is off the road segment.`);
    if (g.routing === 'destinations') {
      if (destinations.length === 0) errs.push(`${who}: uses fixed destinations, but none are placed.`);
      else if (link) for (const m of destinationProblems(network, g.link, g.s, destinations, g.destWeights ?? {})) errs.push(`${who}: ${m}`);
    } else if (g.turnProbs) {
      const p = g.turnProbs;
      const vals = [p.left, p.through, p.right];
      if (vals.some((x) => !(Number.isFinite(x) && x >= 0)) || vals.every((x) => x === 0)) {
        errs.push(`${who}: turn probabilities must be numbers ≥ 0, not all 0.`);
      }
    }
  }
  if (scenarioStart && !isLocalDateTime(scenarioStart)) errs.push('The scenario start time is invalid.');
  return errs;
}

/**
 * Engine definitions for the enabled generators.
 * @param {GeneratorSettings[]} gens @param {string} scenarioStart
 * @param {any} [network]  Needed for destination mode.
 * @param {import('../sim/routing.js').Destination[]} [destinations]
 */
export function toEngineGenerators(gens, scenarioStart, network = null, destinations = []) {
  return gens.map((g) => ({
    id: g.id,
    name: g.name,
    link: g.link,
    s: g.s,
    enabled: g.enabled,
    routing: g.routing === 'destinations' && network
      ? {
        mode: /** @type {const} */ ('destinations'),
        dests: destinations.map((d) => ({ id: d.id, weight: g.destWeights?.[d.id] ?? 0, targets: destTargets(network, d) })),
      }
      : { mode: /** @type {const} */ ('random'), turnProbs: g.turnProbs ?? null },
    timing: {
      start: toSimSeconds(scenarioStart, g.start),
      stop: toSimSeconds(scenarioStart, g.stop),
      count: g.count,
      unit: g.unit,
      mix: g.mix,
      series: g.series && g.series.rows.length > 0
        ? {
          intervalSeconds: g.series.intervalMinutes * 60,
          intervals: g.series.rows.map((r) => ({ start: toSimSeconds(scenarioStart, r.start), count: r.count })),
        }
        : null,
    },
  }));
}
