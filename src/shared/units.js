// Unit conversions. The simulation works in SI; the UI shows US units.

export const MPS_PER_MPH = 0.44704;
export const METERS_PER_FOOT = 0.3048;

/** @param {number} mph */
export const mphToMps = (mph) => mph * MPS_PER_MPH;
/** @param {number} mps */
export const mpsToMph = (mps) => mps / MPS_PER_MPH;
/** @param {number} kmh */
export const kmhToMps = (kmh) => kmh / 3.6;
/** @param {number} m */
export const metersToFeet = (m) => m / METERS_PER_FOOT;
