// Milestone 5 acceptance: lane assignment, lane changes (mandatory, MOBIL,
// the passing-lane law, lane drops), the five vehicle types, and the exact
// per-generator vehicle mix.
import { describe, expect, it } from 'vitest';
import { laneMaps, laneSpans, laneTurns, laneUse } from '../../src/sim/network/lanes.js';
import { TYPE_ORDER } from '../../src/sim/engine.js';
import { before, cfg, cross, crossings, engineFor, inLink, laneDrop, outLink, run, straight } from '../fixtures/canned.js';

const MIX = cfg.defaultVehicleMixPercent;
const gen = (id, link, count, opts = {}) => ({
  id, name: id, link, s: 30, enabled: true,
  timing: { start: 0, stop: 900, count, unit: 'hour', series: null, mix: MIX, ...opts },
});

/** Tiny network for the lane tables: link 0 with the given lanes, a movement per turn. */
function fan(lanes, turnLanes = null, outLanes = {}) {
  const turns = ['right', 'through', 'left', 'uturn'];
  const links = [{ id: 0, lanes, turnLanes }, ...turns.map((t, i) => ({ id: i + 1, lanes: outLanes[t] ?? 1, turnLanes: null }))];
  const movements = turns.map((turn, i) => ({ id: i, from: 0, to: i + 1, turn }));
  return { links, movements };
}
const sets = (use) => use.map((s) => [...s].sort());

describe('lane use and lane maps', () => {
  it('without turn:lanes: the right lane turns right, the left lane turns left; all go through', () => {
    const net = fan(3);
    expect(sets(laneUse(net)[0])).toEqual([['right', 'through'], ['through'], ['left', 'through', 'uturn']]);
    const maps = laneMaps(net, laneUse(net)).map((m) => Array.from(m));
    expect(maps[0]).toEqual([0, -1, -1]); // right: from the right lane
    expect(maps[1]).toEqual([0, -1, -1]); // through into one lane: the others must merge first
    expect(maps[2]).toEqual([-1, -1, 0]); // left: from the left lane
  });

  it('honors turn:lanes (listed left to right)', () => {
    const net = fan(2, [['left', 'reverse'], ['through', 'right']], { through: 2 });
    expect(sets(laneUse(net)[0])).toEqual([['right', 'through'], ['left', 'uturn']]);
    const maps = laneMaps(net, laneUse(net)).map((m) => Array.from(m));
    expect(maps[1]).toEqual([0, -1]); // through only from the right lane
    expect(maps[2]).toEqual([-1, 0]);
  });

  it('falls back to the default when turn:lanes misses a movement', () => {
    const net = fan(2, [['through'], ['through']]);
    expect(sets(laneUse(net)[0])).toEqual([['right', 'through'], ['left', 'through', 'uturn']]);
  });

  it('maps a turn into the nearest lane, through traffic lane for lane, and lets it spread into added lanes', () => {
    const net = fan(2, null, { through: 3, left: 2 });
    const use = laneUse(net);
    const maps = laneMaps(net, use);
    expect(Array.from(maps[1])).toEqual([0, 1]);
    expect(Array.from(maps[2])).toEqual([-1, 1]); // left turn ends in the left lane
    const sp = laneSpans(net, maps)[1];
    expect([Array.from(sp.lo), Array.from(sp.hi)]).toEqual([[0, 1], [0, 2]]);
  });

  it('treats the only way on (a bend) as through', () => {
    const net = { links: [{ id: 0, lanes: 2 }, { id: 1, lanes: 2 }], movements: [{ id: 0, from: 0, to: 1, turn: 'left' }] };
    expect(laneTurns(net)).toEqual(['through']);
    expect(Array.from(laneMaps(net, laneUse(net))[0])).toEqual([0, 1]);
  });
});

