// Renderer entry: region picker, simulation screen, worker, map view,
// generators, control devices and statistics.

import { addSeconds, formatClock, isLocalDateTime, toSimSeconds } from '../shared/time.js';
import { metersToFeet, mpsToMph } from '../shared/units.js';
import { parseRateCsv, toEngineGenerators, validateGenerators } from '../shared/generators.js';
import { MapView } from './map-view.js';
import { DeviceEditor, TYPE_NAMES, deviceTitle } from './device-editor.js';
import { deviceAt, makeDevice, validateDevice } from '../sim/devices/devices.js';
import { approachLabel } from '../sim/devices/signal.js';
import { RegionPicker } from './region-picker.js';
import { MixEditor } from './mix-editor.js';
import { mixIsValid, mixTotal } from '../shared/mix.js';
import { checkAgainstNetwork, makeScenarioDoc, readScenarioDoc } from '../shared/scenario-file.js';

const $ = (id) => /** @type {any} */ (document.getElementById(id));
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const defaults = await (await fetch('../../config/defaults.json')).json();
const rules = await (await fetch('../../config/rules-ga.json')).json();
const sim = defaults.simulation;
const TYPE_KEYS = Object.keys(defaults.vehicleTypes);

// ---- Scenario state ------------------------------------------------------------
const today = new Date();
const pad = (n) => String(n).padStart(2, '0');
const scenario = {
  name: 'Untitled scenario',
  startTime: `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}T07:00:00`,
  seed: 12345,
  defaultMix: { ...defaults.defaultVehicleMixPercent },
  /** @type {import('../shared/generators.js').GeneratorSettings[]} */
  generators: [],
  /** Control devices: imported from the map, then edited (src/sim/devices/devices.js). */
  devices: /** @type {any[]} */ ([]),
  /** Destination markers for fixed-destination routing (src/sim/routing.js). */
  destinations: /** @type {import('../sim/routing.js').Destination[]} */ ([]),
  region: /** @type {null | { name: string, bbox: any, fetchedAt: string, fromCache: boolean }} */ (null),
};
/** @type {any} */
let network = null;
let selectedGen = /** @type {string | null} */ (null);
let selectedDev = /** @type {number | null} */ (null);
let selectedDest = /** @type {string | null} */ (null);
let tool = 'select';
let running = false;
let simTime = 0;
/** Raw map data of the loaded region (Overpass JSON), embedded when saving. */
let regionData = /** @type {any} */ (null);
/** File the scenario was opened from or saved to, and whether it embeds map data. */
let currentFile = /** @type {string | null} */ (null);
let saveMapData = true;
let dirty = false;
/** Hold change tracking while a region or file is being loaded. */
let loading = false;

// ---- Screens -------------------------------------------------------------------
function showScreen(which) {
  $('region-screen').hidden = which !== 'region';
  $('sim-screen').hidden = which !== 'sim';
  if (which === 'region') picker.shown(scenario.region !== null);
  if (which === 'sim') mapView.invalidate();
}

// ---- Worker --------------------------------------------------------------------
const worker = new Worker(new URL('./sim-worker.js', import.meta.url), { type: 'module' });
let requestedSpeed = /** @type {number | 'max'} */ (sim.defaultSpeed);
/** @type {null | { resolve: (v: any) => void, reject: (e: Error) => void }} */
let pendingNetwork = null;

worker.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'network') { pendingNetwork?.resolve(msg); pendingNetwork = null; return; }
  if (msg.type === 'error') { pendingNetwork?.reject(new Error(msg.message)); pendingNetwork = null; return; }
  if (msg.type !== 'frame') return;
  const { snapshot, achieved, buffer, stats } = msg;
  running = msg.running;
  simTime = snapshot.simTime;
  const clock = formatClock(snapshot.startTime, snapshot.simTime);
  $('clock-time').textContent = clock.time;
  $('clock-day').textContent = clock.day > 1 ? `Day ${clock.day}` : '';
  $('btn-play').disabled = running;
  $('btn-pause').disabled = !running;
  $('vehicle-count').textContent = `${snapshot.active} vehicle${snapshot.active === 1 ? '' : 's'}`;
  if (running && achieved > 0) {
    $('speed-achieved').textContent = `${achieved.toFixed(achieved < 10 ? 2 : 0)}×`;
    $('speed-warning').hidden = !(requestedSpeed !== 'max' && achieved < requestedSpeed * 0.95);
  } else if (!running) {
    $('speed-achieved').textContent = '—';
    $('speed-warning').hidden = true;
  }
  mapView.signalStates = new Map(msg.signals.map((x) => [x.id, x]));
  mapView.setVehicles(buffer);
  if (selectedDev !== null) devEditor.live(mapView.signalStates.get(selectedDev) ?? null);
  if (stats) renderStats(stats);
};

worker.postMessage({
  type: 'init',
  options: { startTime: scenario.startTime, seed: scenario.seed, timestep: sim.timestepSeconds, config: defaults, rules },
});
worker.postMessage({ type: 'speed', speed: requestedSpeed });
$('scenario-name').textContent = scenario.name;

/** Build the network in the worker so the UI never blocks. */
function buildInWorker(osm, bbox) {
  return new Promise((resolve, reject) => {
    pendingNetwork = { resolve, reject };
    worker.postMessage({ type: 'loadNetwork', osm, bbox, config: defaults });
  });
}

function sendGenerators() {
  worker.postMessage({
    type: 'setGenerators',
    generators: toEngineGenerators(scenario.generators, scenario.startTime, network, scenario.destinations),
  });
  markDirty();
  showRunErrors([]);
}

