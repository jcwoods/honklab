// Unit tests for junction geometry, signal plans and device defaults (milestone 4).
import { describe, expect, it } from 'vitest';
import { junctionExits, movementConflicts, pathsConflict, sideOf, inAngle, outAngle } from '../../src/sim/devices/junction.js';
import {
  cycleLength, defaultSignalPlan, movementColor, moveKey, signalState, validateSignalPlan,
} from '../../src/sim/devices/signal.js';
import { initDevices, isTimingOnlyChange, makeDevice, resetSignalPlan, validateDevice } from '../../src/sim/devices/devices.js';
import { buildNetwork } from '../../src/sim/network/build.js';
import { bboxAround, osm, road } from '../fixtures/synthetic.js';
import { cfg, cross, inLink, outLink, tee } from '../fixtures/canned.js';

const { net, c } = cross();
const mv = (from, to) => net.movements.find((m) => m.node === c && m.from === inLink(net, c, from).id && m.to === outLink(net, c, to).id);
const conflicts = movementConflicts(net);
const conflict = (a, b) => conflicts[a.id].has(b.id);

describe('movement conflicts at a 4-way cross', () => {
  const sN = mv('S', 'N'); const nS = mv('N', 'S'); const eW = mv('E', 'W'); const wE = mv('W', 'E');
  const sW = mv('S', 'W'); const nE = mv('N', 'E'); const sE = mv('S', 'E');

  it('opposing through movements do not conflict', () => {
    expect(conflict(sN, nS)).toBe(false);
    expect(conflict(eW, wE)).toBe(false);
  });
  it('crossing through movements conflict', () => expect(conflict(sN, eW)).toBe(true));
  it('a left turn conflicts with the opposing through movement', () => expect(conflict(sW, nS)).toBe(true));
  it('a right turn merges with the through movement into the same road', () => expect(conflict(sE, wE)).toBe(true));
  it('a right turn does not conflict with the opposing through movement', () => expect(conflict(sE, nS)).toBe(false));
  it('opposing left turns pass without conflict', () => expect(conflict(sW, nE)).toBe(false));
  it('movements from the same approach never conflict', () => expect(conflict(sN, sW)).toBe(false));
  it('conflicts are symmetric', () => {
    for (const m of net.movements) for (const o of conflicts[m.id]) expect(conflicts[o].has(m.id)).toBe(true);
  });
  it('a U-turn conflicts with movements from every other approach', () => {
    const a = { in: 1, out: 2, inA: 90, outA: 88, uturn: true };
    expect(pathsConflict(a, { in: 3, out: 4, inA: 180, outA: 0, uturn: false })).toBe(true);
  });
  it('places inbound lanes counter-clockwise of outbound ones (right-hand traffic)', () => {
    const into = inLink(net, c, 'N'); // southbound, arriving from the north
    const away = outLink(net, c, 'N');
    expect(inAngle(into)).toBeGreaterThan(outAngle(away));
  });
  it('tells which side another approach is on', () => {
    const s = inLink(net, c, 'S');
    expect(sideOf(s, inLink(net, c, 'E'))).toBe('right');
    expect(sideOf(s, inLink(net, c, 'W'))).toBe('left');
    expect(sideOf(s, inLink(net, c, 'N'))).toBe('opposite');
  });
});

describe('junction exits', () => {
  it('lists left, through and right for each approach of a cross', () => {
    const appr = net.links.filter((l) => l.to === c).map((l) => l.id);
    const ex = junctionExits(net, [c], appr, cfg.network.throughAngleDeg);
    for (const a of appr) expect(ex.get(a).map((x) => x.turn).sort()).toEqual(['left', 'right', 'through']);
  });

  it('classifies turns across a divided-road crossing as one junction', () => {
    // A divided N-S road (two one-way carriageways 20 m apart) crossed by a two-way E-W road.
    const fx = osm({
      nodes: { a: [10, -200], b: [10, 0], cN: [10, 200], d: [-10, 200], e: [-10, 0], f: [-10, -200], w: [-200, 0], x: [200, 0] },
      ways: [
        { nodes: ['a', 'b', 'cN'], tags: road('primary', { oneway: 'yes' }) },
        { nodes: ['d', 'e', 'f'], tags: road('primary', { oneway: 'yes' }) },
        { nodes: ['w', 'e', 'b', 'x'], tags: road('secondary') },
      ],
    });
    const n2 = buildNetwork(fx, bboxAround(180), cfg);
    const node = (name) => n2.nodes.find((n) => n.osm === fx.ids.get(name)).id;
    const nodes = [node('b'), node('e')];
    const nb = inLink(n2, node('b'), 'S');
    const ex = junctionExits(n2, nodes, [nb.id], cfg.network.throughAngleDeg).get(nb.id);
    const turnTo = (exit) => ex.find((x) => x.exit === exit)?.turn;
    expect(turnTo(outLink(n2, node('e'), 'W').id)).toBe('left'); // through the median link
    expect(turnTo(outLink(n2, node('b'), 'E').id)).toBe('right');
    expect(turnTo(outLink(n2, node('b'), 'N').id)).toBe('through');
    expect(turnTo(outLink(n2, node('e'), 'S').id)).toBe('uturn');
  });
});