describe('lane assignment before intersections', () => {
  // N-S road with two lanes each way crossing a one-lane E-W road.
  const { net, c } = cross({ ns: { highway: 'primary', maxspeed: '30 mph', lanes: '4' } });

  it('a left turner starting in the right lane moves to the left lane, and a right turner to the right lane', () => {
    const e = engineFor(net, []);
    const L = inLink(net, c, 'S');
    expect(L.lanes).toBe(2);
    const left = e.addVehicle({ link: L.id, lane: 0, s: before(L, 160), speed: 10, route: [outLink(net, c, 'W').id], f: 1 });
    const right = e.addVehicle({ link: L.id, lane: 1, s: before(L, 130), speed: 10, route: [outLink(net, c, 'E').id], f: 1 });
    run(e, 40);
    const byVeh = Object.fromEntries(crossings(e).map((x) => [x.veh, x]));
    expect(byVeh[left]).toMatchObject({ lane: 1, turn: 'left' });
    expect(byVeh[right]).toMatchObject({ lane: 0, turn: 'right' });
  });

  it('with random turns from generators, every vehicle crosses from a lane that serves its turn', () => {
    const gens = net.links.filter((l) => net.nodes[l.from].kind === 'boundary').map((l, i) => gen(`g${i}`, l.id, 500));
    const e = engineFor(net, [], { generators: gens });
    run(e, 900, () => {
      for (const v of e.vehicles) expect(v.lane).toBeLessThan(net.links[v.link].lanes); // never an oncoming lane
    });
    const cr = crossings(e).filter((x) => net.links[x.link].lanes === 2);
    expect(cr.length).toBeGreaterThan(100);
    const mid = (x) => net.movements.find((m) => m.from === x.link && m.to === x.out).id;
    for (const x of cr) expect(e.laneMap[mid(x)][x.lane]).toBeGreaterThanOrEqual(0);
    expect(cr.some((x) => x.turn === 'left' && x.lane === 1)).toBe(true);
    expect(cr.some((x) => x.turn === 'right' && x.lane === 0)).toBe(true);
    expect(e.statistics().laneChanges).toBeGreaterThan(10);
  });
});

describe('discretionary lane changes (MOBIL)', () => {
  it('a faster vehicle overtakes a slow one by changing lanes', () => {
    const { net, link } = straight(2);
    const e = engineFor(net, []);
    const slow = e.addVehicle({ link: link.id, lane: 0, s: 80, speed: 10, route: [], f: 0.5 });
    const fast = e.addVehicle({ link: link.id, lane: 0, s: 10, speed: 20, route: [], f: 1 });
    let passed = false;
    run(e, 20, () => {
      const a = e.vehicle(slow);
      const b = e.vehicle(fast);
      if (a && (!b || b.s > a.s)) passed = true;
    });
    expect(passed).toBe(true);
    expect(e.statistics().laneChanges).toBeGreaterThanOrEqual(1);
  });

  it('does not change lanes for nothing', () => {
    const { net, link } = straight(2);
    const e = engineFor(net, []);
    e.addVehicle({ link: link.id, lane: 1, s: 20, speed: 15, route: [], f: 1 });
    e.addVehicle({ link: link.id, lane: 0, s: 60, speed: 15, route: [], f: 1 });
    run(e, 12);
    expect(e.statistics().laneChanges).toBe(0);
  });
});

describe('rule 1: passing-lane law', () => {
  it('a vehicle in the left lane being overtaken moves right', () => {
    const { net, link } = straight(2);
    const e = engineFor(net, []);
    const slow = e.addVehicle({ link: link.id, lane: 1, s: 60, speed: 14, route: [], f: 0.7 });
    e.addVehicle({ link: link.id, lane: 1, s: 10, speed: 22, route: [], f: 1.2 });
    let movedAt = Infinity;
    run(e, 10, () => { if (e.vehicle(slow)?.lane === 0 && movedAt === Infinity) movedAt = e.simTime; });
    expect(movedAt).toBeLessThan(5);
  });

  it('stays in the left lane when nobody is overtaking', () => {
    const { net, link } = straight(2);
    const e = engineFor(net, []);
    const slow = e.addVehicle({ link: link.id, lane: 1, s: 60, speed: 14, route: [], f: 0.7 });
    run(e, 10);
    expect(e.vehicle(slow).lane).toBe(1);
  });

  it('except to turn left', () => {
    const { net, c } = cross({ ns: { highway: 'primary', maxspeed: '30 mph', lanes: '4' } });
    const e = engineFor(net, []);
    const L = inLink(net, c, 'S');
    const slow = e.addVehicle({ link: L.id, lane: 1, s: before(L, 120), speed: 8, route: [outLink(net, c, 'W').id], f: 0.7 });
    e.addVehicle({ link: L.id, lane: 1, s: before(L, 160), speed: 13, route: [outLink(net, c, 'N').id], f: 1.2 });
    run(e, 30);
    expect(crossings(e, slow)[0]).toMatchObject({ lane: 1, turn: 'left' });
    expect(e.events.filter((x) => x.type === 'cross').length).toBe(2);
  });
});

