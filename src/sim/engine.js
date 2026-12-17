// Fixed-step simulation engine. Pure JS: no DOM, no Electron, no timers.
// The host (a Web Worker in the app, or a test in Node) decides how many
// steps to run; the outcome depends only on the scenario, the seed and the
// number of steps, never on real time or the speed multiplier.
//
// Vehicles follow each other with IDM along links (single file until
// milestone 5 adds lanes). At junctions two layers keep traffic legal and
// collision-free:
//
//   1. Right of way (spec 6) decides when a vehicle may ask to enter: signal
//      colors, turn on red, stop and yield signs, all-way stop order,
//      uncontrolled rules, roundabouts, merges, with gap acceptance against
//      approaching vehicles that have priority.
//   2. Claims make it safe: a vehicle enters only when no other vehicle holds
//      a claim on a crossing or merging movement at that node. Claims are
//      tentative until the front passes the stop line (a vehicle that can
//      still stop for a yellow gives its claim back) and are released once
//      the rear has cleared the junction. A vehicle also claims the next
//      junctions when the link between is too short to hold it, and never
//      enters without room beyond (don't block the box).

import { createRng } from './rng.js';
import { idmAccel } from './vehicles/idm.js';
import { buildSchedule, subSeed } from './generators/schedule.js';
import { mphToMps } from '../shared/units.js';
import { movementConflicts, sideOf } from './devices/junction.js';
import { movementColor, moveKey, signalState } from './devices/signal.js';
import { deviceExits, initDevices } from './devices/devices.js';
import { classRank } from './network/osm-tags.js';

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
 * @property {any[]} [devices]   Editable devices (src/sim/devices/devices.js); default: the imported ones.
 * @property {any} [config]      Contents of config/defaults.json (required with a network).
 * @property {any} [rules]       Contents of config/rules-ga.json (default: Georgia).
 * @property {boolean} [log]     Record junction events in `events` (tests).
 */

/** Vehicle type order for compact render buffers. */
export const TYPE_ORDER = ['car', 'pickup', 'singleUnitTruck', 'tractorTrailer', 'bus'];
/** Floats per vehicle in renderBuffer(). */
export const RENDER_STRIDE = 8;

const GA_RULES = {
  rightTurnOnRed: { allowed: true, requiresFullStop: true },
  leftTurnOnRed: { allowed: true, onlyOneWayToOneWay: true, requiresFullStop: true },
};

const isLeft = (turn) => turn === 'left' || turn === 'uturn';
/** Controls under which a vehicle must decide at the stop line (no claim chained through). */
const DECIDE_AT_LINE = new Set(['signal', 'stop', 'yield', 'enter', 'mini', 'mergeMinor']);
/** For a route step that is not a known movement. */
const NO_CONFLICTS = new Set();

export class Engine {
  /** @param {EngineOptions} opts */
  constructor(opts) {
    if (!(opts.timestep === undefined || opts.timestep > 0)) {
      throw new Error('timestep must be positive');
    }
    this.options = { timestep: 0.1, network: null, generators: [], devices: null, config: null, rules: GA_RULES, log: false, ...opts };
    if (this.options.network) this.#prepareNetwork();
    this.reset();
  }

