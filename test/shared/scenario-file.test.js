// Milestone 7: scenario file schema, validation messages with paths,
// version handling, and save → open → identical run.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildNetwork } from '../../src/sim/network/build.js';
import { Engine } from '../../src/sim/engine.js';
import { initDevices, makeDevice } from '../../src/sim/devices/devices.js';
import {
  FORMAT, SCHEMA_VERSION, checkAgainstNetwork, engineInputs, makeScenarioDoc, networkFingerprint, readScenarioDoc,
} from '../../src/shared/scenario-file.js';

const cfg = JSON.parse(readFileSync(new URL('../../config/defaults.json', import.meta.url), 'utf8'));
const rules = JSON.parse(readFileSync(new URL('../../config/rules-ga.json', import.meta.url), 'utf8'));
const raw = JSON.parse(readFileSync(new URL('../fixtures/atlanta-midtown.osm.json', import.meta.url), 'utf8'));
const bbox = raw.fixture.bbox;
const net = buildNetwork(raw, bbox, cfg);
const MIX = cfg.defaultVehicleMixPercent;

/** A scenario as the app holds it, with edits of every kind. */
function sampleScenario() {
  const devices = initDevices(net, cfg);
  const sig = devices.find((d) => d.type === 'signal');
  sig.plan.phases[0].green = 41;
  sig.plan.offset = 7;
  const used = new Set(devices.flatMap((d) => d.nodes));
  const free = net.nodes.find((n) => n.kind === 'intersection' && !used.has(n.id));
  devices.push(makeDevice(net, cfg, 'stop', free.id, Math.max(...devices.map((d) => d.id)) + 1));
  const entries = net.links.filter((l) => net.nodes[l.from].kind === 'boundary' && l.length > 40 && net.edges[l.edge].highway !== 'service');
  const exit = net.nodes.find((n) => n.kind === 'boundary' && net.links.some((l) => l.to === n.id) && n.id !== net.links[entries[0].id].from);
  const destinations = [
    { id: 'd1', name: 'Exit', kind: 'boundary', node: exit.id, weight: 2 },
    { id: 'd2', name: 'Block', kind: 'point', link: entries[2].id, s: 20, weight: 1 },
  ];
  const gen = (i, extra) => ({
    id: `g${i}`, name: `Gen ${i}`, link: entries[i].id, s: 30, enabled: true, count: 500, unit: 'hour',
    start: '2026-12-17T07:00', stop: '2026-12-17T07:30', series: null, mix: { ...MIX }, routing: 'random', turnProbs: null, destWeights: {}, ...extra,
  });
  return {
    name: 'Midtown test',
    startTime: '2026-12-17T07:00:00',
    seed: 4242,
    defaultMix: { ...MIX },
    region: { name: 'Midtown Atlanta', bbox, fetchedAt: '2026-12-01T00:00:00Z' },
    devices,
    destinations,
    generators: [
      gen(0, { series: { intervalMinutes: 15, rows: [{ start: '2026-12-17T07:00', count: 120 }, { start: '2026-12-17T07:15', count: 200 }] } }),
      gen(1, { turnProbs: { left: 0.1, through: 0.8, right: 0.1 }, mix: { car: 60, pickup: 20, singleUnitTruck: 10, tractorTrailer: 5, bus: 5 } }),
      gen(3, { routing: 'destinations', destWeights: { d1: 3, d2: 1 } }),
      gen(4, { enabled: false }),
    ],
  };
}

function runFor(doc, network, seconds) {
  const inp = engineInputs(doc, network);
  const e = new Engine({ ...inp, network, config: cfg, rules });
  e.runUntil(seconds);
  return e;
}

