import { describe, expect, it } from 'vitest';
import {
  CatchupError,
  occurrencesBetween,
  offsetMsAt,
  resolveWallTime,
  type Occurrence,
  type Schedule,
} from '../src/index.js';

// America/Denver, autumn 2026: clocks fall back 02:00 MDT to 01:00 MST on
// Sunday 2026-11-01, transition instant 08:00Z. Spring 2026: clocks jump
// 02:00 MST to 03:00 MDT on Sunday 2026-03-08, transition instant 09:00Z.
const DENVER = 'America/Denver';
const FALL_0130_MDT = Date.UTC(2026, 10, 1, 7, 30); // 01:30 MDT, first pass
const FALL_0130_MST = Date.UTC(2026, 10, 1, 8, 30); // 01:30 MST, second pass
const SPRING_TRANSITION = Date.UTC(2026, 2, 8, 9, 0); // 03:00 MDT, first instant after the gap

function schedule(cron: string, timeZone = DENVER, id = 'nightly'): Schedule {
  return { id, cron, timeZone };
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof CatchupError) return error.code;
    throw error;
  }
  throw new Error('expected the call to throw a CatchupError, but it returned');
}

describe('offsetMsAt', () => {
  it('reports Denver standard and daylight offsets', () => {
    expect(offsetMsAt(Date.UTC(2026, 0, 15, 12, 0), DENVER)).toBe(-7 * 3_600_000);
    expect(offsetMsAt(Date.UTC(2026, 6, 15, 12, 0), DENVER)).toBe(-6 * 3_600_000);
  });

  it('reports zero for UTC', () => {
    expect(offsetMsAt(Date.UTC(2026, 10, 1, 8, 0), 'UTC')).toBe(0);
  });
});

