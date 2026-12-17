import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cacheKey, listRegions, loadRegion, saveRegion } from '../../src/main/cache.js';
import { createGeocoder } from '../../src/main/nominatim.js';
import { parseTilePath } from '../../src/main/tiles.js';

const bbox = { south: 33.777, west: -84.389, north: 33.786, east: -84.379 };

describe('region cache', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'trafficsim-cache-'));
  afterAll(() => rm(dir, { recursive: true, force: true }));

  it('returns null for an uncached region', async () => {
    expect(await loadRegion(dir, bbox)).toBeNull();
    expect(await listRegions(path.join(dir, 'missing'))).toEqual([]);
  });

  it('round-trips data and metadata, newest first', async () => {
    await saveRegion(dir, { name: 'A', bbox, endpoint: 'x', data: { elements: [1] }, fetchedAt: '2026-01-01T00:00:00Z' });
    const b2 = { ...bbox, south: 33.7 };
    await saveRegion(dir, { name: 'B', bbox: b2, endpoint: 'x', data: { elements: [2] }, fetchedAt: '2026-02-01T00:00:00Z' });
    const got = await loadRegion(dir, bbox);
    expect(got?.data).toEqual({ elements: [1] });
    expect(got?.meta).toMatchObject({ name: 'A', key: cacheKey(bbox) });
    expect((await listRegions(dir)).map((r) => r.name)).toEqual(['B', 'A']);
  });

  it('a refresh replaces the cached data for the same box', async () => {
    await saveRegion(dir, { name: 'A', bbox, endpoint: 'x', data: { elements: [9] }, fetchedAt: '2026-03-01T00:00:00Z' });
    expect((await loadRegion(dir, bbox))?.data).toEqual({ elements: [9] });
    expect(await listRegions(dir)).toHaveLength(2);
  });
});

describe('geocoder', () => {
  it('spaces requests at least minIntervalMs apart, even when concurrent', async () => {
    let t = 0;
    const times = [];
    const fetchImpl = async () => {
      times.push(t);
      return { ok: true, json: async () => [{ display_name: 'X', lat: '1', lon: '2', boundingbox: ['0', '2', '1', '3'] }] };
    };
    const g = createGeocoder({ minIntervalMs: 1000, fetchImpl, now: () => t, sleep: async (ms) => { t += ms; } });
    const [a] = await Promise.all([g.search('a'), g.search('b'), g.search('c')]);
    expect(times).toEqual([0, 1000, 2000]);
    expect(a[0].bbox).toEqual({ south: 0, north: 2, west: 1, east: 3 });
  });
});

describe('parseTilePath', () => {
  it('accepts valid tiles and rejects out-of-range ones', () => {
    expect(parseTilePath('/tiles/15/8600/13100.png')).toEqual({ z: 15, x: 8600, y: 13100 });
    expect(parseTilePath('/tiles/2/4/0.png')).toBeNull();
    expect(parseTilePath('/tiles/20/0/0.png')).toBeNull();
    expect(parseTilePath('/tiles/../../etc/passwd')).toBeNull();
  });
});
