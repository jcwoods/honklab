// Milestone 4 acceptance: every Georgia rule of spec section 6 has a scenario
// test on a canned network (4-way signal, T with stop, 4-way stop,
// roundabout, plus uncontrolled, one-way and merge networks). Every run
// checks each step that no vehicles overlap, no two vehicles hold
// conflicting claims inside a junction, and no vehicle creeps past a stop
// line without permission.
import { describe, expect, it } from 'vitest';
import { makeDevice, initDevices } from '../../src/sim/devices/devices.js';
import { moveKey, signalState } from '../../src/sim/devices/signal.js';
import {
  before, cfg, cross, crossTime, crossings, engineFor, illegalCrossings, inLink, merge, oneWayCross, outLink,
  pathTo, roundabout, run, straight, tee,
} from '../fixtures/canned.js';

const MIX = cfg.defaultVehicleMixPercent;
const V30 = 13.4112; // 30 mph in m/s

/** Add a car on the approach from `from`, d meters before the line, heading out toward `to`. */
function car(e, node, from, to, d, speed, type = 'car') {
  const L = inLink(e.net, node, from);
  return e.addVehicle({ type, link: L.id, s: before(L, d), speed, route: [outLink(e.net, node, to).id], f: 1 });
}

/** Signal at node c with the default plan, optionally edited. */
function signal(net, c, edit) {
  const d = makeDevice(net, cfg, 'signal', c, 0);
  edit?.(d.plan, (from) => inLink(net, c, from).id);
  return [d];
}

/** Sign device at node c: controls per approach side, e.g. { S: 'stop' } (others 'none'). */
function signs(net, c, controls, extra = {}) {
  const d = makeDevice(net, cfg, 'stop', c, 0);
  for (const a of d.approaches) {
    const side = ['N', 'S', 'E', 'W'].find((s) => { try { return inLink(net, c, s).id === a.link; } catch { return false; } });
    a.control = controls[side] ?? 'none';
    Object.assign(a, extra[side] ?? {});
  }
  return [d];
}

/** Lowest speed a vehicle reaches while still before the node. */
function minSpeedBefore(e, id, seconds) {
  let min = Infinity;
  run(e, seconds, () => {
    const v = e.vehicle(id);
    if (v && e.net.links[v.link].to !== -1 && crossTime(e, id) === Infinity) min = Math.min(min, v.v);
  });
  return min;
}

/** Generators on every link that enters from the region boundary. */
function boundaryGens(net, perHour, stop = 900) {
  return net.links.filter((l) => net.nodes[l.from].kind === 'boundary').map((l, i) => ({
    id: `g${i}`, name: `g${i}`, link: l.id, s: 30, enabled: true,
    timing: { start: 0, stop, count: perHour, unit: 'hour', series: null, mix: MIX },
  }));
}

describe('rule 1: drive on the right', () => {
  it('draws vehicles in the right-hand lane of their direction', () => {
    const { net, c } = cross();
    const e = engineFor(net, []);
    car(e, c, 'W', 'E', 100, 10); // eastbound: right-hand side is south (y < 0)
    car(e, c, 'E', 'W', 100, 10); // westbound: north
    const buf = e.renderBuffer();
    expect(buf[1]).toBeLessThan(0);
    expect(buf[8 + 1]).toBeGreaterThan(0);
  });
  // More cases (turning left, nobody overtaking) in lanes.test.js.
  it('passing-lane law: a vehicle in the left lane being overtaken moves right', () => {
    const { net, link } = straight(2);
    const e = engineFor(net, []);
    const slow = e.addVehicle({ link: link.id, lane: 1, s: 60, speed: 14, route: [], f: 0.7 });
    e.addVehicle({ link: link.id, lane: 1, s: 10, speed: 22, route: [], f: 1.2 });
    run(e, 5);
    expect(e.vehicle(slow).lane).toBe(0);
  });
});

