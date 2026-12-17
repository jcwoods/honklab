// Region selection screen (spec section 3): Leaflet map with OSM tiles,
// place search, typed bounding box, drag-a-rectangle, area limits, and the
// list of cached regions that open offline.

import * as L from '../../node_modules/leaflet/dist/leaflet-src.esm.js';
import { bboxAreaKm2 } from '../sim/network/projection.js';

const $ = (id) => /** @type {any} */ (document.getElementById(id));

/**
 * @typedef {{south:number, west:number, north:number, east:number}} BBox
 * @typedef {{ bbox: BBox, name: string, refresh: boolean }} LoadRequest
 */

export class RegionPicker {
  /**
   * @param {{ warnAreaKm2: number, maxAreaKm2: number }} limits
   * @param {(req: LoadRequest) => Promise<void>} onLoad  Resolves when loaded; throws on error.
   */
  constructor(limits, onLoad) {
    this.limits = limits;
    this.onLoad = onLoad;
    /** @type {BBox | null} */
    this.bbox = null;
    this.name = '';
    this.busy = false;

    this.map = L.map('rp-map', { zoomControl: true }).setView([33.7815, -84.384], 15);
    L.tileLayer('app://bundle/tiles/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    }).addTo(this.map);
    /** @type {L.Rectangle | null} */
    this.rect = null;

    this.#wireSearch();
    this.#wireBBoxInputs();
    this.#wireDrawing();
    $('rp-load').onclick = () => this.#load(false);
    $('rp-refresh').onclick = () => this.#load(true);
    this.refreshRecent();
  }

  /** Called when the screen becomes visible (Leaflet needs a size refresh). */
  shown(canGoBack) {
    $('rp-cancel').hidden = !canGoBack;
    setTimeout(() => this.map.invalidateSize(), 0);
    this.refreshRecent();
  }

  /** @param {BBox} b @param {string} name @param {boolean} [fly] */
  setBBox(b, name, fly = true) {
    this.bbox = b;
    this.name = name;
    for (const [k, id] of [['south', 'rp-s'], ['north', 'rp-n'], ['west', 'rp-w'], ['east', 'rp-e']]) {
      $(id).value = b[k].toFixed(5);
    }
    const bounds = L.latLngBounds([b.south, b.west], [b.north, b.east]);
    if (this.rect) this.rect.setBounds(bounds);
    else this.rect = L.rectangle(bounds, { color: '#4f8cff', weight: 2, fillOpacity: 0.08 }).addTo(this.map);
    if (fly) this.map.fitBounds(bounds, { padding: [30, 30] });
    this.#updateArea();
  }

  #updateArea() {
    const el = $('rp-area');
    el.className = 'rp-area';
    if (!this.bbox) { el.textContent = 'No region selected.'; this.#setButtons(false); return; }
    const a = bboxAreaKm2(this.bbox);
    let text = `Area: ${a.toFixed(2)} km² (${(a / 2.58999).toFixed(2)} mi²)`;
    let ok = true;
    if (a > this.limits.maxAreaKm2) {
      text += ` — too large; the limit is ${this.limits.maxAreaKm2} km².`;
      el.classList.add('error');
      ok = false;
    } else if (a > this.limits.warnAreaKm2) {
      text += ` — large region; the simulation may run slowly.`;
      el.classList.add('warn');
    }
    el.textContent = text;
    this.#setButtons(ok);
  }

  #setButtons(ok) {
    $('rp-load').disabled = !ok || this.busy;
    $('rp-refresh').disabled = !ok || this.busy;
  }

