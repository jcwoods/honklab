// Canned test networks for the right-of-way scenario tests (milestone 4):
// 4-way signal, T with stop, 4-way stop, roundabout, plus an uncontrolled
// cross, a one-way grid crossing and a ramp merge. Arms run 200 m from the
// center and are clipped by a 360 m box, so every arm ends at a boundary.

import { readFileSync } from 'node:fs';
import { buildNetwork } from '../../src/sim/network/build.js';
import { Engine } from '../../src/sim/engine.js';
import { bboxAround, osm, road } from './synthetic.js';

export const cfg = JSON.parse(readFileSync(new URL('../../config/defaults.json', import.meta.url), 'utf8'));
export const rules = JSON.parse(readFileSync(new URL('../../config/rules-ga.json', import.meta.url), 'utf8'));
export const START = '2026-12-17T07:00:00';
const BOX = bboxAround(180);

/** Compass heading (degrees, counter-clockwise from east) of travel toward each side. */
export const HEAD = { E: 0, N: 90, W: 180, S: 270 };
const angDiff = (a, b) => Math.abs(((a - b + 540) % 360) - 180);

function make(spec) {
  const fx = osm(spec);
  const net = buildNetwork(fx, BOX, cfg);
  const node = (name) => net.nodes.find((n) => n.osm === fx.ids.get(name)).id;
  return { net, fx, node };
}

/** Link arriving at node from the given side ('S' = travelling north). */
export function inLink(net, node, from) {
  const h = (HEAD[from] + 180) % 360;
  const l = net.links.find((x) => x.to === node && angDiff(x.headingEnd, h) < 30);
  if (!l) throw new Error(`no link into ${node} from ${from}`);
  return l;
}

/** Link leaving node toward the given side ('N' = travelling north). */
export function outLink(net, node, to) {
  const l = net.links.find((x) => x.from === node && angDiff(x.headingStart, HEAD[to]) < 30);
  if (!l) throw new Error(`no link out of ${node} toward ${to}`);
  return l;
}

/** Position d meters before a link's stop line. */
export const before = (L, d) => L.length - L.stopBack - d;

/** A plain cross at the origin: N-S and E-W roads (30 mph by default). */
export function cross({ ns = road('secondary', { maxspeed: '30 mph' }), ew = road('secondary', { maxspeed: '30 mph' }) } = {}) {
  const { net, node } = make({
    nodes: { c: [0, 0], n: [0, 200], s: [0, -200], e: [200, 0], w: [-200, 0] },
    ways: [{ nodes: ['s', 'c', 'n'], tags: ns }, { nodes: ['w', 'c', 'e'], tags: ew }],
  });
  return { net, c: node('c') };
}

/** A T: E-W major road, minor stem to the south. */
export function tee() {
  const { net, node } = make({
    nodes: { c: [0, 0], s: [0, -200], e: [200, 0], w: [-200, 0] },
    ways: [
      { nodes: ['w', 'c', 'e'], tags: road('secondary', { maxspeed: '30 mph' }) },
      { nodes: ['s', 'c'], tags: road('residential', { maxspeed: '25 mph' }) },
    ],
  });
  return { net, c: node('c') };
}

/** One-way streets crossing: northbound N-S, westbound E-W. */
export function oneWayCross() {
  const { net, node } = make({
    nodes: { c: [0, 0], n: [0, 200], s: [0, -200], e: [200, 0], w: [-200, 0] },
    ways: [
      { nodes: ['s', 'c', 'n'], tags: road('secondary', { maxspeed: '30 mph', oneway: 'yes' }) },
      { nodes: ['e', 'c', 'w'], tags: road('secondary', { maxspeed: '30 mph', oneway: 'yes' }) },
    ],
  });
  return { net, c: node('c') };
}

/** A roundabout of radius 25 m drawn counter-clockwise, with four two-way arms. */
export function roundabout() {
  const R = 25;
  const nodes = {};
  for (let k = 0; k < 8; k++) {
    const a = (k * Math.PI) / 4;
    nodes[`r${k}`] = [Math.round(R * Math.cos(a) * 100) / 100, Math.round(R * Math.sin(a) * 100) / 100];
  }
  Object.assign(nodes, { e: [200, 0], n: [0, 200], w: [-200, 0], s: [0, -200] });
  const arm = road('secondary', { maxspeed: '30 mph' });
  const { net, node } = make({
    nodes,
    ways: [
      { nodes: ['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r0'], tags: road('secondary', { junction: 'roundabout', maxspeed: '20 mph' }) },
      { nodes: ['r0', 'e'], tags: arm },
      { nodes: ['r2', 'n'], tags: arm },
      { nodes: ['r4', 'w'], tags: arm },
      { nodes: ['r6', 's'], tags: arm },
    ],
  });
  return { net, entry: { E: node('r0'), N: node('r2'), W: node('r4'), S: node('r6') } };
}