describe('4-way signal', () => {
  const { net, c } = cross();

  it('rule 2: green proceeds without stopping', () => {
    const e = engineFor(net, signal(net, c));
    const a = car(e, c, 'S', 'N', 120, V30);
    expect(minSpeedBefore(e, a, 20)).toBeGreaterThan(V30 * 0.9);
    expect(crossings(e, a)[0]).toMatchObject({ color: 'green', control: 'signal' });
  });

  it('rule 2: green yields to a vehicle still in the intersection', () => {
    // East/west yellow starts at t = 0. A slow tractor-trailer that cannot
    // stop enters on yellow and is still crossing when north/south turns
    // green at t = 6; the waiting northbound car goes only once it clears.
    const e = engineFor(net, signal(net, c, (p) => { p.offset = -66; }));
    const truck = car(e, c, 'W', 'E', 0.2, 1.5, 'tractorTrailer');
    const a = car(e, c, 'S', 'N', 0.5, 0);
    run(e, 30);
    const cleared = e.events.find((x) => x.type === 'clear' && x.veh === truck && x.node === c).t;
    expect(cleared).toBeGreaterThan(6);
    expect(crossings(e, truck)[0]).toMatchObject({ color: 'yellow', yellowGo: true });
    expect(crossTime(e, a)).toBeGreaterThanOrEqual(cleared);
    expect(illegalCrossings(e)).toEqual([]);
  });

  it('rule 3: on yellow, stops if it can do so comfortably, otherwise proceeds', () => {
    const e = engineFor(net, signal(net, c, (p) => { p.offset = -30; })); // N/S yellow at t = 0
    const far = car(e, c, 'S', 'N', 60, V30); // needs 36 m to stop at 2.5 m/s²: stops
    const near = car(e, c, 'N', 'S', 12, V30); // cannot stop in 12 m: goes
    run(e, 60);
    expect(crossings(e, near)[0]).toMatchObject({ color: 'yellow', yellowGo: true });
    expect(crossTime(e, near)).toBeLessThan(4);
    expect(crossTime(e, far)).toBeGreaterThanOrEqual(42); // next north/south green
    expect(e.events.some((x) => x.type === 'stop' && x.veh === far)).toBe(true);
    expect(illegalCrossings(e)).toEqual([]);
  });

  it('rule 4: stops on red and stays behind the stop line (rule 12)', () => {
    const e = engineFor(net, signal(net, c)); // east/west red until t = 36
    const a = car(e, c, 'E', 'W', 50, V30);
    const L = inLink(net, c, 'E');
    let maxS = 0;
    run(e, 34, () => { const v = e.vehicle(a); if (v && v.link === L.id) maxS = Math.max(maxS, v.s); });
    expect(maxS).toBeLessThanOrEqual(before(L, 0));
    expect(crossTime(e, a)).toBe(Infinity);
    run(e, 10);
    expect(crossTime(e, a)).toBeGreaterThanOrEqual(36);
  });

  it('rule 4: right turn on red after a full stop', () => {
    const e = engineFor(net, signal(net, c));
    const a = car(e, c, 'W', 'S', 40, 10);
    run(e, 30);
    const x = crossings(e, a)[0];
    expect(x).toMatchObject({ color: 'red', turnOnRed: true, turn: 'right' });
    expect(x.stoppedFor).toBeGreaterThanOrEqual(cfg.stopSign.minStopSeconds);
  });

  it('rule 4: right turn on red yields to cross traffic', () => {
    const e = engineFor(net, signal(net, c));
    const rtor = car(e, c, 'W', 'S', 0.5, 0);
    const sb = car(e, c, 'N', 'S', 60, V30); // green, about 4.5 s away
    run(e, 30);
    expect(crossTime(e, rtor)).toBeGreaterThan(crossTime(e, sb));
    expect(crossTime(e, rtor)).toBeLessThan(30);
    expect(illegalCrossings(e)).toEqual([]);
  });

  it('rule 4: "no turn on red" makes the right turn wait for green', () => {
    const e = engineFor(net, signal(net, c, (p, side) => { p.approaches[side('W')].turnOnRed = false; }));
    const a = car(e, c, 'W', 'S', 0.5, 0);
    run(e, 45);
    expect(crossTime(e, a)).toBeGreaterThanOrEqual(36);
    expect(crossings(e, a)[0].color).toBe('green');
  });

  it('rule 4: no left turn on red from a two-way street', () => {
    const e = engineFor(net, signal(net, c, (p) => { p.offset = -36; })); // N/S red until t = 36
    const a = car(e, c, 'S', 'W', 0.5, 0);
    run(e, 45);
    expect(crossTime(e, a)).toBeGreaterThanOrEqual(36);
  });

  it('rule 5: a permissive left yields to oncoming through traffic', () => {
    const e = engineFor(net, signal(net, c));
    const left = car(e, c, 'S', 'W', 0.5, 0);
    const sb = car(e, c, 'N', 'S', 50, V30); // about 3.7 s away: less than the 4.1 s gap
    run(e, 25);
    expect(crossTime(e, left)).toBeGreaterThan(crossTime(e, sb));
    expect(crossTime(e, left)).toBeLessThan(30);
  });

  it('rule 5: a permissive left goes when the oncoming gap is long enough', () => {
    const e = engineFor(net, signal(net, c));
    const left = car(e, c, 'S', 'W', 0.5, 0);
    const sb = car(e, c, 'N', 'S', 170, V30); // about 12.7 s away
    run(e, 25);
    expect(crossTime(e, left)).toBeLessThan(crossTime(e, sb));
  });

  it('rule 5: a protected left goes only during its own phase', () => {
    const devs = signal(net, c, (p, side) => {
      const lefts = [moveKey(side('S'), 'left'), moveKey(side('N'), 'left')];
      p.phases[0].movements = p.phases[0].movements.filter((k) => !lefts.includes(k));
      p.phases.unshift({ green: 10, yellow: 4, allRed: 2, movements: lefts });
      p.approaches[side('S')].leftMode = 'protected';
      p.approaches[side('N')].leftMode = 'protected';
    });
    const plan = devs[0].plan;
    const e = engineFor(net, devs, { seed: 3 });
    const ids = [];
    for (const d of [0.5, 8, 15]) ids.push(car(e, c, 'S', 'W', d, 0));
    for (const d of [20, 60, 100, 140]) car(e, c, 'N', 'S', d, V30);
    run(e, 120);
    for (const id of ids) {
      const x = crossings(e, id)[0];
      expect(x).toBeDefined();
      const st = signalState(plan, x.t - 0.1);
      expect(st.phase === 0 || x.yellowGo).toBe(true);
      expect(['green', 'yellow']).toContain(x.color);
    }
    expect(illegalCrossings(e)).toEqual([]);
  });

  it('runs mixed random traffic for 15 minutes with no red-light running or collisions', () => {
    const e = engineFor(net, signal(net, c), { generators: boundaryGens(net, 300), seed: 11 });
    run(e, 1500);
    expect(e.stats.spawned).toBeGreaterThan(250);
    expect(e.vehicles).toHaveLength(0);
    expect(illegalCrossings(e)).toEqual([]);
    expect(crossings(e).some((x) => x.turnOnRed)).toBe(true);
  });
});

