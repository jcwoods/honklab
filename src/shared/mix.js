// Vehicle mix helpers (spec 5, "Vehicle mix editor"). Percentages are kept
// in 0.1 % steps; a mix is valid when it totals exactly 100 %.

/** @param {number} x */
export const roundTenth = (x) => Math.round(x * 10) / 10;

/** Total of a mix in percent, rounded to 0.1 % to hide float noise. @param {Record<string, number>} mix */
export function mixTotal(mix) {
  return roundTenth(Object.values(mix).reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0));
}

/** @param {Record<string, number>} mix */
export const mixIsValid = (mix) => Math.abs(mixTotal(mix) - 100) < 1e-6;

/**
 * Scale a mix so it totals exactly 100 % in 0.1 % steps (largest remainder,
 * so the rounded values still add up). Returns null when everything is 0.
 * @param {Record<string, number>} mix
 * @returns {Record<string, number> | null}
 */
export function normalizeMix(mix) {
  const keys = Object.keys(mix);
  const vals = keys.map((k) => Math.max(0, Number.isFinite(mix[k]) ? mix[k] : 0));
  const total = vals.reduce((a, b) => a + b, 0);
  if (total <= 0) return null;
  const exact = vals.map((v) => (v * 1000) / total); // in tenths of a percent
  const floor = exact.map(Math.floor);
  let left = 1000 - floor.reduce((a, b) => a + b, 0);
  const order = exact.map((x, i) => ({ i, r: x - floor[i] })).sort((a, b) => b.r - a.r || a.i - b.i);
  for (const { i } of order) {
    if (left <= 0) break;
    floor[i]++;
    left--;
  }
  return Object.fromEntries(keys.map((k, i) => [k, floor[i] / 10]));
}