// ---- Map view ------------------------------------------------------------------
const mapView = new MapView($('map'), {
  laneWidth: defaults.laneWidthMeters,
  onViewChange: (mpp) => {
    const ft = metersToFeet(mpp);
    $('zoom').textContent = ft >= 1 ? `1 px ≈ ${ft.toFixed(ft < 10 ? 1 : 0)} ft` : `1 px ≈ ${(ft * 12).toFixed(1)} in`;
  },
});
$('btn-fit').onclick = () => mapView.fit();
$('chk-lanes').onchange = (e) => { mapView.showLanes = e.target.checked; mapView.invalidate(); };
$('chk-speedcolor').onchange = (e) => { mapView.colorBySpeed = e.target.checked; mapView.invalidate(); };

mapView.onClick = ([wx, wy], [sx, sy]) => {
  if (!network) return;
  if (tool === 'generator') {
    const hit = mapView.snapToRoad(wx, wy);
    if (!hit || hit.dist > 25) return;
    addGenerator(hit.link, hit.s);
    setTool('select');
    return;
  }
  if (tool === 'destination') {
    const node = mapView.hitBoundary(sx, sy);
    if (node !== null) {
      if (!network.links.some((l) => l.to === node)) { hint('No road leaves the region here.'); return; }
      addDestination({ kind: 'boundary', node });
    } else {
      const hit = mapView.snapToRoad(wx, wy);
      if (!hit || hit.dist > 25) { hint('Click a road, or near a region edge for a boundary exit.'); return; }
      addDestination({ kind: 'point', link: hit.link, s: Math.round(hit.s * 10) / 10 });
    }
    setTool('select');
    return;
  }
  if (['signal', 'stop', 'yield', 'flashing'].includes(tool)) {
    placeDevice(tool, sx, sy);
    return;
  }
  const g = mapView.hitGenerator(sx, sy);
  if (g) { selectGenerator(g); return; }
  const ds = mapView.hitDestination(sx, sy);
  if (ds) { selectDestination(ds); return; }
  const d = mapView.hitDevice(sx, sy);
  if (d !== null) { selectDevice(d); return; }
  selectGenerator(null);
  selectDevice(null);
  selectDestination(null);
};

let hintTimer = 0;
/** Short message over the map. */
function hint(text) {
  const el = $('map-hint');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(hintTimer);
  hintTimer = setTimeout(() => { el.hidden = true; }, 4000);
}

function setTool(t) {
  tool = t;
  for (const b of document.querySelectorAll('.tool')) b.classList.toggle('active', b.dataset.tool === t);
  $('map').style.cursor = t === 'select' ? '' : 'crosshair';
}
for (const b of document.querySelectorAll('.tool')) b.addEventListener('click', () => { if (!b.disabled) setTool(b.dataset.tool); });

// ---- Region picker -------------------------------------------------------------
const picker = new RegionPicker(defaults.region, async ({ bbox, name, refresh }) => {
  const res = await window.trafficApi.loadRegion({ bbox, name, refresh });
  picker.progress('Building road network…');
  loading = true;
  try {
    const built = await buildInWorker(res.data, bbox);
    regionData = res.data;
    // Devices start as imported (spec 4); edits apply to this region only.
    // Generators and destinations belong to a road network: a new region starts without them.
    applyNetwork(built.network, built.devices, { name: res.meta.name, bbox, fetchedAt: res.meta.fetchedAt, fromCache: res.fromCache });
  } finally {
    loading = false;
  }
  markDirty();
  showScreen('sim');
});
window.trafficApi.onRegionProgress((msg) => picker.progress(msg));
$('rp-cancel').onclick = () => showScreen('sim');
$('btn-region').onclick = () => { worker.postMessage({ type: 'pause' }); showScreen('region'); };

/**
 * Show a network with its devices, generators and destinations (from a
 * region load or an opened file). The simulation restarts at the start time.
 */
function applyNetwork(net, devices, region, gens = [], dests = []) {
  network = net;
  scenario.region = region;
  scenario.devices = devices;
  scenario.generators = gens;
  scenario.destinations = dests;
  selectDevice(null);
  selectGenerator(null);
  selectDestination(null);
  mapView.setNetwork(net);
  sendScenario();
  sendDevices(true);
  syncDestinations();
  syncGeneratorsToMap();
  syncDevices();
  renderSummary(net);
  $('region-name').textContent = region.name;
}

// ---- Scenario settings ---------------------------------------------------------
$('sc-start').value = scenario.startTime;
$('sc-seed').value = String(scenario.seed);
function sendScenario() {
  worker.postMessage({ type: 'setScenario', startTime: scenario.startTime, seed: scenario.seed });
  sendGenerators();
}
$('sc-name').value = scenario.name;
$('sc-name').onchange = (e) => {
  scenario.name = e.target.value.trim() || scenario.name;
  e.target.value = scenario.name;
  markDirty();
};
$('sc-start').onchange = (e) => {
  const v = e.target.value.length === 16 ? `${e.target.value}:00` : e.target.value;
  if (!isLocalDateTime(v)) return;
  // Keep generator windows at the same offset from the start.
  const shift = toSimSeconds(scenario.startTime, v);
  for (const g of scenario.generators) {
    g.start = addSeconds(g.start, shift);
    g.stop = addSeconds(g.stop, shift);
    if (g.series) g.series.rows = g.series.rows.map((r) => ({ ...r, start: addSeconds(r.start, shift) }));
  }
  scenario.startTime = v;
  sendScenario();
  syncGeneratorsToMap();
  renderGeneratorEditor();
};
$('sc-seed').onchange = (e) => {
  const v = Number(e.target.value);
  if (Number.isInteger(v) && v >= 0) { scenario.seed = v >>> 0; sendScenario(); }
};
const scMix = new MixEditor($('sc-mix'), {
  types: defaults.vehicleTypes,
  onChange: (mix) => { scenario.defaultMix = mix; renderDefaultMixSummary(); markDirty(); },
});
function renderDefaultMixSummary() {
  $('sc-mix-sum').textContent = mixIsValid(scenario.defaultMix)
    ? `(${TYPE_KEYS.map((t) => `${scenario.defaultMix[t]}`).join(' / ')} %)`
    : `(totals ${mixTotal(scenario.defaultMix)}%, not 100%)`;
}
scMix.show(scenario.defaultMix);
renderDefaultMixSummary();
$('sc-reroll').onclick = () => {
  scenario.seed = Math.floor(Math.random() * 4294967296) >>> 0;
  $('sc-seed').value = String(scenario.seed);
  sendScenario();
};