describe('left turn on red, one-way to one-way', () => {
  const { net, c } = oneWayCross();

  it('rule 4: allowed after a full stop from a one-way onto a one-way to the left', () => {
    const e = engineFor(net, signal(net, c, (p) => { p.offset = -36; })); // northbound red until t = 36
    const a = car(e, c, 'S', 'W', 0.5, 0);
    run(e, 20);
    expect(crossings(e, a)[0]).toMatchObject({ color: 'red', turnOnRed: true, turn: 'left' });
  });

  it('rule 4: not when the signal disallows left on red', () => {
    const e = engineFor(net, signal(net, c, (p) => { p.offset = -36; p.leftOnRed = false; }));
    const a = car(e, c, 'S', 'W', 0.5, 0);
    run(e, 45);
    expect(crossTime(e, a)).toBeGreaterThanOrEqual(36);
  });
});

describe('T with stop sign on the minor road', () => {
  const { net, c } = tee();
  const twoWay = (extra) => signs(net, c, { S: 'stop' }, extra);

  it('rule 6: full stop for at least the minimum time, then goes when clear', () => {
    const e = engineFor(net, twoWay());
    const a = car(e, c, 'S', 'E', 40, 10);
    run(e, 30);
    const x = crossings(e, a)[0];
    expect(x).toMatchObject({ control: 'stop' });
    expect(x.stoppedFor).toBeGreaterThanOrEqual(cfg.stopSign.minStopSeconds - 1e-9);
    expect(x.stoppedFor).toBeLessThan(cfg.stopSign.minStopSeconds + 1.0); // plus rolling up to the line
  });

  it('rule 6: honors an edited minimum stop time', () => {
    const e = engineFor(net, twoWay({ S: { minStop: 3 } }));
    const a = car(e, c, 'S', 'E', 40, 10);
    run(e, 30);
    expect(crossings(e, a)[0].stoppedFor).toBeGreaterThanOrEqual(3 - 1e-9);
  });

  it('rule 6: waits for an acceptable gap in major-road traffic', () => {
    const e = engineFor(net, twoWay());
    const minor = car(e, c, 'S', 'E', 0.5, 0);
    const major = car(e, c, 'W', 'E', 60, V30); // about 4.5 s away: less than 6.2 s
    run(e, 30);
    expect(crossTime(e, minor)).toBeGreaterThan(crossTime(e, major));
    expect(minSpeedBefore(e, major, 0)).toBeGreaterThan(0);
  });

  it('rule 6: goes ahead of a major-road vehicle that is far enough away', () => {
    const e = engineFor(net, twoWay());
    const minor = car(e, c, 'S', 'E', 0.5, 0);
    const major = car(e, c, 'W', 'E', 170, V30); // about 12.6 s away
    run(e, 30);
    expect(crossTime(e, minor)).toBeLessThan(crossTime(e, major));
  });

  it('rule 6: the major road does not stop', () => {
    const e = engineFor(net, twoWay());
    const major = car(e, c, 'W', 'E', 100, V30);
    car(e, c, 'S', 'W', 0.5, 0);
    expect(minSpeedBefore(e, major, 20)).toBeGreaterThan(V30 * 0.9);
  });

  it('rule 6: keeps the start-up gap between vehicles leaving the same approach', () => {
    const e = engineFor(net, twoWay({ S: { startupGap: 6 } }));
    const a = car(e, c, 'S', 'E', 0.5, 0);
    const b = car(e, c, 'S', 'E', 8, 0);
    run(e, 40);
    expect(crossTime(e, b) - crossTime(e, a)).toBeGreaterThanOrEqual(6 - 1e-9);
  });

  it('rule 5/9: a left turn from the major road yields to oncoming traffic', () => {
    const e = engineFor(net, twoWay());
    const left = car(e, c, 'E', 'S', 0.5, 0);
    const oncoming = car(e, c, 'W', 'E', 50, V30); // about 3.7 s: less than 4.1 s
    run(e, 30);
    expect(crossTime(e, left)).toBeGreaterThan(crossTime(e, oncoming));
  });

  it('runs random traffic with no stop-sign violations or collisions', () => {
    const e = engineFor(net, twoWay(), { generators: boundaryGens(net, 250), seed: 5 });
    run(e, 1500);
    expect(e.stats.spawned).toBeGreaterThan(150);
    expect(e.vehicles).toHaveLength(0);
    expect(illegalCrossings(e)).toEqual([]);
  });
});

