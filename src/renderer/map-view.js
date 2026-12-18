// Canvas 2D map of the road network (spec section 7). World coordinates are
// meters (x east, y north); the view maps them to screen pixels.

const ROAD_COLORS = {
  motorway: '#e892a2', trunk: '#f9b29c', primary: '#fcd6a4', secondary: '#f7fabf',
  tertiary: '#d8d8d8', unclassified: '#bdbdbd', residential: '#bdbdbd',
  living_street: '#a8a8a8', service: '#8c8c8c',
};
/** Vehicle colors in TYPE_ORDER: car, pickup/SUV, single-unit truck, tractor-trailer, bus. */
export const TYPE_COLORS = ['#4f8cff', '#a77bff', '#f0a030', '#e05a5a', '#2fbf8f'];
const RENDER_STRIDE = 8;

const DRAW_ORDER = ['service', 'living_street', 'residential', 'unclassified', 'tertiary', 'secondary', 'primary', 'trunk', 'motorway'];

/** @param {string} highway */
const baseClass = (highway) => highway.replace(/_link$/, '');

export class MapView {
  /**
   * @param {HTMLCanvasElement} canvas
   * @param {{ laneWidth: number, onViewChange?: (metersPerPixel: number) => void }} opts
   */
  constructor(canvas, opts) {
    this.canvas = canvas;
    this.ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
    this.laneWidth = opts.laneWidth;
    this.onViewChange = opts.onViewChange;
    /** @type {any} */
    this.net = null;
    this.view = { cx: 0, cy: 0, scale: 1 }; // scale = pixels per meter
    this.showLanes = true;
    this.colorBySpeed = false;
    /** @type {Float32Array} */
    this.vehicles = new Float32Array(0);
    /** @type {{ id: string, name: string, link: number, s: number, label: string, enabled: boolean }[]} */
    this.generators = [];
    this.selectedGenerator = /** @type {string | null} */ (null);
    /** Destination markers: { id, name, x, y }. */
    this.destinations = /** @type {{ id: string, name: string, x: number, y: number }[]} */ ([]);
    this.selectedDestination = /** @type {string | null} */ (null);
    /** @type {{ x: number, y: number }[]} */
    this.gridlocks = [];
    /** Editable devices (scenario), drawn instead of the imported ones. */
    this.devices = /** @type {any[]} */ ([]);
    this.selectedDevice = /** @type {number | null} */ (null);
    /** Live signal states by device id (from the engine). */
    this.signalStates = /** @type {Map<number, any>} */ (new Map());
    /** Called on a click (not a drag) with world and screen coordinates. */
    this.onClick = /** @type {((w: [number, number], sc: [number, number]) => void) | null} */ (null);
    this.dirty = true;
    this.#wireInput();
    new ResizeObserver(() => this.invalidate()).observe(canvas);
    const loop = () => {
      if (this.dirty) { this.dirty = false; this.draw(); }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  invalidate() { this.dirty = true; }

  /** @param {any} net */
  setNetwork(net) {
    this.net = net;
    this.vehicles = new Float32Array(0);
    this.devices = [];
    this.selectedDevice = null;
    this.signalStates = new Map();
    // Travel-order geometry per link, for placing markers along a link.
    this.linkGeom = net.links.map((l) => {
      const e = net.edges[l.edge];
      const pts = l.dir === 1 ? e.points : [...e.points].reverse();
      const cum = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
      return { pts, cum, offset: ((e.lanesForward + e.lanesBackward) * this.laneWidth) / 2 - this.laneWidth / 2 };
    });
    // Group edges by class once, in drawing order.
    this.edgesByClass = DRAW_ORDER.map((c) => net.edges.filter((e) => baseClass(e.highway) === c));
    this.fit();
  }

  fit() {
    if (!this.net) return;
    const r = this.net.rect;
    const w = this.canvas.clientWidth || 800;
    const h = this.canvas.clientHeight || 600;
    this.view.cx = (r.minX + r.maxX) / 2;
    this.view.cy = (r.minY + r.maxY) / 2;
    this.view.scale = 0.95 * Math.min(w / (r.maxX - r.minX), h / (r.maxY - r.minY));
    this.#viewChanged();
  }

  #viewChanged() {
    this.onViewChange?.(1 / this.view.scale);
    this.invalidate();
  }

  /** World -> screen. */
  toScreen(x, y) {
    const { cx, cy, scale } = this.view;
    return [(x - cx) * scale + this.canvas.clientWidth / 2, this.canvas.clientHeight / 2 - (y - cy) * scale];
  }

  /** Screen -> world. */
  toWorld(sx, sy) {
    const { cx, cy, scale } = this.view;
    return [(sx - this.canvas.clientWidth / 2) / scale + cx, (this.canvas.clientHeight / 2 - sy) / scale + cy];
  }

  #wireInput() {
    const c = this.canvas;
    let drag = null;
    c.addEventListener('pointerdown', (e) => {
      drag = { x: e.clientX, y: e.clientY, cx: this.view.cx, cy: this.view.cy, moved: false };
      c.setPointerCapture(e.pointerId);
      c.classList.add('panning');
    });
    c.addEventListener('pointermove', (e) => {
      if (!drag) return;
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > 4) drag.moved = true;
      if (!drag.moved) return;
      this.view.cx = drag.cx - (e.clientX - drag.x) / this.view.scale;
      this.view.cy = drag.cy + (e.clientY - drag.y) / this.view.scale;
      this.invalidate();
    });
    const end = () => { drag = null; c.classList.remove('panning'); };
    c.addEventListener('pointerup', (e) => {
      if (drag && !drag.moved && this.onClick) {
        const rect = c.getBoundingClientRect();
        const sx = e.clientX - rect.left;
        const sy = e.clientY - rect.top;
        this.onClick(/** @type {[number, number]} */ (this.toWorld(sx, sy)), [sx, sy]);
      }
      end();
    });
    c.addEventListener('pointercancel', end);
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      const rect = c.getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const [wx, wy] = this.toWorld(sx, sy);
      const factor = Math.exp(-e.deltaY * 0.0015);
      this.view.scale = Math.min(50, Math.max(0.01, this.view.scale * factor));
      // Keep the point under the cursor fixed.
      const [wx2, wy2] = this.toWorld(sx, sy);
      this.view.cx += wx - wx2;
      this.view.cy += wy - wy2;
      this.#viewChanged();
    }, { passive: false });
  }

  draw() {
    const { canvas, ctx } = this;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#17181b';
    ctx.fillRect(0, 0, w, h);
    if (!this.net) return;

    const { scale } = this.view;
    const lw = this.laneWidth;

    // Region outline.
    const r = this.net.rect;
    const [x0, y0] = this.toScreen(r.minX, r.maxY);
    const [x1, y1] = this.toScreen(r.maxX, r.minY);
    ctx.strokeStyle = '#3a3d44';
    ctx.setLineDash([6, 6]);
    ctx.lineWidth = 1;
    ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
    ctx.setLineDash([]);

    // Roads: true width (lanes x lane width), at least 1.5 px.
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    this.edgesByClass.forEach((edges, i) => {
      ctx.strokeStyle = ROAD_COLORS[DRAW_ORDER[i]];
      for (const e of edges) {
        ctx.lineWidth = Math.max(1.5, (e.lanesForward + e.lanesBackward) * lw * scale);
        this.#strokePolyline(e.points);
      }
    });

    // Lane dividers and the center line when zoomed in enough to see them.
    if (this.showLanes && lw * scale >= 6) {
      ctx.lineCap = 'butt';
      for (const e of this.net.edges) this.#drawLaneLines(e);
    }

    this.#drawSelection();
    this.#drawDevices();
    this.#drawGenerators();
    this.#drawDestinations();
    this.#drawVehicles();
    this.#drawGridlocks();
  }

  /** @param {Float32Array} buf */
  setVehicles(buf) {
    this.vehicles = buf;
    this.invalidate();
  }

  #drawVehicles() {
    const ctx = this.ctx;
    const buf = this.vehicles;
    const { scale } = this.view;
    const tiny = scale < 0.6;
    for (let k = 0; k < buf.length; k += RENDER_STRIDE) {
      const [sx, sy] = this.toScreen(buf[k], buf[k + 1]);
      const h = buf[k + 2];
      const len = Math.max(buf[k + 3] * scale, 3);
      const wid = Math.max(buf[k + 4] * scale, 2);
      ctx.fillStyle = this.colorBySpeed ? speedColor(buf[k + 6]) : TYPE_COLORS[buf[k + 5]] ?? '#ccc';
      if (tiny) {
        ctx.fillRect(sx - 1.5, sy - 1.5, 3, 3);
        continue;
      }
      ctx.save();
      ctx.translate(sx, sy);
      ctx.rotate(-h); // world y is up, screen y is down
      ctx.fillRect(-len / 2, -wid / 2, len, wid);
      if (scale > 3) { // windshield hint shows direction of travel
        ctx.fillStyle = 'rgba(0,0,0,0.35)';
        ctx.fillRect(len / 2 - Math.min(1.2 * scale, len / 4), -wid / 2, Math.min(0.5 * scale, len / 8), wid);
      }
      ctx.restore();
    }
  }

  /** Point and heading at distance s along a link's right lane. */
  pointOnLink(link, s) {
    const { pts, cum, offset } = this.linkGeom[link];
    const n = pts.length;
    s = Math.max(0, Math.min(s, cum[n - 1]));
    let i = 1;
    while (i < n - 1 && cum[i] < s) i++;
    const t = (s - cum[i - 1]) / (cum[i] - cum[i - 1] || 1);
    const [ax, ay] = pts[i - 1];
    const [bx, by] = pts[i];
    const h = Math.atan2(by - ay, bx - ax);
    return { x: ax + (bx - ax) * t + Math.sin(h) * offset, y: ay + (by - ay) * t - Math.cos(h) * offset, h };
  }

  #drawGenerators() {
    if (!this.net) return;
    const ctx = this.ctx;
    for (const g of this.generators) {
      if (!this.linkGeom[g.link]) continue;
      const p = this.pointOnLink(g.link, g.s);
      const [sx, sy] = this.toScreen(p.x, p.y);
      const sel = g.id === this.selectedGenerator;
      ctx.save();
      ctx.translate(sx, sy);
      ctx.rotate(-p.h);
      ctx.fillStyle = g.enabled ? '#27c26c' : '#777';
      ctx.strokeStyle = sel ? '#fff' : '#0b3d22';
      ctx.lineWidth = sel ? 3 : 1.5;
      ctx.beginPath();
      ctx.moveTo(12, 0);
      ctx.lineTo(-8, -9);
      ctx.lineTo(-4, 0);
      ctx.lineTo(-8, 9);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.restore();
      ctx.font = '12px system-ui';
      ctx.textAlign = 'left';
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(0,0,0,0.8)';
      ctx.strokeText(`${g.name} · ${g.label}`, sx + 14, sy - 10);
      ctx.fillStyle = '#e8ffe9';
      ctx.fillText(`${g.name} · ${g.label}`, sx + 14, sy - 10);
    }
  }

  #drawDestinations() {
    const ctx = this.ctx;
    for (const d of this.destinations) {
      const [sx, sy] = this.toScreen(d.x, d.y);
      const sel = d.id === this.selectedDestination;
      ctx.strokeStyle = sel ? '#fff' : '#3a1d4d';
      ctx.lineWidth = sel ? 3 : 1.5;
      ctx.fillStyle = '#c77dff';
      // A flag on a pole, the pole's foot on the point.
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(sx, sy - 22);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(sx, sy - 22);
      ctx.lineTo(sx + 14, sy - 17);
      ctx.lineTo(sx, sy - 12);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(sx, sy, 3, 0, Math.PI * 2);
      ctx.fill();
      ctx.font = '12px system-ui';
      ctx.textAlign = 'left';
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(0,0,0,0.8)';
      ctx.strokeText(d.name, sx + 16, sy - 14);
      ctx.fillStyle = '#f3e5ff';
      ctx.fillText(d.name, sx + 16, sy - 14);
    }
  }

  /** Destination marker under a screen point, or null. */
  hitDestination(sx, sy) {
    for (const d of this.destinations) {
      const [x, y] = this.toScreen(d.x, d.y);
      if (sx >= x - 6 && sx <= x + 16 && sy >= y - 26 && sy <= y + 6) return d.id;
    }
    return null;
  }

  /** Boundary node within `radius` screen pixels, or null. */
  hitBoundary(sx, sy, radius = 14) {
    if (!this.net) return null;
    let best = null;
    for (const n of this.net.nodes) {
      if (n.kind !== 'boundary') continue;
      const [x, y] = this.toScreen(n.x, n.y);
      const d = Math.hypot(x - sx, y - sy);
      if (d < radius && (!best || d < best.d)) best = { id: n.id, d };
    }
    return best ? best.id : null;
  }

  #drawGridlocks() {
    const ctx = this.ctx;
    for (const g of this.gridlocks) {
      const [sx, sy] = this.toScreen(g.x, g.y);
      ctx.fillStyle = '#f0b232';
      ctx.strokeStyle = '#000';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(sx, sy - 14);
      ctx.lineTo(sx + 12, sy + 8);
      ctx.lineTo(sx - 12, sy + 8);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#000';
      ctx.font = 'bold 13px system-ui';
      ctx.textAlign = 'center';
      ctx.fillText('!', sx, sy + 6);
    }
  }

  /** Generator under a screen point, or null. */
  hitGenerator(sx, sy) {
    for (const g of this.generators) {
      if (!this.linkGeom?.[g.link]) continue;
      const p = this.pointOnLink(g.link, g.s);
      const [gx, gy] = this.toScreen(p.x, p.y);
      if (Math.hypot(gx - sx, gy - sy) < 14) return g.id;
    }
    return null;
  }

  /**
   * Nearest point on a road to a world point. The side of the road clicked
   * picks the direction of travel (right-hand traffic); a one-way road has
   * only one. Returns { link, s, dist } or null.
   */
  snapToRoad(wx, wy) {
    if (!this.net) return null;
    let best = null;
    for (const e of this.net.edges) {
      const pts = e.points;
      let along = 0;
      for (let i = 1; i < pts.length; i++) {
        const [ax, ay] = pts[i - 1];
        const [bx, by] = pts[i];
        const dx = bx - ax;
        const dy = by - ay;
        const segLen = Math.hypot(dx, dy) || 1e-9;
        const t = Math.max(0, Math.min(1, ((wx - ax) * dx + (wy - ay) * dy) / (segLen * segLen)));
        const px = ax + dx * t;
        const py = ay + dy * t;
        const d = Math.hypot(wx - px, wy - py);
        if (!best || d < best.dist) {
          const left = dx * (wy - ay) - dy * (wx - ax) > 0;
          best = { edge: e, dist: d, along: along + segLen * t, left };
        }
        along += segLen;
      }
    }
    if (!best) return null;
    const e = best.edge;
    const wantBackward = best.left;
    const linkId = (wantBackward && e.linkBackward >= 0) || e.linkForward < 0 ? e.linkBackward : e.linkForward;
    const link = this.net.links[linkId];
    const s = link.dir === 1 ? best.along : e.length - best.along;
    return { link: linkId, s, dist: best.dist };
  }

  #strokePolyline(points, offset = 0) {
    const ctx = this.ctx;
    const pts = offset === 0 ? points : offsetPolyline(points, offset);
    ctx.beginPath();
    for (let i = 0; i < pts.length; i++) {
      const [sx, sy] = this.toScreen(pts[i][0], pts[i][1]);
      if (i === 0) ctx.moveTo(sx, sy); else ctx.lineTo(sx, sy);
    }
    ctx.stroke();
  }

  /**
   * Right-hand traffic: forward lanes lie to the right of the way's drawing
   * direction. Offsets are positive to the left of that direction.
   */
  #drawLaneLines(e) {
    const ctx = this.ctx;
    const lw = this.laneWidth;
    const total = e.lanesForward + e.lanesBackward;
    const right = (-total * lw) / 2;
    for (let k = 1; k < total; k++) {
      const off = right + k * lw;
      const isCenter = e.lanesForward > 0 && e.lanesBackward > 0 && k === e.lanesForward;
      ctx.strokeStyle = isCenter ? '#e0b030' : 'rgba(255,255,255,0.75)';
      ctx.lineWidth = isCenter ? 1.5 : 1;
      ctx.setLineDash(isCenter ? [] : [6, 8]);
      this.#strokePolyline(e.points, off);
    }
    ctx.setLineDash([]);
  }

  /** Where an approach's stop line sits: near the link end, in its lanes. */
  #approachPoint(linkId, extra = 0) {
    const l = this.net.links[linkId];
    const e = this.net.edges[l.edge];
    const pts = l.dir === 1 ? e.points : [...e.points].reverse();
    const [px, py] = pts[pts.length - 1];
    const a = (l.headingEnd * Math.PI) / 180;
    const total = e.lanesForward + e.lanesBackward;
    // Lane-group center, to the right of travel.
    const side = (total * this.laneWidth) / 2 - (l.lanes * this.laneWidth) / 2;
    const len = Math.min(l.stopBack + extra, l.length / 2);
    return [px - Math.cos(a) * len + Math.sin(a) * side, py - Math.sin(a) * len - Math.cos(a) * side];
  }

  #drawDevices() {
    const ctx = this.ctx;
    const { scale } = this.view;
    const size = Math.max(5, Math.min(14, 2.5 * scale));
    const detailed = scale >= 1.2;
    for (const d of this.devices) {
      if (d.type === 'roundabout') {
        const [cx, cy] = this.#centroid(d.nodes);
        const [sx, sy] = this.toScreen(cx, cy);
        ctx.strokeStyle = '#5fb3ff';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(sx, sy, Math.max(6, d.mini ? 6 : 14 * Math.min(scale, 2)), 0, Math.PI * 2);
        ctx.stroke();
        continue;
      }
      if (d.type === 'signal') {
        const live = this.signalStates.get(d.id);
        if (!detailed || !live) {
          const [cx, cy] = this.#centroid(d.nodes);
          const [sx, sy] = this.toScreen(cx, cy);
          drawSignalIcon(ctx, sx, sy, size);
        }
        if (detailed) for (const a of d.approaches) this.#drawSignalHead(a, live, size);
        continue;
      }
      if (d.type === 'flashing') {
        for (const a of d.approaches) {
          const [ax, ay] = this.toScreen(...this.#approachPoint(a.link));
          drawFlasher(ctx, ax, ay, Math.max(3, size * 0.4), a.color === 'red' ? '#e74c3c' : '#f1c40f');
        }
        continue;
      }
      // Stop and yield signs: one symbol per controlled approach.
      for (const a of d.approaches) {
        if (a.control === 'none') continue;
        const [ax, ay] = this.toScreen(...this.#approachPoint(a.link, 2));
        if (a.control === 'stop') drawStopSign(ctx, ax, ay, size * 0.7);
        else drawYieldSign(ctx, ax, ay, size * 0.8);
      }
    }
  }

  /**
   * One signal head per approach at its stop line: a lamp per turn
   * (left, through, right from the driver's view), in the live color.
   */
  #drawSignalHead(link, live, size) {
    const ctx = this.ctx;
    const head = live?.heads.find((h) => h.link === link);
    const turns = head ? ['left', 'uturn', 'through', 'right'].filter((t) => t in head.colors) : ['through'];
    const l = this.net.links[link];
    const a = (l.headingEnd * Math.PI) / 180;
    const [px, py] = this.#approachPoint(link);
    const r = Math.max(2.5, size * 0.3);
    const gap = (2.2 * r) / this.view.scale; // meters between lamps
    // Lamps run across the lane, left to right as the driver sees them.
    const lx = -Math.sin(a);
    const ly = Math.cos(a);
    const shown = turns.filter((t) => t !== 'uturn' || !turns.includes('left'));
    shown.forEach((t, i) => {
      const k = (shown.length - 1) / 2 - i;
      const [sx, sy] = this.toScreen(px + lx * gap * k, py + ly * gap * k);
      const color = head ? head.colors[t] : null;
      ctx.fillStyle = color === 'green' ? '#2ecc71' : color === 'yellow' ? '#f1c40f' : color === 'red' ? '#e74c3c' : '#9aa0a6';
      ctx.strokeStyle = '#111';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(sx, sy, r, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    });
  }

  /** Highlight the selected device's junction and approaches. */
  #drawSelection() {
    const d = this.devices.find((x) => x.id === this.selectedDevice);
    if (!d) return;
    const ctx = this.ctx;
    ctx.save();
    ctx.strokeStyle = 'rgba(80, 200, 255, 0.55)';
    ctx.lineCap = 'round';
    ctx.lineWidth = Math.max(6, this.laneWidth * 1.6 * this.view.scale);
    for (const a of d.approaches) {
      const link = typeof a === 'number' ? a : a.link;
      const g = this.linkGeom[link];
      const total = g.cum[g.cum.length - 1];
      const from = Math.max(0, total - 40);
      const pts = [];
      for (let s = from; s <= total; s += 4) { const p = this.pointOnLink(link, s); pts.push([p.x, p.y]); }
      const end = this.pointOnLink(link, total);
      pts.push([end.x, end.y]);
      this.#strokePolyline(pts);
    }
    const [cx, cy] = this.#centroid(d.nodes);
    const [sx, sy] = this.toScreen(cx, cy);
    ctx.strokeStyle = '#50c8ff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(sx, sy, Math.max(14, 12 * this.view.scale), 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  /**
   * Junction node under a screen point (within `radius` pixels), or null.
   * Considers intersection nodes and nodes that carry a device.
   */
  hitJunction(sx, sy, radius = 20) {
    if (!this.net) return null;
    const devNodes = new Set(this.devices.flatMap((d) => d.nodes));
    let best = null;
    for (const n of this.net.nodes) {
      if (n.kind !== 'intersection' && !devNodes.has(n.id)) continue;
      const [x, y] = this.toScreen(n.x, n.y);
      const d = Math.hypot(x - sx, y - sy);
      if (d <= radius && (!best || d < best.d)) best = { node: n.id, d };
    }
    return best ? best.node : null;
  }

  /** Node nearest a screen point regardless of kind (for messages), or null. */
  nearestNode(sx, sy, radius = 20) {
    if (!this.net) return null;
    let best = null;
    for (const n of this.net.nodes) {
      const [x, y] = this.toScreen(n.x, n.y);
      const d = Math.hypot(x - sx, y - sy);
      if (d <= radius && (!best || d < best.d)) best = { node: n.id, d };
    }
    return best ? best.node : null;
  }

  /** Device under a screen point (its junction, or the signal icon of a cluster), or null. */
  hitDevice(sx, sy) {
    const node = this.hitJunction(sx, sy, 16);
    for (const d of this.devices) {
      if (node !== null && d.nodes.includes(node)) return d.id;
      const [cx, cy] = this.#centroid(d.nodes);
      const [x, y] = this.toScreen(cx, cy);
      if (Math.hypot(x - sx, y - sy) < 14) return d.id;
    }
    return null;
  }

  #centroid(nodeIds) {
    let x = 0;
    let y = 0;
    for (const id of nodeIds) { x += this.net.nodes[id].x; y += this.net.nodes[id].y; }
    return [x / nodeIds.length, y / nodeIds.length];
  }
}

