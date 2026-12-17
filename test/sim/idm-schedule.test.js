import { describe, expect, it } from 'vitest';
import { idmAccel } from '../../src/sim/vehicles/idm.js';
import { allocateMix, buildSchedule, flowIntervals, subSeed } from '../../src/sim/generators/schedule.js';

const P = { a: 2.6, b: 2.5, T: 1.5, s0: 2, delta: 4, bMax: 7 };
const MIX = { car: 78, pickup: 14, singleUnitTruck: 4, tractorTrailer: 3, bus: 1 };

describe('IDM', () => {
  it('accelerates at a from standstill on a free road', () => {
    expect(idmAccel(0, 15, Infinity, 0, P)).toBeCloseTo(2.6, 9);
  });
  it('has zero acceleration at the desired speed on a free road', () => {
    expect(idmAccel(15, 15, Infinity, 0, P)).toBeCloseTo(0, 9);
  });
  it('brakes when closing on a stopped leader', () => {
    expect(idmAccel(15, 15, 30, 15, P)).toBeLessThan(-P.b);
  });
  it('holds still at the standstill gap', () => {
    expect(idmAccel(0, 15, P.s0, 0, P)).toBeCloseTo(0, 1);
  });
  it('never exceeds the braking limit', () => {
    expect(idmAccel(30, 30, 0.5, 30, P)).toBe(-7);
    expect(idmAccel(30, 30, -1, 30, P)).toBe(-7);
  });
  it('follows a leader at roughly s0 + vT in equilibrium', () => {
    // Simulate a follower behind a leader at constant 10 m/s.
    let x = 0; let v = 10; let xl = 100;
    for (let i = 0; i < 6000; i++) {
      const acc = idmAccel(v, 15, xl - x - 4.6, v - 10, P);
      x += v * 0.1 + 0.5 * acc * 0.01; v = Math.max(0, v + acc * 0.1); xl += 1;
    }
    const gap = xl - x - 4.6;
    expect(gap).toBeGreaterThan(P.s0 + 10 * P.T);
    expect(gap).toBeLessThan(P.s0 + 10 * P.T + 15);
  });
});

describe('allocateMix', () => {
  it('matches percentages within one vehicle and sums exactly', () => {
    for (const n of [0, 1, 7, 99, 100, 601, 1234]) {
      const c = allocateMix(n, MIX);
      expect(Object.values(c).reduce((a, b) => a + b, 0)).toBe(n);
      for (const [t, pct] of Object.entries(MIX)) expect(Math.abs(c[t] - (n * pct) / 100)).toBeLessThan(1);
    }
  });
  it('never assigns a 0% type', () => {
    expect(allocateMix(3, { car: 99.9, bus: 0.1, pickup: 0 }).pickup).toBe(0);
  });
});

describe('buildSchedule', () => {
  const g = { start: 0, stop: 3 * 3600, count: 600, unit: 'hour', mix: MIX, series: null };

  it('creates exactly the configured count in every full interval', () => {
    const plan = buildSchedule(g, 42);
    for (let h = 0; h < 3; h++) {
      expect(plan.filter((a) => a.time >= h * 3600 && a.time < (h + 1) * 3600)).toHaveLength(600);
    }
    expect(plan).toHaveLength(1800);
  });

  it('aligns intervals to the generator start and honors the window', () => {
    const plan = buildSchedule({ ...g, start: 1000, stop: 1000 + 7200 }, 1);
    expect(plan.every((a) => a.time >= 1000 && a.time < 8200)).toBe(true);
    expect(plan.filter((a) => a.time < 4600)).toHaveLength(600);
  });

  it('rounds a partial interval up or down with the right probability', () => {
    // 10 per hour over 15 minutes: expected 2.5 -> 2 or 3, averaging 2.5.
    const counts = Array.from({ length: 2000 }, (_, s) => buildSchedule({ ...g, count: 10, stop: 900 }, s).length);
    expect(new Set(counts)).toEqual(new Set([2, 3]));
    const mean = counts.reduce((a, b) => a + b, 0) / counts.length;
    expect(mean).toBeGreaterThan(2.4);
    expect(mean).toBeLessThan(2.6);
  });

  it('uses a rate series, scaling intervals cut by the window', () => {
    const series = { intervalSeconds: 3600, intervals: [{ start: 0, count: 100 }, { start: 3600, count: 400 }, { start: 7200, count: 50 }] };
    const ivs = flowIntervals({ ...g, start: 1800, stop: 7200, series });
    expect(ivs).toEqual([
      { start: 1800, end: 3600, count: 100, fraction: 0.5 },
      { start: 3600, end: 7200, count: 400, fraction: 1 },
    ]);
    const plan = buildSchedule({ ...g, start: 0, stop: 10800, series }, 3);
    expect(plan.filter((a) => a.time >= 3600 && a.time < 7200)).toHaveLength(400);
    expect(plan).toHaveLength(550);
  });

  it('assigns vehicle types exactly by the mix', () => {
    const plan = buildSchedule(g, 9);
    const byType = {};
    for (const a of plan) byType[a.type] = (byType[a.type] ?? 0) + 1;
    expect(byType).toEqual(allocateMix(1800, MIX));
  });

  it('is reproducible and seed-dependent', () => {
    expect(buildSchedule(g, 5)).toEqual(buildSchedule(g, 5));
    expect(buildSchedule(g, 5)).not.toEqual(buildSchedule(g, 6));
    expect(subSeed(5, 'gen:a')).not.toBe(subSeed(5, 'gen:b'));
  });
});
