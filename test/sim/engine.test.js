import { describe, expect, it } from 'vitest';
import { Engine } from '../../src/sim/engine.js';
import { Pacer } from '../../src/sim/pacer.js';

const opts = { startTime: '2026-12-17T07:00:00', seed: 12345, timestep: 0.1 };

describe('Engine', () => {
  it('advances in fixed steps without float drift', () => {
    const e = new Engine(opts);
    e.run(6000);
    expect(e.stepCount).toBe(6000);
    expect(e.simTime).toBeCloseTo(600, 9);
  });

  it('runUntil lands on the requested time', () => {
    const e = new Engine(opts);
    e.runUntil(600);
    expect(e.snapshot().step).toBe(6000);
  });

  it('reset returns to the start with the original RNG state', () => {
    const e = new Engine(opts);
    const s0 = e.snapshot();
    e.rng.next();
    e.run(100);
    e.reset();
    expect(e.snapshot()).toEqual(s0);
  });

  it('same seed gives identical snapshots at t = 600 s', () => {
    const a = new Engine(opts);
    const b = new Engine(opts);
    a.runUntil(600);
    b.runUntil(600);
    expect(a.snapshot()).toEqual(b.snapshot());
  });

  it('rejects a non-positive timestep', () => {
    expect(() => new Engine({ ...opts, timestep: 0 })).toThrow();
  });
});

describe('Pacer', () => {
  it('runs speed × real time worth of steps', () => {
    const p = new Pacer(0.1);
    let steps = 0;
    for (let i = 0; i < 60; i++) steps += p.stepsFor(1 / 60, 10, 1e9);
    expect(steps).toBe(100); // 1 s real at 10× = 10 s sim = 100 steps
  });

  it('carries fractional steps between slices', () => {
    const p = new Pacer(0.1);
    let steps = 0;
    for (let i = 0; i < 100; i++) steps += p.stepsFor(0.016, 1, 1e9);
    expect(steps).toBe(16);
  });

  it('respects the step budget and returns the budget at max speed', () => {
    const p = new Pacer(0.1);
    expect(p.stepsFor(1, 1000, 50)).toBe(50);
    expect(p.stepsFor(0.01, 'max', 77)).toBe(77);
  });

  it('speed changes how fast a run plays, not where it ends', () => {
    const run = (speed, sliceSeconds) => {
      const e = new Engine(opts);
      const p = new Pacer(e.timestep);
      while (e.simTime < 600 - 1e-9) {
        const n = p.stepsFor(sliceSeconds, speed, 1e9);
        e.run(Math.min(n, 6000 - e.stepCount));
      }
      return e.snapshot();
    };
    expect(run(1, 0.016)).toEqual(run(60, 0.033));
  });
});
