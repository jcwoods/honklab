// Planar geometry helpers for polylines given as arrays of [x, y].

/** @typedef {[number, number]} Pt */

/** @param {Pt} a @param {Pt} b */
export const dist = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);

/** @param {Pt[]} pts */
export function polylineLength(pts) {
  let s = 0;
  for (let i = 1; i < pts.length; i++) s += dist(pts[i - 1], pts[i]);
  return s;
}

/**
 * Heading in degrees (0 = east, counter-clockwise positive) from a to b.
 * @param {Pt} a @param {Pt} b
 */
export const heading = (a, b) => (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI;

/**
 * Heading leaving the start of a polyline, measured over the first
 * `span` meters so tiny end segments don't distort it.
 * @param {Pt[]} pts @param {number} [span]
 */
export function startHeading(pts, span = 15) {
  const a = pts[0];
  let b = pts[1];
  let s = 0;
  for (let i = 1; i < pts.length; i++) {
    b = pts[i];
    s += dist(pts[i - 1], pts[i]);
    if (s >= span) break;
  }
  return heading(a, b);
}

/** Heading arriving at the end of a polyline. @param {Pt[]} pts @param {number} [span] */
export function endHeading(pts, span = 15) {
  const rev = [...pts].reverse();
  return wrapDeg(startHeading(rev, span) + 180);
}

/** Wrap an angle in degrees into (-180, 180]. @param {number} d */
export function wrapDeg(d) {
  let x = ((d + 180) % 360 + 360) % 360 - 180;
  if (x === -180) x = 180;
  return x;
}

/**
 * Liang-Barsky: portion of segment a->b inside rect, as parameters
 * [t0, t1] in [0, 1], or null if it misses (or only touches) the rect.
 * @param {Pt} a @param {Pt} b
 * @param {{minX:number,minY:number,maxX:number,maxY:number}} r
 * @returns {[number, number] | null}
 */
export function clipSegment(a, b, r) {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  let t0 = 0;
  let t1 = 1;
  const p = [-dx, dx, -dy, dy];
  const q = [a[0] - r.minX, r.maxX - a[0], a[1] - r.minY, r.maxY - a[1]];
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) {
      if (q[i] < 0) return null;
    } else {
      const t = q[i] / p[i];
      if (p[i] < 0) { if (t > t1) return null; if (t > t0) t0 = t; }
      else { if (t < t0) return null; if (t < t1) t1 = t; }
    }
  }
  if (t1 - t0 < 1e-12) return null;
  return [t0, t1];
}

/** @param {Pt} a @param {Pt} b @param {number} t @returns {Pt} */
export const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