// ---- Generators ----------------------------------------------------------------
let genCounter = 0;
function addGenerator(link, s) {
  const l = network.links[link];
  // Keep the insertion point clear of the intersections at both ends.
  const lo = Math.min(l.startClear + 23, l.length * 0.5);
  const hi = Math.max(lo, l.length - l.stopBack - 0.5);
  genCounter++;
  const start = scenario.startTime.slice(0, 16);
  /** @type {import('../shared/generators.js').GeneratorSettings} */
  const g = {
    id: `gen-${Date.now().toString(36)}-${genCounter}`,
    name: `Generator ${genCounter}`,
    link,
    s: Math.round(Math.max(lo, Math.min(hi, s)) * 10) / 10,
    enabled: true,
    count: 600,
    unit: /** @type {'hour'} */ (defaults.generator.defaultFlowUnit),
    start,
    stop: addSeconds(start, 3600),
    series: null,
    mix: { ...scenario.defaultMix },
    routing: 'random',
    turnProbs: null,
    destWeights: Object.fromEntries(scenario.destinations.map((d) => [d.id, d.weight])),
  };
  scenario.generators.push(g);
  sendGenerators();
  selectGenerator(g.id);
}

function selectGenerator(id) {
  selectedGen = id;
  if (id) { selectDevice(null); selectDestination(null); }
  syncGeneratorsToMap();
  renderGeneratorEditor();
  if (id) activateTab('inspector');
}

const unitShort = { second: 's', minute: 'min', hour: 'h' };
function syncGeneratorsToMap() {
  mapView.generators = scenario.generators.map((g) => ({
    id: g.id, name: g.name, link: g.link, s: g.s, enabled: g.enabled,
    label: g.series && g.series.rows.length ? 'rate series' : `${g.count}/${unitShort[g.unit]}`,
  }));
  mapView.selectedGenerator = selectedGen;
  mapView.invalidate();
  const list = $('gen-list');
  list.replaceChildren(...scenario.generators.map((g) => {
    const li = document.createElement('li');
    li.classList.toggle('selected', g.id === selectedGen);
    li.innerHTML = '<div></div><div class="sub"></div>';
    li.children[0].textContent = `${g.enabled ? '' : '(off) '}${g.name}`;
    li.children[1].textContent = `${mapView.generators.find((m) => m.id === g.id)?.label} · ${g.start.slice(11)}–${g.stop.slice(11)}`;
    li.onclick = () => selectGenerator(g.id);
    return li;
  }));
  $('gen-hint').hidden = scenario.generators.length > 0;
}

const gen = () => scenario.generators.find((g) => g.id === selectedGen);

function renderGeneratorEditor() {
  const g = gen();
  $('gen-editor').hidden = !g;
  if (!g) return;
  $('gen-name').value = g.name;
  $('gen-enabled').checked = g.enabled;
  $('gen-count').value = String(g.count);
  $('gen-unit').value = g.unit;
  $('gen-start').value = g.start;
  $('gen-stop').value = g.stop;
  $('gen-series-on').checked = g.series !== null;
  $('gen-series').hidden = g.series === null;
  $('gen-series-interval').value = String(g.series?.intervalMinutes ?? 60);
  $('gen-series-rows').value = (g.series?.rows ?? []).map((r) => `${r.start.slice(0, 10) === scenario.startTime.slice(0, 10) ? r.start.slice(11) : r.start},${r.count}`).join('\n');
  $('gen-series-errors').textContent = '';
  genMix.show(g.mix);
  renderRouting(g);
  const l = network?.links[g.link];
  const e = l ? network.edges[l.edge] : null;
  $('gen-where').textContent = e
    ? `On ${e.name ?? `an unnamed ${e.highway} road`}, ${Math.round(metersToFeet(g.s))} ft from the start of the segment, ${l.lanes} lane${l.lanes > 1 ? 's' : ''}, limit ${Math.round(mpsToMph(l.speed))} mph.`
    : '';
}

// Routing (spec 5, "Routing modes").
function renderRouting(g) {
  const mode = g.routing ?? 'random';
  $('gen-routing').value = mode;
  $('gen-random').hidden = mode !== 'random';
  $('gen-dest').hidden = mode !== 'destinations';
  const tp = g.turnProbs;
  $('gen-tp-on').checked = !!tp;
  $('gen-tp').hidden = !tp;
  const shown = tp ?? defaults.routing.turnProbabilities.default;
  for (const t of ['left', 'through', 'right']) $(`gen-tp-${t}`).value = String(shown[t]);
  $('gen-dest-none').hidden = scenario.destinations.length > 0;
  const table = $('gen-dest-table');
  table.replaceChildren(...scenario.destinations.map((d) => {
    const tr = document.createElement('tr');
    const name = document.createElement('td');
    name.textContent = d.name;
    const cell = document.createElement('td');
    const inp = document.createElement('input');
    inp.type = 'number';
    inp.min = '0';
    inp.step = '0.1';
    inp.className = 'w-num';
    inp.value = String(g.destWeights?.[d.id] ?? 0);
    inp.setAttribute('aria-label', `Weight for ${d.name}`);
    inp.onchange = () => editGen((x) => { x.destWeights = { ...x.destWeights, [d.id]: Number(inp.value) }; });
    cell.append(inp);
    tr.append(name, cell);
    return tr;
  }));
}
$('gen-routing').onchange = (e) => { editGen((g) => { g.routing = e.target.value; }); renderGeneratorEditor(); };
$('gen-tp-on').onchange = (e) => {
  editGen((g) => { g.turnProbs = e.target.checked ? { ...defaults.routing.turnProbabilities.default } : null; });
  renderGeneratorEditor();
};
for (const t of ['left', 'through', 'right']) {
  $(`gen-tp-${t}`).onchange = (e) => editGen((g) => { if (g.turnProbs) g.turnProbs = { ...g.turnProbs, [t]: Number(e.target.value) }; });
}
$('gen-dest-reset').onclick = () => {
  editGen((g) => { g.destWeights = Object.fromEntries(scenario.destinations.map((d) => [d.id, d.weight])); });
  renderGeneratorEditor();
};

