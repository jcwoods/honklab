// Renderer entry: wires the top bar, the simulation worker and the canvas.

import { formatClock } from '../shared/time.js';

const $ = (id) => /** @type {HTMLElement} */ (document.getElementById(id));

const defaults = await (await fetch('../../config/defaults.json')).json();
const sim = defaults.simulation;

// Milestone 1 placeholder scenario: today at 07:00 with a fixed seed.
const today = new Date();
const pad = (n) => String(n).padStart(2, '0');
const scenario = {
  name: 'Untitled scenario',
  startTime: `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}T07:00:00`,
  seed: 12345,
};

// ---- Worker ----------------------------------------------------------------
const worker = new Worker(new URL('./sim-worker.js', import.meta.url), { type: 'module' });
let requestedSpeed = /** @type {number | 'max'} */ (sim.defaultSpeed);

worker.onmessage = (e) => {
  const { snapshot, running, achieved } = e.data;
  const clock = formatClock(snapshot.startTime, snapshot.simTime);
  $('clock-time').textContent = clock.time;
  $('clock-day').textContent = clock.day > 1 ? `Day ${clock.day}` : '';
  $('ins-simtime').textContent = `${snapshot.simTime.toFixed(1)} s`;
  $('ins-steps').textContent = snapshot.step.toLocaleString();
  $('ins-rng').textContent = String(snapshot.rngState);
  /** @type {HTMLButtonElement} */ ($('btn-play')).disabled = running;
  /** @type {HTMLButtonElement} */ ($('btn-pause')).disabled = !running;

  if (running && achieved > 0) {
    $('speed-achieved').textContent = `${achieved.toFixed(achieved < 10 ? 2 : 0)}×`;
    const behind = requestedSpeed !== 'max' && achieved < requestedSpeed * 0.95;
    $('speed-warning').hidden = !behind;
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

// ---- Controls --------------------------------------------------------------
$('btn-play').onclick = () => worker.postMessage({ type: 'play' });
$('btn-pause').onclick = () => worker.postMessage({ type: 'pause' });
$('btn-step').onclick = () => worker.postMessage({ type: 'step', seconds: sim.stepButtonSeconds });
$('btn-reset').onclick = () => worker.postMessage({ type: 'reset' });

const select = /** @type {HTMLSelectElement} */ ($('speed-select'));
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
  /** @type {HTMLInputElement} */ ($('speed-custom')).value = '';
  setSpeed(select.value === 'max' ? 'max' : Number(select.value));
};
$('speed-custom').onchange = (e) => {
  const v = Number(/** @type {HTMLInputElement} */ (e.target).value);
  if (v > 0) {
    select.value = '';
    setSpeed(v);
  }
};

// ---- About -----------------------------------------------------------------
const info = await window.trafficApi.getAppInfo();
$('about').textContent =
  `${info.name} ${info.version} · Electron ${info.electron} · ${info.platform}. ` +
  'Simulates traffic under Georgia law. Not modeled: pedestrians and crosswalk yielding, ' +
  "Georgia's truck and bus lane restrictions, school buses, emergency vehicles, railroad " +
  'crossings, parked vehicles. Map data © OpenStreetMap contributors.';

// ---- Canvas (placeholder until milestone 2 draws the road network) ---------
const canvas = /** @type {HTMLCanvasElement} */ ($('map'));
const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext('2d'));
function draw() {
  const dpr = window.devicePixelRatio || 1;
  const { clientWidth: w, clientHeight: h } = canvas;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#17181b';
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = '#24262b';
  for (let x = 0; x < w; x += 40) { ctx.beginPath(); ctx.moveTo(x + 0.5, 0); ctx.lineTo(x + 0.5, h); ctx.stroke(); }
  for (let y = 0; y < h; y += 40) { ctx.beginPath(); ctx.moveTo(0, y + 0.5); ctx.lineTo(w, y + 0.5); ctx.stroke(); }
  ctx.fillStyle = '#6b6e76';
  ctx.font = '16px system-ui';
  ctx.textAlign = 'center';
  ctx.fillText('No region loaded. Region selection arrives in milestone 2.', w / 2, h / 2);
}
new ResizeObserver(draw).observe(canvas);
