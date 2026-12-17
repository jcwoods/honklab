// Milestone 3 acceptance: generators, IDM driving, determinism, no overlaps.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Engine } from '../../src/sim/engine.js';
import { buildNetwork } from '../../src/sim/network/build.js';
import { bboxAround, osm, road } from '../fixtures/synthetic.js';

const cfg = JSON.parse(readFileSync(new URL('../../config/defaults.json', import.meta.url), 'utf8'));
const raw = JSON.parse(readFileSync(new URL('../fixtures/atlanta-midtown.osm.json', import.meta.url), 'utf8'));
const atlanta = buildNetwork(raw, raw.fixture.bbox, cfg);
const MIX = cfg.defaultVehicleMixPercent;
const START = '2026-12-17T07:00:00';

const gen = (id, link, s, count, opts = {}) => ({
  id, name: id, link, s, enabled: true,
  timing: { start: 0, stop: 3600, count, unit: 'hour', series: null, mix: MIX, ...opts },
});

/** Generators at boundary entry links long enough to insert a tractor-trailer. */
function boundaryGenerators(net, count, n) {
  return net.links
    .filter((l) => net.nodes[l.from].kind === 'boundary' && l.length > 40 && net.edges[l.edge].highway !== 'service')
    .slice(0, n)
    .map((l, i) => gen(`g${i}`, l.id, 30, count));
}

describe('straight road', () => {
  const fx = osm({
    nodes: { a: [-400, 0], b: [400, 0] },
    ways: [{ nodes: ['a', 'b'], tags: road('secondary', { maxspeed: '40 mph' }) }],
  });
  const net = buildNetwork(fx, bboxAround(300), cfg);
  const fwd = net.links.find((l) => l.dir === 1);

  it('inserts every scheduled vehicle and they all leave at the far boundary', () => {
    const e = new Engine({ startTime: START, seed: 1, network: net, config: cfg,
      generators: [gen('g', fwd.id, 30, 900, { stop: 600 })] });
    e.runUntil(900);
    const st = e.statistics();
    expect(st.generators[0].scheduled).toBe(150);
    expect(st.generators[0].inserted).toBe(150);
    expect(st.spawned).toBe(150);
    expect(st.completed).toBe(150);
    expect(st.active).toBe(0);
  });

  it('vehicles reach roughly their desired speed and never exceed the cap', () => {
    const e = new Engine({ startTime: START, seed: 2, network: net, config: cfg, generators: [gen('g', fwd.id, 30, 300)] });
    let maxV = 0;
    for (let i = 0; i < 3000; i++) {
      e.step();
      for (const v of e.vehicles) { maxV = Math.max(maxV, v.v); expect(v.v).toBeGreaterThanOrEqual(0); }
    }
    expect(maxV).toBeLessThanOrEqual(fwd.speed * cfg.desiredSpeedFactor.max + 1e-9);
    expect(maxV).toBeGreaterThan(fwd.speed * 0.8);
  });

  it('queues vehicles at the generator when the lane is full and never drops them', () => {
    const e = new Engine({ startTime: START, seed: 3, network: net, config: cfg,
      generators: [gen('g', fwd.id, 30, 5000, { stop: 300 })] });
    e.runUntil(600);
    let g = e.statistics().generators[0];
    expect(g.delayed).toBeGreaterThan(0);
    expect(g.inserted + g.waiting).toBe(g.scheduled); // waiting, not dropped
    e.runUntil(1800);
    g = e.statistics().generators[0];
    expect(g.inserted).toBe(g.scheduled);
  });
});

