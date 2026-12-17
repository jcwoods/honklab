// Fixed-step simulation engine. Pure JS: no DOM, no Electron, no timers.
// The host (a Web Worker in the app, or a test in Node) decides how many
// steps to run; the outcome depends only on the scenario, the seed and the
// number of steps, never on real time or the speed multiplier.
//
// Milestone 3: single-file driving with IDM along links, random-turn
// routing, generators with pre-computed seeded schedules, boundary exits.
// Intersections are guarded by a per-node "box" reservation (one vehicle
// chain at a time, plus don't-block-the-box) until milestone 4 adds the
// right-of-way rules of section 6.

import { createRng } from './rng.js';
import { idmAccel } from './vehicles/idm.js';
import { buildSchedule, subSeed } from './generators/schedule.js';
import { mphToMps } from '../shared/units.js';

/**
 * @typedef {object} GeneratorDef
 * @property {string} id
 * @property {string} name
 * @property {number} link   Directed link id the generator sits on.
 * @property {number} s      Position along the link (m from its start): where inserted fronts appear.
 * @property {boolean} enabled
 * @property {import('./generators/schedule.js').GeneratorTiming} timing  Times in seconds since start.
 *
 * @typedef {object} EngineOptions
 * @property {string} startTime  Scenario start, local "YYYY-MM-DDTHH:MM:SS".
 * @property {number} seed       Scenario random seed.
 * @property {number} [timestep] Seconds per step (default 0.1).
 * @property {any} [network]     Output of buildNetwork, or null.
 * @property {GeneratorDef[]} [generators]
 * @property {any} [config]      Contents of config/defaults.json (required with a network).
 */

/** Vehicle type order for compact render buffers. */
export const TYPE_ORDER = ['car', 'pickup', 'singleUnitTruck', 'tractorTrailer', 'bus'];
/** Floats per vehicle in renderBuffer(). */
export const RENDER_STRIDE = 8;

export class Engine {
  /** @param {EngineOptions} opts */
  constructor(opts) {
    if (!(opts.timestep === undefined || opts.timestep > 0)) {
      throw new Error('timestep must be positive');
    }
    this.options = { timestep: 0.1, network: null, generators: [], config: null, ...opts };
    if (this.options.network) this.#prepareNetwork();
    this.reset();
  }

  /** @param {any} network */
  setNetwork(network) {
    this.options.network = network;
    this.#prepareNetwork();
    this.reset();
  }

  /** @param {GeneratorDef[]} generators */
  setGenerators(generators) {
    this.options.generators = generators;
    this.reset();
  }

  /** @param {number} seed */
  setSeed(seed) {
    this.options.seed = seed;
    this.reset();
  }

  get timestep() { return this.options.timestep; }
  /** Seconds since the scenario start. */
  get simTime() { return this.stepCount * this.options.timestep; }

  // ---------------------------------------------------------------------------
  // Setup