  /** @param {any} network @param {any[]} [devices] */
  setNetwork(network, devices) {
    this.options.network = network;
    this.options.devices = devices ?? null;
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

  /**
   * Replace the devices (a type or phase-structure change, spec 4). Takes
   * effect now and keeps vehicles in place: vehicles already past a stop
   * line keep their claims, the rest decide again under the new control.
   * @param {any[]} devices
   */
  setDevices(devices) {
    this.options.devices = devices;
    if (!this.net) return;
    this.#prepareDevices(devices);
    for (const v of this.vehicles) {
      for (const b of v.boxes.filter((x) => x.tent)) this.#unclaim(b);
      v.boxes = v.boxes.filter((x) => !x.tent);
      v.ydec = null;
      v.greenWait = null;
    }
  }

  /**
   * Timing edits (spec 4): a signal's new timing starts with its next cycle;
   * stop and yield settings apply from the next vehicle arrival.
   * @param {any[]} devices  The full device list with the edits.
   */
  updateDeviceTiming(devices) {
    this.options.devices = devices;
    if (!this.net) return;
    if (this.stepCount === 0) {
      // Not started yet: nothing is running, so the new timing applies at once.
      this.#prepareDevices(devices);
      this.#updateSignals(0);
      return;
    }
    const byId = new Map(devices.map((d) => [d.id, d]));
    for (const s of this.sigs) {
      const d = byId.get(s.dev.id);
      if (d && d.type === 'signal') s.pending = structuredClone(d.plan);
    }
    for (const c of this.ctl) {
      if (!c || !c.p) continue;
      const d = byId.get(c.dev);
      const a = d?.approaches.find((x) => x.link === c.p.link);
      if (a) c.p = { ...a };
    }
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
    this.isBoundary = net.nodes.map((n) => n.kind === 'boundary');
    /** Outgoing movements per link: [{ to, turn, id }] */
    this.movesFrom = net.links.map(() => /** @type {{to:number, turn:string, id:number}[]} */ ([]));
    /** Links with a movement into each link. */
    this.feeders = net.links.map(() => /** @type {number[]} */ ([]));
    for (const m of net.movements) {
      this.movesFrom[m.from].push({ to: m.to, turn: m.turn, id: m.id });
      this.feeders[m.to].push(m.from);
    }
    this.inLinks = net.nodes.map(() => /** @type {number[]} */ ([]));
    for (const l of net.links) this.inLinks[l.to].push(l.id);
    this.mvConflicts = movementConflicts(net);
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
    const gaps = cfg.gapAcceptance.criticalGapSeconds;
    this.minorGap = { right: gaps.rightFromMinor, through: gaps.throughFromMinor, left: gaps.leftFromMinor, uturn: gaps.leftFromMinor };
    this.#prepareDevices(this.options.devices ?? initDevices(net, cfg));
  }

  /**
   * Control for every link that ends at a junction: what governs a vehicle
   * arriving on it. Junctions are intersection nodes and device nodes.
   * @param {any[]} devices
   */
  #prepareDevices(devices) {
    const net = this.net;
    const cfg = this.cfg;
    const links = net.links;
    this.devices = devices;
    /** @type {any[]} per link: { kind, ... } or null */
    this.ctl = links.map(() => null);
    this.isJunction = new Uint8Array(net.nodes.length);
    for (const n of net.nodes) if (n.kind === 'intersection') this.isJunction[n.id] = 1;
    /** Signal controllers: { dev, plan, pending, state, lastCycle, exits, internal } */
    this.sigs = [];
    const devNode = new Set();
    const rank = (l) => classRank(net.edges[links[l].edge].highway);
    for (const d of devices) {
      for (const n of d.nodes) devNode.add(n);
      if (d.type === 'signal') {
        for (const n of d.nodes) this.isJunction[n] = 1;
        const set = new Set(d.nodes);
        const exits = deviceExits(net, cfg, d);
        /** approach -> exit link -> junction turn */
        const turnMap = new Map();
        for (const [a, list] of exits) turnMap.set(a, new Map(list.map((x) => [x.exit, x.turn])));
        const sig = {
          dev: d, plan: structuredClone(d.plan), base: d.plan.offset, pending: null, state: null, lastCycle: null, exits, turnMap,
          internal: new Set(links.filter((l) => set.has(l.from) && set.has(l.to)).map((l) => l.id)),
        };
        this.sigs.push(sig);
        for (const a of d.approaches) this.ctl[a] = { kind: 'signal', sig };
        for (const l of sig.internal) this.ctl[l] = { kind: 'internal' };
      } else if (d.type === 'flashing' || d.type === 'stop' || d.type === 'yield') {
        const n = d.nodes[0];
        this.isJunction[n] = 1;
        const stops = (a) => (d.type === 'flashing' ? a.color === 'red' : a.control === 'stop');
        const allWay = this.inLinks[n].every((l) => {
          const a = d.approaches.find((x) => x.link === l);
          return a ? stops(a) : this.movesFrom[l].length === 0;
        });
        const allNone = d.type !== 'flashing' && d.approaches.every((a) => a.control === 'none');
        for (const a of d.approaches) {
          let kind;
          if (allNone) kind = 'uncontrolled';
          else if (stops(a)) kind = 'stop';
          else if (d.type !== 'flashing' && a.control === 'yield') kind = 'yield';
          else kind = 'free';
          this.ctl[a.link] = { kind, p: { ...a }, dev: d.id, allWay };
        }
      } else if (d.type === 'roundabout') {
        const set = new Set(d.nodes);
        for (const n of d.nodes) {
          if (net.nodes[n].kind !== 'intersection' && !d.mini) continue;
          this.isJunction[n] = 1;
          for (const l of this.inLinks[n]) {
            const ring = net.edges[links[l].edge].roundabout && set.has(links[l].from);
            this.ctl[l] = { kind: d.mini ? 'mini' : ring ? 'ring' : 'enter' };
          }
        }
      }
    }
    // Junctions without a device: merges (one way out) give way to the
    // through road; everything else follows the uncontrolled rules.
    for (const n of net.nodes) {
      if (!this.isJunction[n.id] || devNode.has(n.id)) continue;
      const ins = this.inLinks[n.id].filter((l) => this.movesFrom[l].length > 0);
      const outs = new Set(ins.flatMap((l) => this.movesFrom[l].map((m) => m.to)));
      let major = -1;
      if (outs.size === 1 && ins.length >= 2) {
        const out = [...outs][0];
        const cand = ins.map((l) => {
          const m = net.movements[this.movesFrom[l].find((x) => x.to === out)?.id ?? -1];
          return { l, through: m?.turn === 'through', angle: Math.abs(m?.angle ?? 180), rank: rank(l) };
        }).sort((a, b) => Number(b.through) - Number(a.through) || b.rank - a.rank || a.angle - b.angle);
        const [a, b] = cand;
        if (a.through !== b.through || a.rank !== b.rank || a.angle + 10 < b.angle) major = a.l;
      }
      for (const l of ins) {
        this.ctl[l] = major < 0 ? { kind: 'uncontrolled' } : { kind: l === major ? 'mergeMajor' : 'mergeMinor' };
      }
    }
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
    /** Junction events (when options.log): crossings and full stops. */
    this.events = this.options.log ? [] : null;
    /** Tails hanging back onto earlier links, rebuilt each step. */
    this.hang = {};
    this.gens = [];
    if (!this.net) return;
    if (this.options.devices && this.devices !== this.options.devices) this.#prepareDevices(this.options.devices);
    for (const s of this.sigs) {
      // Pending timing starts now: a reset begins a fresh run.
      if (s.pending) { s.plan = s.pending; s.pending = null; }
      s.base = s.plan.offset;
      s.state = null;
      s.lastCycle = null;
    }
    this.driverRng = createRng(subSeed(this.options.seed, 'drivers'));
    /** Vehicles per link, front (largest s) first. */
    this.onLink = this.net.links.map(() => /** @type {any[]} */ ([]));
    /** Claims (box records) held at each node. */
    this.claims = this.net.nodes.map(() => /** @type {any[]} */ ([]));
    /** Time the last vehicle on each link crossed its stop line. */
    this.lastDepart = new Float64Array(this.net.links.length).fill(-Infinity);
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
    this.#updateSignals(0);
  }