describe('save, close, reopen', () => {
  it('gives an identical run for the same seed (map data embedded)', () => {
    const sc = sampleScenario();
    const doc = makeScenarioDoc(sc, net, raw);
    const text = JSON.stringify(doc);
    // "Close": nothing survives but the text. "Reopen":
    const { doc: back, errors } = readScenarioDoc(text);
    expect(errors).toEqual([]);
    const net2 = buildNetwork(back.mapData, back.region.bbox, cfg);
    expect(checkAgainstNetwork(back, net2)).toEqual([]);
    const a = runFor(doc, net, 900);
    const b = runFor(back, net2, 900);
    expect(a.stats.spawned).toBeGreaterThan(200);
    expect(b.vehicleState()).toEqual(a.vehicleState());
    expect(b.statistics()).toEqual(a.statistics());
    expect(b.deviceStats()).toEqual(a.deviceStats());
  }, 60000);

  it('keeps every setting', () => {
    const sc = sampleScenario();
    const { doc } = readScenarioDoc(JSON.stringify(makeScenarioDoc(sc, net, null)));
    expect(doc.mapData).toBeNull();
    for (const k of ['name', 'startTime', 'seed', 'defaultMix', 'devices', 'generators', 'destinations']) expect(doc[k]).toEqual(sc[k]);
    expect(doc.region).toEqual(sc.region);
    expect(doc.network).toEqual(networkFingerprint(net));
  });

  it('without map data, a refetch that gives the same map gives the same run; a changed map is reported', () => {
    const { doc } = readScenarioDoc(JSON.stringify(makeScenarioDoc(sampleScenario(), net, null)));
    const refetched = buildNetwork(structuredClone(raw), doc.region.bbox, cfg);
    expect(checkAgainstNetwork(doc, refetched)).toEqual([]);
    const changed = structuredClone(raw);
    changed.elements = changed.elements.filter((x) => !(x.type === 'way' && x.id === changed.elements.find((w) => w.type === 'way').id));
    const msgs = checkAgainstNetwork(doc, buildNetwork(changed, doc.region.bbox, cfg));
    expect(msgs[0]).toMatch(/differs from the one the scenario was saved with/);
  });
});

describe('validation on open', () => {
  const good = () => makeScenarioDoc(sampleScenario(), net, null);

  it('names the path to each bad field', () => {
    const d = good();
    d.seed = -1;
    d.generators[1].count = 2.5;
    d.generators[2].unit = 'day';
    d.devices[0].plan.phases[0].green = 'long';
    d.destinations[1].s = null;
    delete d.startTime;
    const { doc, errors } = readScenarioDoc(JSON.stringify(d));
    expect(doc).toBeNull();
    expect(errors).toEqual(expect.arrayContaining([
      '$.startTime: is missing',
      '$.seed: must be ≥ 0',
      '$.generators[1].count: must be a whole number',
      '$.generators[2].unit: must be one of "second", "minute", "hour"',
      '$.devices[0].plan.phases[0].green: must be a number, not a string',
      '$.destinations[1].s: must be a number, not null',
    ]));
    expect(errors).toHaveLength(6);
  });

  it('checks references between parts', () => {
    const d = good();
    d.generators[2].destWeights.nope = 1;
    d.generators[1].id = d.generators[0].id;
    const { errors } = readScenarioDoc(JSON.stringify(d));
    expect(errors).toEqual([
      '$.generators[1].id: "g0" is used twice',
      '$.generators[2].destWeights.nope: no destination has this id',
    ]);
  });

  it('rejects a file from a newer schema version, other files and bad JSON', () => {
    const d = good();
    d.schemaVersion = SCHEMA_VERSION + 1;
    expect(readScenarioDoc(JSON.stringify(d)).errors[0]).toMatch(/newer version of the app/);
    expect(readScenarioDoc(JSON.stringify({ format: 'something else' })).errors[0]).toMatch(/not a HonkLab scenario/);
    expect(readScenarioDoc('{"format": ').errors[0]).toMatch(/not valid JSON/);
    expect(readScenarioDoc(JSON.stringify({ format: FORMAT, schemaVersion: 0 })).errors[0]).toMatch(/schemaVersion/);
  });

  it('opens files saved before the rename to HonkLab', () => {
    const d = good();
    d.format = 'trafficsim-scenario';
    const res = readScenarioDoc(JSON.stringify(d));
    expect(res.errors).toEqual([]);
    expect(res.doc.format).toBe(FORMAT);
  });

  it('accepts unknown device types only by name, with a clear message', () => {
    const d = good();
    d.devices[0].type = 'pedestrianCrossing';
    expect(readScenarioDoc(JSON.stringify(d)).errors).toEqual(['$.devices[0].type: must be one of "signal", "flashing", "stop", "yield", "roundabout"']);
  });

  it('reports references to roads that are not in the network', () => {
    const d = good();
    d.generators[0].link = 999999;
    expect(checkAgainstNetwork(d, net)).toEqual(['$.generators[0].link: road 999999 is not in the network']);
  });
});
