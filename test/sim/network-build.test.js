import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildNetwork } from '../../src/sim/network/build.js';
import { bboxAround, fourWay, osm, road } from '../fixtures/synthetic.js';

const cfg = JSON.parse(readFileSync(new URL('../../config/defaults.json', import.meta.url), 'utf8'));
const BB = bboxAround(300);

/** Helpers that look things up by fixture node name. */
function helpers(fx, net) {
  const nodeOf = (name) => net.nodes.find((n) => n.osm === fx.ids.get(name));
  const link = (a, b) => net.links.find((l) => net.nodes[l.from].osm === fx.ids.get(a) && net.nodes[l.to].osm === fx.ids.get(b));
  const moves = (a, via, b) => net.movements.filter((m) => m.from === link(a, via)?.id && m.to === link(via, b)?.id);
  return { nodeOf, link, moves };
}

describe('buildNetwork: 4-way intersection', () => {
  const fx = fourWay({ center: { highway: 'traffic_signals' } });
  const net = buildNetwork(fx, BB, cfg);
  const { nodeOf, link, moves } = helpers(fx, net);

  it('splits both ways at the shared node', () => {
    expect(net.edges).toHaveLength(4);
    expect(net.links).toHaveLength(8);
    expect(nodeOf('c').kind).toBe('intersection');
    expect(nodeOf('n').kind).toBe('deadEnd');
  });

  it('creates left/through/right movements and no U-turns at the junction', () => {
    const at = net.movements.filter((m) => m.node === nodeOf('c').id);
    expect(at).toHaveLength(12);
    expect(at.filter((m) => m.turn === 'uturn')).toHaveLength(0);
    expect(moves('s', 'c', 'e')[0].turn).toBe('right'); // northbound -> east
    expect(moves('s', 'c', 'w')[0].turn).toBe('left');
    expect(moves('s', 'c', 'n')[0].turn).toBe('through');
    expect(moves('e', 'c', 's')[0].turn).toBe('left'); // westbound -> south
  });

  it('allows U-turns at dead ends only', () => {
    expect(moves('c', 'n', 'c')[0].turn).toBe('uturn');
  });

  it('applies class defaults for speed and lanes', () => {
    const ns = net.edges.find((e) => e.highway === 'secondary');
    expect(ns.speed).toBeCloseTo(40 * 0.44704, 6);
    expect(ns.speedSource).toBe('default');
    expect(ns.lanesForward).toBe(cfg.roadClasses.secondary.lanesPerDirection);
  });

  it('attaches the signal to all four approaches', () => {
    expect(net.devices).toHaveLength(1);
    const sig = net.devices[0];
    expect(sig.type).toBe('signal');
    expect(sig.nodes).toEqual([nodeOf('c').id]);
    expect(sig.approaches.sort()).toEqual(['s', 'n', 'e', 'w'].map((a) => link(a, 'c').id).sort());
    expect(net.summary.osmDeviceNodes.traffic_signals).toMatchObject({ raw: 1, onNode: 1, skipped: 0 });
  });
});

describe('buildNetwork: clipping at the region boundary', () => {
  const fx = osm({
    nodes: { a: [-500, 10], b: [0, 10], c: [500, 10] },
    ways: [{ nodes: ['a', 'b', 'c'], tags: road('primary', { maxspeed: '35 mph', lanes: '4' }) }],
  });
  const net = buildNetwork(fx, BB, cfg);

  it('ends the road at the boundary with boundary nodes', () => {
    expect(net.nodes.filter((n) => n.kind === 'boundary')).toHaveLength(2);
    expect(net.edges).toHaveLength(1);
    expect(net.edges[0].length).toBeCloseTo(600, 0);
    expect(net.edges[0].points[0][0]).toBeCloseTo(-300, 0);
  });

  it('has no movements at boundary nodes (vehicles leave there)', () => {
    expect(net.movements).toHaveLength(0);
  });

  it('reads maxspeed in mph and lanes split per direction', () => {
    expect(net.edges[0].speed).toBeCloseTo(35 * 0.44704, 6);
    expect(net.edges[0].lanesForward).toBe(2);
    expect(net.edges[0].lanesBackward).toBe(2);
  });
});

