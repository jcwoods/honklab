// Renderer entry: region picker, simulation screen, worker and map view.

import { formatClock } from '../shared/time.js';
import { metersToFeet } from '../shared/units.js';
import { MapView } from './map-view.js';
import { RegionPicker } from './region-picker.js';

const $ = (id) => /** @type {any} */ (document.getElementById(id));

const defaults = await (await fetch('../../config/defaults.json')).json();
const sim = defaults.simulation;

// Milestone placeholder scenario: today at 07:00 with a fixed seed.
const today = new Date();
const pad = (n) => String(n).padStart(2, '0');
const scenario = {
  name: 'Untitled scenario',
  startTime: `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}T07:00:00`,
  seed: 12345,
  region: /** @type {null | { name: string, bbox: any, fetchedAt: string, fromCache: boolean }} */ (null),
};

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
  if (msg.type === 'network') { pendingNetwork?.resolve(msg.network); pendingNetwork = null; return; }
  if (msg.type === 'error') { pendingNetwork?.reject(new Error(msg.message)); pendingNetwork = null; return; }
  if (msg.type !== 'snapshot') return;
  const { snapshot, running, achieved } = msg;
  const clock = formatClock(snapshot.startTime, snapshot.simTime);
  $('clock-time').textContent = clock.time;
  $('clock-day').textContent = clock.day > 1 ? `Day ${clock.day}` : '';
  $('ins-simtime').textContent = `${snapshot.simTime.toFixed(1)} s`;
  $('ins-steps').textContent = snapshot.step.toLocaleString();
  $('btn-play').disabled = running;
  $('btn-pause').disabled = !running;
  if (running && achieved > 0) {
    $('speed-achieved').textContent = `${achieved.toFixed(achieved < 10 ? 2 : 0)}×`;
    $('speed-warning').hidden = !(requestedSpeed !== 'max' && achieved < requestedSpeed * 0.95);
  } else if (!running) {
    $('speed-achieved').textContent = '—';
    $('speed-warning').hidden = true;
  }
};

worker.postMessage({
  type: 'init',
  options: { startTime: scenario.startTime, seed: scenario.seed, timestep: sim.timestepSeconds },
});
worker.postMessage({ type: 'speed', speed: requestedSpeed });
$('ins-dt').textContent = `${sim.timestepSeconds} s`;
$('ins-seed').textContent = String(scenario.seed);
$('scenario-name').textContent = scenario.name;

/** Build the network in the worker so the UI never blocks. */
function buildInWorker(osm, bbox) {
  return new Promise((resolve, reject) => {
    pendingNetwork = { resolve, reject };
    worker.postMessage({ type: 'loadNetwork', osm, bbox, config: defaults });
  });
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

// ---- Region picker -------------------------------------------------------------
const picker = new RegionPicker(defaults.region, async ({ bbox, name, refresh }) => {
  const res = await window.trafficApi.loadRegion({ bbox, name, refresh });
  picker.progress('Building road network…');
  const net = await buildInWorker(res.data, bbox);
  scenario.region = { name: res.meta.name, bbox, fetchedAt: res.meta.fetchedAt, fromCache: res.fromCache };
  mapView.setNetwork(net);
  renderSummary(net);
  $('region-name').textContent = res.meta.name;
  showScreen('sim');
});
window.trafficApi.onRegionProgress((msg) => picker.progress(msg));
$('rp-cancel').onclick = () => showScreen('sim');
$('btn-region').onclick = () => { worker.postMessage({ type: 'pause' }); showScreen('region'); };

// ---- Import summary ----------------------------------------------------------------
function renderSummary(net) {
  const s = net.summary;
  const r = scenario.region;
  const dn = s.osmDeviceNodes;
  const row = (label, value) => `<tr><td>${label}</td><td>${value}</td></tr>`;
  const attached = (k) => dn[k].onNode + dn[k].snapped + dn[k].ownNode;
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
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
    <p class="muted">${r.fromCache ? 'Opened from cache' : 'Downloaded'} · data from ${new Date(r.fetchedAt).toLocaleString()}</p>`;
}

// ---- Controls ------------------------------------------------------------------
$('btn-play').onclick = () => worker.postMessage({ type: 'play' });
$('btn-pause').onclick = () => worker.postMessage({ type: 'pause' });
$('btn-step').onclick = () => worker.postMessage({ type: 'step', seconds: sim.stepButtonSeconds });
$('btn-reset').onclick = () => worker.postMessage({ type: 'reset' });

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
$('about').textContent =
  `${info.name} ${info.version} · Electron ${info.electron} · ${info.platform}. ` +
  'Simulates traffic under Georgia law. Not modeled: pedestrians and crosswalk yielding, ' +
  "Georgia's truck and bus lane restrictions, school buses, emergency vehicles, railroad " +
  'crossings, parked vehicles. Map data © OpenStreetMap contributors.';

showScreen('region');
document.body.dataset.ready = '1';
