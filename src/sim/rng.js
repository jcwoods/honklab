// Seeded pseudo-random number generator (mulberry32).
// Pure, deterministic and serializable: the whole state is one uint32.

/**
 * @typedef {object} Rng
 * @property {() => number} next      Uniform float in [0, 1).
 * @property {(min: number, max: number) => number} uniform  Uniform float in [min, max).
 * @property {(n: number) => number} int  Uniform integer in [0, n).
 * @property {(mean?: number, sd?: number) => number} normal  Gaussian (Box-Muller).
 * @property {<T>(arr: T[]) => T[]} shuffle  In-place Fisher-Yates shuffle; returns arr.
 * @property {() => number} getState
 */

/**
 * @param {number} seed Any number; it is truncated to uint32.
 * @returns {Rng}
 */
export function createRng(seed) {
  let state = seed >>> 0;

  function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  return {
    next,
    uniform: (min, max) => min + (max - min) * next(),
    int: (n) => Math.floor(next() * n),
    normal(mean = 0, sd = 1) {
      // 1 - next() is in (0, 1], so log() never sees 0.
      const u = 1 - next();
      const v = next();
      return mean + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    },
    shuffle(arr) {
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(next() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
      }
      return arr;
    },
    getState: () => state,
  };
}

/** A fresh random seed for the "Re-roll" button (not used inside a run). */
export function randomSeed() {
  return Math.floor(Math.random() * 4294967296) >>> 0;
}