describe('buildNetwork: one-way roads and turn restrictions', () => {
  const base = {
    nodes: { c: [0, 0], n: [0, 100], s: [0, -100], e: [100, 0], w: [-100, 0] },
    ways: [
      { id: 100, nodes: ['s', 'c', 'n'], tags: road('residential', { oneway: 'yes' }) },
      { id: 101, nodes: ['w', 'c', 'e'], tags: road('residential') },
    ],
  };

  it('only creates links in the one-way direction', () => {
    const fx = osm(base);
    const net = buildNetwork(fx, BB, cfg);
    const { link, nodeOf } = helpers(fx, net);
    expect(link('c', 's')).toBeUndefined();
    expect(link('s', 'c')).toBeDefined();
    // No movement may enter the one-way against its direction.
    const into = net.movements.filter((m) => m.node === nodeOf('c').id && net.links[m.to].to === nodeOf('s').id);
    expect(into).toHaveLength(0);
  });

  it('removes a no_left_turn movement', () => {
    const fx = osm({
      ...base,
      relations: [{ tags: { type: 'restriction', restriction: 'no_left_turn' },
        members: [{ type: 'way', ref: '100', role: 'from' }, { type: 'node', ref: 'c', role: 'via' }, { type: 'way', ref: '101', role: 'to' }] }],
    });
    const net = buildNetwork(fx, BB, cfg);
    const { moves } = helpers(fx, net);
    expect(moves('s', 'c', 'w')).toHaveLength(0);
    expect(moves('s', 'c', 'e')).toHaveLength(1);
    expect(net.summary.turnRestrictions.applied).toBe(1);
  });

  it('keeps only the allowed movement for only_straight_on', () => {
    const fx = osm({
      ...base,
      relations: [{ tags: { type: 'restriction', restriction: 'only_straight_on' },
        members: [{ type: 'way', ref: '100', role: 'from' }, { type: 'node', ref: 'c', role: 'via' }, { type: 'way', ref: '100', role: 'to' }] }],
    });
    const net = buildNetwork(fx, BB, cfg);
    const { moves } = helpers(fx, net);
    expect(moves('s', 'c', 'n')).toHaveLength(1);
    expect(moves('s', 'c', 'w')).toHaveLength(0);
    expect(moves('s', 'c', 'e')).toHaveLength(0);
  });

  it('counts via-way restrictions as unsupported', () => {
    const fx = osm({
      ...base,
      relations: [{ tags: { type: 'restriction', restriction: 'no_u_turn' },
        members: [{ type: 'way', ref: '100', role: 'from' }, { type: 'way', ref: '101', role: 'via' }, { type: 'way', ref: '100', role: 'to' }] }],
    });
    const net = buildNetwork(fx, BB, cfg);
    expect(net.summary.turnRestrictions.unsupported).toBe(1);
    expect(net.warnings.join(' ')).toMatch(/turn restriction/);
  });
});