  // ---------------------------------------------------------------------------
  // Stepping

  /** Advance one fixed timestep. */
  step() {
    if (!this.net) { this.stepCount += 1; return; }
    const dt = this.options.timestep;
    const t0 = this.stepCount * dt;
    const t1 = (this.stepCount + 1) * dt;

    // 1. Signal states and plans: decisions from the state at t0.
    this.#updateSignals(t0);
    this.#buildHangers();
    this.apprCache = new Map();
    const requests = [];
    for (const v of this.vehicles) this.#plan(v, t0, requests);

    // 2. Grant claims: higher priority first, then the longest waiting. A
    //    chain of claims is granted whole or not at all.
    requests.sort((a, b) => b.cls - a.cls || a.since - b.since || a.veh.id - b.veh.id);
    for (const r of requests) {
      const v = r.veh;
      let blocker = null;
      for (const p of r.pairs) { blocker = this.#claimBlocker(p.node, p.mid, v); if (blocker) break; }
      if (blocker) {
        v.waitFor = blocker;
        if (v.blockedSince < 0) v.blockedSince = t0;
        continue;
      }
      for (const p of r.pairs) {
        const box = { veh: v, node: p.node, mid: p.mid, out: p.out, passed: false, enterDist: 0, tent: true, at: r.node };
        this.claims[p.node].push(box);
        v.boxes.push(box);
      }
      v.waitSince = -1;
      v.blockedSince = -1;
      v.waitFor = null;
      v.plan = r.goPlan;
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

  /**
   * Signal states at time t. Pending timing starts when the running cycle
   * ends: the new cycle begins then (shifted by any change of offset), so
   * coordination offsets line up again from the next Reset.
   */
  #updateSignals(t) {
    for (const s of this.sigs) {
      let st = signalState(s.plan, t, s.base);
      if (s.pending && (!st || s.lastCycle === null || st.cycle !== s.lastCycle)) {
        const boundary = st ? s.base + st.cycle * st.length : t;
        s.base = boundary + (s.pending.offset - s.plan.offset);
        s.plan = s.pending;
        s.pending = null;
        st = signalState(s.plan, t, s.base);
      }
      s.state = st;
      s.lastCycle = st ? st.cycle : null;
    }
  }

  // ---------------------------------------------------------------------------
  // Car following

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

  // ---------------------------------------------------------------------------
  // Planning and right of way

  #plan(v, t0, requests) {
    const links = this.net.links;
    const L = links[v.link];
    const p = v.p;
    const ic = this.cfg.intersection;
    const lead = this.#leader(v);
    v.leader = lead.veh;
    v.blockLink = -1;
    v.waitFor = null;
    // Desired speed, lowered so the vehicle can slow comfortably for a turn
    // or a lower limit on the next link.
    let v0 = L.speed * v.f;
    const toEnd = Math.max(0, L.length - v.s);
    if (v.route.length > 0) {
      const next = v.route[0];
      const turn = this.#turnOf(v.link, next);
      const cap = Math.min(this.turnSpeed[turn] ?? Infinity, links[next].speed * v.f);
      if (cap < v0) v0 = Math.min(v0, Math.sqrt(cap * cap + 2 * p.b * toEnd));
    }
    const aGo = idmAccel(v.v, v0, lead.gap, v.v - lead.speed, p);
    v.go = { a: aGo, adv: lead.gap - 1e-3, vcap: lead.speed };
    v.v0 = v0;

    const node = L.to;
    const pending = this.isJunction[node] && v.route.length > 0;
    const stopDist = L.length - L.stopBack - v.s;
    const committed = pending && v.boxes.some((b) => b.node === node && b.out === v.route[0] && !b.passed && !b.tent);
    if (!pending || committed) {
      v.plan = this.#brakeAhead(v, v.go, null);
      return;
    }

    // Full stop at the line (stop signs, turn on red).
    if (v.idx === 0 && stopDist <= ic.atStopLineM && v.v < 0.05 && v.stopNode !== node) {
      v.stopNode = node;
      v.stopAt = t0;
      v.stopMin = this.#minStopFor(v.link);
      if (this.events) this.events.push({ t: t0, type: 'stop', veh: v.id, node, link: v.link });
    }
    const S = this.#status(v, v.link, v.route, 0, stopDist, true, t0);
    v.lastStatus = S;

    // Holding a tentative claim: keep going unless the control now says stop
    // (a yellow it can still stop for).
    if (v.boxes.some((b) => b.tent && b.at === node)) {
      if (!S.hold) {
        v.plan = this.#brakeAhead(v, v.go, null);
        return;
      }
      this.#releaseTentative(v, node);
    }

    const inZone = this.#inZone(v, node, stopDist);
    v.plan = inZone ? this.#stopPlan(v, v.go, stopDist) : v.go;
    if (S.hold) {
      v.waitSince = -1;
      v.blockedSince = -1;
      return;
    }
    // Only the front vehicle of a link may ask, once within comfortable
    // braking distance (plus a margin) of the stop line.
    if (v.idx !== 0 || !inZone) return;
    if (v.waitSince < 0) v.waitSince = t0;
    if (S.color === 'green' && stopDist <= ic.atStopLineM) {
      const st = S.sig.state;
      v.greenWait = { node, cycle: st.cycle, phase: st.phase };
    }
    const mid = this.#mvId(v.link, v.route[0]);
    let pairs = null;
    const w = this.#yieldTo(v, S, node, mid, stopDist, t0);
    if (w) v.waitFor = w;
    else pairs = this.#claimable(v, this.#entryPlan(v, false));
    if (!pairs) {
      if (v.blockedSince < 0) v.blockedSince = t0;
      if (t0 - v.waitSince > this.cfg.simulation.gridlockTimeoutSeconds && this.stepCount % 10 === 0) {
        // Gridlock (spec 6): in a circular wait lasting past the timeout,
        // the vehicle that has waited longest enters anyway. If a claim
        // inside the junction stops it, the next longest waiter tries.
        const cycle = this.#waitCycle(v);
        const before = (o) => o.waitSince >= 0 && (o.waitSince < v.waitSince || (o.waitSince === v.waitSince && o.id < v.id));
        if (cycle && cycle.every((o) => o === v || !before(o) || o.forceFail >= t0 - 1)) {
          pairs = this.#claimable(v, this.#entryPlan(v, true));
          if (pairs) {
            this.gridlocks.push({ time: t0, node, vehicle: v.id, size: cycle.length, x: this.net.nodes[node].x, y: this.net.nodes[node].y });
          } else {
            v.forceFail = t0;
          }
        }
      }
    }
    if (pairs) {
      const covered = new Set(pairs.map((q) => q.node));
      requests.push({ veh: v, cls: S.cls, since: v.waitSince, pairs, node, goPlan: this.#brakeAhead(v, v.go, covered) });
    }
  }

  /** Plan that stops the front at distance d (the stop line), no creeping past it. */
  #stopPlan(v, plan, d) {
    const p = v.p;
    const gap = Math.max(d, 0) + p.s0 - this.cfg.intersection.stopRestM;
    const a = Math.min(plan.a, idmAccel(v.v, v.v0, Math.max(gap, 0.05), v.v, p));
    return { a, adv: Math.min(plan.adv, Math.max(0, d)), vcap: 0 };
  }

  /**
   * Brake for the stop line of the first junction ahead that the vehicle
   * holds no claim for yet (it will ask when it gets there).
   * @param {any} v @param {{a:number, adv:number, vcap:number}} plan @param {Set<number>|null} covered
   */
  #brakeAhead(v, plan, covered) {
    const links = this.net.links;
    let dist = links[v.link].length - v.s;
    const horizon = this.#zone(v);
    for (let i = 0; i + 1 < v.route.length && dist < horizon; i++) {
      const l = links[v.route[i]];
      const n = l.to;
      if (this.isJunction[n] && !(covered && covered.has(n))) {
        const out = v.route[i + 1];
        if (!v.boxes.some((b) => b.node === n && b.out === out && !b.passed)) {
          const d = dist + l.length - l.stopBack;
          return this.#inZone(v, n, d) ? this.#stopPlan(v, plan, d) : plan;
        }
      }
      dist += l.length;
    }
    return plan;
  }

  /**
   * Distance before a stop line within which a vehicle asks to enter, and
   * without permission treats the line as a stopped leader: where it would
   * start to brake comfortably, or where IDM starts to feel a stopped
   * vehicle, whichever is further.
   */
  #zone(v) {
    const p = v.p;
    const u = v.v;
    return Math.max((u * u) / (2 * p.b) + 0.5 * u + 3, p.s0 + u * p.T + (u * u) / (2 * Math.sqrt(p.a * p.b))) + 5;
  }