// ---- Destinations ----------------------------------------------------------------
let destCounter = 0;
/** @param {{kind:'boundary', node:number} | {kind:'point', link:number, s:number}} where */
function addDestination(where) {
  destCounter++;
  const d = { id: `dest-${Date.now().toString(36)}-${destCounter}`, name: `Destination ${destCounter}`, weight: 1, ...where };
  scenario.destinations.push(d);
  // Every generator gets the default weight for it.
  for (const g of scenario.generators) g.destWeights = { ...g.destWeights, [d.id]: d.weight };
  sendGenerators();
  selectDestination(d.id);
}

const dest = () => scenario.destinations.find((d) => d.id === selectedDest);

function selectDestination(id) {
  selectedDest = id;
  if (id) {
    selectedGen = null;
    selectedDev = null;
    devEditor.show(null);
    syncDevices();
    syncGeneratorsToMap();
    renderGeneratorEditor();
    activateTab('inspector');
  }
  syncDestinations();
  renderDestinationEditor();
}

/** Where a destination is, in words, and its map point. */
function destPlace(d) {
  if (!network) return { text: '', x: 0, y: 0 };
  if (d.kind === 'boundary') {
    const n = network.nodes[d.node];
    const into = network.links.find((l) => l.to === d.node);
    const e = into ? network.edges[into.edge] : null;
    return { text: `Leaving the region${e?.name ? ` on ${e.name}` : ''} (boundary exit).`, x: n.x, y: n.y };
  }
  const l = network.links[d.link];
  const e = network.edges[l.edge];
  const p = mapView.pointOnLink(d.link, d.s);
  return { text: `On ${e.name ?? `an unnamed ${e.highway} road`}, either direction; vehicles leave on reaching it.`, x: p.x, y: p.y };
}

function syncDestinations() {
  mapView.destinations = scenario.destinations.map((d) => ({ id: d.id, name: d.name, ...destPlace(d) }));
  mapView.selectedDestination = selectedDest;
  mapView.invalidate();
  $('dest-list').replaceChildren(...scenario.destinations.map((d) => {
    const li = document.createElement('li');
    li.classList.toggle('selected', d.id === selectedDest);
    li.innerHTML = '<div></div><div class="sub"></div>';
    li.children[0].textContent = d.name;
    li.children[1].textContent = `${d.kind === 'boundary' ? 'boundary exit' : 'road point'} · default weight ${d.weight}`;
    li.onclick = () => selectDestination(d.id);
    return li;
  }));
  $('dest-hint').hidden = scenario.destinations.length > 0;
}

let lastArrivals = /** @type {Record<string, number>} */ ({});
function renderDestinationEditor() {
  const d = dest();
  $('dest-editor').hidden = !d;
  if (!d) return;
  $('dest-name').value = d.name;
  $('dest-weight').value = String(d.weight);
  $('dest-where').textContent = destPlace(d).text;
  $('dest-arrived').textContent = `Arrived so far: ${lastArrivals[d.id] ?? 0}`;
}
$('dest-name').onchange = (e) => {
  const d = dest();
  if (!d) return;
  d.name = e.target.value.trim() || d.name;
  syncDestinations();
  renderGeneratorEditor();
  markDirty();
};
$('dest-weight').onchange = (e) => {
  const d = dest();
  const w = Number(e.target.value);
  if (!d || !(w >= 0)) return;
  d.weight = w;
  syncDestinations();
  markDirty();
};
$('dest-delete').onclick = () => {
  const d = dest();
  if (!d || !confirm(`Delete destination "${d.name}"?`)) return;
  scenario.destinations = scenario.destinations.filter((x) => x !== d);
  for (const g of scenario.generators) {
    const rest = { ...g.destWeights };
    delete rest[d.id];
    g.destWeights = rest;
  }
  sendGenerators();
  selectDestination(null);
  renderGeneratorEditor();
};

const genMix = new MixEditor($('gen-mix'), {
  types: defaults.vehicleTypes,
  onChange: (mix) => editGen((g) => { g.mix = mix; }),
  getDefault: () => scenario.defaultMix,
});

/** Apply an edit to the selected generator and restart the run. */
function editGen(fn) {
  const g = gen();
  if (!g) return;
  fn(g);
  sendGenerators();
  syncGeneratorsToMap();
}
$('gen-name').onchange = (e) => editGen((g) => { g.name = e.target.value.trim() || g.name; });
$('gen-enabled').onchange = (e) => editGen((g) => { g.enabled = e.target.checked; });
$('gen-count').onchange = (e) => editGen((g) => { g.count = Number(e.target.value); });
$('gen-unit').onchange = (e) => editGen((g) => { g.unit = e.target.value; });
$('gen-start').onchange = (e) => editGen((g) => { g.start = e.target.value.slice(0, 16); });
$('gen-stop').onchange = (e) => editGen((g) => { g.stop = e.target.value.slice(0, 16); });
$('gen-series-on').onchange = (e) => {
  editGen((g) => { g.series = e.target.checked ? { intervalMinutes: 60, rows: [] } : null; });
  renderGeneratorEditor();
};
$('gen-series-interval').onchange = (e) => editGen((g) => { if (g.series) g.series.intervalMinutes = Number(e.target.value); });
function applySeriesText(text) {
  const { rows, errors } = parseRateCsv(text, scenario.startTime);
  $('gen-series-errors').textContent = errors.join(' ');
  if (errors.length === 0) editGen((g) => { if (g.series) g.series.rows = rows; });
}
$('gen-series-rows').onchange = (e) => applySeriesText(e.target.value);
$('gen-series-import').onclick = async () => {
  const file = await window.trafficApi.openTextFile({ title: 'Import rate series (start,count)', extensions: ['csv', 'txt'] });
  if (!file) return;
  $('gen-series-rows').value = file.text;
  applySeriesText(file.text);
};
$('gen-delete').onclick = () => {
  const g = gen();
  if (!g || !confirm(`Delete generator "${g.name}"?`)) return;
  scenario.generators = scenario.generators.filter((x) => x.id !== g.id);
  sendGenerators();
  selectGenerator(null);
};

