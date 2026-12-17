// Small hand-made OSM networks for builder tests. Coordinates are given in
// meters east/north of a fixed center and converted to lat/lon, so tests can
// reason in meters. Output matches the Overpass JSON format.

export const CENTER = { lat: 33.78, lon: -84.38 };
const M_PER_DEG_LAT = 111194.93;
const mPerDegLon = M_PER_DEG_LAT * Math.cos((CENTER.lat * Math.PI) / 180);

/** @param {number} x @param {number} y */
export const toLatLon = (x, y) => ({ lat: CENTER.lat + y / M_PER_DEG_LAT, lon: CENTER.lon + x / mPerDegLon });

/** BBox of a square with half-size h meters around the center. */
export const bboxAround = (h) => {
  const sw = toLatLon(-h, -h);
  const ne = toLatLon(h, h);
  return { south: sw.lat, west: sw.lon, north: ne.lat, east: ne.lon };
};

/**
 * @param {{ nodes: Record<string, [number, number, Record<string,string>?]>,
 *           ways: { id?: number, nodes: string[], tags: Record<string,string> }[],
 *           relations?: { tags: Record<string,string>, members: {type:string, ref:string, role:string}[] }[] }} spec
 * Node names map to ids 1, 2, 3, ... in insertion order; ways default to 100, 101, ...
 */
export function osm(spec) {
  const ids = new Map();
  const elements = [];
  let i = 1;
  for (const [name, [x, y, tags]] of Object.entries(spec.nodes)) {
    ids.set(name, i);
    elements.push({ type: 'node', id: i++, ...toLatLon(x, y), ...(tags ? { tags } : {}) });
  }
  const wayIds = [];
  spec.ways.forEach((w, k) => {
    const id = w.id ?? 100 + k;
    wayIds.push(id);
    elements.push({ type: 'way', id, nodes: w.nodes.map((n) => ids.get(n)), tags: w.tags });
  });
  (spec.relations ?? []).forEach((r, k) => {
    elements.push({
      type: 'relation', id: 1000 + k, tags: r.tags,
      members: r.members.map((m) => ({ type: m.type, role: m.role, ref: m.type === 'node' ? ids.get(m.ref) : Number(m.ref) })),
    });
  });
  return { elements, ids, wayIds };
}

const road = (cls, extra = {}) => ({ highway: cls, ...extra });

/** A 4-way cross at the origin with 100 m arms: N-S way 100, E-W way 101. */
export function fourWay({ center = {}, ns = road('secondary'), ew = road('residential'), extraNodes = {} } = {}) {
  return osm({
    nodes: { c: [0, 0, center], n: [0, 100], s: [0, -100], e: [100, 0], w: [-100, 0], ...extraNodes },
    ways: [
      { nodes: ['s', 'c', 'n'], tags: ns },
      { nodes: ['w', 'c', 'e'], tags: ew },
    ],
  });
}

export { road };