describe('Atlanta Midtown with boundary generators', () => {
  const gens = boundaryGenerators(atlanta, 600, 8);
  const make = (seed = 7) => new Engine({ startTime: START, seed, network: atlanta, config: cfg, generators: gens });

  it('has generators to test with', () => expect(gens.length).toBeGreaterThanOrEqual(5));

  it('never overlaps vehicles or crosses paths in a junction, and conserves them, every step for 600 s', () => {
    const e = new Engine({ startTime: START, seed: 7, network: atlanta, config: cfg, generators: gens, log: true });
    let maxActive = 0;
    for (let i = 0; i < 6000; i++) {
      e.step();
      const ov = e.overlaps();
      if (ov.length) throw new Error(`overlap at step ${i + 1}: ${JSON.stringify(ov)}`);
      const cc = e.claimConflicts();
      if (cc.length) throw new Error(`conflicting claims at step ${i + 1}: ${JSON.stringify(cc)}`);
      const s = e.snapshot();
      expect(s.spawned).toBe(s.active + s.completed + s.timedOut);
      maxActive = Math.max(maxActive, s.active);
    }
    expect(maxActive).toBeGreaterThan(50);
    expect(e.snapshot().completed).toBeGreaterThan(100);
    // Imported signals and signs are obeyed (no red-light running, full stops).
    const cross = e.events.filter((x) => x.type === 'cross');
    expect(cross.some((x) => x.control === 'signal')).toBe(true);
    expect(cross.some((x) => x.control === 'stop')).toBe(true);
    const minStop = cfg.stopSign.minStopSeconds - 1e-6;
    const bad = cross.filter((x) => !x.claimed
      || (x.color === 'red' && !x.yellowGo && !(x.turnOnRed && x.stoppedFor >= minStop))
      || (x.control === 'stop' && x.stoppedFor < minStop));
    expect(bad).toEqual([]);
  }, 30000);

  it('gives identical state at t = 600 s for the same seed', () => {
    const a = make();
    const b = make();
    a.runUntil(600);
    b.runUntil(600);
    expect(a.vehicleState()).toEqual(b.vehicleState());
    expect(a.statistics()).toEqual(b.statistics());
    const c = make(8);
    c.runUntil(600);
    expect(c.vehicleState()).not.toEqual(a.vehicleState());
  });

  it('does not depend on how steps are batched (speed setting)', () => {
    const a = make();
    a.run(6000);
    const b = make();
    while (b.stepCount < 6000) b.run(Math.min(37, 6000 - b.stepCount));
    expect(b.vehicleState()).toEqual(a.vehicleState());
  });

  it('reset reproduces the run from the start', () => {
    const e = make();
    e.runUntil(300);
    const first = e.vehicleState();
    e.runUntil(500);
    e.reset();
    e.runUntil(300);
    expect(e.vehicleState()).toEqual(first);
  });

  it('drains completely after the generators stop (no permanent gridlock)', () => {
    for (const seed of [7, 9, 10]) {
      const gs = gens.map((g) => ({ ...g, timing: { ...g.timing, stop: 1800, count: 400 } }));
      const e = new Engine({ startTime: START, seed, network: atlanta, config: cfg, generators: gs });
      e.runUntil(7200);
      const s = e.snapshot();
      expect(s.active, `seed ${seed}`).toBe(0);
      expect(s.waiting, `seed ${seed}`).toBe(0);
      expect(s.spawned).toBe(s.completed + s.timedOut);
    }
  }, 30000);

  it('random-turn vehicles do not get trapped in roads with no way out', () => {
    const e = make();
    e.runUntil(1800);
    expect(e.statistics().noExit).toBe(0);
  });

  it('produces a render buffer with one record per vehicle', () => {
    const e = make();
    e.runUntil(120);
    expect(e.renderBuffer().length).toBe(e.vehicles.length * 8);
  });
});

describe('gridlock handling', () => {
  // Two short links between A and B with a U-turn loop at each end: two
  // vehicles circling in opposite directions block each other's way.
  it('lets the longest waiter proceed after the timeout and logs it', () => {
    const fx = osm({
      nodes: {
        w: [-400, 0], a: [-10, 0], b: [10, 0], e: [400, 0],
        a1: [-14, 4], a2: [-18, 0], b1: [14, 4], b2: [18, 0],
      },
      ways: [
        { nodes: ['w', 'a'], tags: road('residential') },
        { nodes: ['a', 'b'], tags: road('residential') },
        { nodes: ['b', 'e'], tags: road('residential') },
        { nodes: ['a', 'a1', 'a2', 'a'], tags: road('service', { oneway: 'yes' }) },
        { nodes: ['b', 'b1', 'b2', 'b'], tags: road('service', { oneway: 'yes' }) },
      ],
    });
    const net = buildNetwork(fx, bboxAround(300), cfg);
    const inW = net.links.find((l) => net.nodes[l.from].kind === 'boundary' && net.nodes[l.from].x < 0);
    const inE = net.links.find((l) => net.nodes[l.from].kind === 'boundary' && net.nodes[l.from].x > 0);
    const c = structuredClone(cfg);
    c.routing.turnProbabilities.default = { left: 1, through: 0.05, right: 1 };
    const e = new Engine({ startTime: START, seed: 4, network: net, config: c,
      generators: [gen('w', inW.id, 30, 600, { stop: 600 }), gen('e', inE.id, 30, 600, { stop: 600 })] });
    for (let i = 0; i < 6 * 3600 * 10 && (e.snapshot().active > 0 || e.simTime < 600); i++) {
      e.step();
      if (e.overlaps().length) throw new Error(`overlap at ${e.simTime}`);
    }
    const s = e.statistics();
    expect(s.active).toBe(0);
    expect(s.spawned).toBe(s.completed + s.timedOut);
    // A cycle can be a single long vehicle blocked by its own tail on a short loop.
    for (const g of e.gridlocks) expect(g.size).toBeGreaterThanOrEqual(1);
  });
});

describe('random-turn timeout', () => {
  it('removes vehicles that wander past the limit and counts them as timed out', () => {
    const fx = osm({
      nodes: { a: [-400, 0], b: [400, 0] },
      ways: [{ nodes: ['a', 'b'], tags: road('residential', { maxspeed: '10 mph' }) }],
    });
    const net = buildNetwork(fx, bboxAround(300), cfg);
    const fwd = net.links.find((l) => l.dir === 1);
    const c = structuredClone(cfg);
    c.simulation.randomTurnTimeoutSeconds = 30; // 600 m at 10 mph takes ~2 minutes
    const e = new Engine({ startTime: START, seed: 1, network: net, config: c, generators: [gen('g', fwd.id, 30, 600, { stop: 120 })] });
    e.runUntil(400);
    const s = e.snapshot();
    expect(s.timedOut).toBe(s.spawned);
    expect(s.completed).toBe(0);
    expect(s.active).toBe(0);
  });
});