describe('yield sign on the minor road', () => {
  const { net, c } = tee();
  const yieldSign = () => signs(net, c, { S: 'yield' });

  it('rule 8: slows but does not stop when nothing conflicts', () => {
    const e = engineFor(net, yieldSign());
    const a = car(e, c, 'S', 'E', 80, 10);
    expect(minSpeedBefore(e, a, 30)).toBeGreaterThan(2);
    expect(e.events.some((x) => x.type === 'stop' && x.veh === a)).toBe(false);
    expect(crossings(e, a)[0].control).toBe('yield');
  });

  it('rule 8: gives way to conflicting traffic, stopping only if needed', () => {
    const e = engineFor(net, yieldSign());
    const a = car(e, c, 'S', 'E', 30, 8);
    const major = car(e, c, 'W', 'E', 70, V30);
    run(e, 30);
    expect(crossTime(e, a)).toBeGreaterThan(crossTime(e, major));
  });
});

describe('4-way stop', () => {
  const { net, c } = cross({ ns: { highway: 'residential' }, ew: { highway: 'residential' } });
  const allWay = () => [makeDevice(net, cfg, 'stop', c, 0)];

  it('rule 7: the first to stop goes first', () => {
    const e = engineFor(net, allWay());
    const first = car(e, c, 'S', 'N', 0.5, 0);
    const second = car(e, c, 'E', 'W', 30, 8); // on the first one's right, but arrives later
    run(e, 30);
    expect(crossTime(e, first)).toBeLessThan(crossTime(e, second));
  });

  it('rule 7: stopping together, the vehicle on the right goes first', () => {
    const e = engineFor(net, allWay());
    const a = car(e, c, 'S', 'N', 20, 8);
    const right = car(e, c, 'E', 'W', 20, 8); // eastern approach is on the northbound car's right
    run(e, 30);
    const sa = e.events.find((x) => x.type === 'stop' && x.veh === a).t;
    const sr = e.events.find((x) => x.type === 'stop' && x.veh === right).t;
    expect(Math.abs(sa - sr)).toBeLessThanOrEqual(cfg.intersection.stopTieSeconds);
    expect(crossTime(e, right)).toBeLessThan(crossTime(e, a));
  });

  it('rule 7: stopping together, straight goes before an opposing left', () => {
    const e = engineFor(net, allWay());
    const left = car(e, c, 'S', 'W', 20, 8);
    const straight = car(e, c, 'N', 'S', 20, 8);
    run(e, 30);
    expect(crossTime(e, straight)).toBeLessThan(crossTime(e, left));
  });

  it('rule 7: four vehicles stopping together all get through (no standoff)', () => {
    const e = engineFor(net, allWay());
    const ids = [car(e, c, 'S', 'N', 20, 8), car(e, c, 'N', 'S', 20, 8), car(e, c, 'E', 'W', 20, 8), car(e, c, 'W', 'E', 20, 8)];
    run(e, 60);
    for (const id of ids) expect(crossTime(e, id)).toBeLessThan(40);
    expect(illegalCrossings(e)).toEqual([]);
  });

  it('runs random traffic with no violations or collisions', () => {
    const e = engineFor(net, allWay(), { generators: boundaryGens(net, 150), seed: 8 });
    run(e, 1800);
    expect(e.stats.spawned).toBeGreaterThan(100);
    expect(e.vehicles).toHaveLength(0);
    expect(illegalCrossings(e)).toEqual([]);
  });
});

