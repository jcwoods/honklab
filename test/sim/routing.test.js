// Milestone 6 acceptance: random turns (by road class, overridable per
// generator) and fixed destinations with shortest free-flow paths.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildNetwork } from '../../src/sim/network/build.js';
import { destTargets, destinationProblems, routeTime, shortestRoute } from '../../src/sim/routing.js';
import { toEngineGenerators, validateGenerators } from '../../src/shared/generators.js';
import { cfg, cross, crossings, engineFor, inLink, outLink, run, straight } from '../fixtures/canned.js';

const raw = JSON.parse(readFileSync(new URL('../fixtures/atlanta-midtown.osm.json', import.meta.url), 'utf8'));
const atlanta = buildNetwork(raw, raw.fixture.bbox, cfg);
const MIX = cfg.defaultVehicleMixPercent;
const START = '2026-12-17T07:00';

/** Independent check: Bellman-Ford over links, time to reach each link's start. */
function slowShortest(net, fromLink, fromS, targets) {
  const L = net.links;
  const t = L.map(() => Infinity);
  for (const m of net.movements) if (m.from === fromLink) t[m.to] = Math.min(t[m.to], (L[fromLink].length - fromS) / L[fromLink].speed);
  for (let changed = true; changed;) {
    changed = false;
    for (const m of net.movements) {
      const v = t[m.from] + L[m.from].length / L[m.from].speed;
      if (v < t[m.to] - 1e-9) { t[m.to] = v; changed = true; }
    }
  }
  let best = Infinity;
  for (const g of targets) {
    if (g.link === fromLink && g.s >= fromS) best = Math.min(best, (g.s - fromS) / L[fromLink].speed);
    best = Math.min(best, t[g.link] + g.s / L[g.link].speed);
  }
  return best;
}

/** Settings-level generator (as the UI edits it). */
const setting = (id, link, s, extra = {}) => ({
  id, name: id, link, s, enabled: true, count: 300, unit: 'hour',
  start: '2026-12-17T07:00', stop: '2026-12-17T07:15', series: null, mix: MIX, ...extra,
});

const entries = atlanta.links.filter((l) => atlanta.nodes[l.from].kind === 'boundary' && l.length > 40 && atlanta.edges[l.edge].highway !== 'service');
const exits = atlanta.nodes.filter((n) => n.kind === 'boundary' && atlanta.links.some((l) => l.to === n.id));