describe('buildNetwork: stop and yield signs', () => {
  // T-junction: major E-W road (way 100), minor road from the south (way 101,
  // drawn northward s -> m -> c).
  const tee = (signTags, signPos = [0, -10]) => osm({
    nodes: { w: [-100, 0], c: [0, 0], e: [100, 0], s: [0, -100], m: [...signPos, signTags] },
    ways: [
      { nodes: ['w', 'c', 'e'], tags: road('secondary') },
      { nodes: ['s', 'm', 'c'], tags: road('residential') },
    ],
  });

  it('snaps a stop sign with direction=forward to the junction approach it faces', () => {
    const fx = tee({ highway: 'stop', direction: 'forward' });
    const net = buildNetwork(fx, BB, cfg);
    const { nodeOf, link } = helpers(fx, net);
    expect(net.devices).toHaveLength(1);
    const d = net.devices[0];
    expect(d).toMatchObject({ type: 'stop', allWay: false, nodes: [nodeOf('c').id] });
    expect(d.approaches).toEqual([{ link: link('s', 'c').id, control: 'stop' }]);
    expect(net.summary.osmDeviceNodes.stop).toMatchObject({ raw: 1, snapped: 1 });
    expect(nodeOf('m')).toBeUndefined(); // not a graph node: the way was not split there
  });

  it('snaps a stop sign without direction to the approach on its side', () => {
    const fx = tee({ highway: 'stop' });
    const net = buildNetwork(fx, BB, cfg);
    const { link } = helpers(fx, net);
    expect(net.devices[0].approaches).toEqual([{ link: link('s', 'c').id, control: 'stop' }]);
  });

  it('a sign farther than the snap distance becomes its own controlled node', () => {
    const fx = tee({ highway: 'stop', direction: 'forward' }, [0, -60]);
    const net = buildNetwork(fx, BB, cfg);
    const { nodeOf, link } = helpers(fx, net);
    expect(nodeOf('m')).toBeDefined();
    expect(net.devices[0].nodes).toEqual([nodeOf('m').id]);
    expect(net.devices[0].approaches).toEqual([{ link: link('s', 'm').id, control: 'stop' }]);
    expect(net.summary.osmDeviceNodes.stop).toMatchObject({ raw: 1, ownNode: 1 });
  });

  it('treats a stop on the junction node with no direction as all-way', () => {
    const fx = fourWay({ center: { highway: 'stop' } });
    const net = buildNetwork(fx, BB, cfg);
    expect(net.devices).toHaveLength(1);
    expect(net.devices[0]).toMatchObject({ type: 'stop', allWay: true });
    expect(net.devices[0].approaches).toHaveLength(4);
    expect(net.summary.allWayStops).toBe(1);
  });

  it('stop=minor on the junction node controls only the minor approaches', () => {
    const fx = fourWay({ center: { highway: 'stop', stop: 'minor' } });
    const net = buildNetwork(fx, BB, cfg);
    const { link } = helpers(fx, net);
    expect(net.devices[0].allWay).toBe(false);
    expect(net.devices[0].approaches.map((a) => a.link).sort()).toEqual([link('e', 'c').id, link('w', 'c').id].sort());
  });

  it('maps give_way to a yield device', () => {
    const fx = tee({ highway: 'give_way', direction: 'forward' });
    const net = buildNetwork(fx, BB, cfg);
    expect(net.devices[0].type).toBe('yield');
    expect(net.devices[0].approaches[0].control).toBe('yield');
    expect(net.summary.yields).toBe(1);
  });

  it('skips a sign facing traffic that leaves the junction on a one-way', () => {
    const fx = osm({
      nodes: { w: [-100, 0], c: [0, 0], e: [100, 0], s: [0, -100], m: [0, -10, { highway: 'stop', direction: 'backward' }] },
      ways: [
        { nodes: ['w', 'c', 'e'], tags: road('secondary') },
        { nodes: ['c', 'm', 's'], tags: road('residential', { oneway: 'yes' }) },
      ],
    });
    const net = buildNetwork(fx, BB, cfg);
    expect(net.devices).toHaveLength(0);
    expect(net.summary.osmDeviceNodes.stop).toMatchObject({ raw: 1, skipped: 1 });
  });

  it('skips device nodes that are not on a drivable road', () => {
    const fx = osm({
      nodes: { a: [-100, 0], b: [100, 0], f1: [0, 50], f2: [0, -50, { highway: 'stop' }] },
      ways: [
        { nodes: ['a', 'b'], tags: road('residential') },
        { nodes: ['f1', 'f2'], tags: { highway: 'footway' } },
      ],
    });
    const net = buildNetwork(fx, BB, cfg);
    expect(net.summary.skippedDevices).toEqual([{ osm: fx.ids.get('f2'), kind: 'stop', reason: 'not on a drivable road' }]);
  });
});

