# Wiring the upload limits into the admission function (WO-LI-7)

Status: **plan only. Nothing here is applied, and nothing in this file changes production.**
`nextjs/lib/large-intake/upload-limits.ts` still has no caller, and the caps that bind today are the
literals inside `reserve_foundation_intake_admission_unchecked` (0051, latest body
`20261206010000_intake_ceiling_stage_1b.sql`).

Related: `docs/runbooks/CEILING_STAGE_1B_MEASUREMENT.md` (the 25 MiB / 80-page ceiling, a separate
change), `docs/runbooks/P0_LARGE_DOCUMENTS.md` (splitting), `supabase/migrations/0051_*.sql`
(where the caps are now), `supabase/migrations/20261117150100_workspace_storage_allowance.sql` (the
storage meter, which already reads the plan's allowance and the workspace's retained bytes).

## What exists today

| Piece | Where | State |
|---|---|---|
| Caps per minute and per day, paying workspace | `_unchecked`, 0051: `v_minute_count_limit 20`, `v_minute_byte_limit 524288000` (500 MiB), `v_day_count_limit 200`, `v_day_byte_limit 2147483648` (2 GiB) | enforced |
| Caps for a free evaluation | same function: `5 / 104857600` (100 MiB) a minute, `10 / 157286400` (150 MiB) a day, plus the trial file count | enforced |
| Plan storage allowance and retained bytes | the seven-argument wrapper from `20261117150100`: `v_plan_code`, `v_limit := (p_storage_limits ->> v_plan_code)`, `v_retained` (confirmed or live admissions minus tombstones) | enforced, refuses `foundation_storage_allowance_exhausted` |
| `p_storage_limits` | built by `nextjs/lib/intake-admission.ts` from `BILLING_OFFERS` (`{"personal": 10000000000, ...}`) | passed by the route |
| `uploadLimitsFor()` | `nextjs/lib/large-intake/upload-limits.ts` | **no caller**; `upload-limits.test.ts` reads 0051 and fails when the two stop agreeing |

The gap this work package closes: the daily **bytes** are a flat 2 GiB for every paying workspace,
whatever its plan stores. A 5 GB folder therefore takes at least three days to bring in even when
every file is admitted (DESIGN finding F-5), and the customer meets that as
`INTAKE_DAILY_QUOTA_EXCEEDED` — a forty-hour wait with no number attached.

## The change, in three parts

### 1. Database: the daily bytes follow the plan, clamped to today's floor and a hard cap

`_unchecked` gains one optional parameter and the wrapper passes it:

```
reserve_foundation_intake_admission_unchecked(..., p_day_byte_limit bigint default null)
```

- `null` — the six-argument legacy path, an owner, or a trial — keeps today's literals exactly.
- A value — computed by the wrapper only when `v_plan_code` is known — replaces `v_day_byte_limit`,
  and is itself validated in SQL before use:

  ```
  if p_day_byte_limit < 2147483648 then raise exception 'foundation_intake_day_limit_regression';
  end if;
  v_day_byte_limit := least(p_day_byte_limit, 21474836480);   -- hard cap, 20 GiB
  ```

  The floor is not clamped up silently: a caller that computes less than today's 2 GiB is refused,
  because "never give a plan less than it has" is the rule and a refusal is how it stays true.
- The wrapper computes it from the two numbers it already holds:

  ```
  v_plan_day_bytes := greatest(2147483648, v_limit - v_retained);
  p_day_byte_limit := least(v_plan_day_bytes, 21474836480);
  ```

  which is exactly `uploadLimitsFor({ kind: "paid", storageLimitBytes: v_limit, storageUsedBytes: v_retained })`
  with `DAILY_BYTES_HARD_CAP` = 20 GiB. The per-minute limits, the daily upload **count**, the trial
  caps and the storage refusal are untouched.
- Untrusted input stays strict: a missing or non-numeric `p_storage_limits` entry already raises
  `foundation_storage_limit_missing`; the daily-bytes formula therefore never widens a limit it
  could not read.