/** Red (stopped) through yellow to green (15 m/s ≈ 34 mph and above). */
function speedColor(v) {
  const t = Math.max(0, Math.min(1, v / 15));
  return `hsl(${Math.round(t * 120)}, 85%, 50%)`;
}

/** Offset a polyline sideways by d meters (positive = left of direction). */
export function offsetPolyline(pts, d) {
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[Math.max(0, i - 1)];
    const b = pts[Math.min(pts.length - 1, i + 1)];
    let nx = -(b[1] - a[1]);
    let ny = b[0] - a[0];
    const len = Math.hypot(nx, ny) || 1;
    nx /= len;
    ny /= len;
    out.push([pts[i][0] + nx * d, pts[i][1] + ny * d]);
  }
  return out;
}

function drawSignalIcon(ctx, x, y, s) {
  ctx.fillStyle = '#222';
  ctx.strokeStyle = '#f0f0f0';
  ctx.lineWidth = 1;
  const w = s * 0.9;
  const h = s * 2;
  ctx.beginPath();
  ctx.roundRect(x - w / 2, y - h / 2, w, h, 2);
  ctx.fill();
  ctx.stroke();
  const colors = ['#e74c3c', '#f1c40f', '#2ecc71'];
  colors.forEach((c, i) => {
    ctx.fillStyle = c;
    ctx.beginPath();
    ctx.arc(x, y - h / 3 + (i * h) / 3, s * 0.25, 0, Math.PI * 2);
    ctx.fill();
  });
}

/** Flashing beacon: a lamp with a halo. */
function drawFlasher(ctx, x, y, r, color) {
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.setLineDash([2, 2]);
  ctx.beginPath();
  ctx.arc(x, y, r * 1.8, 0, Math.PI * 2);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fill();
}

function drawStopSign(ctx, x, y, r) {
  ctx.fillStyle = '#d0021b';
  ctx.strokeStyle = '#fff';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const a = Math.PI / 8 + (i * Math.PI) / 4;
    const px = x + r * Math.cos(a);
    const py = y + r * Math.sin(a);
    if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
}

function drawYieldSign(ctx, x, y, r) {
  ctx.fillStyle = '#fff';
  ctx.strokeStyle = '#d0021b';
  ctx.lineWidth = Math.max(1.5, r * 0.3);
  ctx.beginPath();
  ctx.moveTo(x - r, y - r * 0.6);
  ctx.lineTo(x + r, y - r * 0.6);
  ctx.lineTo(x, y + r);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
}
