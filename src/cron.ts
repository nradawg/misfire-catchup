/**
 * A five field cron parser (minute, hour, day of month, month, day of week)
 * with the standard Vixie extensions: lists, ranges, steps, month and
 * weekday names, and the common @daily style macros.
 *
 * The parser refuses anything whose meaning differs between cron dialects
 * instead of picking one silently. A schedule that parses differently on
 * two systems is a schedule that fires at different times on two systems,
 * and a catch up planner built on that would reconstruct the wrong set of
 * missed runs while looking perfectly healthy.
 */

import { CatchupError } from './errors.js';

export interface CronSpec {
  /** The expression as given, for error messages and display. */
  readonly source: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  /** 0 through 6, Sunday is 0. A literal 7 in the expression is folded to 0. */
  readonly daysOfWeek: ReadonlySet<number>;
  /**
   * True when the field was anything other than a bare `*`. Needed for the
   * POSIX day matching rule: when BOTH day of month and day of week are
   * restricted the day matches if EITHER matches, otherwise the restricted
   * one alone decides. `0 0 13 * 5` really does mean Friday OR the 13th.
   */
  readonly domRestricted: boolean;
  readonly dowRestricted: boolean;
}

const MACROS: Record<string, string> = {
  '@hourly': '0 * * * *',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@weekly': '0 0 * * 0',
  '@monthly': '0 0 1 * *',
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
};

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const DOW_NAMES: Record<string, number> = {
  sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6,
};

interface FieldDef {
  readonly name: string;
  readonly min: number;
  readonly max: number;
  readonly names?: Record<string, number>;
  /** Day of week accepts 7 as an alias for Sunday, folded to 0 on parse. */
  readonly foldSevenToZero?: boolean;
}

const FIELDS: readonly FieldDef[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: MONTH_NAMES },
  { name: 'day of week', min: 0, max: 7, names: DOW_NAMES, foldSevenToZero: true },
];

function resolveValue(token: string, def: FieldDef, expr: string): number {
  if (/^\d+$/.test(token)) {
    const n = Number(token);
    if (n < def.min || n > def.max) {
      throw new CatchupError(
        `The ${def.name} field of "${expr}" contains ${n}, but valid values are ${def.min} through ${def.max}. ` +
        `Out of range values are refused rather than clamped or wrapped because different cron dialects disagree on what they mean, ` +
        `and a schedule that fires at different times on different systems would make the catch up plan wrong. Rewrite the field using an in range value.`,
        'invalidCron',
      );
    }
    if (def.foldSevenToZero && n === 7) return 0;
    return n;
  }
  const named = def.names?.[token.toLowerCase()];
  if (named !== undefined) return named;
  throw new CatchupError(
    `The ${def.name} field of "${expr}" contains "${token}", which is not a number` +
    (def.names ? ` or a recognized name (${Object.keys(def.names).map((k) => k.toUpperCase()).join(', ')})` : '') +
    `. Fix the token or replace the field with "*" to match every value.`,
    'invalidCron',
  );
}

function parseField(field: string, def: FieldDef, expr: string): { values: Set<number>; restricted: boolean } {
  const values = new Set<number>();
  let restricted = false;
  if (field.includes('?')) {
    throw new CatchupError(
      `The ${def.name} field of "${expr}" contains "?", which is Quartz syntax with no agreed meaning in five field cron. ` +
      `Use "*" to match every value; in this library "*" in one day field simply defers to the other day field, which is what "?" is usually reaching for.`,
      'invalidCron',
    );
  }
  for (const part of field.split(',')) {
    if (part === '') {
      throw new CatchupError(
        `The ${def.name} field of "${expr}" contains an empty list entry (a stray or doubled comma). ` +
        `Empty entries are refused because some cron implementations treat them as "match nothing" and others as a parse error. Remove the extra comma.`,
        'invalidCron',
      );
    }
    const stepMatch = /^(.*?)(?:\/(.+))?$/.exec(part);
    // The regex always matches (both groups are optional), so base is always present.
    const base = stepMatch?.[1] ?? part;
    const stepRaw = stepMatch?.[2];
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw) || Number(stepRaw) === 0) {
        throw new CatchupError(
          `The ${def.name} field of "${expr}" has the step "/${stepRaw}", but a step must be a positive integer. ` +
          `A step of zero would loop forever and a non numeric step has no meaning; write "/2" style steps only.`,
          'invalidCron',
        );
      }
      step = Number(stepRaw);
    }

    let lo: number;
    let hi: number;
    if (base === '*') {
      lo = def.min;
      hi = def.max;
      if (stepRaw === undefined) {
        // A bare `*` matches everything but does NOT restrict the field.
        // This distinction feeds the POSIX dom/dow OR rule, so it must be
        // tracked here and not reconstructed later from set size.
        for (let v = def.min; v <= def.max; v++) values.add(def.foldSevenToZero && v === 7 ? 0 : v);
        continue;
      }
    } else if (base.includes('-')) {
      const [loTok, hiTok, ...rest] = base.split('-');
      if (rest.length > 0 || loTok === undefined || hiTok === undefined || loTok === '' || hiTok === '') {
        throw new CatchupError(
          `The ${def.name} field of "${expr}" contains the malformed range "${base}". A range is exactly two values joined by one hyphen, like "1-5" or "MON-FRI".`,
          'invalidCron',
        );
      }
      lo = resolveValue(loTok, def, expr);
      hi = resolveValue(hiTok, def, expr);
      if (lo > hi) {
        throw new CatchupError(
          `The ${def.name} field of "${expr}" contains the reversed range "${base}". ` +
          `Some cron dialects wrap reversed ranges around (so 22-2 in the hour field means night hours) and others reject them, ` +
          `so this library refuses to guess. If wraparound was intended, write it as two explicit pieces, for example "22-23,0-2".`,
          'invalidCron',
        );
      }
    } else {
      lo = resolveValue(base, def, expr);
      // `5/15` in Vixie cron means "starting at 5, every 15 up to the max".
      // Without a step a single value is just itself.
      hi = stepRaw !== undefined ? def.max : lo;
    }

    // `*/2` counts as restricted here even though Vixie cron's first
    // character star check would treat it as unrestricted for the dom/dow
    // OR rule. The user wrote a constraint, so it participates as one;
    // treating "every second day of month" as "no day of month opinion"
    // would silently widen the schedule.
    restricted = true;
    for (let v = lo; v <= hi; v += step) {
      values.add(def.foldSevenToZero && v === 7 ? 0 : v);
    }
  }
  return { values, restricted };
}

