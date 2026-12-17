// Local planar projection (equirectangular about the region center).
// Accurate to well under 0.1% over the 25 km² maximum region size.
// x points east, y points north, both in meters.

const R = 6371008.8; // mean Earth radius, meters
const RAD = Math.PI / 180;

/**
 * @typedef {{ south: number, west: number, north: number, east: number }} BBox
 * @typedef {{ minX: number, minY: number, maxX: number, maxY: number }} Rect
 */

/**
 * @param {BBox} bbox
 */
export function createProjection(bbox) {
  const lat0 = (bbox.south + bbox.north) / 2;
  const lon0 = (bbox.west + bbox.east) / 2;
  const kx = R * RAD * Math.cos(lat0 * RAD);
  const ky = R * RAD;
  /** @param {number} lat @param {number} lon @returns {[number, number]} */
  const project = (lat, lon) => [(lon - lon0) * kx, (lat - lat0) * ky];
  /** @param {number} x @param {number} y @returns {[number, number]} */
  const unproject = (x, y) => [y / ky + lat0, x / kx + lon0];
  const [minX, minY] = project(bbox.south, bbox.west);
  const [maxX, maxY] = project(bbox.north, bbox.east);
  return { lat0, lon0, project, unproject, /** @type {Rect} */ rect: { minX, minY, maxX, maxY } };
}

/**
 * Area of a lat/lon bounding box in km² (same projection as above).
 * @param {BBox} bbox
 */
export function bboxAreaKm2(bbox) {
  const { rect } = createProjection(bbox);
  return ((rect.maxX - rect.minX) * (rect.maxY - rect.minY)) / 1e6;
}