describe('signal plans', () => {
  const appr = net.links.filter((l) => l.to === c).map((l) => l.id);
  const exits = junctionExits(net, [c], appr, cfg.network.throughAngleDeg);
  const plan = defaultSignalPlan(net, cfg, appr, exits);
  const S = inLink(net, c, 'S').id; const N = inLink(net, c, 'N').id;
  const E = inLink(net, c, 'E').id; const W = inLink(net, c, 'W').id;

  it('starts two-phase: north/south, then east/west (spec 4)', () => {
    expect(plan.phases).toHaveLength(2);
    expect(plan.phases[0].movements).toEqual(expect.arrayContaining([moveKey(S, 'through'), moveKey(N, 'left'), moveKey(S, 'right')]));
    expect(plan.phases[0].movements.some((k) => k.startsWith(`${E}:`))).toBe(false);
    expect(plan.phases[1].movements).toEqual(expect.arrayContaining([moveKey(E, 'through'), moveKey(W, 'left')]));
  });

  it('uses the starting timings: 30 s green, 4 s yellow up to 35 mph, 2 s all-red, offset 0', () => {
    expect(plan.phases[0]).toMatchObject({ green: 30, yellow: 4, allRed: 2 });
    expect(plan.offset).toBe(0);
    expect(cycleLength(plan)).toBe(72);
    expect(plan.approaches[S]).toEqual({ turnOnRed: true, leftMode: 'permissive' });
    expect(plan.leftOnRed).toBe(true);
  });

  it('uses a 5 s yellow above 35 mph', () => {
    const fast = cross({ ns: road('primary', { maxspeed: '45 mph' }) });
    const a2 = fast.net.links.filter((l) => l.to === fast.c).map((l) => l.id);
    const p2 = defaultSignalPlan(fast.net, cfg, a2, junctionExits(fast.net, [fast.c], a2, 35));
    expect(p2.phases[0].yellow).toBe(5);
    expect(p2.phases[1].yellow).toBe(4);
  });

  it('steps through green, yellow and all-red per phase, from the offset', () => {
    expect(signalState(plan, 0)).toMatchObject({ phase: 0, interval: 'green', remaining: 30, cycle: 0 });
    expect(signalState(plan, 31)).toMatchObject({ phase: 0, interval: 'yellow' });
    expect(signalState(plan, 35)).toMatchObject({ phase: 0, interval: 'allRed' });
    expect(signalState(plan, 36)).toMatchObject({ phase: 1, interval: 'green' });
    expect(signalState(plan, 72)).toMatchObject({ phase: 0, interval: 'green', cycle: 1 });
    expect(signalState({ ...plan, offset: 10 }, 5)).toMatchObject({ phase: 1, interval: 'yellow', cycle: -1 });
    expect(signalState(plan, 85, 10)).toMatchObject({ phase: 0, interval: 'green', remaining: 27, cycle: 1 });
  });

  it('gives each movement its color, staying green into a phase that also serves it', () => {
    const k = moveKey(S, 'through');
    expect(movementColor(plan, signalState(plan, 1), k)).toBe('green');
    expect(movementColor(plan, signalState(plan, 31), k)).toBe('yellow');
    expect(movementColor(plan, signalState(plan, 35), k)).toBe('red');
    expect(movementColor(plan, signalState(plan, 40), k)).toBe('red');
    const overlap = { ...plan, phases: [plan.phases[0], { ...plan.phases[1], movements: [...plan.phases[1].movements, k] }] };
    expect(movementColor(overlap, signalState(overlap, 31), k)).toBe('green');
  });

  it('accepts the default plan', () => expect(validateSignalPlan(net, plan, exits)).toEqual([]));

  it('flags a movement in no phase', () => {
    const p = structuredClone(plan);
    p.phases[0].movements = p.phases[0].movements.filter((k) => k !== moveKey(S, 'right'));
    expect(validateSignalPlan(net, p, exits).join()).toMatch(/northbound right is in no phase/);
  });

  it('flags two conflicting protected movements in one phase', () => {
    const p = structuredClone(plan);
    p.approaches[S].leftMode = 'protected';
    expect(validateSignalPlan(net, p, exits).join()).toMatch(/protected .*northbound left conflicts with protected .*southbound through/);
    p.phases[1].movements.push(moveKey(S, 'through'));
    expect(validateSignalPlan(net, p, exits).some((m) => m.includes('Phase 2') && m.includes('northbound through'))).toBe(true);
  });

  it('flags zero or negative durations', () => {
    const p = structuredClone(plan);
    p.phases[0].green = 0;
    p.phases[1].allRed = -1;
    const errs = validateSignalPlan(net, p, exits);
    expect(errs).toContain('Phase 1: green time must be more than 0 s.');
    expect(errs).toContain('Phase 2: all-red time must be more than 0 s.');
  });
});

