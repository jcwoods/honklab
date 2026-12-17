import { describe, expect, it } from 'vitest';
import { formatClock, parseStart } from '../../src/shared/time.js';
import { kmhToMps, mphToMps, mpsToMph } from '../../src/shared/units.js';

describe('formatClock', () => {
  it('formats the start time', () => {
    expect(formatClock('2026-12-17T07:00:00', 0)).toEqual({ time: '07:00:00', day: 1 });
  });
  it('adds simulated seconds', () => {
    expect(formatClock('2026-12-17T07:00:00', 3725.4).time).toBe('08:02:05');
  });
  it('shows the day number after midnight', () => {
    expect(formatClock('2026-12-17T23:59:30', 45)).toEqual({ time: '00:00:15', day: 2 });
  });
  it('rejects bad input', () => {
    expect(() => parseStart('7am')).toThrow();
  });
});

describe('units', () => {
  it('converts speeds', () => {
    expect(mphToMps(30)).toBeCloseTo(13.4112, 4);
    expect(mpsToMph(mphToMps(55))).toBeCloseTo(55, 9);
    expect(kmhToMps(36)).toBeCloseTo(10, 9);
  });
});
