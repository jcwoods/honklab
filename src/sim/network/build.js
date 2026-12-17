// OSM (Overpass JSON) -> simulation road network (spec section 3).
// Pure function: no I/O, deterministic for a given input.
//
// Output structure (all ids are array indices):
//   nodes      junctions, joints, dead ends and boundary points
//   edges      road pieces between two nodes, with geometry and attributes
//   links      directed travel on an edge (one per open direction)
//   movements  legal link-to-link transitions at a node, with a turn type
//   devices    signals, stop/yield signs and roundabouts with their approaches
//   summary    counts for the import summary, including OSM device accounting

import { createProjection } from './projection.js';
import { clipSegment, endHeading, lerp, polylineLength, startHeading, wrapDeg, dist } from './geometry.js';
import {
  DEVICE_TAGS, classRank, isDrivable, lanesPerDirection, onewayDir, parseMaxspeed, parseTurnLanes,
} from './osm-tags.js';
import { mphToMps } from '../../shared/units.js';

/**
 * @typedef {{south:number, west:number, north:number, east:number}} BBox
 * @typedef {{ x:number, y:number, osm:number|null, boundary:boolean, key?:string }} PiecePt
 * @typedef {{ way:any, pts:PiecePt[] }} Piece
 */

const EPS_T = 1e-9;
/** Turn type named by an OSM restriction value (after the no_/only_ prefix). */
const RESTRICTION_TURN = { left_turn: 'left', right_turn: 'right', straight_on: 'through', u_turn: 'uturn' };
const BOUNDARY_EPS_M = 0.05;

/**
 * @param {{ elements: any[] }} osm  Overpass JSON response.
 * @param {BBox} bbox
 * @param {any} cfg  Contents of config/defaults.json.
 */
