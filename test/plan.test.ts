import { describe, expect, it } from 'vitest';
import { CatchupError, planCatchup, type Schedule } from '../src/index.js';

const DENVER = 'America/Denver';
const FALL_0130_MDT = Date.UTC(2026, 10, 1, 7, 30);
const FALL_0130_MST = Date.UTC(2026, 10, 1, 8, 30);

const nightly: Schedule = { id: 'nightly', cron: '30 1 * * *', timeZone: DENVER };
const hourlyUtc: Schedule = { id: 'hourly', cron: '0 * * * *', timeZone: 'UTC' };

// The flagship outage: 2026-11-01T00:00 to 03:00 America/Denver.
const lastRun = Date.UTC(2026, 9, 31, 7, 30); // 2026-10-31 01:30 MDT, the last run that happened
const backUp = Date.UTC(2026, 10, 1, 10, 0); // 03:00 MST, service restored

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof CatchupError) return error.code;
    throw error;
  }
  throw new Error('expected the call to throw a CatchupError, but it returned');
}

describe('planCatchup policies', () => {
  it('runAll executes every missed occurrence in instant order', () => {
    const plan = planCatchup(nightly, { lastRunAt: lastRun, now: backUp, policy: 'runAll' });
    expect(plan.runs.map((o) => o.instant)).toEqual([FALL_0130_MDT, FALL_0130_MST]);
    expect(plan.runs).toEqual(plan.missed);
  });

  it('coalesceLatest executes exactly one run, the latest missed occurrence', () => {
    const plan = planCatchup(nightly, { lastRunAt: lastRun, now: backUp, policy: 'coalesceLatest' });
    expect(plan.runs.length).toBe(1);
    expect(plan.runs[0]?.instant).toBe(FALL_0130_MST);
    // The full missed list is still reported, so the caller can log what
    // the single run is standing in for.
    expect(plan.missed.map((o) => o.instant)).toEqual([FALL_0130_MDT, FALL_0130_MST]);
  });

  it('coalesceLatest with nothing missed coalesces to nothing', () => {
    const plan = planCatchup(hourlyUtc, {
      lastRunAt: Date.UTC(2026, 0, 1, 5, 0),
      now: Date.UTC(2026, 0, 1, 5, 30),
      policy: 'coalesceLatest',
    });
    expect(plan.runs).toEqual([]);
    expect(plan.missed).toEqual([]);
  });

  it('skip executes nothing but still accounts for every miss in the watermark', () => {
    const plan = planCatchup(nightly, { lastRunAt: lastRun, now: backUp, policy: 'skip' });
    expect(plan.runs).toEqual([]);
    expect(plan.missed.length).toBe(2);
    expect(plan.watermark.next).toBe(FALL_0130_MST);
  });
});

describe('watermark semantics', () => {
  it('advances to the latest missed occurrence instant, not to now', () => {
    const plan = planCatchup(nightly, { lastRunAt: lastRun, now: backUp, policy: 'runAll' });
    expect(plan.watermark.previous).toBe(lastRun);
    expect(plan.watermark.next).toBe(FALL_0130_MST);
    expect(plan.watermark.next).not.toBe(backUp);
  });

  it('stays put when nothing was missed', () => {
    const plan = planCatchup(hourlyUtc, {
      lastRunAt: Date.UTC(2026, 0, 1, 5, 0),
      now: Date.UTC(2026, 0, 1, 5, 59),
      policy: 'runAll',
    });
    expect(plan.watermark.next).toBe(plan.watermark.previous);
  });

  it('replaying from the new watermark plans nothing more: the plan is idempotent', () => {
    const first = planCatchup(nightly, { lastRunAt: lastRun, now: backUp, policy: 'runAll' });
    const replay = planCatchup(nightly, { lastRunAt: first.watermark.next, now: backUp, policy: 'runAll' });
    expect(replay.missed).toEqual([]);
    expect(replay.watermark.next).toBe(first.watermark.next);
  });

  it('never replays the watermark occurrence itself', () => {
    // The watermark IS an occurrence instant; the window is open on the
    // left precisely so the run that set the watermark is not run twice.
    const plan = planCatchup(hourlyUtc, {
      lastRunAt: Date.UTC(2026, 0, 1, 5, 0),
      now: Date.UTC(2026, 0, 1, 7, 0),
      policy: 'runAll',
    });
    expect(plan.runs.map((o) => o.instant)).toEqual([Date.UTC(2026, 0, 1, 6, 0), Date.UTC(2026, 0, 1, 7, 0)]);
  });

  it('an instant watermark set after the first fold run still surfaces the second', () => {
    // The scenario the naive wall clock watermark gets wrong: the 07:30Z
    // run executed, the process died, and planning resumes mid fall back.
    const plan = planCatchup(nightly, { lastRunAt: FALL_0130_MDT, now: backUp, policy: 'runAll' });
    expect(plan.runs.map((o) => o.instant)).toEqual([FALL_0130_MST]);
  });
});

