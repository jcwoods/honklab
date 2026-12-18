import { describe, expect, it } from 'vitest';
import { parseRateCsv, toEngineGenerators, validateGenerators } from '../../src/shared/generators.js';
import { addSeconds, toSimSeconds } from '../../src/shared/time.js';
import { mixIsValid, mixTotal, normalizeMix } from '../../src/shared/mix.js';

const START = '2026-12-17T07:00';
const net = { links: [{ id: 0, length: 100 }] };
const base = {
  id: 'g1', name: 'North', link: 0, s: 50, enabled: true, count: 600, unit: 'hour',
  start: '2026-12-17T07:00', stop: '2026-12-17T09:00', series: null,
  mix: { car: 78, pickup: 14, singleUnitTruck: 4, tractorTrailer: 3, bus: 1 },
};

describe('time helpers', () => {
  it('converts local date-times to seconds since the start, across midnight', () => {
    expect(toSimSeconds(START, '2026-12-17T08:30')).toBe(5400);
    expect(toSimSeconds('2026-12-17T23:00', '2026-12-18T01:00')).toBe(7200);
    expect(addSeconds(START, 3600)).toBe('2026-12-17T08:00');
  });
});

describe('parseRateCsv', () => {
  it('reads times of day and date-times, skipping a header', () => {
    const r = parseRateCsv('start,count\n07:00,120\n2026-12-17T08:00,300\n', START);
    expect(r.errors).toEqual([]);
    expect(r.rows).toEqual([{ start: '2026-12-17T07:00', count: 120 }, { start: '2026-12-17T08:00', count: 300 }]);
  });
  it('reports bad lines', () => {
    expect(parseRateCsv('7am,10\n08:00,-1\n', START).errors).toHaveLength(2);
  });
});

describe('validateGenerators', () => {
  it('accepts a valid generator', () => expect(validateGenerators([base], net, START)).toEqual([]));
  it('names the generator in every message', () => {
    const errs = validateGenerators([{ ...base, stop: base.start, count: 1.5, link: 9, mix: { car: 50 } }], net, START);
    expect(errs).toHaveLength(4);
    for (const e of errs) expect(e).toContain('"North"');
  });
  it('ignores disabled generators', () => {
    expect(validateGenerators([{ ...base, enabled: false, count: -1 }], net, START)).toEqual([]);
  });
});

describe('toEngineGenerators', () => {
  it('converts times and a rate series to seconds since the start', () => {
    const [g] = toEngineGenerators([{ ...base, series: { intervalMinutes: 60, rows: [{ start: '2026-12-17T08:00', count: 10 }] } }], START);
    expect(g.timing).toMatchObject({ start: 0, stop: 7200, series: { intervalSeconds: 3600, intervals: [{ start: 3600, count: 10 }] } });
  });
});

describe('vehicle mix (milestone 5)', () => {
  it('blocks the run while an enabled generator does not total 100%, naming it', () => {
    const errs = validateGenerators([{ ...base, mix: { ...base.mix, car: 77.9 } }], net, START);
    expect(errs).toEqual(['Generator "North": the vehicle mix totals 99.9%, not 100%.']);
    expect(validateGenerators([{ ...base, mix: { car: 33.3, pickup: 33.3, bus: 33.4 } }], net, START)).toEqual([]);
  });

  it('totals without float noise', () => {
    expect(mixTotal({ a: 0.1, b: 0.2, c: 99.7 })).toBe(100);
    expect(mixIsValid({ a: 0.1, b: 0.2, c: 99.7 })).toBe(true);
    expect(mixIsValid({ a: 50, b: 49.9 })).toBe(false);
  });

  it('normalizes to exactly 100% in 0.1% steps', () => {
    const m = normalizeMix({ car: 1, pickup: 1, bus: 1 });
    expect(m).toEqual({ car: 33.4, pickup: 33.3, bus: 33.3 });
    expect(mixTotal(m)).toBe(100);
    expect(normalizeMix({ car: 39, pickup: 7, bus: 4 })).toEqual({ car: 78, pickup: 14, bus: 8 });
    expect(normalizeMix({ car: 0, bus: 0 })).toBeNull();
    for (let k = 0; k < 50; k++) {
      const r = { a: (k * 7.3) % 13, b: (k * 3.1) % 5, c: 0.1 + ((k * 1.7) % 9) };
      expect(mixIsValid(normalizeMix(r))).toBe(true);
    }
  });
});
