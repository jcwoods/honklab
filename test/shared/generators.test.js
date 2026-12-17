import { describe, expect, it } from 'vitest';
import { parseRateCsv, toEngineGenerators, validateGenerators } from '../../src/shared/generators.js';
import { addSeconds, toSimSeconds } from '../../src/shared/time.js';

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