// ---- Control devices -----------------------------------------------------------------
const devEditor = new DeviceEditor($('dev-editor'), {
  cfg: defaults,
  getNet: () => network,
  onEdit: (dev, structural) => {
    scenario.devices = scenario.devices.map((d) => (d.id === dev.id ? dev : d));
    sendDevices(structural);
    devEditor.show(dev);
    syncDevices();
  },
  onDelete: (dev) => {
    if (!confirm(`Delete the ${TYPE_NAMES[dev.type].toLowerCase()} at ${deviceTitle(network, dev).split(' · ')[1]}? The intersection becomes uncontrolled.`)) return;
    scenario.devices = scenario.devices.filter((d) => d.id !== dev.id);
    sendDevices(true);
    selectDevice(null);
  },
});

/**
 * Send devices to the engine. Structural changes (type, phases, which
 * approaches have signs) pause the run and apply now with vehicles kept in
 * place; timing changes apply at the next cycle or arrival (spec 4).
 */
function sendDevices(structural) {
  worker.postMessage({ type: structural ? 'setDevices' : 'updateDeviceTiming', devices: scenario.devices });
  markDirty();
  showRunErrors([]);
}

function selectDevice(id) {
  selectedDev = id;
  if (id !== null) { selectedGen = null; syncGeneratorsToMap(); renderGeneratorEditor(); selectDestination(null); activateTab('inspector'); }
  const dev = scenario.devices.find((d) => d.id === id) ?? null;
  devEditor.show(dev);
  if (dev) devEditor.live(mapView.signalStates.get(dev.id) ?? null);
  syncDevices();
}

function syncDevices() {
  mapView.devices = scenario.devices;
  mapView.selectedDevice = selectedDev;
  mapView.invalidate();
  if (!network) { $('dev-list').replaceChildren(); return; }
  const order = { signal: 0, flashing: 1, stop: 2, yield: 3, roundabout: 4 };
  const sorted = [...scenario.devices].sort((a, b) => order[a.type] - order[b.type] || a.id - b.id);
  $('dev-list').replaceChildren(...sorted.map((d) => {
    const li = document.createElement('li');
    li.classList.toggle('selected', d.id === selectedDev);
    const bad = validateDevice(network, defaults, d).length > 0;
    li.textContent = `${bad ? '⚠ ' : ''}${deviceTitle(network, d)}`;
    li.onclick = () => selectDevice(d.id);
    return li;
  }));
}

/** Add-device tools: only at intersections; ask before replacing (spec 4). */
function placeDevice(type, sx, sy) {
  const node = mapView.hitJunction(sx, sy);
  if (node === null) {
    hint(mapView.nearestNode(sx, sy) !== null ? 'Devices can only be placed at intersections, not mid-block.' : 'Click an intersection to place the device.');
    return;
  }
  const existing = deviceAt(scenario.devices, node);
  if (existing?.type === 'roundabout') { hint('This junction is part of a roundabout, which comes from the map and cannot be replaced.'); return; }
  const where = deviceTitle(network, { type, nodes: existing ? existing.nodes : [node] }).split(' · ')[1];
  if (existing && !confirm(`Replace the ${TYPE_NAMES[existing.type].toLowerCase()} at ${where} with a ${TYPE_NAMES[type].toLowerCase()}?`)) return;
  const id = scenario.devices.reduce((m, d) => Math.max(m, d.id), -1) + 1;
  const dev = makeDevice(network, defaults, /** @type {any} */ (type), node, id);
  scenario.devices = [...scenario.devices.filter((d) => d !== existing), dev];
  sendDevices(true);
  setTool('select');
  selectDevice(id);
}

// ---- Tabs, statistics, validation ---------------------------------------------------
function activateTab(name) {
  for (const t of document.querySelectorAll('.tab')) t.classList.toggle('active', t.dataset.tab === name);
  $('tab-inspector').hidden = name !== 'inspector';
  $('tab-statistics').hidden = name !== 'statistics';
}
for (const t of document.querySelectorAll('.tab')) t.addEventListener('click', () => activateTab(t.dataset.tab));