describe('rule 11: lane drop', () => {
  it('vehicles in the ending lane merge into the through lane; nobody overlaps or is stuck', () => {
    const { net, up, down } = laneDrop();
    const e = engineFor(net, [], { generators: [gen('g', up.id, 1200, { stop: 600 })] });
    let minA = 0;
    run(e, 900, () => { for (const v of e.vehicles) minA = Math.min(minA, v.a); });
    const st = e.statistics();
    expect(st.generators[0].inserted).toBe(st.generators[0].scheduled);
    expect(st.completed).toBe(st.spawned);
    expect(st.laneChanges).toBeGreaterThan(20);
    expect(minA).toBeGreaterThanOrEqual(-cfg.idm.maxBrakingMps2);
    expect(down.lanes).toBe(1);
  });

  it('the merging vehicle yields: the through vehicle beside it does not have to brake hard', () => {
    const { net, up, down } = laneDrop();
    const e = engineFor(net, []);
    const through = e.addVehicle({ link: up.id, lane: 0, s: 100, speed: 15, route: [down.id], f: 1 });
    const merger = e.addVehicle({ link: up.id, lane: 1, s: 101, speed: 15, route: [down.id], f: 1 });
    let minA = 0;
    run(e, 30, () => { const v = e.vehicle(through); if (v) minA = Math.min(minA, v.a); });
    expect(minA).toBeGreaterThanOrEqual(-cfg.laneChange.mobilSafeDecelMps2);
    expect(e.statistics().completed).toBe(2);
    expect(e.vehicle(merger)).toBeNull();
  });
});

describe('vehicle types', () => {
  it('trucks and buses accelerate more slowly than cars', () => {
    const { net, link } = straight(1, '55 mph');
    const speed = {};
    for (const type of TYPE_ORDER) {
      const e = engineFor(net, []);
      const id = e.addVehicle({ type, link: link.id, lane: 0, s: 25, speed: 0, route: [], f: 1 });
      e.runUntil(6);
      speed[type] = e.vehicle(id).v;
    }
    for (const t of ['singleUnitTruck', 'tractorTrailer', 'bus']) expect(speed[t]).toBeLessThan(speed.car);
    expect(speed.car).toBeGreaterThan(speed.pickup);
  });

  it('each generator inserts its per-type counts within one vehicle of its percentages', () => {
    const { net, link } = straight(2);
    const mixes = [
      { car: 50.5, pickup: 20.2, singleUnitTruck: 10.1, tractorTrailer: 9.6, bus: 9.6 },
      { car: 33.3, pickup: 33.3, singleUnitTruck: 0, tractorTrailer: 0, bus: 33.4 },
    ];
    const gens = mixes.map((mix, i) => ({ ...gen(`g${i}`, link.id, 397, { mix, stop: 1800 }), s: 30 + 150 * i }));
    const e = engineFor(net, [], { generators: gens });
    e.runUntil(2400);
    const st = e.statistics();
    st.generators.forEach((g, i) => {
      expect(g.inserted).toBe(g.scheduled);
      for (const t of TYPE_ORDER) expect(Math.abs((g.byType[t] ?? 0) - (g.inserted * mixes[i][t]) / 100)).toBeLessThanOrEqual(1);
    });
  });
});

describe('generator lane choice', () => {
  it('spreads inserted vehicles over the lanes', () => {
    const { net, link } = straight(3);
    const e = engineFor(net, [], { generators: [gen('g', link.id, 1800, { stop: 600 })] });
    const lanes = [0, 0, 0];
    const seen = new Set();
    run(e, 600, () => {
      for (const v of e.vehicles) if (!seen.has(v.id)) { seen.add(v.id); lanes[v.lane]++; }
    });
    for (const n of lanes) expect(n).toBeGreaterThan(seen.size * 0.15);
  });

  it('is the same for the same seed', () => {
    const { net, link } = straight(2);
    const make = () => engineFor(net, [], { generators: [gen('g', link.id, 1800, { stop: 300 })] });
    const a = make();
    const b = make();
    a.runUntil(300);
    b.runUntil(300);
    expect(a.vehicleState()).toEqual(b.vehicleState());
  });
});
