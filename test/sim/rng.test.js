import { describe, expect, it } from 'vitest';
import { createRng } from '../../src/sim/rng.js';

describe('createRng', () => {
  it('is deterministic for a given seed', () => {
    const a = createRng(42);
    const b = createRng(42);
    for (let i = 0; i < 1000; i++) expect(a.next()).toBe(b.next());
  });

  it('differs between seeds', () => {
    const a = createRng(1);
    const b = createRng(2);
    const same = Array.from({ length: 100 }, () => a.next() === b.next()).filter(Boolean);
    expect(same.length).toBeLessThan(3);
  });

  it('stays in [0, 1) and is roughly uniform', () => {
    const r = createRng(7);
    const bins = new Array(10).fill(0);
    const n = 100_000;
    for (let i = 0; i < n; i++) {
      const x = r.next();
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
      bins[Math.floor(x * 10)]++;
    }
    for (const c of bins) expect(Math.abs(c - n / 10)).toBeLessThan(n / 100);
  });

  it('normal() has about the requested mean and sd', () => {
    const r = createRng(99);
    const xs = Array.from({ length: 50_000 }, () => r.normal(1, 0.08));
    const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
    const sd = Math.sqrt(xs.reduce((s, x) => s + (x - mean) ** 2, 0) / xs.length);
    expect(mean).toBeCloseTo(1, 2);
    expect(sd).toBeCloseTo(0.08, 2);
  });

  it('shuffle keeps every element and is seed-reproducible', () => {
    const base = Array.from({ length: 50 }, (_, i) => i);
    const s1 = createRng(5).shuffle([...base]);
    const s2 = createRng(5).shuffle([...base]);
    expect(s1).toEqual(s2);
    expect([...s1].sort((x, y) => x - y)).toEqual(base);
    expect(s1).not.toEqual(base);
  });
});