function daysInMonthUpperBound(month: number): number {
  // Upper bound across all years: February gets 29 because leap years exist,
  // so `0 0 29 2 *` is satisfiable (it fires in 2028) while day 30 is not.
  if (month === 2) return 29;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

export function parseCron(expression: string): CronSpec {
  if (typeof expression !== 'string' || expression.trim() === '') {
    throw new CatchupError(
      `The cron expression is empty or not a string. A schedule needs five space separated fields (minute, hour, day of month, month, day of week), for example "30 1 * * *".`,
      'invalidCron',
    );
  }
  const trimmed = expression.trim();
  if (trimmed.startsWith('@')) {
    const macro = MACROS[trimmed.toLowerCase()];
    if (macro === undefined) {
      throw new CatchupError(
        `The macro "${trimmed}" is not supported. Supported macros are ${Object.keys(MACROS).join(', ')}. ` +
        `"@reboot" in particular has no meaning here: it names a machine event, not a point in time, so there is nothing for a catch up planner to reconstruct. ` +
        `Write the schedule as five explicit fields instead.`,
        'invalidCron',
      );
    }
    const spec = parseCron(macro);
    return { ...spec, source: trimmed };
  }

  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    throw new CatchupError(
      `The cron expression "${trimmed}" has ${fields.length} field${fields.length === 1 ? '' : 's'} but exactly 5 are required ` +
      `(minute, hour, day of month, month, day of week). Six field expressions with a leading seconds column and seven field Quartz ` +
      `expressions are not supported: sub minute schedules cannot be reconstructed reliably across a DST transition at minute granularity. ` +
      `Drop the extra columns or pad with "*" so the expression has exactly five fields.`,
      'invalidCron',
    );
  }

  const parsed = FIELDS.map((def, i) => parseField(fields[i] as string, def, trimmed));
  const [minutes, hours, dom, months, dow] = parsed as [
    ReturnType<typeof parseField>, ReturnType<typeof parseField>, ReturnType<typeof parseField>,
    ReturnType<typeof parseField>, ReturnType<typeof parseField>,
  ];

  // Satisfiability check: if day of month is the only day constraint, at
  // least one listed day must exist in at least one listed month, or the
  // schedule never fires. A schedule that never fires is almost always a
  // typo, and a planner that silently returns zero missed runs for it
  // would hide the typo forever.
  if (dom.restricted && !dow.restricted) {
    const feasible = [...dom.values].some((day) =>
      [...months.values].some((month) => day <= daysInMonthUpperBound(month)),
    );
    if (!feasible) {
      throw new CatchupError(
        `The cron expression "${trimmed}" can never fire: none of the listed days of month exist in any of the listed months ` +
        `(for example February has at most 29 days). A schedule that never fires would make every catch up plan trivially empty, ` +
        `which hides what is almost certainly a typo. Fix the day of month or month field.`,
        'unsatisfiableCron',
      );
    }
  }

  return {
    source: trimmed,
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: dom.values,
    months: months.values,
    daysOfWeek: dow.values,
    domRestricted: dom.restricted,
    dowRestricted: dow.restricted,
  };
}

/**
 * Days since 1970-01-01 for a proleptic Gregorian civil date, computed with
 * pure integer arithmetic (Howard Hinnant's algorithm). Deliberately not
 * built on Date: every Date based shortcut for "what weekday is this civil
 * date" smuggles a UTC conversion in somewhere, and this file must reason
 * about civil dates in an arbitrary zone without touching instants.
 */
export function daysFromCivil(year: number, month: number, day: number): number {
  const y = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/** 0 = Sunday through 6 = Saturday. 1970-01-01 was a Thursday. */
export function weekdayOfCivil(year: number, month: number, day: number): number {
  return (((daysFromCivil(year, month, day) + 4) % 7) + 7) % 7;
}

export function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  return daysInMonthUpperBound(month);
}

/** Does this civil date match the cron's month and day constraints? */
export function matchesDay(spec: CronSpec, year: number, month: number, day: number): boolean {
  if (!spec.months.has(month)) return false;
  const domHit = spec.daysOfMonth.has(day);
  const dowHit = spec.daysOfWeek.has(weekdayOfCivil(year, month, day));
  if (spec.domRestricted && spec.dowRestricted) return domHit || dowHit;
  if (spec.domRestricted) return domHit;
  if (spec.dowRestricted) return dowHit;
  return true;
}
