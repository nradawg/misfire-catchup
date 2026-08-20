# misfire-catchup

Reconstruct which scheduled runs were missed during downtime and decide what to do about them: run them all, coalesce to the latest, or skip. Occurrence identity and watermarks are UTC instants, so the plan is correct across DST transitions, which is the one night a year this problem is genuinely hard.

Zero runtime dependencies. Time zone data comes from the runtime's own Intl database.

```bash
npm install misfire-catchup
```

```ts
import { planCatchup } from 'misfire-catchup';

const plan = planCatchup(
  { id: 'nightly-report', cron: '30 1 * * *', timeZone: 'America/Denver' },
  { lastRunAt: storedWatermarkMs, now: Date.now(), policy: 'runAll' },
);
for (const run of plan.runs) execute(run.key, run.instant);
persistWatermark(plan.watermark.next);
```

`plan.missed` lists every missed occurrence in instant order regardless of policy. `plan.runs` is what the policy says to execute: all of them (`runAll`), only the latest (`coalesceLatest`), or none (`skip`). `plan.watermark.next` is the epoch millisecond value to persist once the runs complete.

## The bug this library exists to prevent

Take an outage covering 2026-11-01T00:00 to 03:00 in America/Denver, the night clocks fall back. A `30 1 * * *` schedule legitimately has two missed occurrences in that window:

```
07:30Z   which is 01:30 MDT   (the first pass through 01:30)
08:30Z   which is 01:30 MST   (the clock fell back; 01:30 happens again)
```

The naive planner enumerates wall times and keys occurrences on the string `2026-11-01T01:30`. That key names both real moments, so the two misses dedupe into one and a run silently disappears. It gets worse with recovery: if the process executes the 07:30Z run, stores `2026-11-01T01:30` as its last run watermark, and dies, the restarted planner compares the 08:30Z occurrence against the watermark, finds its wall time is not after it, and drops it as already executed.

Nothing about this shows up in ordinary testing. On the other 364 days of the year wall time keys are injective, every comparison agrees with real time, and the naive implementation passes every test that does not straddle a fall back. The test suite here constructs the naive keying and the naive watermark explicitly and shows both of them destroying the second occurrence, then shows the instant based versions keeping it.

## How the internals avoid it

**Identity is (schedule id, UTC instant), never a wall time.** Every occurrence carries `key` (`"scheduleId@2026-11-01T08:30:00.000Z"`), `instant` (epoch ms), and a `wallTime` string that is explicitly display only: it has no offset and no zone, so it cannot be mistaken for an identity by a careful reader, and on fall back days it is visibly non unique. The `fold` field is 0 for the first instant a wall time names and 1 for the repeat, in the spirit of PEP 495, so the occurrences wall keyed planners drop are exactly the ones marked `fold: 1`.

**The watermark is an epoch millisecond number and the API refuses anything else.** `Date` instances are converted. Strings are rejected outright with a dedicated error code (`wallClockWatermark`) rather than parsed, because a string instant in a scheduling system is almost always a wall clock timestamp, and accepting the well formed ones would leave the trap armed for everyone else. The new watermark after a plan is the instant of the latest missed occurrence, not `now`: anchoring it to `now` would make stored state depend on when the planner happened to run, which breaks replay.

**Enumeration expands wall times into instant sets instead of assuming one each.** The engine walks civil days in the schedule's zone, and for each cron matching wall time asks the resolver for every UTC instant that names it. The resolver pretends the wall time is UTC, probes the zone's offset a day before, at, and a day after that pretend instant, forms one candidate instant per distinct offset, and keeps only candidates that round trip through the formatter to exactly the target wall time. The result is zero instants (spring forward gap), one (a normal minute), or two (fall back overlap), and each verified instant becomes its own occurrence. Verification rather than offset arithmetic is what keeps this exact for the strange cases, including half hour folds on Lord Howe Island and Samoa deleting an entire calendar day in 2011.

**Results are ordered by instant, because wall order is wrong on the fall back day.** With `30,45 1 * * *`, real time runs 01:30 MDT, 01:45 MDT, 01:30 MST, 01:45 MST. A planner that sorts by wall time would execute the catch up runs out of the order in which they were actually due.

**Gapped wall times are a decision, not a guess.** During a spring forward, `30 2 * * *` names a moment that never existed. The default (`gap: 'skip'`) treats it as not an occurrence at all. `gap: 'shiftForward'` emits one occurrence at the first instant after the jump, the way Vixie cron handles skipped jobs; several gapped wall times inside one jump collapse into a single occurrence because identity is the instant, and if a real occurrence already owns the transition instant the shifted stand in yields to it.

**Everything ambiguous is refused with a coded error.** Reversed cron ranges (dialects disagree on wraparound), Quartz `?`, six field expressions, `@reboot`, schedules that can never fire (`0 0 30 2 *`), unknown zones, string instants, `now` earlier than the watermark (which is clock skew, never DST, since instants do not move), and windows above the occurrence ceiling all throw `CatchupError` with a stable `code` and a message that says what to do instead. There are no silent defaults for any decision where two reasonable systems would disagree.

## API

- `planCatchup(schedule, { lastRunAt, now, policy, gap?, maxMissed? })` returns `{ scheduleId, policy, missed, runs, watermark: { previous, next } }`.
- `occurrencesBetween(schedule, afterExclusive, untilInclusive, { gap?, maxOccurrences? })` is the raw enumeration: every occurrence with `afterExclusive < instant <= untilInclusive`, sorted by instant. The left bound is exclusive so the run that set the watermark is never replayed; the right bound is inclusive so an occurrence landing exactly at `now` is not lost between two planning calls.
- `resolveWallTime(wall, timeZone)`, `wallTimeAt(instant, timeZone)`, `offsetMsAt(instant, timeZone)`, and `parseCron(expr)` are exported for callers who need the building blocks, for example to warn in a UI that a configured time happens twice next Sunday.
- `CatchupError.code` is the stable surface for branching on failures; message text is for humans.

## Known limitations

- Minute granularity only. Six field (seconds) cron is refused, and schedules are resolved on minute boundaries.
- Cron semantics are Vixie flavored with one deliberate divergence: `*/2` in a day field counts as restricted for the POSIX dom/dow OR rule, where Vixie's first character star check would treat it as unrestricted. The parser comment explains why.
- Zone data quality is the runtime's. Results reflect the Intl time zone database the Node build ships with; a stale ICU can misplace a recently legislated transition. Modern Node releases track tzdata closely.
- The planner is a pure function over (schedule, watermark, now). It does not persist anything, schedule timers, or execute jobs; it tells you what to run and what watermark to store, and the transactionality of doing both is yours.
- `maxOccurrences` (default 10000) bounds a single window. It exists because a months stale watermark on a minutely schedule is almost always an operational accident, not a real intention to run hundreds of thousands of catch up jobs.
- Occurrences before roughly the adoption of standard time resolve against whatever LMT offsets the runtime's database carries, which can include odd second level offsets.

## Test

```bash
npm install
npm test   # 68 tests: cron refusals, fold and gap resolution, the flagship outage, policies, watermarks
```

The suite includes adversarial tests that implement the naive wall time keyed planner inline and assert that it visibly loses the second fall back occurrence while the instant keyed plan keeps it.

## License

MIT