describe('flashing signal', () => {
  const { net, c } = tee();
  const flash = () => [makeDevice(net, cfg, 'flashing', c, 0)];

  it('flashing red stops the minor road like a stop sign; flashing yellow does not stop', () => {
    const e = engineFor(net, flash());
    const minor = car(e, c, 'S', 'E', 40, 10);
    const major = car(e, c, 'E', 'W', 150, V30);
    run(e, 30);
    expect(crossings(e, minor)[0].stoppedFor).toBeGreaterThanOrEqual(cfg.stopSign.minStopSeconds - 1e-9);
    expect(e.events.some((x) => x.type === 'stop' && x.veh === major)).toBe(false);
  });
});

describe('uncontrolled intersection', () => {
  const { net, c } = cross({ ns: { highway: 'residential' }, ew: { highway: 'residential' } });

  it('rule 9: yields to a vehicle already in the intersection', () => {
    const e = engineFor(net, []);
    const truck = car(e, c, 'S', 'N', 0.2, 1.5, 'tractorTrailer');
    const b = car(e, c, 'W', 'E', 25, 7);
    run(e, 30);
    const cleared = e.events.find((x) => x.type === 'clear' && x.veh === truck).t;
    expect(crossTime(e, b)).toBeGreaterThanOrEqual(cleared);
  });

  it('rule 9: arriving together, yields to the vehicle on the right', () => {
    const e = engineFor(net, []);
    const a = car(e, c, 'S', 'N', 40, 8);
    const right = car(e, c, 'E', 'W', 40, 8);
    run(e, 30);
    expect(crossTime(e, right)).toBeLessThan(crossTime(e, a));
  });

  it('rule 9: the first to arrive goes first', () => {
    const e = engineFor(net, []);
    const a = car(e, c, 'S', 'N', 15, 8);
    const right = car(e, c, 'E', 'W', 60, 8);
    run(e, 30);
    expect(crossTime(e, a)).toBeLessThan(crossTime(e, right));
  });

  it('rule 9: a left turn yields to oncoming traffic', () => {
    const e = engineFor(net, []);
    const left = car(e, c, 'S', 'W', 35, 8); // arrives slightly first
    const oncoming = car(e, c, 'N', 'S', 40, 8);
    run(e, 30);
    expect(crossTime(e, oncoming)).toBeLessThan(crossTime(e, left));
  });

  it('runs random traffic with no collisions', () => {
    const e = engineFor(net, [], { generators: boundaryGens(net, 200), seed: 4 });
    run(e, 1500);
    expect(e.vehicles).toHaveLength(0);
    expect(illegalCrossings(e)).toEqual([]);
  });
});

