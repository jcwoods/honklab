import { describe, expect, it } from 'vitest';
import { clipSegment, endHeading, startHeading, wrapDeg } from '../../src/sim/network/geometry.js';
import { lanesPerDirection, onewayDir, parseMaxspeed, parseTurnLanes, isDrivable } from '../../src/sim/network/osm-tags.js';
import { bboxAreaKm2, createProjection } from '../../src/sim/network/projection.js';
import { mphToMps } from '../../src/shared/units.js';

describe('osm-tags', () => {
  it('parses maxspeed: mph, bare km/h, explicit km/h, junk', () => {
    expect(parseMaxspeed('35 mph')).toBeCloseTo(mphToMps(35), 9);
    expect(parseMaxspeed('35mph')).toBeCloseTo(mphToMps(35), 9);
    expect(parseMaxspeed('50')).toBeCloseTo(50 / 3.6, 9);
    expect(parseMaxspeed('50 km/h')).toBeCloseTo(50 / 3.6, 9);
    expect(parseMaxspeed('none')).toBeNull();
    expect(parseMaxspeed('US:urban')).toBeNull();
    expect(parseMaxspeed(undefined)).toBeNull();
  });
  it('reads one-way direction, including implied cases', () => {
    expect(onewayDir({ highway: 'residential' })).toBe(0);
    expect(onewayDir({ highway: 'residential', oneway: 'yes' })).toBe(1);
    expect(onewayDir({ highway: 'residential', oneway: '-1' })).toBe(-1);
    expect(onewayDir({ highway: 'primary', junction: 'roundabout' })).toBe(1);
    expect(onewayDir({ highway: 'motorway' })).toBe(1);
    expect(onewayDir({ highway: 'motorway', oneway: 'no' })).toBe(0);
  });
  it('derives lanes per direction', () => {
    expect(lanesPerDirection({ 'lanes:forward': '2', 'lanes:backward': '1' }, 0, 1)).toMatchObject({ forward: 2, backward: 1 });
    expect(lanesPerDirection({ lanes: '4' }, 0, 1)).toMatchObject({ forward: 2, backward: 2 });
    expect(lanesPerDirection({ lanes: '3' }, 0, 1)).toMatchObject({ forward: 1, backward: 1 });
    expect(lanesPerDirection({ lanes: '3' }, 1, 1)).toMatchObject({ forward: 3, backward: 0 });
    expect(lanesPerDirection({ lanes: '2' }, -1, 1)).toMatchObject({ forward: 0, backward: 2 });
    expect(lanesPerDirection({}, 0, 2)).toMatchObject({ forward: 2, backward: 2, source: 'default' });
    expect(lanesPerDirection({ lanes: '1' }, 0, 1)).toMatchObject({ forward: 1, backward: 1 });
  });
  it('filters drivable ways', () => {
    expect(isDrivable({ highway: 'residential' })).toBe(true);
    expect(isDrivable({ highway: 'primary_link' })).toBe(true);
    expect(isDrivable({ highway: 'footway' })).toBe(false);
    expect(isDrivable({ highway: 'residential', access: 'no' })).toBe(false);
    expect(isDrivable({ highway: 'service', motor_vehicle: 'no' })).toBe(false);
  });
  it('parses turn:lanes', () => {
    expect(parseTurnLanes('left|through;right')).toEqual([['left'], ['through', 'right']]);
    expect(parseTurnLanes('|right')).toEqual([['none'], ['right']]);
  });
});

describe('geometry', () => {
  const r = { minX: 0, minY: 0, maxX: 10, maxY: 10 };
  it('clips segments with Liang-Barsky', () => {
    expect(clipSegment([-5, 5], [15, 5], r)).toEqual([0.25, 0.75]);
    expect(clipSegment([1, 1], [2, 2], r)).toEqual([0, 1]);
    expect(clipSegment([-5, -5], [-1, 20], r)).toBeNull();
  });
  it('computes start/end headings (0 = east, CCW positive)', () => {
    expect(startHeading([[0, 0], [10, 0]])).toBeCloseTo(0);
    expect(endHeading([[0, 0], [10, 0]])).toBeCloseTo(0);
    expect(endHeading([[0, 0], [0, 10]])).toBeCloseTo(90);
    expect(endHeading([[0, 0], [10, 0], [10, -10]], 5)).toBeCloseTo(-90);
    expect(endHeading([[0, 0], [10, 0], [10, -10]])).toBeCloseTo(-45); // 15 m span: chord
  });
  it('wraps angles into (-180, 180]', () => {
    expect(wrapDeg(190)).toBe(-170);
    expect(wrapDeg(-180)).toBe(180);
    expect(wrapDeg(360)).toBe(0);
  });
});

describe('projection', () => {
  it('round-trips and measures area', () => {
    const b = { south: 33.77, west: -84.39, north: 33.78, east: -84.38 };
    const p = createProjection(b);
    const [lat, lon] = p.unproject(...p.project(33.775, -84.385));
    expect(lat).toBeCloseTo(33.775, 9);
    expect(lon).toBeCloseTo(-84.385, 9);
    // 0.01° x 0.01° at 33.8° N ≈ 1.112 km x 0.925 km
    expect(bboxAreaKm2(b)).toBeCloseTo(1.0286, 2);
  });
});