export function buildNetwork(osm, bbox, cfg) {
  const netCfg = cfg.network;
  const proj = createProjection(bbox);
  const rect = proj.rect;
  /** @type {string[]} */
  const warnings = [];

  // ---- Index the response --------------------------------------------------
  /** @type {Map<number, any>} */
  const osmNodes = new Map();
  const ways = [];
  const restrictions = [];
  for (const el of osm.elements) {
    if (el.type === 'node') osmNodes.set(el.id, el);
    else if (el.type === 'way' && isDrivable(el.tags)) ways.push(el);
    else if (el.type === 'relation' && el.tags?.type === 'restriction') restrictions.push(el);
  }
  const insideBBox = (n) => n.lat >= bbox.south && n.lat <= bbox.north && n.lon >= bbox.west && n.lon <= bbox.east;
  const onRectEdge = (p) =>
    Math.abs(p.x - rect.minX) < BOUNDARY_EPS_M || Math.abs(p.x - rect.maxX) < BOUNDARY_EPS_M ||
    Math.abs(p.y - rect.minY) < BOUNDARY_EPS_M || Math.abs(p.y - rect.maxY) < BOUNDARY_EPS_M;

  // ---- 1. Project and clip ways to the region ---------------------------------
  /** @type {Piece[]} */
  const pieces = [];
  for (const way of ways) {
    // Runs of consecutive nodes we have coordinates for.
    /** @type {PiecePt[][]} */
    const runs = [[]];
    for (const id of way.nodes) {
      const n = osmNodes.get(id);
      if (!n) { runs.push([]); continue; }
      const [x, y] = proj.project(n.lat, n.lon);
      const run = runs[runs.length - 1];
      const prev = run[run.length - 1];
      if (prev && prev.osm === id) continue; // duplicate consecutive node
      run.push({ x, y, osm: id, boundary: false });
    }
    for (const run of runs) {
      if (run.length < 2) continue;
      for (const pts of clipRun(run, rect)) {
        // An OSM node exactly on the region edge where the way continues
        // outside is also a boundary point.
        for (const end of [pts[0], pts[pts.length - 1]]) {
          const wayEnd = end.osm === way.nodes[0] || end.osm === way.nodes[way.nodes.length - 1];
          if (!end.boundary && !wayEnd && onRectEdge(end)) end.boundary = true;
        }
        if (polylineLength(pts.map((p) => [p.x, p.y])) > 0) pieces.push({ way, pts });
      }
    }
  }
  if (pieces.length === 0) warnings.push('No drivable roads were found in this region.');

  // ---- 2. Where each OSM node occurs ------------------------------------------
  /** @type {Map<number, {piece:number, idx:number}[]>} */
  const occ = new Map();
  pieces.forEach((pc, pi) => pc.pts.forEach((p, idx) => {
    if (p.osm === null) return;
    let list = occ.get(p.osm);
    if (!list) occ.set(p.osm, (list = []));
    list.push({ piece: pi, idx });
  }));
  const isJunction = (osmId) => (occ.get(osmId)?.length ?? 0) >= 2;
  const isPieceEnd = (o) => o.idx === 0 || o.idx === pieces[o.piece].pts.length - 1;

  // ---- 3. Place OSM control devices (snap to a nearby junction) -------------------
  const snapM = netCfg.deviceSnapDistanceM;
  const devNodes = [...osmNodes.values()]
    .filter((n) => n.tags && DEVICE_TAGS.includes(n.tags.highway) && insideBBox(n))
    .sort((a, b) => a.id - b.id);
  /** @type {Set<number>} */
  const splitExtra = new Set();
  /**
   * @type {{ osm:number, kind:string, tags:any, how:'onNode'|'snapped'|'ownNode', at:number,
   *          dirTag:'forward'|'backward'|null, snap?:{piece:number, jIdx:number, side:1|-1} }[]}
   */
  const placements = [];
  /** @type {{ osm:number, kind:string, reason:string }[]} */
  const skipped = [];

  for (const d of devNodes) {
    const kind = d.tags.highway;
    const o = occ.get(d.id);
    if (!o) { skipped.push({ osm: d.id, kind, reason: 'not on a drivable road' }); continue; }
    const dirTag = parseDirection(kind === 'traffic_signals' ? d.tags['traffic_signals:direction'] : d.tags.direction);
    if (isJunction(d.id) || isPieceEnd(o[0])) {
      placements.push({ osm: d.id, kind, tags: d.tags, how: 'onNode', at: d.id, dirTag });
      continue;
    }
    const { piece, idx } = o[0];
    const pts = pieces[piece].pts;
    let best = null;
    const sides = dirTag === 'forward' ? [1] : dirTag === 'backward' ? [-1] : [1, -1];
    for (const side of sides) {
      let s = 0;
      for (let j = idx + side; j >= 0 && j < pts.length; j += side) {
        s += dist([pts[j - side].x, pts[j - side].y], [pts[j].x, pts[j].y]);
        if (s > snapM) break;
        const p = pts[j];
        if (p.osm !== null && isJunction(p.osm)) {
          if (!best || s < best.d) best = { d: s, side, jIdx: j };
          break;
        }
      }
    }
    if (best) {
      placements.push({
        osm: d.id, kind, tags: d.tags, how: 'snapped', at: /** @type {number} */ (pts[best.jIdx].osm), dirTag,
        snap: { piece, jIdx: best.jIdx, side: /** @type {1|-1} */ (best.side) },
      });
    } else {
      splitExtra.add(d.id);
      placements.push({ osm: d.id, kind, tags: d.tags, how: 'ownNode', at: d.id, dirTag });
    }
  }

  // ---- 4. Split pieces into edges between graph nodes ----------------------------
  /** @type {{ id:number, key:string, x:number, y:number, osm:number|null, boundary:boolean, kind:string, degree:number }[]} */
  const nodes = [];
  /** @type {Map<string, number>} */
  const nodeByKey = new Map();
  let synth = 0;
  const nodeFor = (/** @type {PiecePt} */ p) => {
    p.key ??= p.osm !== null ? `n${p.osm}` : `b${synth++}`;
    let id = nodeByKey.get(p.key);
    if (id === undefined) {
      id = nodes.length;
      nodes.push({ id, key: p.key, x: p.x, y: p.y, osm: p.osm, boundary: false, kind: '', degree: 0 });
      nodeByKey.set(p.key, id);
    }
    if (p.boundary) nodes[id].boundary = true;
    return id;
  };
  const isSplit = (/** @type {PiecePt} */ p) => p.osm !== null && (isJunction(p.osm) || splitExtra.has(p.osm));

  const edges = [];
  /** @type {number[][]} */
  const edgesByPiece = pieces.map(() => []);
  pieces.forEach((pc, pi) => {
    const pts = pc.pts;
    let start = 0;
    for (let i = 1; i < pts.length; i++) {
      if (i === pts.length - 1 || isSplit(pts[i])) {
        const slice = pts.slice(start, i + 1);
        const points = slice.map((p) => /** @type {[number, number]} */ ([p.x, p.y]));
        const length = polylineLength(points);
        if (length > 0) {
          const e = makeEdge(edges.length, pc.way, points, length, nodeFor(slice[0]), nodeFor(slice[slice.length - 1]), cfg);
          e.piece = pi; e.startIdx = start; e.endIdx = i;
          edges.push(e);
          edgesByPiece[pi].push(e.id);
        }
        start = i;
      }
    }
  });

  // ---- 5. Directed links ---------------------------------------------------------
  const links = [];
  for (const e of edges) {
    for (const dir of /** @type {const} */ ([1, -1])) {
      const lanes = dir === 1 ? e.lanesForward : e.lanesBackward;
      if (lanes <= 0) continue;
      const pts = dir === 1 ? e.points : [...e.points].reverse();
      const link = {
        id: links.length, edge: e.id, dir,
        from: dir === 1 ? e.from : e.to, to: dir === 1 ? e.to : e.from,
        lanes, speed: e.speed, length: e.length,
        turnLanes: dir === 1 ? e.turnLanesForward : e.turnLanesBackward,
        headingStart: startHeading(pts), headingEnd: endHeading(pts),
      };
      links.push(link);
      if (dir === 1) e.linkForward = link.id; else e.linkBackward = link.id;
    }
  }

  // ---- 6. Node kinds -------------------------------------------------------------
  for (const e of edges) { nodes[e.from].degree++; nodes[e.to].degree++; }
  for (const n of nodes) {
    n.kind = n.boundary ? 'boundary' : n.degree <= 1 ? 'deadEnd' : n.degree === 2 ? 'joint' : 'intersection';
  }

  // ---- 6b. Stop-line setback ---------------------------------------------------
  // Where a link's stop line sits, in meters before its end node: clear of
  // the widest crossing road at intersections, at the node elsewhere.
  const laneW = cfg.laneWidthMeters;
  const halfWidth = nodes.map(() => 0);
  for (const e of edges) {
    const hw = ((e.lanesForward + e.lanesBackward) * laneW) / 2;
    for (const n of [e.from, e.to]) halfWidth[n] = Math.max(halfWidth[n], hw);
  }
  const clearance = (n) => (nodes[n].kind === 'intersection' ? halfWidth[n] + netCfg.stopLineMarginM : 0);
  for (const l of links) {
    // stopBack: stop line before the end node. startClear: where a vehicle
    // has fully left the start node's intersection area.
    l.stopBack = Math.round(Math.min(clearance(l.to), l.length * 0.4) * 100) / 100;
    l.startClear = Math.round(Math.min(clearance(l.from), l.length * 0.4) * 100) / 100;
  }

  // ---- 7. Movements ----------------------------------------------------------------
  const inLinks = nodes.map(() => /** @type {number[]} */ ([]));
  const outLinks = nodes.map(() => /** @type {number[]} */ ([]));
  for (const l of links) { inLinks[l.to].push(l.id); outLinks[l.from].push(l.id); }
  let movements = [];
  for (const n of nodes) {
    if (n.kind === 'boundary') continue; // vehicles leave the region here
    for (const li of inLinks[n.id]) {
      const L = links[li];
      for (const mi of outLinks[n.id]) {
        const M = links[mi];
        const uturn = M.edge === L.edge && M.dir !== L.dir;
        // No U-turns except at dead ends, including effective ones where
        // every other road at the node is one-way inbound.
        const onlyWayOn = outLinks[n.id].every((o) => o === mi || (links[o].edge === L.edge && links[o].dir !== L.dir));
        if (uturn && n.kind !== 'deadEnd' && !onlyWayOn) continue;
        const angle = wrapDeg(M.headingStart - L.headingEnd);
        const turn = uturn ? 'uturn'
          : Math.abs(angle) <= netCfg.throughAngleDeg ? 'through'
          : angle > 0 ? 'left' : 'right';
        movements.push({ id: -1, node: n.id, from: li, to: mi, turn, angle: Math.round(angle) });
      }
    }
  }

  // ---- 8. Turn restrictions --------------------------------------------------------
  const tr = { total: restrictions.length, applied: 0, unsupported: 0, unmatched: 0 };
  const banned = new Set();
  const mvKey = (from, to) => `${from}>${to}`;
  const turnOf = new Map(movements.map((m) => [mvKey(m.from, m.to), m.turn]));
  for (const rel of restrictions) {
    const from = rel.members.find((m) => m.role === 'from');
    const via = rel.members.filter((m) => m.role === 'via');
    const to = rel.members.find((m) => m.role === 'to');
    const kind = rel.tags.restriction ?? rel.tags['restriction:motorcar'];
    const except = (rel.tags.except ?? '').split(';').map((s) => s.trim());
    if (!from || !to || via.length !== 1 || via[0].type !== 'node' || from.type !== 'way' || to.type !== 'way' || !kind) {
      tr.unsupported++; continue;
    }
    if (except.includes('motorcar')) { tr.unsupported++; continue; }
    const vn = nodeByKey.get(`n${via[0].ref}`);
    if (vn === undefined) { tr.unmatched++; continue; }
    const ins = inLinks[vn].filter((l) => edges[links[l].edge].way === from.ref);
    const outs = outLinks[vn].filter((l) => edges[links[l].edge].way === to.ref);
    if (ins.length === 0 || outs.length === 0) { tr.unmatched++; continue; }
    const mode = kind.startsWith('no_') ? 'no' : kind.startsWith('only_') ? 'only' : null;
    const wantTurn = RESTRICTION_TURN[kind.replace(/^(no|only)_/, '')];
    if (!mode || !wantTurn) { tr.unsupported++; continue; }
    for (const a of ins) {
      // When the to-way runs through the via node it offers two exits; the
      // restriction's turn type picks the one it means. A single candidate is
      // taken as-is (the geometry may be skewed).
      const cands = outs.filter((b) => turnOf.has(mvKey(a, b)) || wantTurn === 'uturn');
      let targets = cands.length <= 1 ? cands : cands.filter((b) => turnOf.get(mvKey(a, b)) === wantTurn);
      if (targets.length === 0) targets = cands;
      if (mode === 'no') for (const b of targets) banned.add(mvKey(a, b));
      else for (const b of outLinks[vn]) if (!targets.includes(b)) banned.add(mvKey(a, b));
    }
    tr.applied++;
  }
  movements = movements.filter((m) => !banned.has(mvKey(m.from, m.to)));
  movements.forEach((m, i) => { m.id = i; });
  if (tr.unsupported > 0) warnings.push(`${tr.unsupported} turn restriction(s) use features not supported in v1 (via-ways, exceptions) and were ignored.`);

  // ---- 9. Devices ------------------------------------------------------------------
  const devices = buildDevices({
    placements, skipped, nodes, edges, links, inLinks, edgesByPiece, occ, nodeByKey, netCfg, warnings,
  });

  // ---- Summary ----------------------------------------------------------------------
  const osmDeviceNodes = {};
  for (const k of DEVICE_TAGS) {
    osmDeviceNodes[k] = { raw: 0, onNode: 0, snapped: 0, ownNode: 0, skipped: 0 };
  }
  for (const d of devNodes) osmDeviceNodes[d.tags.highway].raw++;
  for (const s of skipped) osmDeviceNodes[s.kind].skipped++;
  const skippedSet = new Set(skipped.map((s) => s.osm));
  for (const p of placements) if (!skippedSet.has(p.osm)) osmDeviceNodes[p.kind][p.how]++;

  const count = (t) => devices.filter((d) => d.type === t).length;
  const summary = {
    roads: {
      ways: new Set(edges.map((e) => e.way)).size,
      edges: edges.length,
      lengthKm: Math.round(edges.reduce((s, e) => s + e.length, 0)) / 1000,
    },
    intersections: nodes.filter((n) => n.kind === 'intersection').length,
    boundaryNodes: nodes.filter((n) => n.kind === 'boundary').length,
    deadEnds: nodes.filter((n) => n.kind === 'deadEnd').length,
    signals: count('signal'),
    stops: count('stop'),
    allWayStops: devices.filter((d) => d.type === 'stop' && d.allWay).length,
    yields: count('yield'),
    roundabouts: count('roundabout'),
    turnRestrictions: tr,
    osmDeviceNodes,
    skippedDevices: skipped,
  };

  return {
    version: 1,
    bbox,
    projection: { lat0: proj.lat0, lon0: proj.lon0 },
    rect,
    nodes, edges, links, movements, devices,
    summary, warnings,
  };
}

