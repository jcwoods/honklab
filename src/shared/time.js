// Simulated clock formatting. The scenario start is a local wall-clock
// date and time ("YYYY-MM-DDTHH:MM:SS", no zone); simulated time is seconds
// elapsed since then. No time zones or DST: the simulated clock is a plain
// counter laid over the start time of day.

const DAY = 86400;

/**
 * @param {string} startIso Local date-time "YYYY-MM-DDTHH:MM[:SS]".
 * @returns {{ date: string, secondsOfDay: number }}
 */
export function parseStart(startIso) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(startIso);
  if (!m) throw new Error(`Invalid start time: ${startIso}`);
  const [, date, hh, mm, ss = '0'] = m;
  return { date, secondsOfDay: Number(hh) * 3600 + Number(mm) * 60 + Number(ss) };
}

/**
 * Format the clock for the top bar.
 * @param {string} startIso
 * @param {number} simSeconds Seconds since the scenario start.
 * @returns {{ time: string, day: number }} time is "HH:MM:SS"; day is 1 on the start day.
 */
export function formatClock(startIso, simSeconds) {
  const { secondsOfDay } = parseStart(startIso);
  const total = Math.floor(secondsOfDay + simSeconds + 1e-6);
  const day = Math.floor(total / DAY) + 1;
  const s = total % DAY;
  const pad = (n) => String(n).padStart(2, '0');
  return {
    time: `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`,
    day,
  };
}

/** @param {string} iso local "YYYY-MM-DDTHH:MM[:SS]" -> ms on a zone-free UTC axis */
function localMs(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(iso);
  if (!m) throw new Error(`Invalid date-time: ${iso}`);
  const [, y, mo, d, h, mi, s = '0'] = m;
  return Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
}

/**
 * Seconds from the scenario start to a local date-time (may be negative).
 * @param {string} startIso @param {string} iso
 */
export function toSimSeconds(startIso, iso) {
  return (localMs(iso) - localMs(startIso)) / 1000;
}

/**
 * Local date-time "YYYY-MM-DDTHH:MM" at simSeconds after the start.
 * @param {string} startIso @param {number} simSeconds
 */
export function addSeconds(startIso, simSeconds) {
  return new Date(localMs(startIso) + simSeconds * 1000).toISOString().slice(0, 16);
}

/** @param {string} iso */
export const isLocalDateTime = (iso) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(iso);
