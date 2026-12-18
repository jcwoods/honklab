// Milestone 7 acceptance: the live statistics match counts derived
// independently from the event log and the vehicle list.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Engine } from '../../src/sim/engine.js';
import { buildNetwork } from '../../src/sim/network/build.js';
import { buildSchedule, subSeed } from '../../src/sim/generators/schedule.js';

const cfg = JSON.parse(readFileSync(new URL('../../config/defaults.json', import.meta.url), 'utf8'));
const rules = JSON.parse(readFileSync(new URL('../../config/rules-ga.json', import.meta.url), 'utf8'));
const raw = JSON.parse(readFileSync(new URL('../fixtures/atlanta-midtown.osm.json', import.meta.url), 'utf8'));
const net = buildNetwork(raw, raw.fixture.bbox, cfg);
const SEED = 99;

const gens = net.links
  .filter((l) => net.nodes[l.from].kind === 'boundary' && l.length > 40 && net.edges[l.edge].highway !== 'service')
  .slice(0, 8)
  .map((l, i) => ({
    id: `g${i}`, name: `g${i}`, link: l.id, s: 30, enabled: true,
    timing: { start: 0, stop: 1200, count: 500 + 50 * i, unit: 'hour', series: null, mix: cfg.defaultVehicleMixPercent },
  }));

/** Queue per link recomputed from the vehicle list. */
function queueFromVehicles(e, link) {
  const L = net.links[link];
  const line = L.length - (e.isJunction[L.to] ? L.stopBack : 0);
  let vehicles = 0;
  let meters = 0;
  const byLane = new Map();
  for (const v of e.vehicles) if (v.link === link) (byLane.get(v.lane) ?? byLane.set(v.lane, []).get(v.lane)).push(v);
  for (const list of byLane.values()) {
    list.sort((a, b) => b.s - a.s);
    let edge = line;
    for (const v of list) {
      if (v.s > line + 1e-6) continue;
      if (v.v >= cfg.simulation.queueSpeedMps || edge - v.s > cfg.simulation.queueGapM) break;
      vehicles++;
      edge = v.s - v.len;
      meters = Math.max(meters, line - edge);
    }
  }
  return { vehicles, meters };
}

describe('live statistics', () => {
  it('match counts derived independently, at several times', () => {
    const e = new Engine({ startTime: '2026-12-17T07:00:00', seed: SEED, network: net, config: cfg, rules, generators: gens, log: true });
    const schedules = gens.map((g) => buildSchedule(g.timing, subSeed(SEED, `gen:${g.id}`)));
    let checks = 0;
    let queued = 0;
    for (const t of [300, 600, 1080, 1500]) {
      e.runUntil(t);
      const st = e.statistics();
      const ev = e.events;
      const spawn = ev.filter((x) => x.type === 'spawn');
      const exit = ev.filter((x) => x.type === 'exit');
      const spawnAt = new Map(spawn.map((x) => [x.veh, x.t]));
      const completed = exit.filter((x) => x.reason === 'boundary' || x.reason === 'arrived');

      // Whole network.
      expect(st.spawned).toBe(spawn.length);
      expect(st.completed).toBe(completed.length);
      expect(st.timedOut).toBe(exit.length - completed.length);
      expect(st.active).toBe(spawn.length - exit.length);
      expect(st.active).toBe(e.vehicles.length);
      const trips = completed.map((x) => x.t - spawnAt.get(x.veh));
      expect(st.avgTripTime).toBeCloseTo(trips.reduce((a, b) => a + b, 0) / trips.length, 6);
      expect(st.avgSpeed).toBeCloseTo(e.vehicles.reduce((a, v) => a + v.v, 0) / e.vehicles.length, 9);
      let dueTotal = 0;

      // Each generator.
      st.generators.forEach((g, i) => {
        const mine = spawn.filter((x) => x.gen === g.id);
        const due = schedules[i].filter((a) => a.time < t + 1e-9).length;
        dueTotal += due;
        expect(g.scheduled).toBe(schedules[i].length);
        expect(g.inserted).toBe(mine.length);
        expect(g.waiting).toBe(due - mine.length);
        const byType = {};
        for (const x of mine) byType[x.vtype] = (byType[x.vtype] ?? 0) + 1;
        expect(g.byType).toEqual(byType);
      });
      expect(st.waiting).toBe(dueTotal - spawn.length);

      // Each device approach: vehicles past the line in the last 15 minutes, and the queue.
      const cross = ev.filter((x) => x.type === 'cross' && x.t > t - 900);
      for (const d of e.deviceStats()) {
        for (const a of d.approaches) {
          expect(a.passed).toBe(cross.filter((x) => x.link === a.link).length);
          const q = queueFromVehicles(e, a.link);
          expect(a.queueVehicles).toBe(q.vehicles);
          expect(a.queueMeters).toBeCloseTo(q.meters, 9);
          queued += a.queueVehicles;
          checks++;
        }
        if (d.type === 'signal') expect(d.signal).not.toBeNull();
      }

      // History: one sample every 5 s, the last 15 minutes, the last one now.
      const h = st.history;
      expect(h.at(-1).t).toBeCloseTo(t, 6);
      expect(h.at(-1).active).toBe(e.vehicles.length);
      expect(h.at(-1).t - h[0].t).toBeLessThanOrEqual(900 + 1e-6);
      expect(h.length).toBe(Math.min(t / 5, 181));
    }
    expect(checks).toBeGreaterThan(100);
    expect(queued).toBeGreaterThan(0);
  }, 60000);

  it('reset clears the statistics', () => {
    const e = new Engine({ startTime: '2026-12-17T07:00:00', seed: SEED, network: net, config: cfg, rules, generators: gens });
    e.runUntil(120);
    e.reset();
    const st = e.statistics();
    expect([st.spawned, st.completed, st.active, st.history.length]).toEqual([0, 0, 0, 0]);
    expect(e.deviceStats().every((d) => d.approaches.every((a) => a.passed === 0))).toBe(true);
  });
});