// ---------------------------------------------------------------------------------

/**
 * Clip a run of points to the rectangle, producing one piece per stretch
 * inside it. Points created on the edge are boundary points.
 * @param {PiecePt[]} run
 * @param {{minX:number,minY:number,maxX:number,maxY:number}} rect
 * @returns {PiecePt[][]}
 */
function clipRun(run, rect) {
  const out = [];
  /** @type {PiecePt[] | null} */
  let cur = null;
  for (let i = 0; i < run.length - 1; i++) {
    const a = run[i];
    const b = run[i + 1];
    const r = clipSegment([a.x, a.y], [b.x, b.y], rect);
    if (!r) { if (cur) { out.push(cur); cur = null; } continue; }
    const [t0, t1] = r;
    const at = (t) => { const [x, y] = lerp([a.x, a.y], [b.x, b.y], t); return { x, y, osm: null, boundary: true }; };
    if (!cur) cur = [t0 > EPS_T ? at(t0) : a];
    const end = t1 < 1 - EPS_T ? at(t1) : b;
    cur.push(end);
    if (t1 < 1 - EPS_T) { out.push(cur); cur = null; }
  }
  if (cur) out.push(cur);
  return out.filter((p) => p.length >= 2);
}

/** @param {string|undefined} v */
function parseDirection(v) {
  if (v === 'forward') return 'forward';
  if (v === 'backward') return 'backward';
  return null;
}