  #status(msg, isError = false) {
    const el = $('rp-status');
    el.textContent = msg;
    el.classList.toggle('error', isError);
  }

  async #load(refresh) {
    if (!this.bbox || this.busy) return;
    this.busy = true;
    this.#setButtons(false);
    this.#status(refresh ? 'Downloading fresh data…' : 'Loading…');
    try {
      await this.onLoad({ bbox: this.bbox, name: this.name || this.#defaultName(), refresh });
      this.#status('');
    } catch (err) {
      this.#status(String(err.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), true);
    } finally {
      this.busy = false;
      this.#updateArea();
    }
  }

  /** @param {string} msg */
  progress(msg) { if (this.busy) this.#status(msg); }

  #defaultName() {
    const b = /** @type {BBox} */ (this.bbox);
    return `Region at ${((b.south + b.north) / 2).toFixed(4)}, ${((b.west + b.east) / 2).toFixed(4)}`;
  }

  #wireSearch() {
    $('rp-search-form').onsubmit = async (e) => {
      e.preventDefault();
      const q = $('rp-search').value.trim();
      if (!q) return;
      const list = $('rp-results');
      list.innerHTML = '<li class="sub">Searching…</li>';
      try {
        const results = await window.trafficApi.searchPlaces(q);
        list.replaceChildren(...results.map((r) => {
          const li = document.createElement('li');
          const [first, ...rest] = r.name.split(', ');
          li.innerHTML = '<div></div><div class="sub"></div>';
          li.children[0].textContent = first;
          li.children[1].textContent = rest.join(', ');
          li.onclick = () => this.#selectPlace(r, first);
          return li;
        }));
        if (results.length === 0) list.innerHTML = '<li class="sub">No places found.</li>';
      } catch (err) {
        list.innerHTML = '';
        this.#status(`Search failed: ${err.message}`, true);
      }
    };
  }

  /** Center a 1 km × 1 km box on a found place, unless its own box is small. */
  #selectPlace(r, shortName) {
    let b = r.bbox;
    if (bboxAreaKm2(b) > this.limits.warnAreaKm2 || bboxAreaKm2(b) < 0.05) {
      const dLat = 0.5 / 111.195;
      const dLon = dLat / Math.cos((r.lat * Math.PI) / 180);
      b = { south: r.lat - dLat, north: r.lat + dLat, west: r.lon - dLon, east: r.lon + dLon };
    }
    this.setBBox(b, shortName);
  }

  #wireBBoxInputs() {
    $('rp-apply').onclick = () => {
      const v = ['rp-s', 'rp-w', 'rp-n', 'rp-e'].map((id) => Number($(id).value));
      const [south, west, north, east] = v;
      if (v.some((x) => !Number.isFinite(x) || $('rp-s').value === '') || south >= north || west >= east ||
          south < -90 || north > 90 || west < -180 || east > 180) {
        this.#status('Enter a valid box: south < north and west < east, in degrees.', true);
        return;
      }
      this.#status('');
      this.setBBox({ south, west, north, east }, '');
    };
    $('rp-view').onclick = () => {
      const b = this.map.getBounds();
      this.setBBox({ south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() }, '', false);
    };
  }

  #wireDrawing() {
    const btn = $('rp-draw');
    const container = $('rp-map');
    let drawing = false;
    /** @type {L.LatLng | null} */
    let start = null;
    const stop = () => {
      drawing = false;
      start = null;
      btn.classList.remove('primary');
      container.classList.remove('drawing');
      this.map.dragging.enable();
    };
    btn.onclick = () => {
      if (drawing) { stop(); return; }
      drawing = true;
      btn.classList.add('primary');
      container.classList.add('drawing');
      this.map.dragging.disable();
    };
    this.map.on('mousedown', (e) => { if (drawing) start = e.latlng; });
    this.map.on('mousemove', (e) => {
      if (!drawing || !start) return;
      const b = L.latLngBounds(start, e.latlng);
      this.setBBox({ south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() }, '', false);
    });
    this.map.on('mouseup', () => { if (drawing && start) stop(); });
  }

  async refreshRecent() {
    const list = $('rp-recent');
    let regions = [];
    try { regions = await window.trafficApi.listCachedRegions(); } catch { /* ignore */ }
    if (regions.length === 0) { list.innerHTML = '<li class="sub">None yet.</li>'; return; }
    list.replaceChildren(...regions.map((r) => {
      const li = document.createElement('li');
      li.innerHTML = '<div></div><div class="sub"></div>';
      li.children[0].textContent = r.name;
      li.children[1].textContent =
        `${bboxAreaKm2(r.bbox).toFixed(2)} km² · downloaded ${new Date(r.fetchedAt).toLocaleString()}`;
      li.onclick = () => this.setBBox(r.bbox, r.name);
      li.ondblclick = () => { this.setBBox(r.bbox, r.name); this.#load(false); };
      li.title = 'Click to select, double-click to open';
      return li;
    }));
  }
}