describe('roundabout', () => {
  const { net, entry } = roundabout();
  const devices = initDevices(net, cfg);

  it('is imported as a roundabout device', () => expect(devices.map((d) => d.type)).toEqual(['roundabout']));

  it('rule 10: circulates counter-clockwise', () => {
    for (const l of net.links.filter((x) => net.edges[x.edge].roundabout)) {
      const a = net.nodes[l.from];
      const b = net.nodes[l.to];
      expect(a.x * b.y - a.y * b.x).toBeGreaterThan(0); // turning left around the center
    }
    const e = engineFor(net, devices);
    const from = inLink(net, entry.S, 'S');
    const to = outLink(net, entry.W, 'W');
    const id = e.addVehicle({ link: from.id, s: 100, speed: 8, route: pathTo(net, from.id, to.id), f: 1 });
    run(e, 60);
    expect(crossings(e, id).map((x) => x.node)).toEqual([entry.S, entry.E, entry.N, entry.W]);
  });

  it('rule 10: entering vehicles yield to circulating vehicles', () => {
    const e = engineFor(net, devices);
    const ring = net.links.find((l) => net.edges[l.edge].roundabout && l.to === entry.E);
    const circ = e.addVehicle({ link: ring.id, s: before(ring, 15), speed: 7, route: pathTo(net, ring.id, outLink(net, entry.N, 'N').id), f: 1 });
    const enter = car(e, entry.E, 'E', 'E', 0.5, 0);
    e.vehicle(enter).route = pathTo(net, inLink(net, entry.E, 'E').id, outLink(net, entry.N, 'N').id);
    run(e, 30);
    expect(crossTime(e, circ, entry.E)).toBeLessThan(crossTime(e, enter, entry.E));
    expect(crossings(e, enter)[0].control).toBe('enter');
  });

  it('rule 10: circulating vehicles do not stop for entering ones', () => {
    const e = engineFor(net, devices);
    const ring = net.links.find((l) => net.edges[l.edge].roundabout && l.to === entry.E);
    const circ = e.addVehicle({ link: ring.id, s: before(ring, 20), speed: 7, route: pathTo(net, ring.id, outLink(net, entry.N, 'N').id), f: 1 });
    const arm = inLink(net, entry.E, 'E');
    e.addVehicle({ link: arm.id, s: before(arm, 10), speed: 6, route: pathTo(net, arm.id, outLink(net, entry.N, 'N').id), f: 1 });
    expect(minSpeedBefore(e, circ, 20)).toBeGreaterThan(3);
  });

  it('runs random traffic with no collisions and drains', () => {
    const e = engineFor(net, devices, { generators: boundaryGens(net, 300), seed: 2 });
    run(e, 1500);
    expect(e.stats.spawned).toBeGreaterThan(250);
    expect(e.vehicles).toHaveLength(0);
    expect(illegalCrossings(e)).toEqual([]);
  });
});