describe('devices', () => {
  it('makes a signal with default phasing at a node', () => {
    const d = makeDevice(net, cfg, 'signal', c, 7);
    expect(d).toMatchObject({ id: 7, type: 'signal', nodes: [c], source: 'user' });
    expect(d.plan.phases).toHaveLength(2);
    expect(validateDevice(net, cfg, d)).toEqual([]);
  });

  it('makes a stop sign on every approach (all-way), with the starting times', () => {
    const d = makeDevice(net, cfg, 'stop', c, 1);
    expect(d.approaches).toHaveLength(4);
    for (const a of d.approaches) expect(a).toMatchObject({ control: 'stop', minStop: 1.0, startupGap: 2.0, criticalGap: null });
  });

  it('makes a flashing signal red on the minor road and yellow on the major road', () => {
    const t = tee();
    const d = makeDevice(t.net, cfg, 'flashing', t.c, 1);
    const color = (from) => d.approaches.find((a) => a.link === inLink(t.net, t.c, from).id).color;
    expect(color('S')).toBe('red');
    expect(color('E')).toBe('yellow');
    expect(color('W')).toBe('yellow');
    const all = makeDevice(net, cfg, 'flashing', c, 2); // equal roads: red everywhere
    expect(all.approaches.every((a) => a.color === 'red')).toBe(true);
  });

  it('turns imported devices into editable ones, listing every approach of a sign', () => {
    const fx = osm({
      nodes: { c: [0, 0, { highway: 'stop', stop: 'minor' }], s: [0, -200], e: [200, 0], w: [-200, 0] },
      ways: [{ nodes: ['w', 'c', 'e'], tags: road('secondary') }, { nodes: ['s', 'c'], tags: road('residential') }],
    });
    const n2 = buildNetwork(fx, bboxAround(180), cfg);
    const [d] = initDevices(n2, cfg);
    expect(d.type).toBe('stop');
    expect(d.approaches).toHaveLength(3);
    expect(d.approaches.filter((a) => a.control === 'stop')).toHaveLength(1);
    expect(d.approaches.filter((a) => a.control === 'none')).toHaveLength(2);
  });

  it('resets a signal to default phasing', () => {
    const d = makeDevice(net, cfg, 'signal', c, 1);
    const edited = structuredClone(d);
    edited.plan.phases.pop();
    expect(resetSignalPlan(net, cfg, edited).plan).toEqual(d.plan);
  });

  it('tells timing edits from structural ones', () => {
    const d = makeDevice(net, cfg, 'signal', c, 1);
    const timing = structuredClone(d);
    timing.plan.phases[0].green = 20;
    timing.plan.offset = 5;
    expect(isTimingOnlyChange(d, timing)).toBe(true);
    const structure = structuredClone(d);
    structure.plan.phases[0].movements.pop();
    expect(isTimingOnlyChange(d, structure)).toBe(false);
    const stop = makeDevice(net, cfg, 'stop', c, 1);
    expect(isTimingOnlyChange(d, stop)).toBe(false);
    const stop2 = structuredClone(stop);
    stop2.approaches[0].minStop = 3;
    expect(isTimingOnlyChange(stop, stop2)).toBe(true);
    stop2.approaches[0].control = 'yield';
    expect(isTimingOnlyChange(stop, stop2)).toBe(false);
  });

  it('validates sign settings', () => {
    const d = makeDevice(net, cfg, 'yield', c, 1);
    d.approaches[0].criticalGap = 0;
    d.approaches[1].minStop = -1;
    expect(validateDevice(net, cfg, d).sort()).toEqual(['Critical gap must be more than 0 s.', 'Minimum stop time must be 0 s or more.']);
  });
});
