/**
 * Catch up planning: given a watermark (the instant of the last run that
 * actually happened) and the current time, reconstruct what was missed and
 * decide what to execute.
 *
 * The watermark is a UTC instant and nothing else. Storing it as a wall
 * clock string feels equivalent and survives every test that does not
 * straddle a fall back, but on the fall back day the second occurrence of
 * a repeated wall time compares as "not after" a wall clock watermark and
 * is silently dropped as already executed. The comparison in this file is
 * a plain numeric comparison of epoch milliseconds precisely so that no
 * such collapse is possible.
 */

import { CatchupError } from './errors.js';
import {
  occurrencesBetween,
  validateSchedule,
  type EnumerateOptions,
  type GapPolicy,
  type Occurrence,
  type Schedule,
} from './occurrences.js';
import { toInstant } from './tz.js';

export type CatchupPolicy = 'runAll' | 'coalesceLatest' | 'skip';

export interface PlanOptions {
  /**
   * Instant of the last executed occurrence (epoch ms or Date). Strings
   * are refused: see the error it raises for why.
   */
  lastRunAt: number | Date;
  /** The current instant (epoch ms or Date), normally Date.now(). */
  now: number | Date;
  policy: CatchupPolicy;
  /** What to do with wall times erased by a spring forward. Defaults to 'skip'. */
  gap?: GapPolicy;
  /** Ceiling on missed occurrences before refusing; defaults to 10000. */
  maxMissed?: number;
}

export interface CatchupPlan {
  scheduleId: string;
  policy: CatchupPolicy;
  /** Every missed occurrence in instant order, regardless of policy. */
  missed: Occurrence[];
  /**
   * What to actually execute: all of `missed` under 'runAll', the single
   * latest under 'coalesceLatest', nothing under 'skip'.
   */
  runs: Occurrence[];
  /**
   * previous is the watermark that was passed in; next is what to persist
   * after the runs complete. Both are UTC instants in epoch milliseconds.
   */
  watermark: { previous: number; next: number };
}

export function planCatchup(schedule: Schedule, options: PlanOptions): CatchupPlan {
  validateSchedule(schedule);
  if (options === null || typeof options !== 'object') {
    throw new CatchupError(
      `planCatchup needs an options object with lastRunAt, now, and policy, but ${options === null ? 'null' : `a ${typeof options}`} was given.`,
      'badPolicy',
    );
  }
  const { policy } = options;
  if (policy !== 'runAll' && policy !== 'coalesceLatest' && policy !== 'skip') {
    throw new CatchupError(
      `The catch up policy "${String(policy)}" is not supported. Use 'runAll' (execute every missed occurrence in order), ` +
      `'coalesceLatest' (execute one run representing the latest missed occurrence), or 'skip' (execute nothing and advance the watermark). ` +
      `There is no default because the right choice depends on whether the job is incremental, idempotent on latest state, or safe to drop, ` +
      `and this library cannot know that.`,
      'badPolicy',
    );
  }

  const lastRunAt = toInstant(options.lastRunAt, 'lastRunAt (the watermark)');
  const now = toInstant(options.now, 'now');
  if (now < lastRunAt) {
    throw new CatchupError(
      `now (${new Date(now).toISOString()}) is earlier than the lastRunAt watermark (${new Date(lastRunAt).toISOString()}). ` +
      `Both are UTC instants, so DST cannot explain this: a fall back moves wall clocks, never instants. It means clock skew or a ` +
      `corrupted watermark, and planning from a future watermark would silently classify real missed occurrences as already executed. ` +
      `Fix the clock source or reset the watermark, then plan again.`,
      'watermarkAhead',
    );
  }

  const enumerateOptions: EnumerateOptions = { gap: options.gap, maxOccurrences: options.maxMissed };
  const missed = occurrencesBetween(schedule, lastRunAt, now, enumerateOptions);

  let runs: Occurrence[];
  if (policy === 'runAll') {
    runs = [...missed];
  } else if (policy === 'coalesceLatest') {
    const latest = missed[missed.length - 1];
    runs = latest === undefined ? [] : [latest];
  } else {
    runs = [];
  }

  // The new watermark is the latest MISSED occurrence, not `now`. Advancing
  // to `now` would be harmless today (no occurrence exists between the
  // latest missed one and `now` by construction) but it would make the
  // stored watermark depend on when the planner happened to be invoked,
  // which destroys replay: planning twice from the same stored state must
  // yield the same plan. Anchoring to the occurrence keeps the watermark a
  // pure function of what was actually accounted for.
  const latestMissed = missed[missed.length - 1];
  const next = latestMissed === undefined ? lastRunAt : latestMissed.instant;

  return {
    scheduleId: schedule.id,
    policy,
    missed,
    runs,
    watermark: { previous: lastRunAt, next },
  };
}
