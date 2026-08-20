/**
 * Occurrence enumeration: every instant in a half open window at which a
 * schedule should have fired.
 *
 * The direction of the enumeration is the load bearing decision. The naive
 * planner walks CANDIDATE WALL TIMES and treats each wall time as one
 * occurrence, which is correct 364 days a year and wrong on the fall back
 * day, when one wall time is two real occurrences. This module walks wall
 * times only as an index and expands each one into the full set of UTC
 * instants it names, zero, one, or two. The occurrence's identity is the
 * instant; the wall time is carried along purely for display.
 */

import { CatchupError } from './errors.js';
import { daysInMonth, matchesDay, parseCron } from './cron.js';
import { offsetMsAt, resolveWallTime, toInstant, wallTimeAt, assertTimeZone } from './tz.js';

export interface Schedule {
  /** Stable identifier; part of every occurrence key. */
  id: string;
  /** Five field cron expression, evaluated on the wall clock of `timeZone`. */
  cron: string;
  /** IANA zone name, for example "America/Denver". */
  timeZone: string;
}

/**
 * What to do when a scheduled wall time falls in a spring forward gap and
 * therefore never existed on the clock.
 *
 *   'skip'          The occurrence is not emitted. A moment that never
 *                   happened was never missed.
 *   'shiftForward'  One occurrence is emitted at the first instant after
 *                   the gap (the transition itself), matching what Vixie
 *                   cron does for jobs the jump skipped over. Multiple
 *                   scheduled wall times inside one gap collapse into a
 *                   single occurrence, because identity is the instant.
 */
export type GapPolicy = 'skip' | 'shiftForward';

export interface Occurrence {
  scheduleId: string;
  /**
   * `${scheduleId}@${utc}`. Injective by construction: two occurrences of
   * one schedule can share a wall time (fall back) but never an instant.
   */
  key: string;
  /** Epoch milliseconds UTC. The occurrence's identity. */
  instant: number;
  /** ISO 8601 with Z suffix, for logs and storage. */
  utc: string;
  /**
   * The scheduled wall clock time, "YYYY-MM-DDTHH:mm", display only.
   * NOT unique on fall back days and deliberately unusable as a key
   * (no offset, no zone). For an occurrence shifted out of a DST gap this
   * is the wall time the cron asked for, which never existed on the clock.
   */
  wallTime: string;
  /** The zone's UTC offset at `instant`, in minutes east of UTC. */
  offsetMinutes: number;
  /**
   * Disambiguates repeated wall times, in the spirit of PEP 495: 0 for the
   * first (or only) instant a wall time names, 1 for the repeat after a
   * fall back. fold 1 occurrences are exactly the ones wall time keyed
   * planners silently drop.
   */
  fold: 0 | 1;
  /** True when this occurrence was moved forward out of a spring forward gap. */
  shiftedFromGap: boolean;
}

export interface EnumerateOptions {
  /** Defaults to 'skip'. See GapPolicy. */
  gap?: GapPolicy;
  /** Ceiling on emitted occurrences before refusing; defaults to 10000. */
  maxOccurrences?: number;
}

const DEFAULT_MAX_OCCURRENCES = 10_000;

export function validateSchedule(schedule: Schedule): void {
  if (schedule === null || typeof schedule !== 'object') {
    throw new CatchupError(
      `The schedule must be an object with string properties id, cron, and timeZone, but ${schedule === null ? 'null' : `a ${typeof schedule}`} was given.`,
      'badSchedule',
    );
  }
  if (typeof schedule.id !== 'string' || schedule.id === '') {
    throw new CatchupError(
      `The schedule id must be a non empty string, because it is half of every occurrence's identity: occurrence keys are ` +
      `"scheduleId@instant", and an empty or missing id would let occurrences of different schedules collide. Give the schedule a stable unique id.`,
      'badSchedule',
    );
  }
  if (typeof schedule.cron !== 'string') {
    throw new CatchupError(
      `The schedule "${schedule.id}" has no cron expression. Provide a five field cron string such as "30 1 * * *".`,
      'badSchedule',
    );
  }
  if (typeof schedule.timeZone !== 'string' || schedule.timeZone === '') {
    throw new CatchupError(
      `The schedule "${schedule.id}" has no time zone. Provide an IANA zone name such as "America/Denver", or "UTC" for a zone free schedule. ` +
      `The zone cannot default to the machine's local zone, because the same watermark replayed on a machine in a different zone would then ` +
      `reconstruct a different set of missed runs.`,
      'badSchedule',
    );
  }
  assertTimeZone(schedule.timeZone);
}

