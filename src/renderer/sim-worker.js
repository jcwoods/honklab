// Simulation worker: owns the Engine, advances it in real time at the
// requested speed and posts snapshots to the UI. All pacing lives here;
// the Engine itself never sees real time.

import { Engine } from '../sim/engine.js';
import { Pacer } from '../sim/pacer.js';
import { buildNetwork } from '../sim/network/build.js';

const TICK_MS = 16;          // aim for one snapshot per frame
const BUDGET_MS = 12;        // max compute per tick, keeps the worker responsive

/** @type {Engine | null} */
let engine = null;
/** @type {Pacer | null} */
let pacer = null;
let speed = /** @type {number | 'max'} */ (1);
let running = false;
let timer = 0;
let lastTick = 0;
// Rolling achieved-speed measurement over the last ~1 s.
let windowStartReal = 0;
let windowStartSim = 0;
let achieved = 0;

function post(extra = {}) {
  if (!engine) return;
  self.postMessage({ type: 'snapshot', snapshot: engine.snapshot(), running, achieved, ...extra });
}

function tick() {
  if (!engine || !pacer) return;
  const now = performance.now();
  const realDt = (now - lastTick) / 1000;
  lastTick = now;

  // Run in chunks until the pacer's target or the time budget is reached.
  let todo = pacer.stepsFor(realDt, speed, Number.MAX_SAFE_INTEGER);
  const deadline = now + BUDGET_MS;
  while (todo > 0 && performance.now() < deadline) {
    const chunk = Math.min(todo, 100);
    engine.run(chunk);
    todo -= chunk;
  }
  if (todo > 0) pacer.reset(); // could not keep up: drop the backlog

  const windowReal = (now - windowStartReal) / 1000;
  if (windowReal >= 1) {
    achieved = (engine.simTime - windowStartSim) / windowReal;
    windowStartReal = now;
    windowStartSim = engine.simTime;
  }
  post();
}

function start() {
  if (running) return;
  running = true;
  lastTick = windowStartReal = performance.now();
  windowStartSim = engine ? engine.simTime : 0;
  pacer?.reset();
  timer = setInterval(tick, TICK_MS);
  post();
}

function stop() {
  running = false;
  clearInterval(timer);
  achieved = 0;
  post();
}

self.onmessage = (e) => {
  const msg = e.data;
  switch (msg.type) {
    case 'init':
      stop();
      engine = new Engine(msg.options);
      pacer = new Pacer(engine.timestep);
      post();
      break;
    case 'loadNetwork':
      stop();
      try {
        const network = buildNetwork(msg.osm, msg.bbox, msg.config);
        self.postMessage({ type: 'network', network });
      } catch (err) {
        self.postMessage({ type: 'error', message: `Could not build the road network: ${err.message}` });
      }
      break;
    case 'play': start(); break;
    case 'pause': stop(); break;
    case 'step':
      if (engine) {
        stop();
        engine.runUntil(engine.simTime + msg.seconds);
        post();
      }
      break;
    case 'reset':
      stop();
      engine?.reset();
      post();
      break;
    case 'speed':
      speed = msg.speed;
      pacer?.reset();
      windowStartReal = performance.now();
      windowStartSim = engine ? engine.simTime : 0;
      break;
    default:
      console.warn('sim-worker: unknown message', msg);
  }
};
