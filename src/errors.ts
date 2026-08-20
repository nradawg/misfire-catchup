/**
 * Every refusal in this library goes through CatchupError with a stable
 * machine readable code. Callers should branch on `code`, never on the
 * message text: the messages are written for humans and may be reworded,
 * while the codes are part of the API surface.
 */

export type CatchupErrorCode =
  /** The cron expression could not be parsed. */
  | 'invalidCron'
  /** The cron expression parsed but can never fire (for example day 30 of February). */
  | 'unsatisfiableCron'
  /** The time zone name was not accepted by this runtime's Intl implementation. */
  | 'invalidTimeZone'
  /** An instant argument was not a finite epoch millisecond number or valid Date. */
  | 'invalidInstant'
  /** An instant argument was given as a string, which is almost always a wall clock time. */
  | 'wallClockWatermark'
  /** planCatchup was called with `now` earlier than the watermark. */
  | 'watermarkAhead'
  /** occurrencesBetween was called with a window whose end precedes its start. */
  | 'invalidWindow'
  /** The catch up policy or gap policy was not one of the supported values. */
  | 'badPolicy'
  /** The schedule object itself was malformed (missing id, cron, or timeZone). */
  | 'badSchedule'
  /** The window contained more occurrences than the configured ceiling. */
  | 'tooManyOccurrences';

export class CatchupError extends Error {
  constructor(
    message: string,
    readonly code: CatchupErrorCode,
  ) {
    super(message);
    this.name = 'CatchupError';
  }
}