function validateGap(gap: GapPolicy | undefined): GapPolicy {
  if (gap === undefined) return 'skip';
  if (gap === 'skip' || gap === 'shiftForward') return gap;
  throw new CatchupError(
    `The gap policy "${String(gap)}" is not supported. Use 'skip' (a wall time erased by a spring forward jump is simply not an occurrence) ` +
    `or 'shiftForward' (emit one occurrence at the first instant after the jump, as Vixie cron does).`,
    'badPolicy',
  );
}

function validateMax(max: number | undefined): number {
  if (max === undefined) return DEFAULT_MAX_OCCURRENCES;
  if (typeof max !== 'number' || !Number.isInteger(max) || max < 1) {
    throw new CatchupError(
      `maxOccurrences must be a positive integer, but ${String(max)} was given. It is the safety ceiling on how many catch up occurrences ` +
      `one window may produce; set it to the largest backlog you are genuinely prepared to execute.`,
      'badPolicy',
    );
  }
  return max;
}

function pad(n: number, width: number): string {
  return String(n).padStart(width, '0');
}

function formatWall(year: number, month: number, day: number, hour: number, minute: number): string {
  return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}T${pad(hour, 2)}:${pad(minute, 2)}`;
}

interface CivilDate {
  year: number;
  month: number;
  day: number;
}

function nextCivilDay(d: CivilDate): CivilDate {
  if (d.day < daysInMonth(d.year, d.month)) return { year: d.year, month: d.month, day: d.day + 1 };
  if (d.month < 12) return { year: d.year, month: d.month + 1, day: 1 };
  return { year: d.year + 1, month: 1, day: 1 };
}

function previousCivilDay(d: CivilDate): CivilDate {
  if (d.day > 1) return { year: d.year, month: d.month, day: d.day - 1 };
  if (d.month > 1) return { year: d.year, month: d.month - 1, day: daysInMonth(d.year, d.month - 1) };
  return { year: d.year - 1, month: 12, day: 31 };
}

function civilLessOrEqual(a: CivilDate, b: CivilDate): boolean {
  if (a.year !== b.year) return a.year < b.year;
  if (a.month !== b.month) return a.month < b.month;
  return a.day <= b.day;
}

/**
 * Every occurrence of `schedule` with afterExclusive < instant <= untilInclusive,
 * sorted by instant. The window is half open on the left so that the
 * watermark occurrence itself (already executed by definition) is never
 * replayed, and closed on the right so that an occurrence landing exactly
 * at `now` is not lost between two consecutive planning calls.
 */
export function occurrencesBetween(
  schedule: Schedule,
  afterExclusive: number | Date,
  untilInclusive: number | Date,
  options: EnumerateOptions = {},
): Occurrence[] {
  validateSchedule(schedule);
  const after = toInstant(afterExclusive, 'afterExclusive (the window start)');
  const until = toInstant(untilInclusive, 'untilInclusive (the window end)');
  if (until < after) {
    throw new CatchupError(
      `The window end (${new Date(until).toISOString()}) is earlier than the window start (${new Date(after).toISOString()}). ` +
      `Both bounds are UTC instants, so this cannot be a DST artifact; the arguments are reversed or one of them is wrong. ` +
      `Swap them if the reversal was accidental.`,
      'invalidWindow',
    );
  }
  const gap = validateGap(options.gap);
  const maxOccurrences = validateMax(options.maxOccurrences);
  const spec = parseCron(schedule.cron);
  const timeZone = schedule.timeZone;

  const hours = [...spec.hours].sort((a, b) => a - b);
  const minutes = [...spec.minutes].sort((a, b) => a - b);

  // Iterate civil days in the schedule's zone. Start one civil day BEFORE
  // the window start's wall date: in zones whose fall back crosses
  // midnight (Chile's ends at 24:00) an instant inside the window can
  // carry the previous civil date. End one day AFTER the window end's wall
  // date for the mirror-image reason: just before a midnight fall back the
  // wall clock reads a date the window end has not reached yet. Both
  // extensions are harmless because every emitted instant is still
  // filtered against the window bounds.
  const startWall = wallTimeAt(after, timeZone);
  const endWall = wallTimeAt(until, timeZone);
  let day: CivilDate = previousCivilDay({ year: startWall.year, month: startWall.month, day: startWall.day });
  const lastDay: CivilDate = nextCivilDay({ year: endWall.year, month: endWall.month, day: endWall.day });

  // Keyed by instant so that several gap wall times shifting onto the same
  // transition instant collapse into one occurrence, and so a shifted
  // occurrence never duplicates a real one that already owns that instant.
  const byInstant = new Map<number, Occurrence>();

  const emit = (occ: Occurrence): void => {
    const existing = byInstant.get(occ.instant);
    // A real occurrence always wins over a shifted stand in for the same
    // instant; among shifted ones the earliest scheduled wall time wins,
    // and since wall times are visited in ascending order that is simply
    // the first inserted.
    if (existing !== undefined && !(existing.shiftedFromGap && !occ.shiftedFromGap)) return;
    byInstant.set(occ.instant, occ);
    if (byInstant.size > maxOccurrences) {
      throw new CatchupError(
        `Enumerating schedule "${schedule.id}" over this window produced more than ${maxOccurrences} occurrences. ` +
        `Executing that many catch up runs is almost never intended: it usually means the watermark is very stale or the schedule fires ` +
        `far more often than assumed. Use the 'coalesceLatest' or 'skip' policy, narrow the window, or raise maxOccurrences explicitly ` +
        `if you truly mean to run them all.`,
        'tooManyOccurrences',
      );
    }
  };

  const makeOccurrence = (
    instant: number,
    wallLabel: string,
    fold: 0 | 1,
    shiftedFromGap: boolean,
  ): Occurrence => {
    const utc = new Date(instant).toISOString();
    return {
      scheduleId: schedule.id,
      key: `${schedule.id}@${utc}`,
      instant,
      utc,
      wallTime: wallLabel,
      offsetMinutes: offsetMsAt(instant, timeZone) / 60_000,
      fold,
      shiftedFromGap,
    };
  };

  for (; civilLessOrEqual(day, lastDay); day = nextCivilDay(day)) {
    if (!matchesDay(spec, day.year, day.month, day.day)) continue;
    for (const hour of hours) {
      for (const minute of minutes) {
        const wallLabel = formatWall(day.year, day.month, day.day, hour, minute);
        const resolution = resolveWallTime(
          { year: day.year, month: day.month, day: day.day, hour, minute },
          timeZone,
        );
        if (resolution.kind === 'gap') {
          if (gap === 'shiftForward') {
            const shifted = resolution.firstInstantAfterGap;
            if (shifted > after && shifted <= until) {
              emit(makeOccurrence(shifted, wallLabel, 0, true));
            }
          }
          continue;
        }
        for (let index = 0; index < resolution.instants.length; index++) {
          const instant = resolution.instants[index];
          if (instant === undefined) continue;
          if (instant > after && instant <= until) {
            emit(makeOccurrence(instant, wallLabel, index === 1 ? 1 : 0, false));
          }
        }
      }
    }
  }

  // Instant order is NOT wall time order on fall back days: 01:45 fold 0
  // happens before 01:30 fold 1 even though its wall time is later. The
  // execution plan must follow real time, so sort by instant.
  return [...byInstant.values()].sort((a, b) => a.instant - b.instant);
}