### 2. TypeScript: one implementation, and the module describes the SQL

Two ways to hold the number, and the repo has already chosen one:

- **Chosen (matches `upload-limits.test.ts` today):** the SQL owns the number, and
  `upload-limits.ts` states the same rule in TypeScript so the route can *show* it before an upload
  (`dailyBytesBasis`, and a sentence naming which rule produced the figure). The test reads the
  migration and fails when the constants and the SQL disagree. Add to the test: the floor (2 GiB),
  the hard cap (20 GiB), and the wrapper's `greatest/least` expression.
- **Rejected:** passing the computed cap from the route as authority. It would make the client
  server the only thing standing between a bug and an unbounded daily ingest, and the database is
  where this deployment's fences live.

What the route changes: `intake-admission.ts` keeps sending `p_storage_limits`; the *refusal* it
maps (`INTAKE_DAILY_QUOTA_EXCEEDED`) gains the basis (`plan storage left` / `hard cap` / `today's
bound`) so `failureSentence` can say which one a workspace met. That is a copy change with a
payload, not a new gate.

### 3. Shipped with proof, in this order

1. Rehearsal: `supabase/tests/foundation_intake_ceiling.sql` and the pgTAP suite in the hosted
   `db-rehearsal` workflow, plus a new file for this function (below the floor → refused; at the
   floor → today's numbers; a plan with 10 GiB left → 10 GiB; a plan with 500 GiB left → the 20 GiB
   hard cap; a trial → unchanged).
2. Rebuild the `_unchecked` body from `pg_get_functiondef` on production and stop on any difference
   from the file (the same instruction the 1b migration carries).
3. Regenerate the md5 pins for both bodies (`dd766bf3…` / `968fafde…` today) and the rollback draft.
4. Apply through the reviewed route (independent reviewer, then the Supabase connector), in a
   window with no measurement campaign running.
5. Rollback: a draft that restores both bodies and the pins; it refuses while any admission in the
   last 24 hours sits above 2 GiB, because the old cap would otherwise describe a workspace that
   has already exceeded it.

## What this does not fix

- **The per-minute cap is the real throttle.** A day at the 20 GiB hard cap is 41 minutes of the
  500 MiB/minute limit (`upload-limits.test.ts` pins that arithmetic), so a 5 GB folder still takes
  ten minutes of continuous transfer, and a slow link takes longer. Raising the daily bytes makes
  the wait honest, not short.
- **Parts a splitter creates are not uploads a customer made** (`systemParts`). Counting them
  against the 200-a-day needs an origin marker on `foundation_intake_admissions`, which the split
  workflow (`P0_LARGE_DOCUMENTS.md`) does not write today. Out of scope here; the daily **count**
  stays 200 for everything until that marker exists.
- **The free evaluation is unchanged**, deliberately: its caps are what stop a farm.
- **Remaining allowance shown before the drop.** `TrialLimits` (`components/workspace-ultimate-shell.tsx`)
  carries the trial's totals only; no surface today can say "3 uploads left of today's 200". That is
  a second, smaller work package: a read-only `GET /api/uploads/limits` that answers the same
  `uploadLimitsFor()` shape plus today's counts, and a line under the drop zone. It is worth doing
  after step 1, because the sentence it prints depends on which rule produced the number.

## Decisions this needs from the founder

1. **Raise the daily bytes at all?** The current 2 GiB is a deliberate cost fence; the plan's
   storage is the argument for moving it, and the ingest cost of a 20 GiB day is real (OCR at the
   current page rate). Recommended: yes, with the 20 GiB hard cap uncalibrated and revisited after
   the first month of real ingest.
2. **The hard cap's value** (start: 20 GiB, the DESIGN 3.3 figure) and whether any plan may exceed
   it by request.
3. **Whether the free evaluation's daily bytes (150 MiB) move with it.** Recommended: no.

None of this is a release-blocking decision for the 25 MiB ceiling work; the two are independent,
and this one touches a function that every upload calls, so it should ship alone.
