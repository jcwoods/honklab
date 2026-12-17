import { describe, expect, it } from 'vitest';
import { OverpassError, buildQuery, fetchRegion, parseOverpassResponse } from '../../src/main/overpass.js';

const bbox = { south: 33.777, west: -84.389, north: 33.786, east: -84.379 };

describe('buildQuery', () => {
  const q = buildQuery(bbox, 60);
  it('asks for JSON with the timeout and bbox', () => {
    expect(q).toContain('[out:json][timeout:60]');
    expect(q).toContain('33.777,-84.389,33.786,-84.379');
  });
  it('requests roads, their nodes, devices and turn restrictions', () => {
    expect(q).toMatch(/way\["highway"~".*residential.*_link\)\$"\]/);
    expect(q).toContain('traffic_signals|stop|give_way|mini_roundabout');
    expect(q).toContain('"type"="restriction"');
    expect(q).toContain('node(w.roads)');
  });
});

describe('parseOverpassResponse', () => {
  it('accepts a normal response', () => {
    expect(parseOverpassResponse(200, '{"elements":[{"type":"node","id":1}]}').elements).toHaveLength(1);
  });
  it('rejects an HTML error page returned with status 200', () => {
    const html = '<html><body><p><strong>Error</strong>: runtime error: open64: 2 No such file</p></body></html>';
    expect(() => parseOverpassResponse(200, html)).toThrow(/error page: runtime error: open64/);
  });
  it('rejects a runtime-error remark', () => {
    expect(() => parseOverpassResponse(200, '{"elements":[],"remark":"runtime error: Query timed out"}')).toThrow(/timed out/);
  });
  it('rejects empty results and rate limiting', () => {
    expect(() => parseOverpassResponse(200, '{"elements":[]}')).toThrow(/no data/);
    expect(() => parseOverpassResponse(429, '')).toThrow(/rate-limiting/);
  });
});

describe('fetchRegion', () => {
  const ok = { status: 200, text: async () => '{"elements":[{"type":"node","id":1}]}' };
  const bad = { status: 504, text: async () => '' };

  it('falls back to the next endpoint', async () => {
    const calls = [];
    const fetchImpl = async (url) => { calls.push(url); return calls.length === 1 ? bad : ok; };
    const res = await fetchRegion(bbox, { endpoints: ['https://a.example/api', 'https://b.example/api'], timeoutSeconds: 5, fetchImpl });
    expect(res.endpoint).toBe('https://b.example/api');
    expect(calls).toHaveLength(2);
  });

  it('reports every endpoint failure', async () => {
    const fetchImpl = async () => bad;
    await expect(fetchRegion(bbox, { endpoints: ['https://a.example/api', 'https://b.example/api'], timeoutSeconds: 5, fetchImpl }))
      .rejects.toThrow(OverpassError);
  });
});
