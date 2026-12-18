// Fixed-step simulation engine. Pure JS: no DOM, no Electron, no timers.
// The host (a Web Worker in the app, or a test in Node) decides how many
// steps to run; the outcome depends only on the scenario, the seed and the
// number of steps, never on real time or the speed multiplier.
//
// Vehicles follow each other with IDM in lanes (lane 0 is the right-most).
// They change lanes to reach the lane serving their next turn (mandatory,
// from 150 m before it), to go faster (MOBIL), and to keep right when
// overtaken in the left lane (Georgia passing-lane law). At junctions two
// layers keep traffic legal and collision-free:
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
import { laneMaps, laneSpans, laneTurns, laneUse } from './network/lanes.js';
import { shortestRoute, successors } from './routing.js';

/**
 * @typedef {object} GeneratorDef
 * @property {string} id
 * @property {string} name
 * @property {number} link   Directed link id the generator sits on.
 * @property {number} s      Position along the link (m from its start): where inserted fronts appear.
 * @property {boolean} enabled
 * @property {import('./generators/schedule.js').GeneratorTiming} timing  Times in seconds since start.
 * @property {GeneratorRouting} [routing]  Default: random turns with the road-class probabilities.
 *
 * @typedef {{ mode: 'random', turnProbs?: {left:number, through:number, right:number} | null }
 *   | { mode: 'destinations', dests: { id: string, weight: number, targets: import('./routing.js').Target[] }[] }} GeneratorRouting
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
/** Key of a (link, lane) pair; links have far fewer lanes than this. */
const LK = 16;
const allLanes = (n) => (1 << n) - 1;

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
    /** Successor links per link (routing). */
    this.succ = successors(net);
    this.nLanes = net.links.map((l) => Math.min(8, Math.max(1, l.lanes)));
    const lt = laneTurns(net);
    /** Turns each lane may make, [link][lane]. */
    this.laneUse = laneUse(net, lt);
    /** Lane of the next link each lane leads to (-1: must change first), by movement id. */
    this.laneMap = laneMaps(net, this.laneUse, lt);
    /** Lanes of the next link each lane may enter (a range), by movement id. */
    this.laneSpan = laneSpans(net, this.laneMap, lt);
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

  /**
   * Shortest routes from a destination-mode generator's point to each of its
   * destinations (free-flow travel time; computed once, as every vehicle
   * from the point gets the same one). Unreachable ones are left out.
   * @param {GeneratorDef} def
   */
  #destRoutes(def) {
    const r = def.routing;
    if (!r || r.mode !== 'destinations') return null;
    const out = [];
    for (const d of r.dests) {
      if (!(d.weight > 0)) continue;
      const best = shortestRoute(this.net, def.link, def.s, d.targets, this.succ);
      if (best) out.push({ id: d.id, weight: d.weight, route: best.route, target: best.target });
    }
    return out;
  }

  /** Return to the scenario start with the original seed. */
  reset() {
    /** Integer step counter; time is derived from it to avoid float drift. */
    this.stepCount = 0;
    this.rng = createRng(this.options.seed);
    this.stats = { spawned: 0, completed: 0, timedOut: 0, noExit: 0, tripTimeSum: 0, laneChanges: 0, rerouted: 0, arrived: 0 };
    /** Arrivals per destination id. @type {Record<string, number>} */
    this.arrivals = {};
    /** Samples of { t, active, avgSpeed } for the history chart (spec 8). */
    this.history = [];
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
    /** Vehicles per link and lane, front (largest s) first. */
    this.onLink = this.net.links.map((l) => Array.from({ length: this.nLanes[l.id] }, () => /** @type {any[]} */ ([])));
    /** Claims (box records) held at each node. */
    this.claims = this.net.nodes.map(() => /** @type {any[]} */ ([]));
    /** Time the last vehicle on each link crossed its stop line. */
    this.lastDepart = new Float64Array(this.net.links.length).fill(-Infinity);
    /** Stop-line crossings per approach link: times and the delay each vehicle had on the link. */
    this.passLog = this.net.links.map(() => /** @type {{t:number, delay:number}[]} */ ([]));
    this.gens = this.options.generators.filter((g) => g.enabled).map((def) => ({
      def,
      plan: buildSchedule(def.timing, subSeed(this.options.seed, `gen:${def.id}`)),
      laneRng: createRng(subSeed(this.options.seed, `lane:${def.id}`)),
      destRng: createRng(subSeed(this.options.seed, `dest:${def.id}`)),
      routes: this.#destRoutes(def),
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
    this.#laneChanges(t0);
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
      for (const arr of touched) arr.forEach((v, i) => { v.idx = i; });
    }

    // 4. Remove vehicles that wandered too long (random-turn routing).
    const limit = this.cfg.simulation.randomTurnTimeoutSeconds;
    if (this.vehicles.some((v) => t1 - v.spawn > limit)) {
      for (const v of this.vehicles) {
        if (t1 - v.spawn > limit) {
          this.#remove(v, touched);
          this.stats.timedOut++;
          if (this.events) this.events.push({ t: t1, type: 'exit', veh: v.id, reason: 'timeout' });
        }
      }
      this.vehicles = this.vehicles.filter((v) => !v.dead);
      for (const arr of touched) arr.forEach((v, i) => { v.idx = i; });
    }

    // 5. Scheduled arrivals and insertion. Tails as they are after the moves
    //    (a new vehicle has no tail, so one rebuild serves every generator).
    if (this.gens.length > 0) this.#buildHangers();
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

    // 6. History samples for the statistics chart.
    const sim = this.cfg.simulation;
    const every = Math.max(1, Math.round(sim.statsHistoryIntervalSeconds / dt));
    if (this.stepCount % every === 0) {
      const n = this.vehicles.length;
      this.history.push({ t: t1, active: n, avgSpeed: n ? this.vehicles.reduce((x, v) => x + v.v, 0) / n : 0 });
      const keep = Math.ceil(sim.statsHistorySimSeconds / sim.statsHistoryIntervalSeconds) + 1;
      if (this.history.length > keep) this.history.splice(0, this.history.length - keep);
    }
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

  /** Leader of v in its own lane (see #leaderAt). */
  #leader(v) {
    return this.#leaderAt(v.link, v.lane, v.s, v.route, v);
  }

  /**
   * Leader of a front at s in a lane: the nearest vehicle body ahead along
   * the path. That is either a vehicle in the same lane, or the tail of a
   * vehicle that has moved on to another link but still hangs back onto this
   * lane (short links). Beyond the link it follows the route, in the lane
   * each lane leads to.
   * @returns {{gap:number, speed:number, veh:any}}
   */
  #leaderAt(link, lane, s, route, self) {
    const links = this.net.links;
    let best = { gap: Infinity, speed: 0, veh: null };
    const consider = (gap, o) => { if (o !== self && gap < best.gap) best = { gap, speed: o.v, veh: o }; };
    const arr = this.onLink[link][lane];
    if (self && self.link === link && self.lane === lane && arr[self.idx] === self) {
      if (self.idx > 0) { const ld = arr[self.idx - 1]; consider(ld.s - ld.len - s, ld); }
    } else {
      for (let i = arr.length - 1; i >= 0; i--) {
        const o = arr[i];
        if (o !== self && o.s >= s) { consider(o.s - o.len - s, o); break; }
      }
    }
    for (const h of this.hang[link * LK + lane] ?? []) consider(h.rear - s, h.veh);
    if (best.veh) return best;
    let dist = links[link].length - s;
    const look = this.cfg.simulation.routeLookaheadM;
    let from = link;
    let ln = lane;
    for (const k of route) {
      ln = this.#nextLane(from, ln, k);
      from = k;
      const a2 = this.onLink[k][ln];
      if (a2.length > 0) {
        const ld = a2[a2.length - 1];
        consider(dist + ld.s - ld.len, ld);
      }
      for (const h of this.hang[k * LK + ln] ?? []) consider(dist + h.rear, h.veh);
      if (best.veh) return best;
      dist += links[k].length;
      if (dist > look) break;
    }
    return best;
  }

  /**
   * Follower of a body whose rear is at `rear` in a lane: the nearest vehicle
   * behind in the lane, or one about to enter it from a link before.
   * @returns {{gap:number, veh:any}}
   */
  #followerAt(link, lane, rear, self) {
    for (const o of this.onLink[link][lane]) if (o !== self && o.s < self.s) return { gap: rear - o.s, veh: o };
    let best = { gap: Infinity, veh: null };
    for (const f of this.feeders[link]) {
      const Lf = this.net.links[f];
      for (let ln = 0; ln < this.nLanes[f]; ln++) {
        const fv = this.onLink[f][ln][0];
        if (!fv || fv === self || fv.route[0] !== link || this.#nextLane(f, ln, link) !== lane) continue;
        const gap = Lf.length - fv.s + rear;
        if (gap < best.gap) best = { gap, veh: fv };
      }
    }
    return best;
  }

  /**
   * Tails hanging back: for every vehicle whose rear is behind the start of
   * its link, the earlier lanes its body still covers and where its rear is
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
        const lp = links[p.link].length;
        (hang[p.link * LK + p.lane] ??= []).push({ veh: v, rear: lp - remaining });
        remaining -= lp;
      }
    }
    this.hang = hang;
  }

  /** Rear position of the rearmost body (vehicle or hanging tail) in a lane, or null. */
  #tailOn(link, lane) {
    const arr = this.onLink[link][lane];
    let rear = arr.length > 0 ? arr[arr.length - 1].s - arr[arr.length - 1].len : Infinity;
    for (const h of this.hang[link * LK + lane] ?? []) rear = Math.min(rear, h.rear);
    return rear === Infinity ? null : rear;
  }

  /** Front vehicle of a lane, or else the vehicle whose tail hangs back onto it. */
  #frontOf(link, lane) {
    const arr = this.onLink[link][lane];
    if (arr.length > 0) return arr[0];
    const h = this.hang[link * LK + lane];
    return h && h.length > 0 ? h[0].veh : null;
  }

  /** All vehicles on a link, any lane. */
  #allOn(link) {
    const lanes = this.onLink[link];
    return lanes.length === 1 ? lanes[0] : lanes.flat();
  }

  // ---------------------------------------------------------------------------
  // Lanes

  /** Does this lane of `from` serve the movement onto `to`? */
  #serves(from, lane, to) {
    const mid = this.#mvId(from, to);
    return mid < 0 || this.laneMap[mid][lane] >= 0;
  }

  /**
   * Lane of `to` a vehicle in `lane` of `from` ends up in. From a lane that
   * does not serve the movement (it will change lanes first), the lane the
   * nearest serving lane leads to.
   */
  #nextLane(from, lane, to) {
    const mid = this.#mvId(from, to);
    const nTo = this.nLanes[to];
    if (mid < 0) return Math.min(lane, nTo - 1);
    const map = this.laneMap[mid];
    if (map[lane] >= 0) return map[lane];
    let best = -1;
    for (let i = 0; i < map.length; i++) if (map[i] >= 0 && (best < 0 || Math.abs(i - lane) < Math.abs(best - lane))) best = i;
    return best >= 0 ? map[best] : Math.min(lane, nTo - 1);
  }

  /**
   * Lanes (bit mask) of the current link from which v can make the turns
   * ahead that are within the mandatory lane-change distance: worked back
   * from the last such turn, so a lane is kept only if it leads to a lane
   * that serves the next turn too.
   */
  #targetLanes(v) {
    const links = this.net.links;
    const look = this.cfg.laneChange.mandatoryLookaheadM;
    let dist = links[v.link].length - v.s;
    const steps = [];
    let link = v.link;
    for (let k = 0; k < v.route.length && dist <= look; k++) {
      steps.push(this.#mvId(link, v.route[k]), link);
      link = v.route[k];
      dist += links[link].length;
    }
    let acc = allLanes(this.nLanes[link]);
    for (let j = steps.length - 2; j >= 0; j -= 2) {
      const mid = steps[j];
      const f = steps[j + 1];
      if (mid < 0) { acc = allLanes(this.nLanes[f]); continue; }
      const map = this.laneMap[mid];
      let m = 0;
      let any = 0;
      for (let i = 0; i < map.length; i++) {
        if (map[i] < 0) continue;
        any |= 1 << i;
        if ((acc >> map[i]) & 1) m |= 1 << i;
      }
      acc = m || any || allLanes(this.nLanes[f]);
    }
    return acc;
  }

  /**
   * Lane changes, decided from the state at the start of the step and made
   * at once (drawn as a smooth move). A vehicle changes only on the open
   * road part of a link: clear of the junction behind it, before its stop
   * line, with no claim on the junction ahead.
   *   - Mandatory: toward the lanes serving the turns ahead (#targetLanes),
   *     when it is safe for the new follower. A merging vehicle (lane drop,
   *     rule 11) waits for an acceptable gap; slow traffic in the target
   *     lane lets it in.
   *   - Passing-lane law (rule 1): in the left-most of two or more lanes,
   *     a vehicle being overtaken moves right, unless it needs the lane for
   *     a turn ahead or the right lane is too slow.
   *   - Discretionary (MOBIL): to a lane where it gains, counting the cost
   *     to the followers (politeness), above a threshold.
   */
  #laneChanges(t0) {
    const lc = this.cfg.laneChange;
    const links = this.net.links;
    /** Vehicles waiting to merge, per link. */
    this.merging = new Map();
    for (const v of this.vehicles) {
      const n = this.nLanes[v.link];
      if (n < 2) { v.wantLane = -1; continue; }
      const L = links[v.link];
      const line = L.length - (this.isJunction[L.to] ? L.stopBack : 0);
      if (v.s > line + 1e-6 || v.boxes.some((b) => b.tent && b.at === L.to)) continue;
      const want = this.#targetLanes(v);
      if (!((want >> v.lane) & 1)) {
        let to = -1;
        for (let i = 0; i < n; i++) if ((want >> i) & 1 && (to < 0 || Math.abs(i - v.lane) < Math.abs(to - v.lane))) to = i;
        const lane = v.lane + Math.sign(to - v.lane);
        if (v.wantLane !== lane) { v.wantLane = lane; v.wantSince = t0; }
        // Stuck waiting for a gap: accept one that makes the new follower brake hard.
        const urgent = v.v < 0.5 && v.wantSince >= 0 && t0 - v.wantSince > lc.giveUpSeconds;
        // Normally once the whole body is on this link; stuck, even with the
        // tail still on the link behind (very short links).
        const may = (v.s >= v.len || urgent) && t0 - v.lcAt >= lc.cooldownSeconds;
        if (may && this.#safeChange(v, lane, urgent)) this.#changeLane(v, lane, t0);
        else if (!(may && urgent && this.#trySwap(v, lane, t0))) {
          if (!this.merging.has(v.link)) this.merging.set(v.link, []);
          this.merging.get(v.link).push(v);
        }
        continue;
      }
      v.wantLane = -1;
      // Discretionary changes only on the open road: clear of the junction behind.
      if (v.s < v.len || v.s - v.len < L.startClear) continue;
      if (t0 - v.lcAt < lc.cooldownSeconds || v.zoneNode === L.to) continue;
      if (v.lane === n - 1 && this.#keepRight(v, want, t0)) continue;
      const every = Math.max(1, Math.round(lc.discretionaryIntervalSeconds / this.options.timestep));
      if ((this.stepCount + v.id) % every !== 0) continue;
      this.#discretionary(v, want, n, t0);
    }
  }

  /** IDM acceleration of vehicle o with a leader gap and speed. */
  #accel(o, gap, speed) {
    const v0 = o.v0 > 0 ? o.v0 : this.net.links[o.link].speed * o.f;
    return idmAccel(o.v, v0, gap, o.v - speed, o.p);
  }

  /**
   * Can v move into `lane` now? Needs room ahead and behind, and the new
   * follower must not have to brake harder than the safe deceleration.
   * @returns {null | {aNew:number, lead:any, fol:any, aF:number, aF2:number}}
   */
  #safeChange(v, lane, urgent = false) {
    if (lane < 0 || lane >= this.nLanes[v.link]) return null;
    const lc = this.cfg.laneChange;
    const lead = this.#leaderAt(v.link, lane, v.s, v.route, v);
    if (lead.gap < lc.minGapM) return null;
    const fol = this.#followerAt(v.link, lane, v.s - v.len, v);
    let aF = 0;
    let aF2 = 0;
    if (fol.veh) {
      if (fol.gap < lc.minGapM) return null;
      aF2 = this.#accel(fol.veh, fol.gap, v.v);
      if (aF2 < -(urgent ? this.cfg.idm.maxBrakingMps2 : lc.mobilSafeDecelMps2)) return null;
      aF = this.#accel(fol.veh, fol.gap + v.len + lead.gap, lead.speed);
    }
    return { aNew: this.#accel(v, lead.gap, lead.speed), lead, fol, aF, aF2 };
  }

  #discretionary(v, want, n, t0) {
    const lc = this.cfg.laneChange;
    const cur = this.#leader(v);
    const aCur = this.#accel(v, cur.gap, cur.speed);
    const old = this.#followerAt(v.link, v.lane, v.s - v.len, v);
    let aO = 0;
    let aO2 = 0;
    if (old.veh) {
      aO = this.#accel(old.veh, old.gap, v.v);
      aO2 = this.#accel(old.veh, old.gap + v.len + cur.gap, cur.speed);
    }
    let best = null;
    let bestGain = lc.mobilThresholdMps2;
    for (const lane of [v.lane - 1, v.lane + 1]) {
      if (lane < 0 || lane >= n || !((want >> lane) & 1)) continue;
      const c = this.#safeChange(v, lane);
      if (!c) continue;
      // Never move into the left-most lane in front of a faster vehicle.
      if (lane === n - 1 && this.#overtaking(v, c.fol)) continue;
      const gain = c.aNew - aCur + lc.mobilPoliteness * (c.aF2 - c.aF + aO2 - aO);
      if (gain > bestGain) { bestGain = gain; best = lane; }
    }
    if (best !== null) this.#changeLane(v, best, t0);
  }

  /** Is the follower `fol` ({gap, veh}) a faster vehicle closing in on v from behind? */
  #overtaking(v, fol) {
    const f = fol.veh;
    return !!f && fol.gap < this.cfg.laneChange.passingLookbackM && (f.v0 > 0 ? f.v0 : f.v) > Math.max(v.v, v.v0) + 0.5;
  }

  /**
   * Passing-lane law (rule 1): in the left-most lane, being overtaken, move
   * right when it is safe and the right lane is not much slower (traffic
   * does not require staying), unless a turn ahead needs this lane.
   */
  #keepRight(v, want, t0) {
    const lane = v.lane - 1;
    if (!((want >> lane) & 1)) return false;
    if (!this.#overtaking(v, this.#followerAt(v.link, v.lane, v.s - v.len, v))) return false;
    const c = this.#safeChange(v, lane);
    if (!c || c.aNew < -v.p.b) return false;
    this.#changeLane(v, lane, t0);
    return true;
  }

  /**
   * Two stopped vehicles side by side, each needing the other's lane, block
   * each other for ever. They trade places (one pulls ahead, the other in
   * behind, in reality) when both still have room to their new neighbors.
   */
  #trySwap(v, lane, t0) {
    const minGap = this.cfg.laneChange.minGapM;
    const w = this.onLink[v.link][lane].find((o) => o.wantLane === v.lane && o.v < 0.5
      && o.s > v.s - v.len && o.s - o.len < v.s && t0 - o.lcAt >= this.cfg.laneChange.cooldownSeconds);
    if (!w) return false;
    const a = v.lane;
    const pull = (x) => { const arr = this.onLink[x.link][x.lane]; arr.splice(arr.indexOf(x), 1); arr.forEach((y, i) => { y.idx = i; }); };
    const put = (x, ln) => { x.lane = ln; this.#insertSorted(x); this.onLink[x.link][ln].forEach((y, i) => { y.idx = i; }); };
    pull(v); pull(w);
    put(v, lane); put(w, a);
    const fits = (x) => this.#leaderAt(x.link, x.lane, x.s, x.route, x).gap >= minGap
      && this.#followerAt(x.link, x.lane, x.s - x.len, x).gap >= minGap;
    if (fits(v) && fits(w)) {
      for (const [x, from] of [[v, a], [w, lane]]) {
        x.latOff += from - x.lane;
        x.lcAt = t0;
        x.wantLane = -1;
        x.lanes++;
        this.stats.laneChanges++;
      }
      return true;
    }
    pull(v); pull(w);
    put(v, a); put(w, lane);
    return false;
  }

  #changeLane(v, lane, t0) {
    const arr = this.onLink[v.link][v.lane];
    arr.splice(v.idx, 1);
    arr.forEach((x, i) => { x.idx = i; });
    v.latOff += v.lane - lane;
    v.lane = lane;
    v.lcAt = t0;
    v.wantLane = -1;
    v.lanes++;
    this.stats.laneChanges++;
    this.#insertSorted(v);
    this.onLink[v.link][lane].forEach((x, i) => { x.idx = i; });
  }

  /**
   * A vehicle waiting to merge into v's lane just ahead of it, which v (in
   * slow traffic) lets in by treating it as its leader; or null.
   */
  #letIn(v) {
    const list = this.merging?.get(v.link);
    if (!list || v.v > this.cfg.laneChange.courtesySpeedMps) return null;
    let best = null;
    for (const w of list) {
      if (w.wantLane !== v.lane || w.s <= v.s) continue;
      const gap = w.s - w.len - v.s;
      if (gap < 0 || gap > this.cfg.laneChange.courtesyGapM) continue;
      if (!best || gap < best.gap) best = { gap, speed: 0, veh: w };
    }
    return best;
  }

  // ---------------------------------------------------------------------------
  // Planning and right of way

  #plan(v, t0, requests) {
    const links = this.net.links;
    const L = links[v.link];
    const p = v.p;
    const ic = this.cfg.intersection;
    let lead = this.#leader(v);
    const courtesy = this.#letIn(v);
    if (courtesy && courtesy.gap < lead.gap) lead = courtesy;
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
    // In a lane that does not serve the next turn: stop at its end (the stop
    // line, or where the lane ends) until it can change lanes. A driver
    // with no fixed destination who cannot get over takes a turn its lane
    // does serve instead.
    const committed = pending && v.boxes.some((b) => b.node === node && b.out === v.route[0] && !b.passed && !b.tent);
    if (v.route.length > 0 && !committed && !this.#serves(v.link, v.lane, v.route[0])) {
      const endD = this.isJunction[node] ? stopDist : L.length - v.s - 0.05;
      if (v.wantSince < 0) v.wantSince = t0;
      const stuck = v.v < 0.1 && v.wantSince >= 0 && t0 - v.wantSince > this.cfg.laneChange.giveUpSeconds;
      if (!v.fixed && (stuck || endD < (v.v * v.v) / (2 * p.b))) this.#reroute(v);
      if (!this.#serves(v.link, v.lane, v.route[0])) {
        v.go = this.#stopPlan(v, v.go, endD);
        v.plan = this.#brakeAhead(v, v.go, null);
        if (pending) this.#inZone(v, node, stopDist);
        v.waitSince = -1;
        return;
      }
    }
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
    for (const o of this.#allOn(inL)) if (o.s <= line + 1e-6 && o.route.length > 0) res.push({ o, d: line - o.s, ri: 0 });
    const walk = (link, path, dist) => {
      for (const f of this.feeders[link]) {
        if (path.includes(f)) continue;
        const Lf = links[f];
        for (const o of this.#allOn(f)) {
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
    let lane = this.#nextLane(v.link, v.lane, v.route[0]);
    const need = v.len + v.p.s0;
    // Walk the route until a link has room for the whole vehicle clear of
    // the junction behind it, claiming every junction on the way. A looping
    // route may list the same node twice; each pass gets its own claim.
    for (let i = 0; i < v.route.length; i++) {
      const ol = links[v.route[i]];
      const endLimit = this.isBoundary[ol.to] ? Infinity : this.isJunction[ol.to] ? ol.length - ol.stopBack : ol.length;
      const tail = this.#tailOn(ol.id, lane);
      const limit = tail === null ? endLimit : Math.min(tail, endLimit);
      if (limit - ol.startClear >= need) return pairs;
      if (tail !== null) {
        if (forced) return pairs;
        v.blockLink = ol.id; // queue too close to the junction
        v.blockLane = lane;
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
      lane = this.#nextLane(ol.id, lane, v.route[i + 1]);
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
      if (cur.blockLink >= 0) next = this.#frontOf(cur.blockLink, cur.blockLane);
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
    const log = this.passLog[L.id];
    log.push({ t, delay: v.delay });
    if (log[0].t <= t - this.cfg.simulation.statsHistorySimSeconds) {
      let k = 0;
      while (log[k].t <= t - this.cfg.simulation.statsHistorySimSeconds) k++;
      log.splice(0, k);
    }
    if (this.events) {
      const held = had || v.boxes.some((b) => b.node === node && b.out === v.route[0] && !b.passed);
      const S = this.#status(v, L.id, v.route, 0, 0, false, t - this.options.timestep);
      this.events.push({
        t, type: 'cross', veh: v.id, node, link: L.id, lane: v.lane, out: v.route[0], turn: S.turn, control: S.kind,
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
    // Delay: time lost against driving at the speed limit on this link.
    v.delay += dt * Math.max(0, 1 - vNew / this.net.links[v.link].speed);
    if (v.latOff !== 0) {
      const k = dt / this.cfg.laneChange.durationSeconds;
      v.latOff = Math.abs(v.latOff) <= k ? 0 : v.latOff - Math.sign(v.latOff) * k;
    }

    const Lc = links[v.link];
    const line = Lc.length - Lc.stopBack;
    if (ds > 0 && sOld < line && v.s >= line && this.isJunction[Lc.to] && v.route.length > 0) this.#commit(v, Lc, t1);

    while (v.s >= links[v.link].length) {
      if (v.route.length === 0) {
        const exitedAtBoundary = this.isBoundary[links[v.link].to];
        this.#remove(v, touched);
        if (exitedAtBoundary) {
          if (v.dest) this.#arrive(v, t1);
          else {
            this.stats.completed++;
            this.stats.tripTimeSum += t1 - v.spawn;
            if (this.events) this.events.push({ t: t1, type: 'exit', veh: v.id, reason: 'boundary' });
          }
        } else {
          this.stats.timedOut++;
          this.stats.noExit++;
          if (this.events) this.events.push({ t: t1, type: 'exit', veh: v.id, reason: 'noExit' });
        }
        return;
      }
      const from = links[v.link];
      // Started past the line (inserted there): make its claims final now.
      if (v.boxes.some((b) => b.tent && b.at === from.to)) this.#commit(v, from, t1);
      const arr = this.onLink[v.link][v.lane];
      arr.splice(arr.indexOf(v), 1);
      touched.add(arr);
      v.s -= from.length;
      v.prev = v.link;
      v.prevLane = v.lane;
      v.trail.unshift({ link: v.link, lane: v.lane });
      // Keep only the lanes the body can still cover.
      let cover = v.s;
      for (let k = 0; k < v.trail.length; k++) {
        if (cover >= v.len) { v.trail.length = k; break; }
        cover += links[v.trail[k].link].length;
      }
      if (v.zoneNode === from.to) v.zoneNode = -1;
      const nextLink = /** @type {number} */ (v.route.shift());
      const fromLane = v.lane;
      v.lane = this.#nextLane(v.link, v.lane, nextLink);
      v.link = nextLink;
      this.#pickEntryLane(v, from.id, fromLane);
      v.stopNode = -1;
      v.greenWait = null;
      v.wantLane = -1;
      v.wantSince = -1;
      v.delay = 0;
      this.#insertSorted(v);
      touched.add(this.onLink[v.link][v.lane]);
      const entered = v.boxes.find((b) => b.out === v.link && !b.passed);
      if (entered) { entered.passed = true; entered.enterDist = v.dist - v.s; }
      this.#extendRoute(v);
      // A very short link may already be crossed in this step.
      const Ln = links[v.link];
      if (v.s >= Ln.length - Ln.stopBack && this.isJunction[Ln.to] && v.route.length > 0) this.#commit(v, Ln, t1);
    }
    // Reached a destination on the road: it leaves the simulation.
    const dst = v.dest;
    if (dst && v.route.length === 0 && v.link === dst.link && v.s >= dst.s - 1e-9) {
      this.#remove(v, touched);
      this.#arrive(v, t1);
      return;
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

  #arrive(v, t1) {
    this.stats.completed++;
    this.stats.arrived++;
    this.stats.tripTimeSum += t1 - v.spawn;
    if (v.destId !== null) this.arrivals[v.destId] = (this.arrivals[v.destId] ?? 0) + 1;
    if (this.events) {
      this.events.push({ t: t1, type: 'arrive', veh: v.id, dest: v.destId, link: v.link, s: v.s });
      this.events.push({ t: t1, type: 'exit', veh: v.id, reason: 'arrived' });
    }
  }

  #remove(v, touched) {
    const arr = this.onLink[v.link][v.lane];
    const i = arr.indexOf(v);
    if (i >= 0) arr.splice(i, 1);
    touched.add(arr);
    for (const b of v.boxes) this.#unclaim(b);
    v.boxes = [];
    v.dead = true;
  }

  #insertSorted(v) {
    const arr = this.onLink[v.link][v.lane];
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
      const next = this.#chooseNext(last, -1, v.turnProbs);
      if (next < 0) break;
      v.route.push(next);
      dist += links[next].length;
      last = next;
    }
  }

  /**
   * Entering a wider road, a vehicle may take any of the added lanes its lane
   * reaches: the one nearest its default lane among those serving its turns
   * ahead, if there is room in it.
   */
  #pickEntryLane(v, from, fromLane) {
    const mid = this.#mvId(from, v.link);
    if (mid < 0) return;
    const sp = this.laneSpan[mid];
    const lo = sp.lo[fromLane];
    const hi = sp.hi[fromLane];
    if (lo < 0 || lo === hi) return;
    const want = this.#targetLanes(v);
    if ((want >> v.lane) & 1) return;
    let best = -1;
    for (let i = lo; i <= hi; i++) {
      if (!((want >> i) & 1)) continue;
      if (best >= 0 && Math.abs(i - v.lane) >= Math.abs(best - v.lane)) continue;
      const lead = this.#leaderAt(v.link, i, v.s, v.route, v);
      if (lead.gap >= this.cfg.idm.minGapM + 0.5 * v.v) best = i;
    }
    if (best >= 0) { v.latOff += v.lane - best; v.lane = best; }
  }

  /**
   * A driver who cannot reach the lane for its next turn takes a turn its
   * current lane serves instead (random-turn routing only).
   */
  #reroute(v) {
    const next = this.#chooseNext(v.link, v.lane, v.turnProbs);
    if (next < 0 || next === v.route[0]) return;
    v.route = [next];
    this.#extendRoute(v);
    this.stats.rerouted++;
    v.wantLane = -1;
    v.wantSince = -1;
  }

  /**
   * Random turn by left/through/right probabilities: the generator's own, or
   * those for the class of road the vehicle is on. U-turns only where there
   * is nothing else (a dead end). With lane >= 0, only turns that lane serves.
   */
  #chooseNext(link, lane, own) {
    let all = this.movesFrom[link];
    if (lane >= 0) all = all.filter((m) => this.laneMap[m.id][lane] >= 0);
    if (all.length === 0) return -1;
    // Prefer movements that keep a way out of the region; then avoid U-turns.
    let cand = all.filter((m) => this.canExit[m.to]);
    if (cand.length === 0) cand = all;
    const noU = cand.filter((m) => m.turn !== 'uturn');
    if (noU.length > 0) cand = noU;
    if (cand.length === 1) return cand[0].to;
    const tp = this.cfg.routing.turnProbabilities;
    const probs = own ?? tp.byClass?.[this.net.edges[this.net.links[link].edge].highway] ?? tp.default;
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
   * Insert a vehicle at the generator point if a lane has room at a safe
   * gap. With several lanes, the lane is drawn at random in proportion to
   * the free space around the point in each (spec 5). Returns false to keep
   * it waiting in the generator's queue.
   */
  #tryInsert(g, type, t1) {
    const L = this.net.links[g.def.link];
    // Never insert into a junction area that someone is crossing.
    if (g.def.s - this.cfg.vehicleTypes[type].lengthM < L.startClear && this.claims[L.from].length > 0) return false;
    const opts = [];
    for (let lane = 0; lane < this.nLanes[L.id]; lane++) {
      const o = this.#insertCheck(L, lane, g.def.s, type);
      if (o) opts.push({ lane, ...o });
    }
    if (opts.length === 0) return false;
    let pick = opts[0];
    if (opts.length > 1) {
      const total = opts.reduce((x, o) => x + o.free, 0);
      let r = g.laneRng.next() * total;
      for (const o of opts) { r -= o.free; pick = o; if (r < 0) break; }
    }
    const v = this.#makeVehicle(type, L.id, g.def.s, pick.speed, g.def.id, t1);
    v.lane = pick.lane;
    v.v = Math.min(v.v, L.speed * v.f);
    this.#insertSorted(v);
    this.onLink[L.id][v.lane].forEach((x, i) => { x.idx = i; });
    const routing = g.def.routing;
    if (g.routes) {
      // Fixed destination, picked by weight; no rerouting later.
      const total = g.routes.reduce((x, d) => x + d.weight, 0);
      let r = g.destRng.next() * total;
      let d = g.routes[g.routes.length - 1];
      for (const x of g.routes) { r -= x.weight; if (r < 0) { d = x; break; } }
      if (d) {
        v.route = [...d.route];
        v.dest = d.target;
        v.destId = d.id;
      }
      v.fixed = true;
    } else {
      v.turnProbs = routing && routing.mode === 'random' ? routing.turnProbs ?? null : null;
      this.#extendRoute(v);
    }
    this.vehicles.push(v);
    this.stats.spawned++;
    if (this.events) this.events.push({ t: t1, type: 'spawn', veh: v.id, gen: g.def.id, vtype: type, lane: v.lane });
    return true;
  }

  /**
   * Room for a new vehicle with its front at s in a lane: null, or its
   * starting speed and the free space (m) around the slot.
   */
  #insertCheck(L, lane, s, type) {
    const cfg = this.cfg;
    const vt = cfg.vehicleTypes[type];
    const len = vt.lengthM;
    const s0 = cfg.idm.minGapM;
    const cap = cfg.simulation.routeLookaheadM;
    const rear = s - len;
    let leader = null;
    let follower = null;
    for (const o of this.onLink[L.id][lane]) {
      if (o.s - o.len < s + s0 && o.s > rear - s0) return null; // overlaps the slot
      if (o.s >= s) leader = o; // front-first: the last such is closest ahead
      else if (!follower) follower = o;
    }
    let aheadGap = leader ? leader.s - leader.len - s : Infinity;
    for (const h of this.hang[L.id * LK + lane] ?? []) {
      if (h.rear < s + s0) return null; // a tail occupies the slot or is too close ahead
      aheadGap = Math.min(aheadGap, h.rear - s);
    }
    // A vehicle about to enter this lane from upstream counts as a follower.
    let followGap = follower ? rear - follower.s : Infinity;
    let followSpeed = follower ? follower.v : 0;
    let followT = follower ? follower.p.T : 0;
    if (!follower) {
      for (const f of this.feeders[L.id]) {
        for (let ln = 0; ln < this.nLanes[f]; ln++) {
          const fv = this.onLink[f][ln][0];
          if (!fv || fv.route[0] !== L.id || this.#nextLane(f, ln, L.id) !== lane) continue;
          const gap = this.net.links[f].length - fv.s + rear;
          if (gap < followGap) { followGap = gap; followSpeed = fv.v; followT = fv.p.T; }
        }
      }
    }
    if (followGap < s0 + followSpeed * followT) return null;
    // Vehicles just past the end of this link whose rear is close ahead.
    for (const m of this.movesFrom[L.id]) {
      const na = this.onLink[m.to][this.#nextLane(L.id, lane, m.to)];
      if (na.length > 0) {
        const last = na[na.length - 1];
        if (L.length - s + (last.s - last.len) < s0) return null;
      }
    }
    let speed = L.speed;
    if (leader) {
      const gap = leader.s - leader.len - s;
      if (gap < s0) return null;
      speed = Math.min(speed, leader.v + Math.max(0, (gap - s0) / vt.timeHeadway));
    }
    const free = Math.min(aheadGap, cap) + Math.min(followGap, cap);
    return { speed, free: Math.max(free, 1) };
  }

  /**
   * Add one vehicle with a fixed route (scenario tests). It leaves the
   * network at the end of its route, or on reaching `dest`.
   * @param {{type?:string, link:number, lane?:number, s:number, speed?:number, route:number[], f?:number, dest?:{link:number, s:number}}} o
   * @returns {number} Vehicle id.
   */
  addVehicle(o) {
    const v = this.#makeVehicle(o.type ?? 'car', o.link, o.s, o.speed ?? 0, 'manual', this.simTime);
    if (o.f !== undefined) v.f = o.f;
    v.v = o.speed ?? 0;
    v.lane = Math.min(o.lane ?? 0, this.nLanes[o.link] - 1);
    v.route = [...o.route];
    v.fixed = true;
    v.dest = o.dest ?? null;
    this.#insertSorted(v);
    this.onLink[o.link][v.lane].forEach((x, i) => { x.idx = i; });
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
      f, link, lane: 0, prev: -1, prevLane: 0, trail: /** @type {{link:number, lane:number}[]} */ ([]), s, v: speed, a: 0, idx: 0,
      latOff: 0, lcAt: -Infinity, wantLane: -1, wantSince: -1, lanes: 0, blockLane: 0,
      delay: 0,
      dest: /** @type {null | {link:number, s:number}} */ (null), destId: /** @type {string|null} */ (null), turnProbs: null,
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
      laneChanges: this.stats.laneChanges,
      arrived: this.stats.arrived,
      history: this.history.map((h) => ({ ...h })),
      arrivals: { ...this.arrivals },
      rerouted: this.stats.rerouted,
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

  /**
   * Live statistics per device (spec 8): per approach, the queue (vehicles
   * and meters back from the stop line), and over the last 15 simulated
   * minutes the vehicles that passed the line and their average delay on
   * the approach. Signals add their phase and time to the next change.
   */
  deviceStats() {
    if (!this.net) return [];
    const now = this.simTime;
    const window = this.cfg.simulation.statsHistorySimSeconds;
    const sigById = new Map(this.signalStates().map((s) => [s.id, s]));
    return this.devices.map((d) => {
      const links = d.approaches.map((a) => (typeof a === 'number' ? a : a.link));
      const approaches = links.map((link) => {
        const log = this.passLog[link];
        let k = 0;
        while (k < log.length && log[k].t <= now - window) k++;
        if (k > 0) log.splice(0, k);
        const q = this.queueOn(link);
        return {
          link,
          queueVehicles: q.vehicles,
          queueMeters: q.meters,
          passed: log.length,
          avgDelay: log.length ? log.reduce((x, p) => x + p.delay, 0) / log.length : 0,
        };
      });
      const sig = sigById.get(d.id);
      return { id: d.id, type: d.type, approaches, signal: sig ? { phase: sig.phase, interval: sig.interval, remaining: sig.remaining } : null };
    });
  }

  /**
   * Queue at a link's stop line: per lane, the slow vehicles (below the queue
   * speed) standing one behind the other from the line; vehicles summed over
   * the lanes, meters the longest lane's.
   * @param {number} link
   */
  queueOn(link) {
    const L = this.net.links[link];
    const line = L.length - (this.isJunction[L.to] ? L.stopBack : 0);
    const sim = this.cfg.simulation;
    let vehicles = 0;
    let meters = 0;
    for (const arr of this.onLink[link]) {
      let edge = line;
      for (const v of arr) {
        if (v.s > line + 1e-6) continue; // past the line
        if (v.v >= sim.queueSpeedMps || edge - v.s > sim.queueGapM) break;
        vehicles++;
        edge = v.s - v.len;
        meters = Math.max(meters, line - edge);
      }
    }
    return { vehicles, meters };
  }

  /** Full vehicle state, for determinism tests. */
  vehicleState() {
    return this.vehicles.map((v) => ({ id: v.id, type: v.type, link: v.link, lane: v.lane, s: v.s, v: v.v, route: [...v.route] }));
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
    this.onLink.forEach((lanes, link) => lanes.forEach((arr, lane) => {
      const L = this.net.links[link];
      /** @type {[number, number, number][]} [start, end, vehicle id] */
      const iv = arr.map((v) => [Math.max(0, v.s - v.len), v.s, v.id]);
      for (const h of this.hang[link * LK + lane] ?? []) iv.push([Math.max(0, h.rear), L.length, h.veh.id]);
      if (iv.length < 2) return;
      iv.sort((a, b) => a[0] - b[0]);
      for (let i = 1; i < iv.length; i++) {
        for (let j = i - 1; j >= 0; j--) {
          if (iv[j][1] > iv[i][0] + 1e-6 && iv[j][2] !== iv[i][2]) found.push([iv[j][2], iv[i][2], link]);
        }
      }
    }));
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
      let lat = v.lane + v.latOff;
      let s = v.s - v.len / 2;
      if (s < 0 && v.prev >= 0) { link = v.prev; lat = v.prevLane + v.latOff; s += this.net.links[link].length; }
      const [x, y, h] = this.#pointAt(link, s, lat);
      out[k++] = x; out[k++] = y; out[k++] = h;
      out[k++] = v.len; out[k++] = v.width;
      out[k++] = TYPE_ORDER.indexOf(v.type);
      out[k++] = v.v;
      out[k++] = v.id;
    }
    return out;
  }

  /** World position and heading at distance s along a link, lat lanes left of its right-most lane. */
  #pointAt(link, s, lat) {
    const { pts, cum, offset: right } = this.geom[link];
    const offset = right - lat * this.cfg.laneWidthMeters;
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