  #prepareNetwork() {
    const net = this.options.network;
    const cfg = this.options.config;
    if (!cfg) throw new Error('A config is required with a network.');
    this.net = net;
    this.cfg = cfg;
    const lw = cfg.laneWidthMeters;
    this.isBox = net.nodes.map((n) => n.kind === 'intersection');
    this.isBoundary = net.nodes.map((n) => n.kind === 'boundary');
    /** Outgoing movements per link: [{ to, turn }] */
    this.movesFrom = net.links.map(() => /** @type {{to:number, turn:string}[]} */ ([]));
    /** Links with a movement into each link. */
    this.feeders = net.links.map(() => /** @type {number[]} */ ([]));
    for (const m of net.movements) {
      this.movesFrom[m.from].push({ to: m.to, turn: m.turn });
      this.feeders[m.to].push(m.from);
    }
    // Geometry for drawing: travel-order points, cumulative distances, and
    // the lateral offset to the right-most lane center.
    this.geom = net.links.map((l) => {
      const e = net.edges[l.edge];
      const pts = l.dir === 1 ? e.points : [...e.points].reverse();
      const cum = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
      const total = (e.lanesForward + e.lanesBackward) * lw;
      return { pts, cum, offset: total / 2 - lw / 2 };
    });
    // Links from which a boundary exit can still be reached (reverse search
    // from links that end at the boundary). Random-turn drivers avoid the rest.
    this.canExit = new Uint8Array(net.links.length);
    const queue = [];
    for (const l of net.links) if (this.isBoundary[l.to]) { this.canExit[l.id] = 1; queue.push(l.id); }
    while (queue.length > 0) {
      const l = /** @type {number} */ (queue.pop());
      for (const f of this.feeders[l]) if (!this.canExit[f]) { this.canExit[f] = 1; queue.push(f); }
    }
    const ts = cfg.simulation.turnSpeedMph;
    this.turnSpeed = { left: mphToMps(ts.left), right: mphToMps(ts.right), uturn: mphToMps(ts.uturn), through: Infinity };
  }

  /** Return to the scenario start with the original seed. */
  reset() {
    /** Integer step counter; time is derived from it to avoid float drift. */
    this.stepCount = 0;
    this.rng = createRng(this.options.seed);
    this.stats = { spawned: 0, completed: 0, timedOut: 0, noExit: 0, tripTimeSum: 0 };
    /** @type {any[]} active vehicles, ordered by id */
    this.vehicles = [];
    this.nextId = 1;
    /** Gridlocks resolved: { time, node, vehicle, size, x, y } */
    this.gridlocks = [];
    /** Tails hanging back onto earlier links, rebuilt each step. */
    this.hang = {};
    this.gens = [];
    if (!this.net) return;
    this.driverRng = createRng(subSeed(this.options.seed, 'drivers'));
    /** Vehicles per link, front (largest s) first. */
    this.onLink = this.net.links.map(() => /** @type {any[]} */ ([]));
    /** Vehicle id holding each node's box, 0 if free. */
    this.boxHolder = new Int32Array(this.net.nodes.length);
    this.gens = this.options.generators.filter((g) => g.enabled).map((def) => ({
      def,
      plan: buildSchedule(def.timing, subSeed(this.options.seed, `gen:${def.id}`)),
      next: 0,
      /** @type {{time:number, type:string}[]} */
      queue: [],
      inserted: 0,
      delayed: 0,
      delaySum: 0,
      /** @type {Record<string, number>} */
      byType: {},
    }));
  }

  // ---------------------------------------------------------------------------
  // Stepping

  /** Advance one fixed timestep. */
  step() {
    if (!this.net) { this.stepCount += 1; return; }
    const dt = this.options.timestep;
    const t0 = this.stepCount * dt;
    const t1 = (this.stepCount + 1) * dt;

    // 1. Plan: accelerations and box requests from the state at t0.
    this.#buildHangers();
    const requests = [];
    for (const v of this.vehicles) this.#plan(v, t0, requests);

    // 2. Grant boxes: first to ask goes first; a chain is granted whole or not at all.
    requests.sort((a, b) => a.since - b.since || a.veh.id - b.veh.id);
    for (const r of requests) {
      if (!r.pairs.every((p) => this.boxHolder[p.node] === 0 || this.boxHolder[p.node] === r.veh.id)) continue;
      for (const p of r.pairs) {
        this.boxHolder[p.node] = r.veh.id;
        r.veh.boxes.push({ node: p.node, out: p.out, passed: false, enterDist: 0 });
      }
      r.veh.waitSince = -1;
      r.veh.plan = r.veh.go;
    }

    // 3. Move.
    const touched = new Set();
    for (const v of this.vehicles) this.#move(v, dt, t1, touched);
    if (touched.size > 0) {
      this.vehicles = this.vehicles.filter((v) => !v.dead);
      for (const l of touched) this.onLink[l].forEach((v, i) => { v.idx = i; });
    }

    // 4. Remove vehicles that wandered too long (random-turn routing).
    const limit = this.cfg.simulation.randomTurnTimeoutSeconds;
    if (this.vehicles.some((v) => t1 - v.spawn > limit)) {
      for (const v of this.vehicles) {
        if (t1 - v.spawn > limit) { this.#remove(v, touched); this.stats.timedOut++; }
      }
      this.vehicles = this.vehicles.filter((v) => !v.dead);
      for (const l of touched) this.onLink[l].forEach((v, i) => { v.idx = i; });
    }

    // 5. Scheduled arrivals and insertion.
    for (const g of this.gens) {
      while (g.next < g.plan.length && g.plan[g.next].time < t1) g.queue.push(g.plan[g.next++]);
      if (g.queue.length > 0 && this.#tryInsert(g, g.queue[0].type, t1)) {
        const a = /** @type {{time:number, type:string}} */ (g.queue.shift());
        const delay = t1 - a.time;
        g.inserted++;
        g.byType[a.type] = (g.byType[a.type] ?? 0) + 1;
        g.delaySum += delay;
        if (delay > dt + 1e-9) g.delayed++;
      }
    }

    this.stepCount += 1;
  }

  /**
   * Advance n steps.
   * @param {number} n
   */
  run(n) {
    for (let i = 0; i < n; i++) this.step();
  }

  /**
   * Run until simTime >= t seconds.
   * @param {number} t
   */
  runUntil(t) {
    const target = Math.round(t / this.options.timestep);
    while (this.stepCount < target) this.step();
  }

  // ---------------------------------------------------------------------------
  // Per-vehicle logic

  /** Leader (vehicle ahead along the path) and the gap to its rear. */
  /**
   * Leader: the nearest vehicle body ahead along the path. That is either a
   * vehicle on the same link, or the tail of a vehicle that has moved on to
   * another link but still hangs back onto this one (short links).
   */
  #leader(v) {
    const links = this.net.links;
    const arr = this.onLink[v.link];
    let best = { gap: Infinity, speed: 0, veh: null };
    const consider = (gap, o) => { if (o !== v && gap < best.gap) best = { gap, speed: o.v, veh: o }; };
    if (v.idx > 0) {
      const ld = arr[v.idx - 1];
      consider(ld.s - ld.len - v.s, ld);
    }
    for (const h of this.hang[v.link] ?? []) consider(h.rear - v.s, h.veh);
    if (best.veh) return best;
    let dist = links[v.link].length - v.s;
    const look = this.cfg.simulation.routeLookaheadM;
    for (const k of v.route) {
      const a2 = this.onLink[k];
      if (a2.length > 0) {
        const ld = a2[a2.length - 1];
        consider(dist + ld.s - ld.len, ld);
      }
      for (const h of this.hang[k] ?? []) consider(dist + h.rear, h.veh);
      if (best.veh) return best;
      dist += links[k].length;
      if (dist > look) break;
    }
    return best;
  }

  /**
   * Tails hanging back: for every vehicle whose rear is behind the start of
   * its link, the earlier links its body still covers and where its rear is
   * on each (negative when it reaches further back).
   */
  #buildHangers() {
    /** @type {Record<number, {veh:any, rear:number}[]>} */
    const hang = {};
    const links = this.net.links;
    for (const v of this.vehicles) {
      let remaining = v.len - v.s;
      for (const p of v.trail) {
        if (remaining <= 0) break;
        const lp = links[p].length;
        (hang[p] ??= []).push({ veh: v, rear: lp - remaining });
        remaining -= lp;
      }
    }
    this.hang = hang;
  }

  /** Rear position of the rearmost body (vehicle or hanging tail) on a link, or null. */
  #tailOn(link) {
    const arr = this.onLink[link];
    let rear = arr.length > 0 ? arr[arr.length - 1].s - arr[arr.length - 1].len : Infinity;
    for (const h of this.hang[link] ?? []) rear = Math.min(rear, h.rear);
    return rear === Infinity ? null : rear;
  }

  #plan(v, t0, requests) {
    const L = this.net.links[v.link];
    const p = v.p;
    const lead = this.#leader(v);
    v.leader = lead.veh;
    v.blockLink = -1;
    // Desired speed, lowered so the vehicle can slow comfortably for a turn
    // or a lower limit on the next link.
    let v0 = L.speed * v.f;
    const toEnd = Math.max(0, L.length - v.s);
    if (v.route.length > 0) {
      const next = v.route[0];
      const turn = this.#turnOf(v.link, next);
      const cap = Math.min(this.turnSpeed[turn] ?? Infinity, this.net.links[next].speed * v.f);
      if (cap < v0) v0 = Math.min(v0, Math.sqrt(cap * cap + 2 * p.b * toEnd));
    }
    const aGo = idmAccel(v.v, v0, lead.gap, v.v - lead.speed, p);
    v.go = { a: aGo, adv: lead.gap - 1e-3, vcap: lead.speed };
    v.plan = v.go;

    const node = L.to;
    const needBox = this.isBox[node] && v.route.length > 0 && !v.boxes.some((b) => b.node === node);
    if (!needBox) return;
    const stopDist = L.length - L.stopBack - v.s;
    const aStop = Math.min(aGo, idmAccel(v.v, v0, Math.max(stopDist, 0), v.v, p));
    v.plan = { a: aStop, adv: Math.min(v.go.adv, Math.max(0, stopDist)), vcap: 0 };
    // Only the front vehicle of a link may ask (a vehicle behind it could
    // otherwise take the box and then wait forever behind it), and only once
    // within comfortable braking distance (plus a margin) of the stop line.
    if (v.idx === 0 && stopDist <= (v.v * v.v) / (2 * p.b) + 0.5 * v.v + 3) {
      if (v.waitSince < 0) v.waitSince = t0;
      let pairs = this.#entryPlan(v, false);
      if (!pairs && t0 - v.waitSince > this.cfg.simulation.gridlockTimeoutSeconds && this.stepCount % 10 === 0) {
        // Gridlock (spec 6): in a circular wait lasting past the timeout,
        // the vehicle that has waited longest enters anyway.
        const cycle = this.#waitCycle(v);
        if (cycle && cycle.every((o) => o === v || o.waitSince < 0 || o.waitSince > v.waitSince || (o.waitSince === v.waitSince && o.id > v.id))) {
          pairs = this.#entryPlan(v, true);
          if (pairs) {
            this.gridlocks.push({ time: t0, node, vehicle: v.id, size: cycle.length, x: this.net.nodes[node].x, y: this.net.nodes[node].y });
          }
        }
      }
      if (pairs) requests.push({ veh: v, since: v.waitSince, pairs });
    }
  }

  /**
   * Boxes a vehicle must hold to cross: the next node, plus any further
   * boxes when the link beyond is too short to hold it. Returns null if the
   * vehicle may not enter now (don't block the box).
   */
  #entryPlan(v, forced) {
    const links = this.net.links;
    const pairs = [{ node: links[v.link].to, out: v.route[0] }];
    const need = v.len + v.p.s0;
    if (!this.cfg.simulation.dontBlockTheBox) return pairs;
    // Walk the route until a link has room for the whole vehicle clear of
    // the intersection behind it, reserving every box on the way. A looping
    // route may list the same node twice; each pass gets its own entry.
    for (let i = 0; i < v.route.length; i++) {
      const ol = links[v.route[i]];
      const endLimit = this.isBoundary[ol.to] ? Infinity : this.isBox[ol.to] ? ol.length - ol.stopBack : ol.length;
      const tail = this.#tailOn(ol.id);
      const limit = tail === null ? endLimit : Math.min(tail, endLimit);
      if (limit - ol.startClear >= need) return pairs;
      if (tail !== null) {
        if (forced) return pairs;
        v.blockLink = ol.id; // queue too close to the intersection
        return null;
      }
      if (i + 1 >= v.route.length) return pairs; // route ends (no exit beyond)
      if (this.isBox[ol.to]) {
        const holder = this.boxHolder[ol.to];
        if (holder !== 0 && holder !== v.id) { v.blockLink = -1; return null; }
        pairs.push({ node: ol.to, out: v.route[i + 1] });
      }
    }
    return pairs;
  }

  /**
   * Follow who-waits-for-whom from v: a vehicle refused entry waits for the
   * front vehicle of the link that has no room; a stopped vehicle waits for
   * its leader. Returns the vehicles in the cycle if it comes back to v.
   */
  #waitCycle(v) {
    const seen = [v];
    let cur = v;
    for (let k = 0; k < 200; k++) {
      let next = null;
      if (cur.blockLink >= 0) next = this.onLink[cur.blockLink][0] ?? null;
      else if (cur.v < 0.1) next = cur.leader;
      if (!next || next.dead) return null;
      if (next === v) return seen;
      if (seen.includes(next)) return null; // a cycle that does not include v
      seen.push(next);
      cur = next;
    }
    return null;
  }

  #turnOf(from, to) {
    for (const m of this.movesFrom[from]) if (m.to === to) return m.turn;
    return 'through';
  }

  #move(v, dt, t1, touched) {
    const { a, adv, vcap } = v.plan;
    let vNew = v.v + a * dt;
    let ds;
    if (vNew < 0) {
      ds = a < 0 ? (-v.v * v.v) / (2 * a) : 0;
      vNew = 0;
    } else {
      ds = v.v * dt + 0.5 * a * dt * dt;
    }
    if (ds > adv) {
      ds = Math.max(0, adv);
      vNew = Math.min(vNew, vcap);
    }
    v.s += ds;
    v.v = vNew;
    v.a = a;
    v.dist += ds;

    const links = this.net.links;
    while (v.s >= links[v.link].length) {
      if (v.route.length === 0) {
        const exitedAtBoundary = this.isBoundary[links[v.link].to];
        this.#remove(v, touched);
        if (exitedAtBoundary) {
          this.stats.completed++;
          this.stats.tripTimeSum += t1 - v.spawn;
        } else {
          this.stats.timedOut++;
          this.stats.noExit++;
        }
        return;
      }
      const arr = this.onLink[v.link];
      arr.splice(arr.indexOf(v), 1);
      touched.add(v.link);
      v.s -= links[v.link].length;
      v.prev = v.link;
      v.trail.unshift(v.link);
      // Keep only the links the body can still cover.
      let cover = v.s;
      for (let k = 0; k < v.trail.length; k++) {
        if (cover >= v.len) { v.trail.length = k; break; }
        cover += links[v.trail[k]].length;
      }
      v.link = /** @type {number} */ (v.route.shift());
      this.#insertSorted(v);
      touched.add(v.link);
      const entered = v.boxes.find((b) => b.out === v.link && !b.passed);
      if (entered) { entered.passed = true; entered.enterDist = v.dist - v.s; }
      this.#extendRoute(v);
    }
    // Release boxes the vehicle has fully cleared.
    if (v.boxes.length > 0) {
      const before = v.boxes;
      // Released once the rear has travelled past the exit link's clearance,
      // however many links the vehicle has moved on since.
      v.boxes = before.filter((b) => !(b.passed && v.dist - b.enterDist - v.len >= links[b.out].startClear));
      // A route can pass the same node twice within one chain: free a box
      // only when no remaining entry still needs it.
      if (v.boxes.length !== before.length) {
        for (const b of before) {
          if (!v.boxes.some((r) => r.node === b.node) && this.boxHolder[b.node] === v.id) this.boxHolder[b.node] = 0;
        }
      }
    }
  }

  #remove(v, touched) {
    const arr = this.onLink[v.link];
    const i = arr.indexOf(v);
    if (i >= 0) arr.splice(i, 1);
    touched.add(v.link);
    for (const b of v.boxes) if (this.boxHolder[b.node] === v.id) this.boxHolder[b.node] = 0;
    v.boxes = [];
    v.dead = true;
  }

  #insertSorted(v) {
    const arr = this.onLink[v.link];
    let j = arr.length;
    while (j > 0 && arr[j - 1].s < v.s) j--;
    arr.splice(j, 0, v);
  }

  /** Extend the route by random turns until it covers the lookahead distance. */
  #extendRoute(v) {
    const links = this.net.links;
    let dist = links[v.link].length - v.s;
    for (const l of v.route) dist += links[l].length;
    let last = v.route.length > 0 ? v.route[v.route.length - 1] : v.link;
    const look = this.cfg.simulation.routeLookaheadM;
    while (dist < look && !this.isBoundary[links[last].to]) {
      const next = this.#chooseNext(last);
      if (next < 0) break;
      v.route.push(next);
      dist += links[next].length;
      last = next;
    }
  }

  /** Random turn by left/through/right probabilities; U-turns only if nothing else. */
  #chooseNext(link) {
    const all = this.movesFrom[link];
    if (all.length === 0) return -1;
    // Prefer movements that keep a way out of the region; then avoid U-turns.
    let cand = all.filter((m) => this.canExit[m.to]);
    if (cand.length === 0) cand = all;
    const noU = cand.filter((m) => m.turn !== 'uturn');
    if (noU.length > 0) cand = noU;
    if (cand.length === 1) return cand[0].to;
    const probs = this.cfg.routing.turnProbabilities.default;
    const per = {};
    for (const m of cand) per[m.turn] = (per[m.turn] ?? 0) + 1;
    const w = cand.map((m) => (probs[m.turn] ?? 0) / per[m.turn]);
    let total = w.reduce((s, x) => s + x, 0);
    if (total <= 0) { w.fill(1); total = w.length; }
    let r = this.driverRng.next() * total;
    for (let i = 0; i < cand.length; i++) {
      r -= w[i];
      if (r < 0) return cand[i].to;
    }
    return cand[cand.length - 1].to;
  }

  /**
   * Insert a vehicle at the generator point if the lane has room at a safe
   * gap. Returns false to keep it waiting in the generator's queue.
   */
  #tryInsert(g, type, t1) {
    const cfg = this.cfg;
    const vt = cfg.vehicleTypes[type];
    const L = this.net.links[g.def.link];
    const s = g.def.s;
    const len = vt.lengthM;
    const s0 = cfg.idm.minGapM;
    const arr = this.onLink[L.id];
    const rear = s - len;
    // Never insert into an intersection area that someone is crossing.
    if (rear < L.startClear && this.boxHolder[L.from] !== 0) return false;
    this.#buildHangers();
    let leader = null;
    let follower = null;
    for (const o of arr) {
      if (o.s - o.len < s + s0 && o.s > rear - s0) return false; // overlaps the slot
      if (o.s >= s) leader = o; // arr is front-first: the last such is closest ahead
      else if (!follower) follower = o;
    }
    for (const h of this.hang[L.id] ?? []) {
      if (h.rear < s + s0) return false; // a tail occupies the slot or is too close ahead
    }
    // A vehicle about to enter this link from upstream counts as a follower.
    let followGap = follower ? rear - follower.s : Infinity;
    let followSpeed = follower ? follower.v : 0;
    let followT = follower ? follower.p.T : 0;
    if (!follower) {
      for (const f of this.feeders[L.id]) {
        const fa = this.onLink[f];
        if (fa.length === 0) continue;
        const fv = fa[0];
        if (fv.route[0] !== L.id) continue;
        const gap = this.net.links[f].length - fv.s + rear;
        if (gap < followGap) { followGap = gap; followSpeed = fv.v; followT = fv.p.T; }
      }
    }
    if (followGap < s0 + followSpeed * followT) return false;
    // Vehicles just past the end of this link whose rear still hangs back onto it.
    for (const m of this.movesFrom[L.id]) {
      const na = this.onLink[m.to];
      if (na.length > 0) {
        const last = na[na.length - 1];
        if (L.length - s + (last.s - last.len) < s0) return false;
      }
    }
    let speed = L.speed;
    if (leader) {
      const gap = leader.s - leader.len - s;
      if (gap < s0) return false;
      speed = Math.min(speed, leader.v + Math.max(0, (gap - s0) / vt.timeHeadway));
    }
    const v = this.#makeVehicle(type, L.id, s, speed, g.def.id, t1);
    v.v = Math.min(v.v, L.speed * v.f);
    this.#insertSorted(v);
    this.onLink[L.id].forEach((x, i) => { x.idx = i; });
    this.#extendRoute(v);
    this.vehicles.push(v);
    this.stats.spawned++;
    return true;
  }

  #makeVehicle(type, link, s, speed, gen, t) {
    const cfg = this.cfg;
    const vt = cfg.vehicleTypes[type];
    const d = cfg.desiredSpeedFactor;
    const hi = vt.heavy ? Math.min(d.max, d.heavyMax) : d.max;
    const f = Math.min(hi, Math.max(d.min, this.driverRng.normal(d.mean, d.stdDev)));
    return {
      id: this.nextId++, type, len: vt.lengthM, width: vt.widthM,
      p: { a: vt.maxAccel, b: vt.comfortDecel, T: vt.timeHeadway, s0: cfg.idm.minGapM, delta: cfg.idm.accelExponent, bMax: cfg.idm.maxBrakingMps2 },
      f, link, prev: -1, trail: /** @type {number[]} */ ([]), s, v: speed, a: 0, idx: 0,
      route: /** @type {number[]} */ ([]), boxes: /** @type {any[]} */ ([]),
      spawn: t, gen, waitSince: -1, dist: 0, dead: false,
      go: null, plan: null, leader: null, blockLink: -1,
    };
  }

  // ---------------------------------------------------------------------------
  // Output

  /** Small summary for the UI clock and counters. */
  snapshot() {
    const waiting = this.gens.reduce((s, g) => s + g.queue.length, 0);
    return {
      step: this.stepCount,
      simTime: this.simTime,
      startTime: this.options.startTime,
      rngState: this.rng.getState(),
      active: this.vehicles.length,
      spawned: this.stats.spawned,
      completed: this.stats.completed,
      timedOut: this.stats.timedOut,
      waiting,
    };
  }

  /** Statistics for the right panel. */
  statistics() {
    const n = this.vehicles.length;
    return {
      ...this.snapshot(),
      noExit: this.stats.noExit,
      gridlocks: this.gridlocks.length,
      recentGridlocks: this.gridlocks.slice(-5),
      avgSpeed: n ? this.vehicles.reduce((s, v) => s + v.v, 0) / n : 0,
      avgTripTime: this.stats.completed ? this.stats.tripTimeSum / this.stats.completed : 0,
      generators: this.gens.map((g) => ({
        id: g.def.id,
        name: g.def.name,
        scheduled: g.plan.length,
        due: g.next,
        inserted: g.inserted,
        waiting: g.queue.length,
        delayed: g.delayed,
        avgDelay: g.inserted ? g.delaySum / g.inserted : 0,
        byType: { ...g.byType },
      })),
    };
  }

  /** Full vehicle state, for determinism tests. */
  vehicleState() {
    return this.vehicles.map((v) => ({ id: v.id, type: v.type, link: v.link, s: v.s, v: v.v, route: [...v.route] }));
  }

  /**
   * Pairs of vehicles that overlap along a lane, including a vehicle whose
   * rear still hangs back onto the previous link. Empty when all is well.
   */
  overlaps() {
    if (!this.net) return [];
    this.#buildHangers();
    const found = [];
    this.onLink.forEach((arr, link) => {
      const L = this.net.links[link];
      /** @type {[number, number, number][]} [start, end, vehicle id] */
      const iv = arr.map((v) => [Math.max(0, v.s - v.len), v.s, v.id]);
      for (const h of this.hang[link] ?? []) iv.push([Math.max(0, h.rear), L.length, h.veh.id]);
      if (iv.length < 2) return;
      iv.sort((a, b) => a[0] - b[0]);
      for (let i = 1; i < iv.length; i++) {
        for (let j = i - 1; j >= 0; j--) {
          if (iv[j][1] > iv[i][0] + 1e-6 && iv[j][2] !== iv[i][2]) found.push([iv[j][2], iv[i][2], link]);
        }
      }
    });
    return found;
  }

  /**
   * Vehicle positions for drawing: per vehicle
   * [x, y, heading (rad), length, width, type index, speed, id].
   */
  renderBuffer() {
    const out = new Float32Array(this.vehicles.length * RENDER_STRIDE);
    let k = 0;
    for (const v of this.vehicles) {
      let link = v.link;
      let s = v.s - v.len / 2;
      if (s < 0 && v.prev >= 0) { link = v.prev; s += this.net.links[link].length; }
      const [x, y, h] = this.#pointAt(link, s);
      out[k++] = x; out[k++] = y; out[k++] = h;
      out[k++] = v.len; out[k++] = v.width;
      out[k++] = TYPE_ORDER.indexOf(v.type);
      out[k++] = v.v;
      out[k++] = v.id;
    }
    return out;
  }

  /** World position and heading at distance s along a link's right lane. */
  #pointAt(link, s) {
    const { pts, cum, offset } = this.geom[link];
    const n = pts.length;
    s = Math.max(0, Math.min(s, cum[n - 1]));
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= s) lo = mid; else hi = mid;
    }
    const segLen = cum[hi] - cum[lo] || 1;
    const t = (s - cum[lo]) / segLen;
    const [ax, ay] = pts[lo];
    const [bx, by] = pts[hi];
    const h = Math.atan2(by - ay, bx - ax);
    const x = ax + (bx - ax) * t + Math.sin(h) * offset;
    const y = ay + (by - ay) * t - Math.cos(h) * offset;
    return [x, y, h];
  }
}
