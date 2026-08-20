/**
 * misfire-catchup: reconstruct which scheduled runs were missed during
 * downtime and apply a catch up policy, with occurrence identity and
 * watermarks that survive DST.
 *
 * The trap this library exists for, concretely: an outage covers
 * 2026-11-01T00:00 to 03:00 in America/Denver, the night clocks fall back.
 * A "30 1 * * *" schedule legitimately fired twice in that window, at
 * 07:30Z (01:30 MDT) and 08:30Z (01:30 MST). A planner that keys
 * occurrences by the wall time string "2026-11-01T01:30" dedupes the two
 * into one, and a last run watermark stored as a wall time makes the
 * 08:30Z occurrence compare as "not after" the watermark, so it is
 * dropped as already executed. On the other 364 days of the year wall
 * keys are injective and every naive test passes.
 *
 * The fix is identity: an occurrence is (schedule id, UTC instant), never
 * (schedule id, wall time), and the watermark is a UTC instant. Everything
 * else in this package follows from refusing to let a wall time act as an
 * identity anywhere.
 *
 * Two entry points:
 *   planCatchup(schedule, { lastRunAt, now, policy })   the main API
 *   occurrencesBetween(schedule, after, until)           the raw enumeration
 */

export { planCatchup } from './plan.js';
export type { CatchupPlan, CatchupPolicy, PlanOptions } from './plan.js';

export { occurrencesBetween } from './occurrences.js';
export type { EnumerateOptions, GapPolicy, Occurrence, Schedule } from './occurrences.js';

export { CatchupError } from './errors.js';
export type { CatchupErrorCode } from './errors.js';

// Lower level building blocks, exported for callers who need the raw
// wall time to instant mapping (for example to display "this wall time
// happens twice next Sunday" in a scheduling UI).
export { resolveWallTime, wallTimeAt, offsetMsAt } from './tz.js';
export type { WallResolution, WallTime, WallTimeWithSeconds } from './tz.js';
export { parseCron } from './cron.js';
export type { CronSpec } from './cron.js';
