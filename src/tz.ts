/**
 * Time zone math on top of the runtime's Intl time zone database, with the
 * one operation most date libraries get wrong at the edges: resolving a
 * wall clock time to EVERY UTC instant it names.
 *
 * On an ordinary day that mapping is one to one. During a DST fall back
 * the same wall time names two instants an hour apart (or thirty minutes,
 * on Lord Howe Island), and during a spring forward it names none at all.
 * A resolver that returns "the" instant for a wall time has already
 * decided to lose one of those occurrences; this one returns the full set
 * and makes the caller confront it.
 */

import { CatchupError } from './errors.js';

export interface WallTime {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

/** The valid Date range is +/- 8.64e15 ms; instants outside it cannot be formatted. */
const MAX_INSTANT_MS = 8.64e15;
const DAY_MS = 86_400_000;

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached) return cached;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      // h23 rather than hour12:false because some ICU versions render
      // midnight as hour 24 under hour12:false, which corrupts the wall
      // time arithmetic below by a full day.
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    throw new CatchupError(
      `The time zone "${timeZone}" was not recognized by this runtime's Intl implementation. ` +
      `Use an IANA zone name such as "America/Denver", "Europe/London", or "UTC". ` +
      `This library needs the zone's full DST transition history from the runtime's time zone database to reconstruct missed runs, ` +
      `so there is no way to accept a zone the runtime does not know.`,
      'invalidTimeZone',
    );
  }
  formatterCache.set(timeZone, formatter);
  return formatter;
}

/** Validate a zone name eagerly so a typo fails at configuration time, not mid plan. */
export function assertTimeZone(timeZone: string): void {
  formatterFor(timeZone);
}

export interface WallTimeWithSeconds extends WallTime {
  second: number;
}

/** The wall clock reading in `timeZone` at the given UTC instant. */
export function wallTimeAt(instantMs: number, timeZone: string): WallTimeWithSeconds {
  const parts = formatterFor(timeZone).formatToParts(instantMs);
  const wall: WallTimeWithSeconds = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 };
  for (const part of parts) {
    switch (part.type) {
      case 'year': wall.year = Number(part.value); break;
      case 'month': wall.month = Number(part.value); break;
      case 'day': wall.day = Number(part.value); break;
      case 'hour': wall.hour = Number(part.value); break;
      case 'minute': wall.minute = Number(part.value); break;
      case 'second': wall.second = Number(part.value); break;
      default: break;
    }
  }
  return wall;
}

/**
 * The zone's UTC offset at an instant, in milliseconds east of UTC.
 * Derived by round tripping through the formatter, so it needs no bundled
 * time zone data and always agrees with the runtime's own database.
 */
export function offsetMsAt(instantMs: number, timeZone: string): number {
  const flooredToSecond = Math.floor(instantMs / 1000) * 1000;
  const w = wallTimeAt(flooredToSecond, timeZone);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - flooredToSecond;
}

export type WallResolution =
  | { kind: 'unique'; instants: readonly [number] }
  /** Fall back overlap: the earlier instant is index 0, the later is index 1. */
  | { kind: 'ambiguous'; instants: readonly [number, number] }
  /** Spring forward gap: the wall time never happened. */
  | { kind: 'gap'; instants: readonly []; firstInstantAfterGap: number };

function compareWall(a: WallTimeWithSeconds, b: WallTime): number {
  if (a.year !== b.year) return a.year - b.year;
  if (a.month !== b.month) return a.month - b.month;
  if (a.day !== b.day) return a.day - b.day;
  if (a.hour !== b.hour) return a.hour - b.hour;
  return a.minute - b.minute;
}

/**
 * Every UTC instant at which the zone's wall clock reads exactly `wall`.
 *
 * Strategy: pretend the wall time is UTC, probe the zone's offset one day
 * before, at, and one day after that pretend instant (any transition
 * affecting this wall time changes the offset within that window), and for
 * each distinct offset form the candidate instant it would imply. A
 * candidate only counts if formatting it really does produce the target
 * wall time; that verification step is what makes the method exact rather
 * than heuristic, including for historical oddities like Samoa deleting an
 * entire calendar day in 2011.
 */