describe('merge', () => {
  const { net, m } = merge();
  const main = net.links.find((l) => l.to === m && net.edges[l.edge].highway === 'primary');
  const ramp = net.links.find((l) => l.to === m && net.edges[l.edge].highway === 'primary_link');
  const out = net.links.find((l) => l.from === m);
  const add = (e, L, d, speed) => e.addVehicle({ link: L.id, s: before(L, d), speed, route: [out.id], f: 1 });

  it('rule 11: the merging vehicle yields to through traffic', () => {
    const e = engineFor(net, []);
    const r = add(e, ramp, 40, 10);
    const t = add(e, main, 45, 15);
    run(e, 30);
    expect(crossTime(e, t)).toBeLessThan(crossTime(e, r));
    expect(crossings(e, r)[0].control).toBe('mergeMinor');
  });

  it('rule 11: through traffic does not slow for the merge', () => {
    const e = engineFor(net, []);
    add(e, ramp, 40, 10);
    const t = add(e, main, 60, 15);
    expect(minSpeedBefore(e, t, 20)).toBeGreaterThan(14);
  });

  it('rule 11: merges without stopping when the gap is acceptable', () => {
    const e = engineFor(net, []);
    const r = add(e, ramp, 60, 10);
    add(e, main, 170, 15);
    expect(minSpeedBefore(e, r, 20)).toBeGreaterThan(5);
  });
});

describe('editing devices while running (spec 4)', () => {
  const { net, c } = cross();

  it('signal timing edits take effect at the start of the next cycle', () => {
    const devs = signal(net, c);
    const e = engineFor(net, devs);
    e.runUntil(10);
    const edited = structuredClone(devs);
    edited[0].plan.phases[0].green = 20;
    e.updateDeviceTiming(edited);
    e.runUntil(60);
    expect(e.signalStates()[0]).toMatchObject({ phase: 1, interval: 'green', pending: true }); // old cycle: E/W green 36-66
    e.runUntil(93);
    expect(e.signalStates()[0]).toMatchObject({ phase: 0, interval: 'yellow', pending: false }); // new cycle from t = 72
  });

  it('stop sign edits apply from the next arrival', () => {
    const t = tee();
    const devs = signs(t.net, t.c, { S: 'stop' });
    const e = engineFor(t.net, devs);
    const a = car(e, t.c, 'S', 'E', 0.5, 0);
    run(e, 0.5);
    const edited = structuredClone(devs);
    edited[0].approaches.find((x) => x.control === 'stop').minStop = 5;
    e.updateDeviceTiming(edited);
    const b = car(e, t.c, 'S', 'E', 40, 8);
    run(e, 40);
    expect(crossings(e, a)[0].stoppedFor).toBeLessThan(2); // arrived before the edit
    expect(crossings(e, b)[0].stoppedFor).toBeGreaterThanOrEqual(5 - 1e-9);
  });

  it('a device type change keeps vehicles in place', () => {
    const e = engineFor(net, signal(net, c), { generators: boundaryGens(net, 600) });
    run(e, 60);
    const before = e.vehicleState();
    e.setDevices([makeDevice(net, cfg, 'stop', c, 0)]);
    expect(e.vehicleState()).toEqual(before);
    run(e, 120);
    expect(illegalCrossings(e)).toEqual([]);
  });

  it('reports live signal state: phase, seconds to the next change, color per approach', () => {
    const e = engineFor(net, signal(net, c));
    e.runUntil(12);
    const [s] = e.signalStates();
    expect(s.phase).toBe(0);
    expect(s.interval).toBe('green');
    expect(s.remaining).toBeCloseTo(18, 5);
    expect(s.cycleLength).toBe(72);
    const head = (from) => s.heads.find((h) => h.link === inLink(net, c, from).id).colors;
    expect(head('S')).toEqual({ left: 'green', through: 'green', right: 'green' });
    expect(head('E').through).toBe('red');
  });
});