function renderStats(s) {
  const row = (label, value) => `<tr><td>${label}</td><td>${value}</td></tr>`;
  const mm = (sec) => `${Math.floor(sec / 60)}:${pad(Math.round(sec % 60))}`;
  $('stats-network').innerHTML = [
    row('Active vehicles', s.active),
    row('Spawned', s.spawned),
    row('Completed (left the region)', s.completed),
    row('Timed out', s.timedOut),
    row('Waiting to be inserted', s.waiting),
    row('Average speed', `${mpsToMph(s.avgSpeed).toFixed(1)} mph`),
    row('Average trip time', s.completed ? mm(s.avgTripTime) : '—'),
    row('Arrived at a destination', s.arrived),
    row('Gridlocks resolved', s.gridlocks),
    row('Lane changes', s.laneChanges),
    row('Turns changed (lane not reached)', s.rerouted),
  ].join('');
  $('stats-gens').innerHTML = s.generators.length === 0 ? '<tr><td class="muted">No enabled generators.</td></tr>'
    : '<tr><th>Name</th><th title="Scheduled">Sched</th><th title="Inserted">Ins</th><th title="Waiting to be inserted">Wait</th><th title="Inserted later than scheduled">Late</th><th title="Average insertion delay">Delay</th></tr>' +
      s.generators.map((g) => `<tr><td>${esc(g.name)}</td><td>${g.scheduled}</td><td>${g.inserted}</td><td>${g.waiting}</td><td>${g.delayed}</td><td>${g.avgDelay.toFixed(1)} s</td></tr>` +
        `<tr><td colspan="6" class="muted">${TYPE_KEYS.map((t, i) => `<span class="vt vt${i}" title="${esc(defaults.vehicleTypes[t].label)}">■</span> ${g.byType[t] ?? 0}`).join(' &nbsp;')}</td></tr>`).join('');
  renderHistory(s.history ?? []);
  renderDeviceStats(s.devices ?? []);
  lastArrivals = s.arrivals ?? {};
  $('stats-dests').innerHTML = scenario.destinations.length === 0 ? '<tr><td class="muted">No destinations.</td></tr>'
    : '<tr><th>Destination</th><th>Arrived</th></tr>'
      + scenario.destinations.map((d) => `<tr><td>${esc(d.name)}</td><td>${lastArrivals[d.id] ?? 0}</td></tr>`).join('');
  if (selectedDest) $('dest-arrived').textContent = `Arrived so far: ${lastArrivals[selectedDest] ?? 0}`;
  // Gridlock warnings stay on the map for two simulated minutes.
  mapView.gridlocks = s.recentGridlocks.filter((g) => simTime - g.time < 120);
}

