// Intelligent Driver Model (Treiber, Hennecke & Helbing 2000).

/**
 * @typedef {object} IdmParams
 * @property {number} a      Maximum acceleration (m/s²).
 * @property {number} b      Comfortable deceleration (m/s², positive).
 * @property {number} T      Desired time headway (s).
 * @property {number} s0     Minimum standstill gap (m).
 * @property {number} delta  Acceleration exponent (usually 4).
 * @property {number} bMax   Physical braking limit (m/s², positive).
 */

/**
 * Desired dynamic gap s*.
 * @param {number} v  Own speed.
 * @param {number} dv Approach rate: own speed minus leader speed.
 * @param {IdmParams} p
 */
export function desiredGap(v, dv, p) {
  return p.s0 + Math.max(0, v * p.T + (v * dv) / (2 * Math.sqrt(p.a * p.b)));
}

/**
 * IDM acceleration, clamped to [-bMax, a].
 * @param {number} v     Own speed (m/s).
 * @param {number} v0    Desired speed (m/s).
 * @param {number} gap   Bumper-to-bumper gap to the leader (m); Infinity if none.
 * @param {number} dv    Own speed minus leader speed (m/s).
 * @param {IdmParams} p
 */
export function idmAccel(v, v0, gap, dv, p) {
  const free = 1 - Math.pow(v / Math.max(v0, 0.1), p.delta);
  let interaction = 0;
  if (gap !== Infinity) {
    if (gap <= 0) return -p.bMax;
    const s = desiredGap(v, dv, p) / gap;
    interaction = s * s;
  }
  const acc = p.a * (free - interaction);
  return Math.max(-p.bMax, Math.min(p.a, acc));
}