function makeEdge(id, way, points, length, from, to, cfg) {
  const t = way.tags;
  const cls = cfg.roadClasses[t.highway] ?? cfg.roadClasses.residential;
  const oneway = onewayDir(t);
  const lanes = lanesPerDirection(t, oneway, cls.lanesPerDirection);
  const posted = parseMaxspeed(t.maxspeed);
  const roundabout = t.junction === 'roundabout' || t.junction === 'circular';
  return {
    id, way: way.id, from, to, points, length,
    highway: t.highway,
    name: t.name ?? null,
    oneway,
    roundabout,
    lanesForward: lanes.forward,
    lanesBackward: lanes.backward,
    lanesSource: lanes.source,
    speed: posted ?? mphToMps(cls.speedMph),
    speedSource: posted ? 'maxspeed' : 'default',
    turnLanesForward: parseTurnLanes(t['turn:lanes:forward'] ?? (oneway === 1 ? t['turn:lanes'] : undefined)),
    turnLanesBackward: parseTurnLanes(t['turn:lanes:backward'] ?? (oneway === -1 ? t['turn:lanes'] : undefined)),
    bridge: t.bridge !== undefined && t.bridge !== 'no',
    tunnel: t.tunnel !== undefined && t.tunnel !== 'no',
    layer: Number.parseInt(t.layer ?? '0', 10) || 0,
    linkForward: -1,
    linkBackward: -1,
    piece: -1, startIdx: -1, endIdx: -1,
  };
}

