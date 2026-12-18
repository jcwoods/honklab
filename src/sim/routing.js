// Fixed-destination routing (spec 5, "Routing modes"): destinations, the
// points where a vehicle reaches them, and shortest free-flow travel-time
// paths over the link graph. Movements already respect one-way rules and
// turn restrictions, so a path that follows them is legal.

/**
 * @typedef {object} Destination
 * @property {string} id
 * @property {string} name
 * @property {'boundary'|'point'} kind
 * @property {number} [node]   Boundary node (kind 'boundary').
 * @property {number} [link]   Link clicked (kind 'point'); either direction of its road reaches it.
 * @property {number} [s]      Position along that link (m).
 * @property {number} weight   Default weight copied into generators.
 *
 * @typedef {{ link: number, s: number }} Target  Arrive when the front passes s on link.
 */

/**
 * Where a vehicle reaches a destination: the end of every link into a
 * boundary node, or the marked point in either direction of its road.
 * @param {any} net @param {Destination} d
 * @returns {Target[]}
 */
export function destTargets(net, d) {
  if (d.kind === 'boundary') {
    return net.links.filter((l) => l.to === d.node).map((l) => ({ link: l.id, s: l.length }));
  }
  const L = net.links[d.link ?? -1];
  if (!L) return [];
  const e = net.edges[L.edge];
  const out = [{ link: L.id, s: d.s ?? 0 }];
  const other = L.dir === 1 ? e.linkBackward : e.linkForward;
  if (other !== undefined && other !== null && other >= 0) out.push({ link: other, s: L.length - (d.s ?? 0) });
  return out;
}

/** Free-flow seconds to drive a link. */
const linkTime = (L) => L.length / L.speed;

/**
 * Shortest free-flow travel-time path from a point on a link to any target.
 * @param {any} net
 * @param {number} fromLink
 * @param {number} fromS
 * @param {Target[]} targets
 * @param {number[][]} [succ]  Successor links per link (from successors()), for speed.
 * @returns {{ route: number[], target: Target, time: number } | null}
 *   route: the links after fromLink, ending on the target's link.
 */
export function shortestRoute(net, fromLink, fromS, targets, succ = successors(net)) {
  const links = net.links;
  const L0 = links[fromLink];
  /** @type {Map<number, Target[]>} */
  const byLink = new Map();
  for (const t of targets) {
    if (!byLink.has(t.link)) byLink.set(t.link, []);
    byLink.get(t.link).push(t);
  }
  let best = null;
  // A target ahead on the same link.
  for (const t of byLink.get(fromLink) ?? []) {
    if (t.s >= fromS - 1e-9) {
      const time = (t.s - fromS) / L0.speed;
      if (!best || time < best.time) best = { route: [], target: t, time };
    }
  }
  // Dijkstra over links; dist = time at which the front reaches the link's start.
  const n = links.length;
  const dist = new Float64Array(n).fill(Infinity);
  const prev = new Int32Array(n).fill(-1);
  const heap = new MinHeap();
  const startEnd = Math.max(0, L0.length - fromS) / L0.speed;
  for (const k of succ[fromLink]) {
    if (startEnd < dist[k]) { dist[k] = startEnd; prev[k] = START; heap.push(startEnd, k); }
  }
  while (heap.size > 0) {
    const [d, l] = heap.pop();
    if (d > dist[l]) continue;
    if (best && d >= best.time) break;
    const L = links[l];
    for (const t of byLink.get(l) ?? []) {
      const time = d + t.s / L.speed;
      if (!best || time < best.time - 1e-9) best = { route: pathTo(prev, l), target: t, time };
    }
    const de = d + linkTime(L);
    for (const k of succ[l]) {
      if (de < dist[k] - 1e-12) { dist[k] = de; prev[k] = l; heap.push(de, k); }
    }
  }
  return best;
}

/** Successor links of every link, from the movements. @param {any} net @returns {number[][]} */
export function successors(net) {
  const s = net.links.map(() => /** @type {number[]} */ ([]));
  for (const m of net.movements) s[m.from].push(m.to);
  return s;
}

/** Marks the links entered straight from the start link. */
const START = -2;

function pathTo(prev, to) {
  const out = [];
  for (let l = to; l !== START && l >= 0 && out.length <= prev.length; l = prev[l]) out.push(l);
  return out.reverse();
}

/** Free-flow travel time of a route from fromS on fromLink to s on its last link (tests, statistics). */
export function routeTime(net, fromLink, fromS, route, s) {
  const links = net.links;
  if (route.length === 0) return (s - fromS) / links[fromLink].speed;
  let t = (links[fromLink].length - fromS) / links[fromLink].speed;
  for (let i = 0; i + 1 < route.length; i++) t += linkTime(links[route[i]]);
  return t + s / links[route[route.length - 1]].speed;
}

/**
 * Problems with a generator's destinations, as messages naming nothing (the
 * caller adds the generator): none chosen, or one it cannot reach.
 * @param {any} net @param {number} link @param {number} s
 * @param {Destination[]} dests @param {Record<string, number>} weights
 * @returns {string[]}
 */
export function destinationProblems(net, link, s, dests, weights) {
  const used = dests.filter((d) => (weights[d.id] ?? 0) > 0);
  const errs = [];
  for (const d of dests) {
    const w = weights[d.id] ?? 0;
    if (!(Number.isFinite(w) && w >= 0)) errs.push(`the weight for destination "${d.name}" must be a number ≥ 0.`);
  }
  if (used.length === 0) return [...errs, 'no destination has a weight above 0.'];
  if (!net?.links[link]) return errs;
  const succ = successors(net);
  for (const d of used) {
    const targets = destTargets(net, d);
    if (targets.length === 0 || !shortestRoute(net, link, s, targets, succ)) errs.push(`destination "${d.name}" cannot be reached from here.`);
  }
  return errs;
}

/** Binary min-heap of [key, value] pairs. */
class MinHeap {
  constructor() { /** @type {[number, number][]} */ this.a = []; }
  get size() { return this.a.length; }
  push(k, v) {
    const a = this.a;
    a.push([k, v]);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p][0] <= a[i][0]) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.a;
    const top = a[0];
    const last = /** @type {[number, number]} */ (a.pop());
    if (a.length > 0) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < a.length && a[l][0] < a[m][0]) m = l;
        if (r < a.length && a[r][0] < a[m][0]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
}
