// Canvas 2D map of the road network (spec section 7). World coordinates are
// meters (x east, y north); the view maps them to screen pixels.

const ROAD_COLORS = {
  motorway: '#e892a2', trunk: '#f9b29c', primary: '#fcd6a4', secondary: '#f7fabf',
  tertiary: '#d8d8d8', unclassified: '#bdbdbd', residential: '#bdbdbd',
  living_street: '#a8a8a8', service: '#8c8c8c',
};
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
      drag = { x: e.clientX, y: e.clientY, cx: this.view.cx, cy: this.view.cy };
      c.setPointerCapture(e.pointerId);
      c.classList.add('panning');
    });
    c.addEventListener('pointermove', (e) => {
      if (!drag) return;
      this.view.cx = drag.cx - (e.clientX - drag.x) / this.view.scale;
      this.view.cy = drag.cy + (e.clientY - drag.y) / this.view.scale;
      this.invalidate();
    });
    const end = () => { drag = null; c.classList.remove('panning'); };
    c.addEventListener('pointerup', end);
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

    this.#drawDevices();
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
    for (const d of this.net.devices) {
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
        const [cx, cy] = this.#centroid(d.nodes);
        const [sx, sy] = this.toScreen(cx, cy);
        drawSignalIcon(ctx, sx, sy, size);
        if (detailed) {
          for (const a of d.approaches) {
            const [ax, ay] = this.toScreen(...this.#approachPoint(a));
            ctx.fillStyle = '#9aa0a6';
            ctx.beginPath();
            ctx.arc(ax, ay, Math.max(2.5, size * 0.3), 0, Math.PI * 2);
            ctx.fill();
          }
        }
        continue;
      }
      // Stop and yield signs: one symbol per controlled approach.
      for (const a of d.approaches) {
        const [ax, ay] = this.toScreen(...this.#approachPoint(a.link, 2));
        if (a.control === 'stop') drawStopSign(ctx, ax, ay, size * 0.7);
        else drawYieldSign(ctx, ax, ay, size * 0.8);
      }
    }
  }

  #centroid(nodeIds) {
    let x = 0;
    let y = 0;
    for (const id of nodeIds) { x += this.net.nodes[id].x; y += this.net.nodes[id].y; }
    return [x / nodeIds.length, y / nodeIds.length];
  }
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