describe('resolveWallTime', () => {
  it('resolves an ordinary wall time to exactly one instant', () => {
    const res = resolveWallTime({ year: 2026, month: 6, day: 15, hour: 12, minute: 0 }, DENVER);
    expect(res.kind).toBe('unique');
    expect(res.instants).toEqual([Date.UTC(2026, 5, 15, 18, 0)]);
  });

  it('resolves the fall back wall time 01:30 to BOTH instants, an hour apart', () => {
    const res = resolveWallTime({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, DENVER);
    expect(res.kind).toBe('ambiguous');
    expect(res.instants).toEqual([FALL_0130_MDT, FALL_0130_MST]);
  });

  it('resolves a spring forward wall time to zero instants and names the first instant after the gap', () => {
    const res = resolveWallTime({ year: 2026, month: 3, day: 8, hour: 2, minute: 30 }, DENVER);
    expect(res.kind).toBe('gap');
    expect(res.instants).toEqual([]);
    if (res.kind === 'gap') expect(res.firstInstantAfterGap).toBe(SPRING_TRANSITION);
  });

  it('handles a thirty minute fold on Lord Howe Island', () => {
    // DST ends 2026-04-05 at 02:00, clocks move back thirty minutes to
    // 01:30, so 01:45 happens twice, thirty minutes apart.
    const res = resolveWallTime({ year: 2026, month: 4, day: 5, hour: 1, minute: 45 }, 'Australia/Lord_Howe');
    expect(res.kind).toBe('ambiguous');
    expect(res.instants).toEqual([Date.UTC(2026, 3, 4, 14, 45), Date.UTC(2026, 3, 4, 15, 15)]);
  });
});

describe('the flagship case: outage across the Denver fall back', () => {
  // Outage 2026-11-01T00:00 MDT (06:00Z) to 03:00 MST (10:00Z). The last
  // successful nightly run was the day before, 2026-10-31 01:30 MDT.
  const lastRun = Date.UTC(2026, 9, 31, 7, 30);
  const backUp = Date.UTC(2026, 10, 1, 10, 0);

  it('finds BOTH 01:30 occurrences as distinct misses', () => {
    const missed = occurrencesBetween(schedule('30 1 * * *'), lastRun, backUp);
    expect(missed.map((o) => o.instant)).toEqual([FALL_0130_MDT, FALL_0130_MST]);
  });

  it('gives the two occurrences the same wall time but different keys', () => {
    const missed = occurrencesBetween(schedule('30 1 * * *'), lastRun, backUp);
    const [first, second] = missed;
    expect(first?.wallTime).toBe('2026-11-01T01:30');
    expect(second?.wallTime).toBe('2026-11-01T01:30');
    expect(first?.key).toBe('nightly@2026-11-01T07:30:00.000Z');
    expect(second?.key).toBe('nightly@2026-11-01T08:30:00.000Z');
  });

  it('marks the repeat with fold 1 and the pre transition offset on the first', () => {
    const missed = occurrencesBetween(schedule('30 1 * * *'), lastRun, backUp);
    expect(missed.map((o) => o.fold)).toEqual([0, 1]);
    expect(missed.map((o) => o.offsetMinutes)).toEqual([-360, -420]);
  });

  it('a wall time keyed dedupe visibly collapses the two misses into one', () => {
    // This is the naive planner. It is not a straw man: keying dedupe on
    // "YYYY-MM-DDTHH:mm" is injective on 364 days a year, so every test
    // that does not straddle a fall back passes.
    const missed = occurrencesBetween(schedule('30 1 * * *'), lastRun, backUp);
    const naive = new Map<string, Occurrence>();
    for (const occ of missed) naive.set(occ.wallTime, occ);
    expect(missed.length).toBe(2);
    expect(naive.size).toBe(1); // one real run silently gone
  });

  it('a wall time watermark visibly drops the second occurrence as already executed', () => {
    const missed = occurrencesBetween(schedule('30 1 * * *'), lastRun, backUp);
    // Naive watermark: after executing the 07:30Z occurrence, store its
    // WALL time. The 08:30Z occurrence has the identical wall time, so a
    // "strictly after the watermark" comparison rejects it.
    const first = missed[0];
    expect(first).toBeDefined();
    const naiveWatermark = first!.wallTime;
    const stillPending = missed.slice(1).filter((o) => o.wallTime > naiveWatermark);
    expect(stillPending.length).toBe(0); // the naive planner thinks it is done
    // The instant watermark keeps it, because 08:30Z is a later instant.
    const instantWatermark = first!.instant;
    const reallyPending = missed.slice(1).filter((o) => o.instant > instantWatermark);
    expect(reallyPending.map((o) => o.instant)).toEqual([FALL_0130_MST]);
  });
});

describe('spring forward gaps', () => {
  const before = Date.UTC(2026, 2, 8, 6, 0); // 2026-03-07 23:00 MST
  const after = Date.UTC(2026, 2, 8, 18, 0);

  it('skips a gapped wall time by default: a moment that never happened was never missed', () => {
    const missed = occurrencesBetween(schedule('30 2 * * *'), before, after);
    expect(missed).toEqual([]);
  });

  it('still fires on the surrounding days under the default gap policy', () => {
    const missed = occurrencesBetween(
      schedule('30 2 * * *'),
      Date.UTC(2026, 2, 6, 12, 0),
      Date.UTC(2026, 2, 9, 12, 0),
    );
    // 2026-03-07 02:30 MST is 09:30Z; 2026-03-09 02:30 MDT is 08:30Z.
    expect(missed.map((o) => o.instant)).toEqual([Date.UTC(2026, 2, 7, 9, 30), Date.UTC(2026, 2, 9, 8, 30)]);
  });

  it('shiftForward emits one occurrence at the first instant after the gap, flagged as shifted', () => {
    const missed = occurrencesBetween(schedule('30 2 * * *'), before, after, { gap: 'shiftForward' });
    expect(missed.length).toBe(1);
    expect(missed[0]?.instant).toBe(SPRING_TRANSITION);
    expect(missed[0]?.shiftedFromGap).toBe(true);
    expect(missed[0]?.wallTime).toBe('2026-03-08T02:30');
  });

  it('collapses every gapped wall time onto ONE shifted occurrence, because identity is the instant', () => {
    const missed = occurrencesBetween(schedule('*/15 2 * * *'), before, after, { gap: 'shiftForward' });
    expect(missed.length).toBe(1);
    expect(missed[0]?.instant).toBe(SPRING_TRANSITION);
    expect(missed[0]?.wallTime).toBe('2026-03-08T02:00');
  });

  it('a real occurrence beats a shifted stand in for the same instant', () => {
    // 02:00 is gapped and shifts to 09:00Z; 03:00 MDT is genuinely 09:00Z.
    const missed = occurrencesBetween(schedule('0 2,3 * * *'), before, after, { gap: 'shiftForward' });
    expect(missed.length).toBe(1);
    expect(missed[0]?.instant).toBe(SPRING_TRANSITION);
    expect(missed[0]?.shiftedFromGap).toBe(false);
    expect(missed[0]?.wallTime).toBe('2026-03-08T03:00');
  });

  it('refuses an unknown gap policy', () => {
    expect(
      codeOf(() => occurrencesBetween(schedule('30 2 * * *'), before, after, { gap: 'invent' as never })),
    ).toBe('badPolicy');
  });
});

describe('enumeration mechanics', () => {
  it('orders by instant, not wall time, when the fall back interleaves them', () => {
    const missed = occurrencesBetween(
      schedule('30,45 1 * * *'),
      Date.UTC(2026, 10, 1, 6, 0),
      Date.UTC(2026, 10, 1, 10, 0),
    );
    // Wall order would be 01:30, 01:30, 01:45, 01:45. Real order is not.
    expect(missed.map((o) => o.utc)).toEqual([
      '2026-11-01T07:30:00.000Z',
      '2026-11-01T07:45:00.000Z',
      '2026-11-01T08:30:00.000Z',
      '2026-11-01T08:45:00.000Z',
    ]);
    expect(missed.map((o) => o.wallTime)).toEqual([
      '2026-11-01T01:30',
      '2026-11-01T01:45',
      '2026-11-01T01:30',
      '2026-11-01T01:45',
    ]);
  });

  it('the spring forward day has 23 hourly occurrences', () => {
    const missed = occurrencesBetween(
      schedule('0 * * * *'),
      Date.UTC(2026, 2, 8, 7, 0) - 1,
      Date.UTC(2026, 2, 9, 5, 0),
    );
    expect(missed.length).toBe(23);
  });

  it('the fall back day has 25 hourly occurrences', () => {
    const missed = occurrencesBetween(
      schedule('0 * * * *'),
      Date.UTC(2026, 10, 1, 6, 0) - 1,
      Date.UTC(2026, 10, 2, 6, 0),
    );
    expect(missed.length).toBe(25);
  });

  it('a UTC schedule is untouched by DST elsewhere', () => {
    const missed = occurrencesBetween(
      schedule('0 * * * *', 'UTC'),
      Date.UTC(2026, 10, 1, 6, 0),
      Date.UTC(2026, 10, 1, 10, 0),
    );
    expect(missed.map((o) => o.instant)).toEqual([
      Date.UTC(2026, 10, 1, 7, 0),
      Date.UTC(2026, 10, 1, 8, 0),
      Date.UTC(2026, 10, 1, 9, 0),
      Date.UTC(2026, 10, 1, 10, 0),
    ]);
    expect(missed.every((o) => o.fold === 0 && o.offsetMinutes === 0)).toBe(true);
  });

  it('excludes the left bound and includes the right bound', () => {
    const at7 = Date.UTC(2026, 10, 1, 7, 0);
    const at9 = Date.UTC(2026, 10, 1, 9, 0);
    const missed = occurrencesBetween(schedule('0 * * * *', 'UTC'), at7, at9);
    expect(missed.map((o) => o.instant)).toEqual([Date.UTC(2026, 10, 1, 8, 0), at9]);
  });

  it('applies the POSIX OR rule when both day fields are restricted', () => {
    // Mondays OR the 13th, November 2026: Mondays are the 2, 9, 16, 23,
    // 30 and the 13th is a Friday.
    const missed = occurrencesBetween(
      schedule('0 12 13 * 1', 'UTC'),
      Date.UTC(2026, 9, 31, 23, 59),
      Date.UTC(2026, 11, 1, 0, 0),
    );
    expect(missed.map((o) => o.wallTime.slice(8, 10))).toEqual(['02', '09', '13', '16', '23', '30']);
  });

  it('refuses windows with more occurrences than the ceiling', () => {
    expect(
      codeOf(() =>
        occurrencesBetween(
          schedule('* * * * *', 'UTC'),
          Date.UTC(2026, 0, 1),
          Date.UTC(2026, 0, 1, 2, 0),
          { maxOccurrences: 10 },
        ),
      ),
    ).toBe('tooManyOccurrences');
  });

  it('refuses a reversed window', () => {
    expect(
      codeOf(() => occurrencesBetween(schedule('0 * * * *', 'UTC'), Date.UTC(2026, 0, 2), Date.UTC(2026, 0, 1))),
    ).toBe('invalidWindow');
  });

  it('refuses an unknown time zone', () => {
    expect(
      codeOf(() => occurrencesBetween(schedule('0 * * * *', 'America/Nowhere'), 0, 1)),
    ).toBe('invalidTimeZone');
  });
});
