// Decides how many fixed steps to run for a slice of real time at a given
// speed multiplier. Pure and testable; the worker supplies the clock.
// The pacer affects only how fast the run plays, never its outcome.

export class Pacer {
  /**
   * @param {number} timestep Simulated seconds per step.
   */
  constructor(timestep) {
    this.timestep = timestep;
    this.debtSteps = 0;
  }

  /**
   * @param {number} realSeconds Real time elapsed since the last call.
   * @param {number | 'max'} speed Multiplier, or 'max' for as fast as possible.
   * @param {number} maxSteps Upper bound for this slice (time budget).
   * @returns {number} Steps to run now.
   */
  stepsFor(realSeconds, speed, maxSteps) {
    if (speed === 'max') {
      this.debtSteps = 0;
      return maxSteps;
    }
    this.debtSteps += (realSeconds * speed) / this.timestep;
    // Small epsilon absorbs float error (e.g. 99.9999999 -> 100 steps).
    const n = Math.min(Math.floor(this.debtSteps + 1e-9), maxSteps);
    this.debtSteps -= n;
    // If we fell behind, drop the backlog instead of bursting later.
    if (this.debtSteps > maxSteps) this.debtSteps = 0;
    return n;
  }

  reset() {
    this.debtSteps = 0;
  }
}