describe('shortest routes', () => {
  it('match an independent shortest-time search on the Atlanta network', () => {
    let checked = 0;
    for (let i = 0; i < entries.length; i += 2) {
      for (let j = 0; j < exits.length; j += 3) {
        const targets = destTargets(atlanta, { id: 'd', name: 'd', kind: 'boundary', node: exits[j].id, weight: 1 });
        const r = shortestRoute(atlanta, entries[i].id, 30, targets);
        const ref = slowShortest(atlanta, entries[i].id, 30, targets);
        if (ref === Infinity) { expect(r).toBeNull(); continue; }
        expect(r).not.toBeNull();
        expect(r.time).toBeCloseTo(ref, 6);
        expect(routeTime(atlanta, entries[i].id, 30, r.route, r.target.s)).toBeCloseTo(ref, 6);
        // The route follows legal movements.
        let prev = entries[i].id;
        for (const l of r.route) {
          expect(atlanta.movements.some((m) => m.from === prev && m.to === l)).toBe(true);
          prev = l;
        }
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(30);
  });

  it('a road point is reached in either direction; ahead on the same link needs no route', () => {
    const { net, c } = cross();
    const W = outLink(net, c, 'W');
    const t = destTargets(net, { id: 'p', name: 'p', kind: 'point', link: W.id, s: 50, weight: 1 });
    expect(t).toHaveLength(2);
    const r = shortestRoute(net, W.id, 10, t);
    expect(r).toMatchObject({ route: [], target: { link: W.id, s: 50 } });
  });

  it('reports unreachable destinations', () => {
    const { net, link } = straight(1);
    const behind = { id: 'b', name: 'Behind', kind: 'point', link: link.id, s: 20, weight: 1 };
    const ahead = { id: 'a', name: 'Ahead', kind: 'point', link: link.id, s: 200, weight: 1 };
    expect(destinationProblems(net, link.id, 100, [behind, ahead], { b: 1, a: 1 })).toEqual(['destination "Behind" cannot be reached from here.']);
    expect(destinationProblems(net, link.id, 100, [behind, ahead], { b: 0, a: 1 })).toEqual([]);
    expect(destinationProblems(net, link.id, 100, [behind, ahead], { b: 0, a: 0 })).toEqual(['no destination has a weight above 0.']);
  });
});

describe('validation before a run', () => {
  const { net, link } = straight(1);
  const dests = [{ id: 'b', name: 'Behind', kind: 'point', link: link.id, s: 20, weight: 1 }];
  it('rejects an unreachable destination, naming the generator', () => {
    const errs = validateGenerators([setting('East', link.id, 100, { routing: 'destinations', destWeights: { b: 1 } })], net, START, dests);
    expect(errs).toEqual(['Generator "East": destination "Behind" cannot be reached from here.']);
  });
  it('rejects destination mode with no destinations placed', () => {
    expect(validateGenerators([setting('East', link.id, 100, { routing: 'destinations' })], net, START, [])).toEqual(['Generator "East": uses fixed destinations, but none are placed.']);
  });
  it('rejects bad turn probabilities', () => {
    const errs = validateGenerators([setting('East', link.id, 100, { turnProbs: { left: 0, through: 0, right: 0 } })], net, START);
    expect(errs).toHaveLength(1);
  });
});

describe('fixed destinations in the engine', () => {
  it('every vehicle arrives via a path no longer than the computed shortest one', () => {
    const dests = [
      ...exits.filter((_, i) => i % 4 === 0).map((n, i) => ({ id: `x${i}`, name: `Exit ${i}`, kind: 'boundary', node: n.id, weight: 1 })),
      { id: 'mid', name: 'Midblock', kind: 'point', link: entries[3].id, s: 20, weight: 1 },
    ];
    const gens = entries.slice(0, 10).map((l, i) => setting(`g${i}`, l.id, 30, {
      routing: 'destinations', destWeights: Object.fromEntries(dests.map((d) => [d.id, 1])),
    }));
    // Keep only destinations every generator reaches (validation would refuse the rest).
    const ok = dests.filter((d) => gens.every((g) => destinationProblems(atlanta, g.link, g.s, [d], { [d.id]: 1 }).length === 0));
    expect(ok.length).toBeGreaterThan(3);
    for (const g of gens) g.destWeights = Object.fromEntries(ok.map((d) => [d.id, 1]));
    expect(validateGenerators(gens, atlanta, START, ok)).toEqual([]);
    const e = engineFor(atlanta, undefined, { generators: toEngineGenerators(gens, START, atlanta, ok) });
    /** links driven, per vehicle */
    const path = new Map();
    const start = new Map();
    run(e, 2400, () => {
      for (const v of e.vehicles) {
        if (!path.has(v.id)) { path.set(v.id, []); start.set(v.id, { link: v.link, s: v.s, dest: v.destId }); }
        const p = path.get(v.id);
        if (v.link !== start.get(v.id).link || p.length > 0) { if (p[p.length - 1] !== v.link) p.push(v.link); }
      }
    });
    const arrivals = e.events.filter((x) => x.type === 'arrive');
    const st = e.statistics();
    expect(st.spawned).toBeGreaterThan(300);
    expect(st.arrived).toBe(st.spawned);
    expect(st.timedOut).toBe(0);
    expect(arrivals.length).toBe(st.spawned);
    for (const a of arrivals) {
      const s0 = start.get(a.veh);
      const d = ok.find((x) => x.id === a.dest);
      const targets = destTargets(atlanta, d);
      const shortest = slowShortest(atlanta, s0.link, s0.s, targets);
      const tgt = targets.find((t) => t.link === a.link);
      expect(tgt).toBeDefined();
      expect(routeTime(atlanta, s0.link, s0.s, path.get(a.veh), tgt.s)).toBeLessThanOrEqual(shortest + 1e-6);
    }
  }, 60000);

  it('picks destinations by weight', () => {
    const { net, c } = cross();
    const from = inLink(net, c, 'S');
    const dests = ['N', 'E'].map((side) => {
      const l = outLink(net, c, side);
      return { id: side, name: side, kind: 'boundary', node: l.to, weight: 1 };
    });
    const g = setting('S', from.id, 30, { count: 1200, stop: '2026-12-17T07:20', routing: 'destinations', destWeights: { N: 3, E: 1 } });
    const e = engineFor(net, [], { generators: toEngineGenerators([g], START, net, dests) });
    run(e, 1800);
    const a = e.statistics().arrivals;
    expect(a.N + a.E).toBe(400);
    expect(a.N / 400).toBeGreaterThan(0.68);
    expect(a.N / 400).toBeLessThan(0.82);
  });

  it('a vehicle leaves at a road-point destination', () => {
    const { net, link } = straight(1);
    const d = { id: 'p', name: 'Mid', kind: 'point', link: link.id, s: 200, weight: 1 };
    const g = setting('W', link.id, 30, { count: 60, routing: 'destinations', destWeights: { p: 1 } });
    const e = engineFor(net, [], { generators: toEngineGenerators([g], START, net, [d]) });
    run(e, 900, () => { for (const v of e.vehicles) expect(v.s).toBeLessThan(200 + 25 * 0.1 + 1e-6); });
    const arr = e.events.filter((x) => x.type === 'arrive');
    expect(arr).toHaveLength(15);
    for (const x of arr) expect(x.s).toBeGreaterThanOrEqual(200);
  });
});

describe('random turns', () => {
  const gensAt = (net, perHour, turnProbs) => net.links.filter((l) => net.nodes[l.from].kind === 'boundary').map((l, i) => ({
    id: `g${i}`, name: `g${i}`, link: l.id, s: 30, enabled: true, routing: { mode: 'random', turnProbs },
    timing: { start: 0, stop: 600, count: perHour, unit: 'hour', series: null, mix: MIX },
  }));
  const turnShares = (e) => {
    const n = { left: 0, through: 0, right: 0, uturn: 0 };
    for (const x of crossings(e)) n[x.turn]++;
    return n;
  };

  it('a generator can override the turn probabilities', () => {
    const { net } = cross();
    const e = engineFor(net, [], { generators: gensAt(net, 400, { left: 0, through: 1, right: 0 }) });
    run(e, 900);
    const n = turnShares(e);
    expect(n.through).toBeGreaterThan(100);
    expect(n.left + n.right + n.uturn).toBe(0);
  });

  it('uses the probabilities of the road class, and never picks a U-turn', () => {
    const { net } = cross();
    const config = structuredClone(cfg);
    config.routing.turnProbabilities.byClass.secondary = { left: 0.5, through: 0, right: 0.5 };
    const e = engineFor(net, [], { config, generators: gensAt(net, 400, null) });
    run(e, 900);
    const n = turnShares(e);
    expect(n.left).toBeGreaterThan(50);
    expect(n.right).toBeGreaterThan(50);
    expect(n.through + n.uturn).toBe(0);
  });
});
