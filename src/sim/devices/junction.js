// Junction geometry shared by the engine and the device editor: which
// movements cross or merge, approach legs around a junction, and turn types
// through multi-node junctions (a signal cluster on a divided road).

import { wrapDeg } from '../network/geometry.js';

/**
 * Angular offset (degrees) that separates a road's inbound and outbound
 * lanes around the junction. Right-hand traffic: looking out along a leg,
 * the inbound lane is counter-clockwise of the outbound one.
 */
const LANE_EPS = 2;

const norm = (a) => ((a % 360) + 360) % 360;

/** Angle around the junction where a link arrives. @param {{headingEnd:number}} link */
export const inAngle = (link) => norm(link.headingEnd + 180 + LANE_EPS);
/** Angle around the junction where a link leaves. @param {{headingStart:number}} link */
export const outAngle = (link) => norm(link.headingStart - LANE_EPS);

/** True if b lies strictly inside the counter-clockwise arc from a to c. */
function between(a, b, c) {
  const ab = norm(b - a);
  const ac = norm(c - a);
  return ab > 1e-9 && ab < ac - 1e-9;
}

/**
 * @typedef {object} PathEnds
 * @property {number} in     Arriving link id.
 * @property {number} out    Leaving link id.
 * @property {number} inA    inAngle of the arriving link.
 * @property {number} outA   outAngle of the leaving link.
 * @property {boolean} uturn
 */

/**
 * Do two movements through the same junction conflict? They do if they
 * leave on the same link (a merge) or if their paths cross, which happens
 * when their end points interleave around the junction. Movements from the
 * same link never conflict (they queue one behind the other). A U-turn
 * sweeps across the whole junction, so it conflicts with every other
 * approach.
 * @param {PathEnds} a @param {PathEnds} b
 */
export function pathsConflict(a, b) {
  if (a.in === b.in) return false;
  if (a.out === b.out) return true;
  if (a.uturn || b.uturn) return true;
  return between(a.inA, b.inA, a.outA) !== between(a.inA, b.outA, a.outA);
}

/**
 * Turn type from an arriving to a leaving link.
 * @param {any} inLink @param {any} outLink @param {number} throughDeg
 * @param {boolean} [multiNode] True across several nodes, where a U-turn uses another carriageway.
 */
export function turnBetween(inLink, outLink, throughDeg, multiNode = false) {
  if (inLink.edge === outLink.edge && inLink.dir !== outLink.dir) return 'uturn';
  const angle = wrapDeg(outLink.headingStart - inLink.headingEnd);
  if (multiNode && Math.abs(angle) >= 150) return 'uturn';
  if (Math.abs(angle) <= throughDeg) return 'through';
  return angle > 0 ? 'left' : 'right';
}

/**
 * Where a vehicle on `other` comes from relative to a vehicle on `link`,
 * judged by their travel directions: 'right', 'left' or 'opposite'
 * ('same' if they travel the same way).
 * @param {any} link @param {any} other
 */
export function sideOf(link, other) {
  const d = wrapDeg(other.headingEnd - link.headingEnd);
  if (Math.abs(d) >= 135) return 'opposite';
  if (d >= 45) return 'right';
  if (d <= -45) return 'left';
  return 'same';
}

/**
 * Movements (by id) at each node that conflict with each movement.
 * @param {any} net Output of buildNetwork.
 * @returns {Set<number>[]} Indexed by movement id.
 */
export function movementConflicts(net) {
  const byNode = new Map();
  for (const m of net.movements) {
    if (!byNode.has(m.node)) byNode.set(m.node, []);
    byNode.get(m.node).push(m);
  }
  const ends = (m) => ({
    in: m.from, out: m.to, inA: inAngle(net.links[m.from]), outA: outAngle(net.links[m.to]), uturn: m.turn === 'uturn',
  });
  const result = net.movements.map(() => new Set());
  for (const ms of byNode.values()) {
    const e = ms.map(ends);
    for (let i = 0; i < ms.length; i++) {
      for (let j = i + 1; j < ms.length; j++) {
        if (pathsConflict(e[i], e[j])) { result[ms[i].id].add(ms[j].id); result[ms[j].id].add(ms[i].id); }
      }
    }
  }
  return result;
}

/**
 * Exits reachable from each approach of a junction made of one or more
 * nodes, with the junction-level turn type. Paths run through internal
 * links (both ends in the junction) without visiting a node twice.
 * @param {any} net
 * @param {number[]} nodes  Junction nodes.
 * @param {number[]} approaches  Arriving link ids.
 * @param {number} throughDeg
 * @returns {Map<number, {exit:number, turn:string, path:number[]}[]>} approach -> exits
 */
export function junctionExits(net, nodes, approaches, throughDeg) {
  const set = new Set(nodes);
  const multi = nodes.length > 1;
  const next = new Map();
  for (const m of net.movements) {
    if (!set.has(m.node)) continue;
    if (!next.has(m.from)) next.set(m.from, []);
    next.get(m.from).push(m);
  }
  const out = new Map();
  for (const a of approaches) {
    const found = [];
    const seenExit = new Set();
    const walk = (link, path, visited) => {
      for (const m of next.get(link) ?? []) {
        const L = net.links[m.to];
        if (set.has(L.to) && !net.nodes[L.to].boundary) {
          if (visited.has(L.to) || path.length >= 6) continue;
          walk(m.to, [...path, m.to], new Set([...visited, L.to]));
        } else if (!seenExit.has(m.to)) {
          seenExit.add(m.to);
          const A = net.links[a];
          const turn = !multi ? m.turn : turnBetween(A, L, throughDeg, true);
          found.push({ exit: m.to, turn, path: [...path, m.to] });
        }
      }
    };
    walk(a, [], new Set([net.links[a].to]));
    out.set(a, found);
  }
  return out;
}

/** Turn types in display order. */
export const TURN_ORDER = ['left', 'through', 'right', 'uturn'];

/**
 * Do two junction-level movements conflict? Uses the arriving approach and
 * the junction exit, which is what matters for signal phasing.
 * @param {any} net
 * @param {{approach:number, exit:number, turn:string}} a
 * @param {{approach:number, exit:number, turn:string}} b
 */
export function junctionMovesConflict(net, a, b) {
  const ends = (m) => ({
    in: m.approach, out: m.exit, inA: inAngle(net.links[m.approach]), outA: outAngle(net.links[m.exit]), uturn: m.turn === 'uturn',
  });
  return pathsConflict(ends(a), ends(b));
}
