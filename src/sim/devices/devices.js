// Editable control devices (spec 4). Imported and user-added devices share
// one shape so the engine, the editor and scenario files treat them alike.
//
//   signal      { id, type, nodes, approaches:[link], plan: SignalPlan }
//   flashing    { id, type, nodes:[n], approaches:[{ link, color:'red'|'yellow', minStop, startupGap }] }
//   stop/yield  { id, type, nodes:[n], approaches:[{ link, control:'stop'|'yield'|'none',
//                 minStop, startupGap, criticalGap|null }] }
//   roundabout  { id, type, mini, nodes, approaches:[link] }   (geometry; not editable)
//
// Every device also carries `source` ('osm' or 'user') and `osmNodes`.

import { classRank } from '../network/osm-tags.js';
import { defaultSignalPlan, validateSignalPlan } from './signal.js';
import { junctionExits } from './junction.js';

/** Device types the toolbar can add. */
export const ADDABLE_TYPES = ['signal', 'stop', 'yield', 'flashing'];

const inLinksOf = (net, n) => net.links.filter((l) => l.to === n).map((l) => l.id);

/** Exits per approach for a device (junction-level turns). */
export function deviceExits(net, cfg, dev) {
  const appr = dev.approaches.map((a) => (typeof a === 'number' ? a : a.link));
  return junctionExits(net, dev.nodes, appr, cfg.network.throughAngleDeg);
}

const signApproach = (cfg, link, control) => ({
  link, control, minStop: cfg.stopSign.minStopSeconds, startupGap: cfg.stopSign.startupGapSeconds, criticalGap: null,
});

/**
 * Editable devices from the network builder's imported devices.
 * @param {any} net @param {any} cfg
 */
export function initDevices(net, cfg) {
  return net.devices.map((d) => {
    const base = { id: d.id, type: d.type, nodes: [...d.nodes], source: d.source ?? 'osm', osmNodes: [...(d.osmNodes ?? [])] };
    if (d.type === 'signal') {
      const dev = { ...base, approaches: [...d.approaches] };
      return { ...dev, plan: defaultSignalPlan(net, cfg, dev.approaches, deviceExits(net, cfg, dev)) };
    }
    if (d.type === 'stop' || d.type === 'yield') {
      const n = d.nodes[0];
      const given = new Map(d.approaches.map((a) => [a.link, a.control]));
      return { ...base, approaches: inLinksOf(net, n).map((l) => signApproach(cfg, l, given.get(l) ?? 'none')) };
    }
    return { ...base, mini: !!d.mini, approaches: [...d.approaches] };
  });
}

/**
 * A new device of the given type at one intersection node, with starting
 * values: signal with default phasing; stop or yield on every approach
 * (like an imported sign with no direction, spec 10.3); flashing red on the
 * minor road and yellow on the major road (red everywhere if no road is
 * major).
 * @param {any} net @param {any} cfg @param {'signal'|'stop'|'yield'|'flashing'} type
 * @param {number} node @param {number} id
 */
export function makeDevice(net, cfg, type, node, id) {
  const approaches = inLinksOf(net, node);
  const base = { id, type, nodes: [node], source: 'user', osmNodes: [] };
  if (type === 'signal') {
    const dev = { ...base, approaches };
    return { ...dev, plan: defaultSignalPlan(net, cfg, approaches, deviceExits(net, cfg, dev)) };
  }
  if (type === 'flashing') {
    const rank = (l) => classRank(net.edges[net.links[l].edge].highway);
    const top = Math.max(...approaches.map(rank));
    const allSame = approaches.every((l) => rank(l) === top);
    return {
      ...base,
      approaches: approaches.map((l) => ({
        link: l, color: allSame || rank(l) < top ? 'red' : 'yellow',
        minStop: cfg.stopSign.minStopSeconds, startupGap: cfg.stopSign.startupGapSeconds,
      })),
    };
  }
  return { ...base, approaches: approaches.map((l) => signApproach(cfg, l, type)) };
}

/** Reset a signal to the default phasing, keeping its id and nodes. */
export function resetSignalPlan(net, cfg, dev) {
  return { ...dev, plan: defaultSignalPlan(net, cfg, dev.approaches, deviceExits(net, cfg, dev)) };
}

/** Type shown for a sign device: stop if any approach stops, else yield. */
export function signType(dev) {
  return dev.approaches.some((a) => a.control === 'stop') ? 'stop' : 'yield';
}

/**
 * Validation messages for one device (empty when fine).
 * @param {any} net @param {any} cfg @param {any} dev
 */
export function validateDevice(net, cfg, dev) {
  const errs = [];
  if (dev.type === 'signal') return validateSignalPlan(net, dev.plan, deviceExits(net, cfg, dev));
  if (dev.type === 'stop' || dev.type === 'yield' || dev.type === 'flashing') {
    for (const a of dev.approaches) {
      if ('minStop' in a && !(Number.isFinite(a.minStop) && a.minStop >= 0)) errs.push('Minimum stop time must be 0 s or more.');
      if ('startupGap' in a && !(Number.isFinite(a.startupGap) && a.startupGap >= 0)) errs.push('Start-up gap must be 0 s or more.');
      if (a.criticalGap !== null && a.criticalGap !== undefined && !(Number.isFinite(a.criticalGap) && a.criticalGap > 0)) {
        errs.push('Critical gap must be more than 0 s.');
      }
    }
  }
  return [...new Set(errs)];
}

/** Device (if any) that controls a node. @param {any[]} devices @param {number} node */
export const deviceAt = (devices, node) => devices.find((d) => d.nodes.includes(node)) ?? null;

/** Is a structural change (needs a pause) or only a timing change? */
export function isTimingOnlyChange(a, b) {
  if (!a || !b || a.id !== b.id || a.type !== b.type) return false;
  if (JSON.stringify(a.nodes) !== JSON.stringify(b.nodes)) return false;
  if (a.type === 'signal') {
    if (a.plan.phases.length !== b.plan.phases.length) return false;
    for (let i = 0; i < a.plan.phases.length; i++) {
      const x = [...a.plan.phases[i].movements].sort().join();
      const y = [...b.plan.phases[i].movements].sort().join();
      if (x !== y) return false;
    }
    for (const k of Object.keys(a.plan.approaches)) {
      if (a.plan.approaches[k].leftMode !== b.plan.approaches[k]?.leftMode) return false;
    }
    return true;
  }
  if (a.type === 'flashing') return a.approaches.every((x, i) => x.color === b.approaches[i]?.color);
  if (a.type === 'stop' || a.type === 'yield') return a.approaches.every((x, i) => x.control === b.approaches[i]?.control);
  return false;
}
