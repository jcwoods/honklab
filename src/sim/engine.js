// Fixed-step simulation engine. Pure JS: no DOM, no Electron, no timers.
// The host (a Web Worker in the app, or a test in Node) decides how many
// steps to run; the outcome depends only on the scenario, the seed and the
// number of steps, never on real time or the speed multiplier.
//
// Milestone 1: clock and seeded RNG only. Network, vehicles, devices and
// generators are added in later milestones.

import { createRng } from './rng.js';

/**
 * @typedef {object} EngineOptions
 * @property {string} startTime  Scenario start, local "YYYY-MM-DDTHH:MM:SS".
 * @property {number} seed       Scenario random seed.
 * @property {number} [timestep] Seconds per step (default 0.1).
 */

/**
 * @typedef {object} Snapshot
 * @property {number} step
 * @property {number} simTime  Seconds since start.
 * @property {string} startTime
 * @property {number} rngState
 */

export class Engine {
  /** @param {EngineOptions} opts */
  constructor(opts) {
    if (!(opts.timestep === undefined || opts.timestep > 0)) {
      throw new Error('timestep must be positive');
    }
    this.options = { timestep: 0.1, ...opts };
    this.reset();
  }

  /** Return to the scenario start with the original seed. */
  reset() {
    /** Integer step counter; time is derived from it to avoid float drift. */
    this.stepCount = 0;
    this.rng = createRng(this.options.seed);
  }

  get timestep() {
    return this.options.timestep;
  }

  /** Seconds since the scenario start. */
  get simTime() {
    return this.stepCount * this.options.timestep;
  }

  /** Advance one fixed timestep. */
  step() {
    this.stepCount += 1;
  }

  /**
   * Advance n steps.
   * @param {number} n
   */
  run(n) {
    for (let i = 0; i < n; i++) this.step();
  }

  /**
   * Run until simTime >= t seconds.
   * @param {number} t
   */
  runUntil(t) {
    const target = Math.round(t / this.options.timestep);
    while (this.stepCount < target) this.step();
  }

  /** @returns {Snapshot} */
  snapshot() {
    return {
      step: this.stepCount,
      simTime: this.simTime,
      startTime: this.options.startTime,
      rngState: this.rng.getState(),
    };
  }
}
