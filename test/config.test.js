import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const load = (f) => JSON.parse(readFileSync(new URL(`../config/${f}`, import.meta.url), 'utf8'));

describe('config/defaults.json', () => {
  const d = load('defaults.json');

  it('default vehicle mix totals 100%', () => {
    const total = Object.values(d.defaultVehicleMixPercent).reduce((s, x) => s + x, 0);
    expect(total).toBeCloseTo(100, 9);
  });
  it('every mix entry has a vehicle type and vice versa', () => {
    expect(Object.keys(d.defaultVehicleMixPercent).sort()).toEqual(Object.keys(d.vehicleTypes).sort());
  });
  it('uses the specified timestep', () => expect(d.simulation.timestepSeconds).toBe(0.1));
});

describe('config/rules-ga.json', () => {
  it('is Georgia, right-hand traffic', () => {
    const r = load('rules-ga.json');
    expect(r.state).toBe('GA');
    expect(r.drivingSide).toBe('right');
  });
});
