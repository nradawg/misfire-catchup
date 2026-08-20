import { describe, expect, it } from 'vitest';
import { CatchupError, parseCron } from '../src/index.js';

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof CatchupError) return error.code;
    throw error;
  }
  throw new Error('expected the call to throw a CatchupError, but it returned');
}

describe('parseCron: accepted syntax', () => {
  it('parses bare stars as full unrestricted fields', () => {
    const spec = parseCron('* * * * *');
    expect(spec.minutes.size).toBe(60);
    expect(spec.hours.size).toBe(24);
    expect(spec.daysOfMonth.size).toBe(31);
    expect(spec.months.size).toBe(12);
    expect(spec.daysOfWeek.size).toBe(7);
    expect(spec.domRestricted).toBe(false);
    expect(spec.dowRestricted).toBe(false);
  });

  it('parses lists, ranges, and steps', () => {
    const spec = parseCron('0,30 9-17 */2 1-6/2 1-5');
    expect([...spec.minutes].sort((a, b) => a - b)).toEqual([0, 30]);
    expect([...spec.hours].sort((a, b) => a - b)).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect([...spec.daysOfMonth].sort((a, b) => a - b)).toEqual([1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31]);
    expect([...spec.months].sort((a, b) => a - b)).toEqual([1, 3, 5]);
    expect([...spec.daysOfWeek].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
  });

  it('parses month and weekday names case insensitively', () => {
    const spec = parseCron('0 0 * jan,DEC Mon-fri');
    expect([...spec.months].sort((a, b) => a - b)).toEqual([1, 12]);
    expect([...spec.daysOfWeek].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
  });

  it('folds weekday 7 to Sunday (0)', () => {
    const spec = parseCron('0 0 * * 7');
    expect([...spec.daysOfWeek]).toEqual([0]);
  });

  it('parses value-with-step as value-to-max stepped, matching Vixie', () => {
    const spec = parseCron('5/15 * * * *');
    expect([...spec.minutes].sort((a, b) => a - b)).toEqual([5, 20, 35, 50]);
  });

  it('expands @daily and friends', () => {
    const spec = parseCron('@daily');
    expect([...spec.minutes]).toEqual([0]);
    expect([...spec.hours]).toEqual([0]);
    expect(spec.source).toBe('@daily');
    expect([...parseCron('@yearly').months]).toEqual([1]);
  });
});

describe('parseCron: refusals', () => {
  it('refuses four fields', () => {
    expect(codeOf(() => parseCron('0 0 * *'))).toBe('invalidCron');
  });

  it('refuses six fields (a seconds column)', () => {
    expect(codeOf(() => parseCron('0 0 0 * * *'))).toBe('invalidCron');
  });

  it('refuses an empty expression', () => {
    expect(codeOf(() => parseCron('   '))).toBe('invalidCron');
  });

  it('refuses out of range values', () => {
    expect(codeOf(() => parseCron('60 * * * *'))).toBe('invalidCron');
    expect(codeOf(() => parseCron('* 24 * * *'))).toBe('invalidCron');
    expect(codeOf(() => parseCron('* * 0 * *'))).toBe('invalidCron');
    expect(codeOf(() => parseCron('* * * 13 *'))).toBe('invalidCron');
    expect(codeOf(() => parseCron('* * * * 8'))).toBe('invalidCron');
  });

  it('refuses reversed ranges instead of guessing wraparound', () => {
    expect(codeOf(() => parseCron('30-10 * * * *'))).toBe('invalidCron');
  });

  it('refuses a step of zero and non numeric steps', () => {
    expect(codeOf(() => parseCron('*/0 * * * *'))).toBe('invalidCron');
    expect(codeOf(() => parseCron('*/x * * * *'))).toBe('invalidCron');
  });

  it('refuses Quartz question marks', () => {
    expect(codeOf(() => parseCron('0 0 ? * *'))).toBe('invalidCron');
  });

  it('refuses @reboot because it names an event, not a time', () => {
    expect(codeOf(() => parseCron('@reboot'))).toBe('invalidCron');
  });

  it('refuses stray commas', () => {
    expect(codeOf(() => parseCron('1,,2 * * * *'))).toBe('invalidCron');
  });

  it('refuses unknown tokens', () => {
    expect(codeOf(() => parseCron('noon * * * *'))).toBe('invalidCron');
  });

  it('refuses schedules that can never fire (day 30 of February)', () => {
    expect(codeOf(() => parseCron('0 0 30 2 *'))).toBe('unsatisfiableCron');
    expect(codeOf(() => parseCron('0 0 31 2,4 *'))).toBe('unsatisfiableCron');
  });

  it('accepts day 29 of February because leap years exist', () => {
    expect(() => parseCron('0 0 29 2 *')).not.toThrow();
  });

  it('does not flag unsatisfiable days when day of week can still fire the schedule', () => {
    // POSIX OR rule: with both day fields restricted, Friday alone can fire this.
    expect(() => parseCron('0 0 31 2 5')).not.toThrow();
  });
});