describe('buildNetwork: signals on a divided road', () => {
  // N-S divided road (two one-way carriageways 20 m apart) crossed by an E-W
  // street. OSM tags a signal on each carriageway crossing node.
  const fx = osm({
    nodes: {
      w: [-100, 0], a: [-10, 0, { highway: 'traffic_signals' }], b: [10, 0, { highway: 'traffic_signals' }], e: [100, 0],
      as: [-10, -100], an: [-10, 100], bs: [10, -100], bn: [10, 100],
    },
    ways: [
      { nodes: ['w', 'a', 'b', 'e'], tags: road('residential') },
      { nodes: ['an', 'a', 'as'], tags: road('primary', { oneway: 'yes' }) },
      { nodes: ['bs', 'b', 'bn'], tags: road('primary', { oneway: 'yes' }) },
    ],
  });
  const net = buildNetwork(fx, BB, cfg);
  const { link } = helpers(fx, net);

  it('merges both signal nodes into one controller', () => {
    const sigs = net.devices.filter((d) => d.type === 'signal');
    expect(sigs).toHaveLength(1);
    expect(sigs[0].nodes).toHaveLength(2);
    expect(sigs[0].osmNodes).toHaveLength(2);
    expect(net.summary.osmDeviceNodes.traffic_signals.raw).toBe(2);
  });

  it('lists only approaches from outside the junction', () => {
    const sig = net.devices[0];
    const expected = [link('w', 'a'), link('e', 'b'), link('an', 'a'), link('bs', 'b')].map((l) => l.id).sort();
    expect([...sig.approaches].sort()).toEqual(expected);
  });
});

describe('buildNetwork: roundabouts', () => {
  // A 4-node ring (radius 20 m) with four arms.
  const fx = osm({
    nodes: {
      r1: [20, 0], r2: [0, 20], r3: [-20, 0], r4: [0, -20],
      ae: [120, 0], an: [0, 120], aw: [-120, 0], as: [0, -120, { highway: 'give_way' }],
    },
    ways: [
      { nodes: ['r1', 'r2', 'r3', 'r4', 'r1'], tags: road('tertiary', { junction: 'roundabout' }) },
      { nodes: ['ae', 'r1'], tags: road('residential') },
      { nodes: ['an', 'r2'], tags: road('residential') },
      { nodes: ['aw', 'r3'], tags: road('residential') },
      { nodes: ['as', 'r4'], tags: road('residential') },
    ],
  });
  const net = buildNetwork(fx, BB, cfg);
  const { link } = helpers(fx, net);

  it('builds one roundabout device with four entries', () => {
    const rb = net.devices.filter((d) => d.type === 'roundabout');
    expect(rb).toHaveLength(1);
    expect(rb[0].nodes).toHaveLength(4);
    expect(rb[0].approaches).toHaveLength(4);
    expect(net.summary.roundabouts).toBe(1);
  });

  it('makes the ring one-way counter-clockwise', () => {
    expect(link('r1', 'r2')).toBeDefined();
    expect(link('r2', 'r1')).toBeUndefined();
  });

  it('accounts for every OSM device node', () => {
    const g = net.summary.osmDeviceNodes.give_way;
    expect(g.raw).toBe(1);
    expect(g.onNode + g.snapped + g.ownNode + g.skipped).toBe(1);
  });
});

describe('buildNetwork: empty region', () => {
  it('warns when nothing drivable is found', () => {
    const fx = osm({ nodes: { a: [0, 0], b: [10, 0] }, ways: [{ nodes: ['a', 'b'], tags: { highway: 'footway' } }] });
    const net = buildNetwork(fx, BB, cfg);
    expect(net.edges).toHaveLength(0);
    expect(net.warnings[0]).toMatch(/No drivable roads/);
  });
});

describe('buildNetwork: stop-line setback', () => {
  it('sets stop lines back from the crossing road at intersections only', () => {
    const fx = fourWay({ ns: road('primary', { lanes: '4' }), ew: road('residential') });
    const net = buildNetwork(fx, BB, cfg);
    const { link } = helpers(fx, net);
    // Widest road at the junction has 4 lanes: half-width 2 x 3.5 m, plus margin.
    expect(link('w', 'c').stopBack).toBeCloseTo(2 * cfg.laneWidthMeters + cfg.network.stopLineMarginM, 6);
    expect(link('c', 'n').stopBack).toBe(0); // ends at a dead end
  });
});