/**
 * Turn device placements into junction-level devices (spec 3, "How imported
 * devices map to approaches"), merging multi-node signals and absorbing signs
 * at roundabouts and signals.
 */
function buildDevices(ctx) {
  const { placements, skipped, nodes, edges, links, inLinks, edgesByPiece, occ, nodeByKey, netCfg, warnings } = ctx;
  const devices = [];
  const nodeOf = (osmId) => /** @type {number} */ (nodeByKey.get(`n${osmId}`));

  /** Incoming links a placement applies to, or 'all'. */
  const approachesOf = (p) => {
    if (p.how === 'snapped') {
      const { piece, jIdx, side } = p.snap;
      const e = edgesByPiece[piece].map((i) => edges[i]).find((x) => (side === 1 ? x.endIdx === jIdx : x.startIdx === jIdx));
      const link = e ? (side === 1 ? e.linkForward : e.linkBackward) : -1;
      return link >= 0 ? [link] : [];
    }
    if (!p.dirTag) return 'all';
    const res = [];
    for (const o of occ.get(p.at) ?? []) {
      for (const ei of edgesByPiece[o.piece]) {
        const e = edges[ei];
        if (p.dirTag === 'forward' && e.endIdx === o.idx && e.linkForward >= 0) res.push(e.linkForward);
        if (p.dirTag === 'backward' && e.startIdx === o.idx && e.linkBackward >= 0) res.push(e.linkBackward);
      }
    }
    return res;
  };

  // Roundabout rings: connected groups of roundabout edges.
  const ringOf = new Map();
  {
    const uf = new UnionFind();
    for (const e of edges) if (e.roundabout) uf.union(e.from, e.to);
    for (const e of edges) if (e.roundabout) { ringOf.set(e.from, uf.find(e.from)); ringOf.set(e.to, uf.find(e.to)); }
    const groups = new Map();
    for (const [n, root] of ringOf) { if (!groups.has(root)) groups.set(root, []); groups.get(root).push(n); }
    for (const ringNodes of groups.values()) {
      const set = new Set(ringNodes);
      const approaches = ringNodes.flatMap((n) => inLinks[n].filter((l) => !edges[links[l].edge].roundabout));
      devices.push({ id: devices.length, type: 'roundabout', mini: false, nodes: ringNodes.sort((a, b) => a - b), approaches, osmNodes: [], source: 'osm' });
      for (const n of set) ringOf.set(n, devices.length - 1);
    }
  }

  // Mini roundabouts.
  for (const p of placements.filter((x) => x.kind === 'mini_roundabout')) {
    const n = nodeOf(p.at);
    if (ringOf.has(n)) { devices[ringOf.get(n)].osmNodes.push(p.osm); continue; }
    devices.push({ id: devices.length, type: 'roundabout', mini: true, nodes: [n], approaches: [...inLinks[n]], osmNodes: [p.osm], source: 'osm' });
    ringOf.set(n, devices.length - 1);
  }

  // Signals: merge signal nodes joined by short edges, then pull in adjacent
  // unsignalled intersection nodes (divided-road crossings).
  const sigPlacements = placements.filter((x) => x.kind === 'traffic_signals');
  const sigNodes = new Map();
  for (const p of sigPlacements) {
    const n = nodeOf(p.at);
    if (!sigNodes.has(n)) sigNodes.set(n, []);
    sigNodes.get(n).push(p.osm);
  }
  const uf = new UnionFind();
  for (const n of sigNodes.keys()) uf.find(n);
  for (const e of edges) {
    if (e.length <= netCfg.signalMergeDistanceM && sigNodes.has(e.from) && sigNodes.has(e.to)) uf.union(e.from, e.to);
  }
  // An unsignalled intersection node joins only when it sits between two
  // signal nodes, linked to both by short non-service edges (e.g. a divided
  // road crossing mapped with signals on two of its four nodes).
  const shortSignalNeighbors = new Map();
  for (const e of edges) {
    if (e.length > netCfg.signalMergeDistanceM || e.highway === 'service') continue;
    for (const [a, b] of [[e.from, e.to], [e.to, e.from]]) {
      if (sigNodes.has(a) && !sigNodes.has(b) && nodes[b].kind === 'intersection' && !ringOf.has(b)) {
        if (!shortSignalNeighbors.has(b)) shortSignalNeighbors.set(b, new Set());
        shortSignalNeighbors.get(b).add(a);
      }
    }
  }
  for (const [b, sigs] of shortSignalNeighbors) {
    if (sigs.size >= 2) for (const a of sigs) uf.union(a, b);
  }
  const clusters = new Map();
  for (const n of uf.members()) {
    const r = uf.find(n);
    if (!clusters.has(r)) clusters.set(r, []);
    clusters.get(r).push(n);
  }
  const signalOf = new Map();
  for (const members of clusters.values()) {
    const set = new Set(members);
    const approaches = members.flatMap((n) => inLinks[n].filter((l) => !set.has(links[l].from)));
    const osmIds = members.flatMap((n) => sigNodes.get(n) ?? []).sort((a, b) => a - b);
    devices.push({ id: devices.length, type: 'signal', nodes: members.sort((a, b) => a - b), approaches, osmNodes: osmIds, timing: null, source: 'osm' });
    for (const n of members) signalOf.set(n, devices.length - 1);
  }

  // Stop and yield signs, grouped per node.
  const signsAt = new Map();
  for (const p of placements.filter((x) => x.kind === 'stop' || x.kind === 'give_way')) {
    const n = nodeOf(p.at);
    if (signalOf.has(n) || ringOf.has(n)) {
      const host = devices[signalOf.get(n) ?? ringOf.get(n)];
      host.osmNodes.push(p.osm);
      if (host.type === 'signal') warnings.push(`OSM ${p.kind} node ${p.osm} is at a signalized intersection; the signal controls it.`);
      continue;
    }
    const appr = approachesOf(p);
    if (Array.isArray(appr) && appr.length === 0) {
      skipped.push({ osm: p.osm, kind: p.kind, reason: 'faces no approach (one-way road leaving the junction)' });
      continue;
    }
    if (!signsAt.has(n)) signsAt.set(n, []);
    signsAt.get(n).push({ p, appr });
  }
  for (const [n, signs] of signsAt) {
    const control = new Map(); // link -> 'stop' | 'yield'
    let allWay = false;
    const set = (l, c) => { if (control.get(l) !== 'stop') control.set(l, c); };
    for (const { p, appr } of signs) {
      const c = p.kind === 'stop' ? 'stop' : 'yield';
      if (appr !== 'all') { for (const l of appr) set(l, c); continue; }
      if (p.kind === 'stop' && p.tags.stop === 'minor') {
        const rank = (l) => classRank(edges[links[l].edge].highway);
        const top = Math.max(...inLinks[n].map(rank));
        const minor = inLinks[n].filter((l) => rank(l) < top);
        if (minor.length > 0) { for (const l of minor) set(l, c); continue; }
      }
      // Spec: a sign on the junction with no direction is an all-way control.
      allWay = true;
      for (const l of inLinks[n]) set(l, c);
    }
    const approaches = [...control].map(([link, c]) => ({ link, control: c })).sort((a, b) => a.link - b.link);
    const type = approaches.some((a) => a.control === 'stop') ? 'stop' : 'yield';
    devices.push({
      id: devices.length, type, nodes: [n], allWay, approaches,
      osmNodes: signs.map((s) => s.p.osm).sort((a, b) => a - b), source: 'osm',
    });
  }

  return devices;
}


class UnionFind {
  constructor() { /** @type {Map<number, number>} */ this.parent = new Map(); }
  find(x) {
    if (!this.parent.has(x)) this.parent.set(x, x);
    let r = x;
    while (this.parent.get(r) !== r) r = /** @type {number} */ (this.parent.get(r));
    while (this.parent.get(x) !== r) { const nx = /** @type {number} */ (this.parent.get(x)); this.parent.set(x, r); x = nx; }
    return r;
  }
  union(a, b) { const ra = this.find(a); const rb = this.find(b); if (ra !== rb) this.parent.set(Math.max(ra, rb), Math.min(ra, rb)); }
  members() { return [...this.parent.keys()]; }
}