export function resolveWallTime(wall: WallTime, timeZone: string): WallResolution {
  const pretendUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, 0, 0);
  const offsets = new Set<number>();
  for (const probe of [pretendUtc - DAY_MS, pretendUtc, pretendUtc + DAY_MS]) {
    offsets.add(offsetMsAt(probe, timeZone));
  }

  const verified: number[] = [];
  for (const offset of offsets) {
    const candidate = pretendUtc - offset;
    if (compareWall(wallTimeAt(candidate, timeZone), wall) === 0) {
      verified.push(candidate);
    }
  }
  verified.sort((a, b) => a - b);

  const first = verified[0];
  const second = verified[1];
  if (first !== undefined && second !== undefined) {
    if (verified.length > 2) {
      // Three instants for one wall time would need three distinct offsets
      // within a two day window all round tripping to the same wall
      // reading, which no zone in the IANA database has ever had.
      throw new Error(
        `Internal invariant violated: ${verified.length} instants map to the wall time ` +
        `${wall.year}-${wall.month}-${wall.day} ${wall.hour}:${wall.minute} in ${timeZone}. Please report this.`,
      );
    }
    return { kind: 'ambiguous', instants: [first, second] };
  }
  if (first !== undefined) {
    return { kind: 'unique', instants: [first] };
  }

  // Gap. Bracket the transition with one instant whose wall reading is
  // before the target and one after, then binary search for the first
  // instant whose wall reading is at or past the target. That instant is
  // the moment the clock jumped over the requested time, which is where a
  // shifted occurrence belongs.
  let lo = Number.NaN;
  let hi = Number.NaN;
  for (const offset of offsets) {
    const candidate = pretendUtc - offset;
    const cmp = compareWall(wallTimeAt(candidate, timeZone), wall);
    if (cmp < 0 && (Number.isNaN(lo) || candidate > lo)) lo = candidate;
    if (cmp > 0 && (Number.isNaN(hi) || candidate < hi)) hi = candidate;
  }
  if (Number.isNaN(lo) || Number.isNaN(hi)) {
    throw new Error(
      `Internal invariant violated: could not bracket the DST gap around ` +
      `${wall.year}-${wall.month}-${wall.day} ${wall.hour}:${wall.minute} in ${timeZone}. Please report this.`,
    );
  }
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2);
    if (compareWall(wallTimeAt(mid, timeZone), wall) >= 0) {
      hi = mid;
    } else {
      lo = mid;
    }
  }
  return { kind: 'gap', instants: [], firstInstantAfterGap: hi };
}

/**
 * Normalize an instant argument. Numbers are epoch milliseconds and Dates
 * are converted; strings are refused outright rather than parsed, because
 * a string instant is almost always a wall clock timestamp and wall clock
 * identity is the precise bug this library exists to prevent.
 */
export function toInstant(value: unknown, label: string): number {
  if (typeof value === 'string') {
    throw new CatchupError(
      `${label} was given as the string "${value}", but instants must be numbers (epoch milliseconds) or Date objects. ` +
      `A string here is almost always a wall clock timestamp, and a wall clock timestamp cannot serve as an instant: ` +
      `during a DST fall back the same wall time names two different real moments, so keying on the string silently drops the second one. ` +
      `If the string carries an explicit UTC offset, convert it once with Date.parse and store the resulting number.`,
      'wallClockWatermark',
    );
  }
  let ms: number;
  if (value instanceof Date) {
    ms = value.getTime();
  } else if (typeof value === 'number') {
    ms = value;
  } else {
    throw new CatchupError(
      `${label} must be a finite number of epoch milliseconds or a valid Date, but a ${value === null ? 'null' : typeof value} was given. ` +
      `Pass Date.now(), a stored epoch millisecond watermark, or a Date instance.`,
      'invalidInstant',
    );
  }
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_INSTANT_MS) {
    throw new CatchupError(
      `${label} is ${ms}, which is not a representable instant. Instants must be finite epoch milliseconds within the valid Date range ` +
      `(about 271,821 years either side of 1970). An invalid Date, NaN, or Infinity here usually means an upstream parse failed silently; ` +
      `fix the value at its source rather than letting it flow into scheduling math.`,
      'invalidInstant',
    );
  }
  return ms;
}
