// Simulation worker: owns the network and Engine, advances it in real time
// at the requested speed and posts frames (vehicle positions) and statistics
// to the UI. All pacing lives here; the Engine itself never sees real time.

import { Engine } from '../sim/engine.js';
import { Pacer } from '../sim/pacer.js';
import { buildNetwork } from '../sim/network/build.js';
import { initDevices } from '../sim/devices/devices.js';

const TICK_MS = 16;      // aim for one frame per display refresh
const BUDGET_MS = 12;    // max compute per tick, keeps the worker responsive
const STATS_MS = 1000;   // statistics refresh (spec 8: about once per real second)

/** @type {Engine | null} */
let engine = null;
/** @type {Pacer | null} */
let pacer = null;
let speed = /** @type {number | 'max'} */ (1);
let running = false;
let timer = 0;
let lastTick = 0;
let lastStats = 0;
// Rolling achieved-speed measurement over the last ~1 s.
let windowStartReal = 0;
let windowStartSim = 0;
let achieved = 0;
/** Stop automatically at this simulated time (jump-to-time), or null. */
let stopAt = /** @type {number | null} */ (null);
/** The user's speed, restored when a jump finishes or is cancelled. */
let speedBeforeJump = /** @type {number | 'max' | null} */ (null);

function endJump() {
  stopAt = null;
  if (speedBeforeJump !== null) { speed = speedBeforeJump; speedBeforeJump = null; }
}

function postFrame(forceStats = false) {
  if (!engine) return;
  const buffer = engine.renderBuffer();
  const now = performance.now();
  const msg = { type: 'frame', snapshot: engine.snapshot(), running, achieved, buffer, signals: engine.signalStates(), stats: null };
  if (forceStats || now - lastStats >= STATS_MS) {
    msg.stats = { ...engine.statistics(), devices: engine.deviceStats() };
    lastStats = now;
  }
  self.postMessage(msg, [buffer.buffer]);
}

function tick() {
  if (!engine || !pacer) return;
  const now = performance.now();
  const realDt = (now - lastTick) / 1000;
  lastTick = now;

  let todo = pacer.stepsFor(realDt, speed, Number.MAX_SAFE_INTEGER);
  if (stopAt !== null) todo = Math.min(todo, Math.max(0, Math.round(stopAt / engine.timestep) - engine.stepCount));
  const deadline = now + BUDGET_MS;
  while (todo > 0 && performance.now() < deadline) {
    const chunk = Math.min(todo, 10);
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
  if (stopAt !== null && engine.simTime >= stopAt - 1e-9) {
    endJump();
    stop();
    return;
  }
  postFrame();
}

function start() {
  if (running || !engine) return;
  running = true;
  lastTick = windowStartReal = performance.now();
  windowStartSim = engine.simTime;
  pacer?.reset();
  timer = setInterval(tick, TICK_MS);
  postFrame(true);
}

function stop() {
  running = false;
  clearInterval(timer);
  achieved = 0;
  postFrame(true);
}

self.onmessage = (e) => {
  const msg = e.data;
  switch (msg.type) {
    case 'init':
      stop();
      engine = new Engine(msg.options);
      pacer = new Pacer(engine.timestep);
      postFrame(true);
      break;
    case 'loadNetwork':
      stop();
      try {
        const network = buildNetwork(msg.osm, msg.bbox, msg.config);
        const devices = initDevices(network, msg.config);
        engine?.setNetwork(network, devices);
        self.postMessage({ type: 'network', network, devices });
        postFrame(true);
      } catch (err) {
        self.postMessage({ type: 'error', message: `Could not build the road network: ${err.message}` });
      }
      break;
    case 'setGenerators':
      // Generators define the pre-computed schedule: any change restarts the run.
      stop();
      engine?.setGenerators(msg.generators);
      postFrame(true);
      break;
    case 'setScenario':
      stop();
      if (engine) {
        engine.options.startTime = msg.startTime;
        engine.setSeed(msg.seed);
      }
      postFrame(true);
      break;
    case 'setDevices':
      // A device type or phase-structure change (spec 4): pause first; the
      // new control applies now and vehicles stay where they are.
      endJump();
      stop();
      engine?.setDevices(msg.devices);
      postFrame(true);
      break;
    case 'updateDeviceTiming':
      // Timing edits: signals switch at their next cycle, signs at the next
      // arrival. The run keeps going.
      engine?.updateDeviceTiming(msg.devices);
      if (!running) postFrame(true);
      break;
    case 'play': start(); break;
    case 'pause': endJump(); stop(); break;
    case 'step':
      if (engine) {
        stop();
        engine.runUntil(engine.simTime + msg.seconds);
        postFrame(true);
      }
      break;
    case 'jumpTo':
      // Run at full speed to the requested time, then pause (spec 7).
      if (engine && msg.time > engine.simTime) {
        stopAt = msg.time;
        if (speedBeforeJump === null) speedBeforeJump = speed;
        speed = 'max';
        start();
      }
      break;
    case 'reset':
      endJump();
      stop();
      engine?.reset();
      postFrame(true);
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