/** Line chart of the last 15 simulated minutes. */
function drawChart(canvas, points, color, fmt) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 320;
  const h = canvas.clientHeight || 70;
  if (canvas.width !== Math.round(w * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  if (points.length < 2) return;
  const t0 = points[points.length - 1].t - 900;
  const max = Math.max(1, ...points.map((p) => p.y)) * 1.1;
  const X = (t) => ((t - t0) / 900) * (w - 4) + 2;
  const Y = (y) => h - 4 - (y / max) * (h - 18);
  ctx.strokeStyle = '#3a3d42';
  ctx.beginPath(); ctx.moveTo(0, Y(0) + 0.5); ctx.lineTo(w, Y(0) + 0.5); ctx.stroke();
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  points.forEach((p, i) => { if (i === 0) ctx.moveTo(X(p.t), Y(p.y)); else ctx.lineTo(X(p.t), Y(p.y)); });
  ctx.stroke();
  ctx.fillStyle = '#9a9ca3';
  ctx.font = '10px system-ui';
  ctx.fillText(`max ${fmt(max / 1.1)}`, 4, 11);
}

function renderHistory(history) {
  if ($('tab-statistics').hidden) return;
  drawChart($('chart-active'), history.map((x) => ({ t: x.t, y: x.active })), '#4f8cff', (v) => Math.round(v));
  drawChart($('chart-speed'), history.map((x) => ({ t: x.t, y: mpsToMph(x.avgSpeed) })), '#27c26c', (v) => `${v.toFixed(0)} mph`);
  const last = history.at(-1);
  $('chart-active-now').textContent = last ? `now ${last.active}` : '';
  $('chart-speed-now').textContent = last ? `now ${mpsToMph(last.avgSpeed).toFixed(1)} mph` : '';
}

/** Per-device statistics: the selected device per approach (Inspector), all devices summed (Statistics). */
function renderDeviceStats(list) {
  const byId = new Map(list.map((d) => [d.id, d]));
  const ft = (m) => `${Math.round(metersToFeet(m))} ft`;
  const sec = (x) => `${x.toFixed(1)} s`;
  const sel = selectedDev !== null ? byId.get(selectedDev) : null;
  $('dev-stats').hidden = !sel;
  if (sel && network) {
    const sig = sel.signal ? `<tr><td colspan="4" class="muted">Phase ${sel.signal.phase + 1} · ${sel.signal.interval} · next change in ${sel.signal.remaining.toFixed(0)} s</td></tr>` : '';
    $('dev-stats-table').innerHTML = sig
      + '<tr><th>Approach</th><th title="Queue: vehicles and length">Queue</th><th title="Average delay per vehicle on the approach">Delay</th><th title="Vehicles past the stop line">Passed</th></tr>'
      + sel.approaches.map((a) => `<tr><td>${esc(approachLabel(network, a.link))}</td><td>${a.queueVehicles} · ${ft(a.queueMeters)}</td><td>${a.passed ? sec(a.avgDelay) : '—'}</td><td>${a.passed}</td></tr>`).join('');
  }
  if ($('tab-statistics').hidden || !network) return;
  const named = scenario.devices.filter((d) => d.type !== 'roundabout' || byId.has(d.id));
  $('stats-devs').innerHTML = named.length === 0 ? '<tr><td class="muted">No devices.</td></tr>'
    : '<tr><th>Device</th><th title="Vehicles queued, all approaches">Queue</th><th title="Average delay per vehicle">Delay</th><th title="Vehicles passed, last 15 min">Passed</th></tr>'
      + named.map((d) => {
        const st = byId.get(d.id);
        if (!st) return '';
        const passed = st.approaches.reduce((x, a) => x + a.passed, 0);
        const delay = passed ? st.approaches.reduce((x, a) => x + a.avgDelay * a.passed, 0) / passed : 0;
        const q = st.approaches.reduce((x, a) => x + a.queueVehicles, 0);
        return `<tr data-dev="${d.id}" class="clickable"><td title="${esc(deviceTitle(network, d))}">${esc(deviceTitle(network, d))}</td><td>${q}</td><td>${passed ? sec(delay) : '—'}</td><td>${passed}</td></tr>`;
      }).join('');
}
$('stats-devs').onclick = (e) => {
  const tr = e.target.closest('tr[data-dev]');
  if (tr) selectDevice(Number(tr.dataset.dev));
};

function showRunErrors(errs) {
  const box = $('run-errors');
  box.hidden = errs.length === 0;
  box.innerHTML = errs.length ? `The run cannot start:<ul>${errs.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : '';
}

// ---- Import summary ----------------------------------------------------------------
function renderSummary(net) {
  const s = net.summary;
  const r = scenario.region;
  const dn = s.osmDeviceNodes;
  const row = (label, value) => `<tr><td>${label}</td><td>${value}</td></tr>`;
  const attached = (k) => dn[k].onNode + dn[k].snapped + dn[k].ownNode;
  const warnings = [...net.warnings];
  if (s.skippedDevices.length) {
    warnings.push(`${s.skippedDevices.length} OSM device node(s) were not used: ` +
      s.skippedDevices.map((d) => `${d.kind} ${d.osm} (${d.reason})`).join('; '));
  }
  $('import-summary').innerHTML = `
    <table class="sum-table">
      ${row('Roads', `${s.roads.ways} ways · ${s.roads.lengthKm.toFixed(1)} km`)}
      ${row('Intersections', s.intersections)}
      ${row('Boundary entry/exit points', s.boundaryNodes)}
      ${row('Signals', s.signals)}
      ${row('Stop-controlled intersections', `${s.stops} (${s.allWayStops} all-way)`)}
      ${row('Yield-controlled intersections', s.yields)}
      ${row('Roundabouts', s.roundabouts)}
      ${row('Turn restrictions applied', `${s.turnRestrictions.applied} of ${s.turnRestrictions.total}`)}
    </table>
    <h2>OSM device nodes</h2>
    <table class="sum-table">
      <tr><td></td><td>found · used · skipped</td></tr>
      ${row('Traffic signals', `${dn.traffic_signals.raw} · ${attached('traffic_signals')} · ${dn.traffic_signals.skipped}`)}
      ${row('Stop signs', `${dn.stop.raw} · ${attached('stop')} · ${dn.stop.skipped}`)}
      ${row('Yield signs', `${dn.give_way.raw} · ${attached('give_way')} · ${dn.give_way.skipped}`)}
      ${row('Mini roundabouts', `${dn.mini_roundabout.raw} · ${attached('mini_roundabout')} · ${dn.mini_roundabout.skipped}`)}
    </table>
    ${warnings.map((w) => `<p class="sum-warn">⚠ ${esc(w)}</p>`).join('')}
    <p class="muted">${r.fromFile ? 'Opened from a scenario file' : r.fromCache ? 'Opened from cache' : 'Downloaded'}${r.fetchedAt ? ` · data from ${new Date(r.fetchedAt).toLocaleString()}` : ''}.</p>`;
}

// ---- Controls ------------------------------------------------------------------
function canRun() {
  const errs = validateGenerators(scenario.generators, network, scenario.startTime, scenario.destinations);
  if (network) {
    for (const d of scenario.devices) {
      for (const m of validateDevice(network, defaults, d)) errs.push(`${deviceTitle(network, d)}: ${m}`);
    }
  }
  showRunErrors(errs);
  if (errs.length) activateTab('inspector');
  return errs.length === 0;
}
$('btn-play').onclick = () => { if (canRun()) worker.postMessage({ type: 'play' }); };
$('btn-pause').onclick = () => worker.postMessage({ type: 'pause' });
$('btn-step').onclick = () => { if (canRun()) worker.postMessage({ type: 'step', seconds: sim.stepButtonSeconds }); };
$('btn-reset').onclick = () => worker.postMessage({ type: 'reset' });
$('jump-form').onsubmit = (e) => {
  e.preventDefault();
  const [h, m, sec = '0'] = $('jump-time').value.split(':');
  const startOfDay = toSimSeconds(scenario.startTime, `${scenario.startTime.slice(0, 10)}T00:00`);
  let target = startOfDay + Number(h) * 3600 + Number(m) * 60 + Number(sec);
  while (target <= simTime) target += 86400; // the next occurrence of that time of day
  if (canRun()) worker.postMessage({ type: 'jumpTo', time: target });
};

const select = $('speed-select');
for (const p of sim.speedPresets) {
  const opt = document.createElement('option');
  opt.value = String(p);
  opt.textContent = p === 'max' ? 'Max' : `${p}×`;
  if (p === sim.defaultSpeed) opt.selected = true;
  select.append(opt);
}
function setSpeed(/** @type {number | 'max'} */ s) {
  requestedSpeed = s;
  if ([...select.options].some((o) => o.value === String(s))) { select.value = String(s); $('speed-custom').value = ''; }
  worker.postMessage({ type: 'speed', speed: s });
}
select.onchange = () => {
  $('speed-custom').value = '';
  setSpeed(select.value === 'max' ? 'max' : Number(select.value));
};
$('speed-custom').onchange = (e) => {
  const v = Number(e.target.value);
  if (v > 0) { select.value = ''; setSpeed(v); }
};

// ---- About ---------------------------------------------------------------------
const info = await window.trafficApi.getAppInfo();
const NOT_MODELED = 'Not modeled: pedestrians and crosswalk yielding, Georgia\'s truck and bus lane restrictions, '
  + 'school buses, emergency vehicles, railroad crossings, parked vehicles.';
$('about').textContent = `${info.name} ${info.version} · Electron ${info.electron} · ${info.platform}. `
  + `Simulates traffic under Georgia law. ${NOT_MODELED} Map data © OpenStreetMap contributors.`;
function showAbout() {
  $('about-version').textContent = `Version ${info.version}`;
  $('about-tech').textContent = `Electron ${info.electron} · Chromium ${info.chrome} · Node ${info.node} · ${info.platform}`;
  $('about-limits').textContent = NOT_MODELED;
  $('about-dialog').showModal();
}
$('about-close').onclick = () => $('about-dialog').close();

// ---- Messages ------------------------------------------------------------------
/** A modal message with a list of details (file errors and warnings). */
function showMessage(title, lines, intro = '') {
  $('msg-title').textContent = title;
  $('msg-intro').textContent = intro;
  $('msg-list').replaceChildren(...lines.slice(0, 50).map((l) => {
    const li = document.createElement('li');
    li.textContent = l;
    return li;
  }));
  if (lines.length > 50) {
    const li = document.createElement('li');
    li.textContent = `…and ${lines.length - 50} more.`;
    $('msg-list').append(li);
  }
  $('msg-dialog').showModal();
}
$('msg-close').onclick = () => $('msg-dialog').close();

// ---- Scenario files (spec 8) -----------------------------------------------------
function markDirty() {
  if (loading || dirty) return;
  dirty = true;
  updateTitle();
}

function updateTitle() {
  $('scenario-name').textContent = `${scenario.name}${dirty ? ' •' : ''}`;
  $('scenario-name').title = currentFile ? `${scenario.name} — ${currentFile}` : scenario.name;
  window.trafficApi.setScenarioState({ dirty, title: `${dirty ? '• ' : ''}${scenario.name} — Traffic Flow Simulator` });
}

/** Ask before throwing away unsaved changes. */
const okToDiscard = () => !dirty || confirm('The scenario has unsaved changes. Discard them?');

function newScenario() {
  if (!okToDiscard()) return;
  dirty = false;
  window.trafficApi.setScenarioState({ dirty: false, title: 'Traffic Flow Simulator' });
  // A fresh page is the simplest complete reset (worker, map, panels).
  location.reload();
}

async function save({ saveAs = false, withMap = saveMapData } = {}) {
  if (!network || !scenario.region) { hint('Load a region first.'); return false; }
  worker.postMessage({ type: 'pause' });
  const doc = makeScenarioDoc(scenario, network, withMap ? regionData : null);
  // Readable settings first; the map data (the bulk) compact at the end.
  const { mapData, ...rest } = doc;
  const text = `${JSON.stringify(rest, null, 2).slice(0, -2)},\n  "mapData": ${JSON.stringify(mapData)}\n}\n`;
  const res = await window.trafficApi.saveScenario({ path: saveAs ? null : currentFile, saveAs, text, suggestedName: scenario.name });
  if (!res) return false;
  currentFile = res.path;
  saveMapData = withMap;
  if (scenario.name === 'Untitled scenario') {
    scenario.name = res.name.replace(/\.trafficsim\.json$|\.json$/i, '');
    $('sc-name').value = scenario.name;
  }
  dirty = false;
  updateTitle();
  hint(`Saved ${res.name}${withMap ? '' : ' (without map data)'}.`);
  return true;
}

/** @param {{path: string, name: string, text: string} | null} file */
async function openFile(file) {
  if (!file) return;
  const { doc, errors, migratedFrom } = readScenarioDoc(file.text);
  if (!doc) {
    showMessage(`Cannot open ${file.name}`, errors, 'The file does not match the scenario format:');
    return;
  }
  worker.postMessage({ type: 'pause' });
  loading = true;
  showScreen('region');
  try {
    let data = doc.mapData;
    if (!data) {
      picker.progress('Fetching map data for the scenario region…');
      const res = await window.trafficApi.loadRegion({ bbox: doc.region.bbox, name: doc.region.name });
      data = res.data;
    }
    picker.progress('Building road network…');
    const built = await buildInWorker(data, doc.region.bbox);
    regionData = data;
    scenario.name = doc.name;
    scenario.startTime = doc.startTime;
    scenario.seed = doc.seed;
    scenario.defaultMix = { ...doc.defaultMix };
    $('sc-name').value = scenario.name;
    $('sc-start').value = scenario.startTime;
    $('sc-seed').value = String(scenario.seed);
    scMix.show(scenario.defaultMix);
    renderDefaultMixSummary();
    for (const g of doc.generators) { g.routing ??= 'random'; g.turnProbs ??= null; g.destWeights ??= {}; }
    applyNetwork(built.network, doc.devices, { ...doc.region, fromFile: true }, doc.generators, doc.destinations);
    genCounter = Math.max(genCounter, doc.generators.length);
    destCounter = Math.max(destCounter, doc.destinations.length);
  } catch (err) {
    showMessage(`Cannot open ${file.name}`, [/** @type {Error} */ (err).message]);
    return;
  } finally {
    loading = false;
    picker.progress('');
  }
  currentFile = file.path;
  saveMapData = doc.mapData !== null;
  dirty = false;
  updateTitle();
  showScreen('sim');
  mapView.fit();
  // Warnings: a refetched map that changed, or edits that no longer fit it.
  const warn = checkAgainstNetwork(doc, network);
  for (const d of scenario.devices) for (const m of validateDevice(network, defaults, d)) warn.push(`${deviceTitle(network, d)}: ${m}`);
  if (migratedFrom !== null) warn.unshift(`The file was made with schema version ${migratedFrom} and has been updated; saving writes the current version.`);
  if (warn.length) showMessage(`Opened ${file.name} with warnings`, warn);
}

window.trafficApi.onMenuCommand(async (c) => {
  try {
    switch (c.cmd) {
      case 'new': newScenario(); break;
      case 'open': if (okToDiscard()) await openFile(await window.trafficApi.openScenario()); break;
      case 'openRecent': if (okToDiscard() && c.path) await openFile(await window.trafficApi.openRecentScenario(c.path)); break;
      case 'save': await save(); break;
      case 'saveAs': await save({ saveAs: true, withMap: true }); break;
      case 'saveNoMap': await save({ saveAs: true, withMap: false }); break;
      case 'saveThenClose': if (await save()) await window.trafficApi.closeNow(); break;
      case 'about': showAbout(); break;
      default: break;
    }
  } catch (err) {
    showMessage('Something went wrong', [/** @type {Error} */ (err).message]);
  }
});
updateTitle();

showScreen('region');
document.body.dataset.ready = '1';
// Exposed for automated demos and screenshots only.
window.__trafficsim = { openFile, save, showAbout, addGenerator, addDestination, sendGenerators, selectDestination, selectGenerator, selectDevice, scenario, setSpeed, mapView, get network() { return network; } };