  /** In the zone for node n's stop line d meters ahead (sticky until it passes n, so slowing down keeps it in). */
  #inZone(v, n, d) {
    if (v.zoneNode === n) return true;
    if (d > this.#zone(v)) return false;
    v.zoneNode = n;
    return true;
  }

  #minStopFor(link) {
    const c = this.ctl[link];
    return c && c.p && Number.isFinite(c.p.minStop) ? c.p.minStop : this.cfg.stopSign.minStopSeconds;
  }

  /**
   * Right-of-way status of vehicle o arriving on link inL, continuing on
   * route[ri], d meters before its stop line:
   *   cls   priority class: 4 clearing a signal, 3 has right of way,
   *         2 uncontrolled (equal), 1 must give way (sign, turn on red,
   *         roundabout entry, merge)
   *   hold  must wait at the line now (red, yellow it can stop for, stop
   *         sign not yet satisfied)
   *   tc    critical gap (s) when giving way
   *   prot  protected: a left that need not yield to oncoming traffic
   * @param {boolean} decide  Record the yellow decision on o (its own planning only).
   */
  #status(o, inL, route, ri, d, decide, t) {
    const links = this.net.links;
    const L = links[inL];
    const node = L.to;
    const c = this.ctl[inL];
    const turn = this.#turnOf(inL, route[ri]);
    const S = {
      kind: c ? c.kind : 'none', cls: 3, hold: false, tc: this.cfg.gapAcceptance.criticalGapSeconds.leftFromMajor,
      prot: false, turn, stopOrder: false, leftPriority: false, color: /** @type {string|null} */ (null),
      turnOnRed: false, yellowGo: false, sig: /** @type {any} */ (null),
    };
    const ic = this.cfg.intersection;
    const stopped = (minStop) => o.stopNode === node && t - o.stopAt >= minStop - 1e-9;
    const asStop = (minStop, startupGap) => {
      S.cls = 1;
      S.tc = this.minorGap[S.turn] ?? this.minorGap.through;
      S.stopOrder = true;
      S.hold = !(stopped(o.stopNode === node ? o.stopMin : minStop) && t - this.lastDepart[inL] >= startupGap - 1e-9);
      return S;
    };
    if (!c) { S.prot = true; return S; }
    switch (c.kind) {
      case 'internal': S.cls = 4; S.prot = true; return S;
      case 'ring': S.cls = 3; S.prot = true; return S;
      case 'enter': S.cls = 1; S.tc = ic.roundaboutEntryCriticalGapSeconds; S.prot = true; return S;
      case 'mini': S.cls = 1; S.tc = ic.roundaboutEntryCriticalGapSeconds; S.prot = true; S.leftPriority = true; return S;
      case 'free': S.cls = 3; return S;
      case 'uncontrolled': S.cls = 2; return S;
      case 'mergeMajor': S.cls = 3; S.prot = true; return S;
      case 'mergeMinor': S.cls = 1; S.tc = ic.mergeCriticalGapSeconds; S.prot = true; return S;
      case 'yield':
        S.cls = 1;
        S.tc = c.p.criticalGap ?? this.minorGap[turn] ?? this.minorGap.through;
        return S;
      case 'stop': return asStop(c.p.minStop ?? this.cfg.stopSign.minStopSeconds, c.p.startupGap ?? this.cfg.stopSign.startupGapSeconds);
      case 'signal': {
        const sig = c.sig;
        S.sig = sig;
        S.turn = this.#signalTurn(sig, inL, route, ri);
        if (!sig.state) {
          // No usable timing: dark signal, treated as an all-way stop.
          return asStop(this.cfg.stopSign.minStopSeconds, this.cfg.stopSign.startupGapSeconds);
        }
        const st = sig.state;
        const ap = sig.plan.approaches[inL] ?? { turnOnRed: true, leftMode: 'permissive' };
        S.prot = !isLeft(S.turn) || ap.leftMode === 'protected';
        const color = movementColor(sig.plan, st, moveKey(inL, S.turn));
        S.color = color;
        if (color === 'green') return S;
        if (color === 'yellow') {
          // Stop if it can be done at no more than the comfortable
          // deceleration; otherwise proceed (decided once per yellow). A
          // vehicle that was waiting at the line on green (a left turner
          // waiting for a gap) has entered and clears.
          let go;
          const yd = o.ydec;
          if (yd && yd.node === node && yd.cycle === st.cycle && yd.phase === st.phase) go = yd.go;
          else {
            const gw = o.greenWait;
            const waited = gw && gw.node === node && gw.cycle === st.cycle && gw.phase === st.phase && d <= ic.atStopLineM;
            go = d < 0 || waited || d < (o.v * o.v) / (2 * o.p.b) - 1e-6;
            if (decide) o.ydec = { node, cycle: st.cycle, phase: st.phase, go };
          }
          S.yellowGo = go;
          S.hold = !go;
          return S;
        }
        // Red. A vehicle that decided to go on this yellow continues.
        const yd = o.ydec;
        if (yd && yd.go && yd.node === node && yd.cycle === st.cycle && (yd.phase === st.phase && st.interval === 'allRed')) {
          S.yellowGo = true;
          return S;
        }
        const rules = this.options.rules;
        const exit = this.#signalExit(sig, inL, route, ri);
        const oneway = (l) => l >= 0 && this.net.edges[links[l].edge].oneway !== 0;
        const rtor = S.turn === 'right' && ap.turnOnRed && rules.rightTurnOnRed.allowed;
        const ltor = S.turn === 'left' && ap.turnOnRed && sig.plan.leftOnRed && rules.leftTurnOnRed.allowed
          && oneway(inL) && oneway(exit);
        if (!rtor && !ltor) { S.hold = true; return S; }
        S.turnOnRed = true;
        S.cls = 1;
        S.prot = true;
        S.tc = this.minorGap[S.turn];
        S.hold = !stopped(this.cfg.stopSign.minStopSeconds);
        return S;
      }
      default: return S;
    }
  }

  /** Junction exit a route takes through a signal's internal links (-1 if not known yet). */
  #signalExit(sig, inL, route, ri) {
    for (let k = ri; k < route.length; k++) if (!sig.internal.has(route[k])) return route[k];
    return -1;
  }

  /** Junction-level turn a route makes through a signal. */
  #signalTurn(sig, inL, route, ri) {
    const exit = this.#signalExit(sig, inL, route, ri);
    return sig.turnMap.get(inL)?.get(exit) ?? this.#turnOf(inL, route[ri]);
  }

  /**
   * The vehicle that v must give way to before entering on movement mid at
   * node, or null if it may go. Considers vehicles approaching on
   * conflicting movements.
   */
  #yieldTo(v, S, node, mid, dv, t) {
    for (const m2 of this.mvConflicts[mid] ?? NO_CONFLICTS) {
      const M2 = this.net.movements[m2];
      for (const a of this.#approaching(M2.from)) {
        const w = a.o;
        if (w === v || w.route[a.ri] !== M2.to) continue;
        if (this.#mustYield(v, S, dv, w, M2.from, a, node, t)) return w;
      }
    }
    return null;
  }

  /** Does v (status S, dv before its line) give way to w (on inW, a.d before its line)? */
  #mustYield(v, S, dv, w, inW, a, node, t) {
    const ic = this.cfg.intersection;
    if (w.boxes.some((b) => b.tent && b.at === node)) return true; // already granted
    // A vehicle stuck waiting (for room, or for someone else) does not
    // hold up the others for ever.
    if (w.v < 0.1 && w.blockedSince >= 0 && t - w.blockedSince > ic.standoffSeconds) return false;
    const SW = this.#status(w, inW, w.route, a.ri, a.d, false, t);
    const links = this.net.links;
    if (S.stopOrder && SW.stopOrder) {
      // All-way stop order (spec 6.7): first to stop goes first; together,
      // the vehicle on the right; straight before an opposing left.
      if (w.stopNode !== node) return false;
      const dt = w.stopAt - v.stopAt;
      if (dt < -ic.stopTieSeconds) return true;
      if (dt > ic.stopTieSeconds) return false;
      return this.#tieYield(links[v.link], S, links[inW], SW);
    }
    if (SW.hold) return false;
    const tw = this.#tta(w, a.d);
    // Never cut in front of a vehicle with equal or higher priority that
    // could no longer stop comfortably.
    if (SW.cls >= S.cls && a.d < (w.v * w.v) / (2 * w.p.b)) return true;
    if (S.cls < SW.cls) return tw < S.tc;
    if (S.cls > SW.cls) return false;
    const side = sideOf(links[v.link], links[inW]);
    // A left turn yields to oncoming traffic (spec 6.5, 6.9).
    if (!S.prot && isLeft(S.turn) && side === 'opposite' && !isLeft(SW.turn)) return tw < S.tc;
    if (!SW.prot && isLeft(SW.turn) && side === 'opposite' && !isLeft(S.turn)) return false;
    // Otherwise the first to arrive goes first; arriving together, yield to
    // the right (to the left in a mini roundabout).
    const tv = this.#tta(v, dv);
    if (tw < tv - ic.arrivalTieSeconds) return true;
    if (tw > tv + ic.arrivalTieSeconds) return false;
    return this.#tieYield(links[v.link], S, links[inW], SW);
  }

  /** Tie break between two vehicles arriving or stopping together. */
  #tieYield(Lv, S, Lw, SW) {
    const side = sideOf(Lv, Lw);
    if (S.leftPriority) return side === 'left';
    if (side === 'right') return true;
    if (side === 'opposite') return isLeft(S.turn) && !isLeft(SW.turn);
    return false;
  }

  /** Estimated seconds for o to cover d meters (accelerating up to its desired speed). */
  #tta(o, d) {
    if (d <= 0) return 0;
    const v = o.v;
    const a = o.p.a;
    const vmax = Math.max(v, this.net.links[o.link].speed * o.f, 1);
    const ta = (vmax - v) / a;
    const da = ((v + vmax) / 2) * ta;
    if (da >= d) return (-v + Math.sqrt(v * v + 2 * a * d)) / a;
    return ta + (d - da) / vmax;
  }

  /**
   * Vehicles heading for the stop line of link inL and not yet past it:
   * those on the link and those upstream whose route leads onto it.
   * @returns {{o:any, d:number, ri:number}[]} d: distance to the line; ri: route index of the link after inL.
   */
  #approaching(inL) {
    const cached = this.apprCache.get(inL);
    if (cached) return cached;
    const links = this.net.links;
    const L = links[inL];
    const line = L.length - L.stopBack;
    const H = this.cfg.intersection.approachScanM;
    const res = [];
    for (const o of this.onLink[inL]) if (o.s <= line + 1e-6 && o.route.length > 0) res.push({ o, d: line - o.s, ri: 0 });
    const walk = (link, path, dist) => {
      for (const f of this.feeders[link]) {
        if (path.includes(f)) continue;
        const Lf = links[f];
        for (const o of this.onLink[f]) {
          const d = dist + Lf.length - o.s;
          if (d > H) continue;
          let ok = true;
          for (let k = 0; k < path.length && ok; k++) ok = o.route[k] === path[k];
          if (ok) res.push({ o, d, ri: path.length });
        }
        if (dist + Lf.length < H && path.length < 3) walk(f, [f, ...path], dist + Lf.length);
      }
    };
    walk(inL, [inL], line);
    this.apprCache.set(inL, res);
    return res;
  }

  /** The pairs if none is blocked by another vehicle's claim, else null (noting the blocker). */
  #claimable(v, pairs) {
    if (!pairs) return null;
    for (const p of pairs) {
      const b = this.#claimBlocker(p.node, p.mid, v);
      if (b) { v.waitFor = b; return null; }
    }
    return pairs;
  }

  /** The vehicle whose claim at node conflicts with movement mid, if any. */
  #claimBlocker(node, mid, v) {
    const conf = this.mvConflicts[mid] ?? NO_CONFLICTS;
    for (const b of this.claims[node]) if (b.veh !== v && conf.has(b.mid)) return b.veh;
    return null;
  }

  /**
   * Claims a vehicle must hold to cross: the next junction, plus further
   * junctions when the link beyond is too short to hold it. Returns null if
   * it may not enter now (no room beyond: don't block the box; or a later
   * junction is taken).
   */
  #entryPlan(v, forced) {
    const links = this.net.links;
    const pairs = [{ node: links[v.link].to, out: v.route[0], mid: this.#mvId(v.link, v.route[0]) }];
    if (!this.cfg.simulation.dontBlockTheBox) return pairs;
    const need = v.len + v.p.s0;
    // Walk the route until a link has room for the whole vehicle clear of
    // the junction behind it, claiming every junction on the way. A looping
    // route may list the same node twice; each pass gets its own claim.
    for (let i = 0; i < v.route.length; i++) {
      const ol = links[v.route[i]];
      const endLimit = this.isBoundary[ol.to] ? Infinity : this.isJunction[ol.to] ? ol.length - ol.stopBack : ol.length;
      const tail = this.#tailOn(ol.id);
      const limit = tail === null ? endLimit : Math.min(tail, endLimit);
      if (limit - ol.startClear >= need) return pairs;
      if (tail !== null) {
        if (forced) return pairs;
        v.blockLink = ol.id; // queue too close to the junction
        return null;
      }
      if (i + 1 >= v.route.length) return pairs; // route ends (no exit beyond)
      if (this.isJunction[ol.to]) {
        // The next junction has its own control that may stop the vehicle
        // (signal, sign, roundabout entry, merge): it pulls up to that stop
        // line and decides there; its tail may stay in this junction, whose
        // claim it keeps until the rear is clear.
        const c = this.ctl[ol.id];
        if (c && DECIDE_AT_LINE.has(c.kind)) return pairs;
        const next = { node: ol.to, out: v.route[i + 1], mid: this.#mvId(ol.id, v.route[i + 1]) };
        const blocker = this.#claimBlocker(next.node, next.mid, v);
        if (blocker) { v.waitFor = blocker; return null; }
        pairs.push(next);
      }
    }
    return pairs;
  }

  /**
   * Follow who-waits-for-whom from v: a vehicle refused entry waits for the
   * front vehicle of the link that has no room, or the vehicle it gives way
   * to; a stopped vehicle waits for its leader. Returns the vehicles in the
   * cycle if it comes back to v.
   */
  #waitCycle(v) {
    const seen = [v];
    let cur = v;
    for (let k = 0; k < 200; k++) {
      let next = null;
      if (cur.blockLink >= 0) next = this.onLink[cur.blockLink][0] ?? null;
      else if (cur.waitFor) next = cur.waitFor;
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

  #mvId(from, to) {
    for (const m of this.movesFrom[from]) if (m.to === to) return m.id;
    return -1;
  }

  #releaseTentative(v, node) {
    const keep = [];
    for (const b of v.boxes) {
      if (b.tent && b.at === node) this.#unclaim(b);
      else keep.push(b);
    }
    v.boxes = keep;
  }

  #unclaim(b) {
    const arr = this.claims[b.node];
    const i = arr.indexOf(b);
    if (i >= 0) arr.splice(i, 1);
  }

  /** The front has crossed the stop line of link L: its claims there are final. */
  #commit(v, L, t) {
    const node = L.to;
    let had = false;
    for (const b of v.boxes) if (b.tent && b.at === node) { b.tent = false; had = true; }
    this.lastDepart[L.id] = t;
    if (this.events) {
      const held = had || v.boxes.some((b) => b.node === node && b.out === v.route[0] && !b.passed);
      const S = this.#status(v, L.id, v.route, 0, 0, false, t - this.options.timestep);
      this.events.push({
        t, type: 'cross', veh: v.id, node, link: L.id, out: v.route[0], turn: S.turn, control: S.kind,
        color: S.color, turnOnRed: S.turnOnRed, yellowGo: S.yellowGo || !!(v.ydec && v.ydec.node === node && v.ydec.go),
        claimed: held, stoppedFor: v.stopNode === node ? t - v.stopAt : 0,
      });
    }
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
    const links = this.net.links;
    const sOld = v.s;
    v.s += ds;
    v.v = vNew;
    v.a = a;
    v.dist += ds;

    const Lc = links[v.link];
    const line = Lc.length - Lc.stopBack;
    if (ds > 0 && sOld < line && v.s >= line && this.isJunction[Lc.to] && v.route.length > 0) this.#commit(v, Lc, t1);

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
      const from = links[v.link];
      // Started past the line (inserted there): make its claims final now.
      if (v.boxes.some((b) => b.tent && b.at === from.to)) this.#commit(v, from, t1);
      const arr = this.onLink[v.link];
      arr.splice(arr.indexOf(v), 1);
      touched.add(v.link);
      v.s -= from.length;
      v.prev = v.link;
      v.trail.unshift(v.link);
      // Keep only the links the body can still cover.
      let cover = v.s;
      for (let k = 0; k < v.trail.length; k++) {
        if (cover >= v.len) { v.trail.length = k; break; }
        cover += links[v.trail[k]].length;
      }
      if (v.zoneNode === from.to) v.zoneNode = -1;
      v.link = /** @type {number} */ (v.route.shift());
      v.stopNode = -1;
      v.greenWait = null;
      this.#insertSorted(v);
      touched.add(v.link);
      const entered = v.boxes.find((b) => b.out === v.link && !b.passed);
      if (entered) { entered.passed = true; entered.enterDist = v.dist - v.s; }
      this.#extendRoute(v);
      // A very short link may already be crossed in this step.
      const Ln = links[v.link];
      if (v.s >= Ln.length - Ln.stopBack && this.isJunction[Ln.to] && v.route.length > 0) this.#commit(v, Ln, t1);
    }
    // Release claims the vehicle has fully cleared: its rear has travelled
    // past the exit link's clearance, however many links it has moved on.
    if (v.boxes.length > 0) {
      const keep = [];
      for (const b of v.boxes) {
        if (b.passed && v.dist - b.enterDist - v.len >= links[b.out].startClear) {
          this.#unclaim(b);
          if (this.events) this.events.push({ t: t1, type: 'clear', veh: v.id, node: b.node });
        } else keep.push(b);
      }
      v.boxes = keep;
    }
  }

  #remove(v, touched) {
    const arr = this.onLink[v.link];
    const i = arr.indexOf(v);
    if (i >= 0) arr.splice(i, 1);
    touched.add(v.link);
    for (const b of v.boxes) this.#unclaim(b);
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
    if (v.fixed) return;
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
    // Never insert into a junction area that someone is crossing.
    if (rear < L.startClear && this.claims[L.from].length > 0) return false;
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

  /**
   * Add one vehicle with a fixed route (scenario tests; destinations in
   * milestone 6). It leaves the network at the end of its route.
   * @param {{type?:string, link:number, s:number, speed?:number, route:number[], f?:number}} o
   * @returns {number} Vehicle id.
   */
  addVehicle(o) {
    const v = this.#makeVehicle(o.type ?? 'car', o.link, o.s, o.speed ?? 0, 'manual', this.simTime);
    if (o.f !== undefined) v.f = o.f;
    v.v = o.speed ?? 0;
    v.route = [...o.route];
    v.fixed = true;
    this.#insertSorted(v);
    this.onLink[o.link].forEach((x, i) => { x.idx = i; });
    this.vehicles.push(v);
    this.stats.spawned++;
    return v.id;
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
      route: /** @type {number[]} */ ([]), boxes: /** @type {any[]} */ ([]), fixed: false,
      spawn: t, gen, waitSince: -1, blockedSince: -1, dist: 0, dead: false,
      go: null, plan: null, v0: 0, leader: null, blockLink: -1, waitFor: null,
      stopNode: -1, stopAt: 0, stopMin: 0, ydec: null, greenWait: null, lastStatus: null, forceFail: -Infinity, zoneNode: -1,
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

  /**
   * Live signal states for the map and inspector: per signal the current
   * phase, interval, seconds to the next change, and each approach's color
   * per turn.
   */
  signalStates() {
    if (!this.net) return [];
    const now = this.simTime;
    return this.sigs.map((s) => {
      const st = signalState(s.plan, now, s.base);
      return {
        id: s.dev.id,
        phase: st ? st.phase : -1,
        interval: st ? st.interval : 'dark',
        remaining: st ? st.remaining : 0,
        cycleLength: st ? st.length : 0,
        pending: !!s.pending,
        heads: s.dev.approaches.map((a) => {
          const turns = [...new Set((s.exits.get(a) ?? []).map((x) => x.turn))];
          return { link: a, colors: Object.fromEntries(turns.map((t) => [t, movementColor(s.plan, st, moveKey(a, t))])) };
        }),
      };
    });
  }

  /** Full vehicle state, for determinism tests. */
  vehicleState() {
    return this.vehicles.map((v) => ({ id: v.id, type: v.type, link: v.link, s: v.s, v: v.v, route: [...v.route] }));
  }

  /** Vehicle by id (tests and the inspector), or null. @param {number} id */
  vehicle(id) {
    return this.vehicles.find((v) => v.id === id) ?? null;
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
   * Conflicting claims held at the same time (two vehicles on crossing or
   * merging paths inside a junction). Empty when all is well.
   */
  claimConflicts() {
    if (!this.net) return [];
    const found = [];
    this.claims.forEach((arr, node) => {
      for (let i = 0; i < arr.length; i++) {
        for (let j = i + 1; j < arr.length; j++) {
          if (arr[i].veh !== arr[j].veh && this.mvConflicts[arr[i].mid].has(arr[j].mid)) {
            found.push([arr[i].veh.id, arr[j].veh.id, node]);
          }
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