describe('planCatchup input refusals', () => {
  it('accepts Date instances for both instants', () => {
    const plan = planCatchup(nightly, { lastRunAt: new Date(lastRun), now: new Date(backUp), policy: 'runAll' });
    expect(plan.missed.length).toBe(2);
  });

  it('refuses a string watermark as a wall clock trap', () => {
    expect(
      codeOf(() => planCatchup(nightly, { lastRunAt: '2026-11-01T01:30' as never, now: backUp, policy: 'runAll' })),
    ).toBe('wallClockWatermark');
  });

  it('refuses an invalid Date', () => {
    expect(
      codeOf(() => planCatchup(nightly, { lastRunAt: new Date(Number.NaN), now: backUp, policy: 'runAll' })),
    ).toBe('invalidInstant');
  });

  it('refuses non finite numbers', () => {
    expect(
      codeOf(() => planCatchup(nightly, { lastRunAt: lastRun, now: Number.POSITIVE_INFINITY, policy: 'runAll' })),
    ).toBe('invalidInstant');
  });

  it('refuses null and undefined instants', () => {
    expect(
      codeOf(() => planCatchup(nightly, { lastRunAt: null as never, now: backUp, policy: 'runAll' })),
    ).toBe('invalidInstant');
  });

  it('refuses now earlier than the watermark as clock skew, not DST', () => {
    expect(
      codeOf(() => planCatchup(nightly, { lastRunAt: backUp, now: lastRun, policy: 'runAll' })),
    ).toBe('watermarkAhead');
  });

  it('refuses an unknown policy and names the supported ones', () => {
    try {
      planCatchup(nightly, { lastRunAt: lastRun, now: backUp, policy: 'yolo' as never });
      throw new Error('expected a CatchupError');
    } catch (error) {
      expect(error).toBeInstanceOf(CatchupError);
      const err = error as CatchupError;
      expect(err.code).toBe('badPolicy');
      expect(err.message).toContain('runAll');
      expect(err.message).toContain('coalesceLatest');
      expect(err.message).toContain('skip');
    }
  });

  it('refuses a schedule with an empty id', () => {
    expect(
      codeOf(() => planCatchup({ id: '', cron: '0 * * * *', timeZone: 'UTC' }, { lastRunAt: 0, now: 1, policy: 'skip' })),
    ).toBe('badSchedule');
  });

  it('refuses a schedule with a missing time zone rather than defaulting to the machine zone', () => {
    expect(
      codeOf(() =>
        planCatchup({ id: 'x', cron: '0 * * * *' } as never, { lastRunAt: 0, now: 1, policy: 'skip' }),
      ),
    ).toBe('badSchedule');
  });

  it('honors maxMissed as the occurrence ceiling', () => {
    expect(
      codeOf(() =>
        planCatchup(hourlyUtc, {
          lastRunAt: Date.UTC(2026, 0, 1),
          now: Date.UTC(2026, 0, 3),
          policy: 'runAll',
          maxMissed: 5,
        }),
      ),
    ).toBe('tooManyOccurrences');
  });

  it('propagates cron refusals with their own code', () => {
    expect(
      codeOf(() =>
        planCatchup({ id: 'x', cron: '0 0 30 2 *', timeZone: 'UTC' }, { lastRunAt: 0, now: 1, policy: 'skip' }),
      ),
    ).toBe('unsatisfiableCron');
  });

  it('CatchupError exposes name and instanceof for callers that branch on it', () => {
    try {
      planCatchup(nightly, { lastRunAt: lastRun, now: backUp, policy: 'nope' as never });
    } catch (error) {
      expect(error).toBeInstanceOf(CatchupError);
      expect(error).toBeInstanceOf(Error);
      expect((error as CatchupError).name).toBe('CatchupError');
      return;
    }
    throw new Error('expected a CatchupError');
  });
});

describe('occurrence keys as identity', () => {
  it('embeds the schedule id so occurrences of different schedules never collide', () => {
    const a = planCatchup({ id: 'job-a', cron: '0 6 * * *', timeZone: 'UTC' }, {
      lastRunAt: Date.UTC(2026, 0, 1),
      now: Date.UTC(2026, 0, 2),
      policy: 'runAll',
    });
    const b = planCatchup({ id: 'job-b', cron: '0 6 * * *', timeZone: 'UTC' }, {
      lastRunAt: Date.UTC(2026, 0, 1),
      now: Date.UTC(2026, 0, 2),
      policy: 'runAll',
    });
    expect(a.runs[0]?.instant).toBe(b.runs[0]?.instant);
    expect(a.runs[0]?.key).not.toBe(b.runs[0]?.key);
  });

  it('keys are unique across the whole flagship plan even though wall times repeat', () => {
    const plan = planCatchup(nightly, { lastRunAt: lastRun, now: backUp, policy: 'runAll' });
    const keys = new Set(plan.missed.map((o) => o.key));
    const wallTimes = new Set(plan.missed.map((o) => o.wallTime));
    expect(keys.size).toBe(2);
    expect(wallTimes.size).toBe(1);
  });
});
