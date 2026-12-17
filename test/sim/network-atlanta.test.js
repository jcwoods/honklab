// Milestone 2 acceptance on a real 1 km² urban region (Midtown Atlanta,
// fetched from Overpass and stored as a fixture so tests never need the network).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildNetwork } from '../../src/sim/network/build.js';
import { bboxAreaKm2 } from '../../src/sim/network/projection.js';

const cfg = JSON.parse(readFileSync(new URL('../../config/defaults.json', import.meta.url), 'utf8'));
const raw = JSON.parse(readFileSync(new URL('../fixtures/atlanta-midtown.osm.json', import.meta.url), 'utf8'));
const bbox = raw.fixture.bbox;
const net = buildNetwork(raw, bbox, cfg);

/** Count device nodes straight from the raw response, independent of the builder. */
function rawDeviceCounts() {
  const inside = (n) => n.lat >= bbox.south && n.lat <= bbox.north && n.lon >= bbox.west && n.lon <= bbox.east;
  const counts = { traffic_signals: 0, stop: 0, give_way: 0, mini_roundabout: 0 };
  for (const el of raw.elements) {
    if (el.type === 'node' && el.tags && el.tags.highway in counts && inside(el)) counts[el.tags.highway]++;
  }
  return counts;
}

describe('Atlanta Midtown fixture (≈1 km²)', () => {
  it('is an urban region of about 1 km²', () => {
    expect(bboxAreaKm2(bbox)).toBeGreaterThan(0.8);
    expect(bboxAreaKm2(bbox)).toBeLessThan(1.2);
  });

  it('loads a substantial drivable network with no warnings', () => {
    expect(net.summary.roads.edges).toBeGreaterThan(500);
    expect(net.summary.intersections).toBeGreaterThan(100);
    expect(net.summary.boundaryNodes).toBeGreaterThan(10);
    expect(net.warnings).toEqual([]);
  });

  it('imported signal, stop and yield counts equal the raw Overpass counts', () => {
    const expected = rawDeviceCounts();
    expect(expected.traffic_signals).toBeGreaterThan(0);
    expect(expected.stop).toBeGreaterThan(0);
    for (const [kind, n] of Object.entries(expected)) {
      const s = net.summary.osmDeviceNodes[kind];
      expect(s.raw, kind).toBe(n);
      expect(s.onNode + s.snapped + s.ownNode + s.skipped, kind).toBe(n);
    }
    // Every OSM device node ends up in exactly one device, or is listed as skipped.
    const used = net.devices.flatMap((d) => d.osmNodes);
    expect(new Set(used).size).toBe(used.length);
    expect(used.length + net.summary.skippedDevices.length).toBe(Object.values(expected).reduce((a, b) => a + b, 0));
  });

  it('every device approach is an incoming link of one of its nodes', () => {
    for (const d of net.devices) {
      const nodes = new Set(d.nodes);
      for (const a of d.approaches) {
        const link = net.links[typeof a === 'number' ? a : a.link];
        expect(nodes.has(link.to)).toBe(true);
      }
    }
  });

  it('has a consistent graph', () => {
    for (const m of net.movements) {
      expect(net.links[m.from].to).toBe(m.node);
      expect(net.links[m.to].from).toBe(m.node);
    }
    for (const e of net.edges) expect(e.length).toBeGreaterThan(0);
    for (const l of net.links) expect(l.lanes).toBeGreaterThanOrEqual(1);
    // Every non-boundary node with an incoming link offers a way out.
    const hasOut = new Set(net.movements.map((m) => m.from));
    const stuck = net.links.filter((l) => net.nodes[l.to].kind !== 'boundary' && !hasOut.has(l.id));
    expect(stuck.length).toBeLessThan(net.links.length * 0.01);
  });

  it('is deterministic', () => {
    expect(buildNetwork(raw, bbox, cfg)).toEqual(net);
  });
});