/** A one-way main road (W to E) with an on-ramp joining from the south-west. */
export function merge() {
  const { net, node } = make({
    nodes: { w: [-200, 0], m: [0, 0], e: [200, 0], r0: [-220, -176], r: [-100, -80] },
    ways: [
      { nodes: ['w', 'm', 'e'], tags: road('primary', { maxspeed: '35 mph', oneway: 'yes' }) },
      { nodes: ['r0', 'r', 'm'], tags: road('primary_link', { maxspeed: '35 mph', oneway: 'yes' }) },
    ],
  });
  return { net, m: node('m') };
}

/** A straight one-way road west to east with the given lanes (360 m inside the box). */
export function straight(lanes = 2, maxspeed = '45 mph') {
  const { net } = make({
    nodes: { w: [-200, 0], e: [200, 0] },
    ways: [{ nodes: ['w', 'e'], tags: road('primary', { maxspeed, oneway: 'yes', lanes: String(lanes) }) }],
  });
  return { net, link: net.links[0] };
}

/** A one-way road west to east whose 2 lanes drop to 1 at x = 0 (a joint). */
export function laneDrop() {
  const { net, node } = make({
    nodes: { w: [-200, 0], j: [0, 0], e: [200, 0] },
    ways: [
      { nodes: ['w', 'j'], tags: road('primary', { maxspeed: '35 mph', oneway: 'yes', lanes: '2' }) },
      { nodes: ['j', 'e'], tags: road('primary', { maxspeed: '35 mph', oneway: 'yes', lanes: '1' }) },
    ],
  });
  const j = node('j');
  return { net, j, up: net.links.find((l) => l.to === j), down: net.links.find((l) => l.from === j) };
}

/** Shortest list of links (after `from`) leading onto `to`, following movements. */
export function pathTo(net, from, to) {
  const prev = new Map([[from, -1]]);
  const queue = [from];
  while (queue.length > 0) {
    const l = /** @type {number} */ (queue.shift());
    if (l === to) break;
    for (const m of net.movements) {
      if (m.from === l && !prev.has(m.to)) { prev.set(m.to, l); queue.push(m.to); }
    }
  }
  if (!prev.has(to)) throw new Error(`no path ${from} -> ${to}`);
  const path = [];
  for (let l = to; l !== from; l = prev.get(l)) path.unshift(l);
  return path;
}

/** Engine with junction event logging. */
export function engineFor(net, devices, opts = {}) {
  return new Engine({ startTime: START, seed: 1, network: net, config: cfg, rules, devices, log: true, ...opts });
}

/**
 * Run for `seconds`, checking every step that no vehicles overlap, no two
 * conflicting claims are held, and no vehicle is past a stop line without a
 * claim there (no creeping, spec 6.12).
 */
export function run(e, seconds, onStep) {
  const steps = Math.round(seconds / e.timestep);
  const links = e.net.links;
  for (let i = 0; i < steps; i++) {
    e.step();
    const ov = e.overlaps();
    if (ov.length > 0) throw new Error(`overlap at t=${e.simTime.toFixed(1)}: ${JSON.stringify(ov)}`);
    const cc = e.claimConflicts();
    if (cc.length > 0) throw new Error(`conflicting claims at t=${e.simTime.toFixed(1)}: ${JSON.stringify(cc)}`);
    for (const v of e.vehicles) {
      const L = links[v.link];
      if (!e.isJunction[L.to] || v.route.length === 0) continue;
      if (v.s > L.length - L.stopBack + 1e-6 && !v.boxes.some((b) => b.node === L.to)) {
        throw new Error(`vehicle ${v.id} past the stop line of link ${L.id} without a claim at t=${e.simTime.toFixed(1)}`);
      }
    }
    onStep?.(e);
  }
  return e.events;
}

/** Crossing events (front passing a stop line), optionally for one vehicle. */
export const crossings = (e, veh) => e.events.filter((x) => x.type === 'cross' && (veh === undefined || x.veh === veh));
/** Time a vehicle crossed the stop line at a node (first crossing), or Infinity. */
export const crossTime = (e, veh, node) => crossings(e, veh).find((x) => node === undefined || x.node === node)?.t ?? Infinity;

/**
 * Crossings that broke a rule: through a red light (other than a legal turn
 * on red after a full stop, or finishing a yellow), past a stop sign without
 * the minimum stop, or into a junction without a claim.
 */
export function illegalCrossings(e) {
  const minStop = cfg.stopSign.minStopSeconds;
  return crossings(e).filter((x) => {
    if (!x.claimed) return true;
    if (x.color === 'red' && !x.yellowGo && !(x.turnOnRed && x.stoppedFor >= minStop - 1e-6)) return true;
    if (x.control === 'stop' && x.stoppedFor < minStop - 1e-6) return true;
    return false;
  });
}
