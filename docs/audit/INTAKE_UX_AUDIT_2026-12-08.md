# Intake journey audit: file → upload → read → compile → MCP (2026-12-08)

Scope: the customer's whole path through `nextjs/app/workspace/page.tsx`, `components/pipeline-board.tsx`,
`lib/upload-transfer.ts`, the capability route, the ceiling constants (`shared/intakeCeiling.ts`),
the admission function (`supabase/migrations/0051_*.sql`, `20261206010000_*.sql`), the CDR worker
(`quarantine-sidecar/foundation-cdr-worker`), the rasterizer (`quarantine-sidecar/cdr-cloudrun`) and
the readers (`workers/foundation-ocr*`). Read at `origin/main` `42ad49da`.

Severity is about the customer, not the code: **H** = a common request cannot be completed, **M** =
completed but costs rework or confusion, **L** = rough edge.

| # | Where | Finding | Evidence | Sev | State |
|---|---|---|---|---|---|
| 1 | Selection | The deployment processes 5 MiB / 80 pages per source. A 10-50 MB image-heavy manual — the case the ceiling work exists for — is refused before any byte moves. The UI states the number correctly; the product simply cannot take the file. | `shared/intakeCeiling.ts` `INTAKE_CEILING_STAGE = 0`; `lib/intake/inventory.ts` `planRow`; `lib/compile-limits.ts` `PER_FILE_LIMIT_SENTENCE` | H | **infra**: stage "1b" (25 MiB / 80 pages), see `docs/runbooks/CEILING_STAGE_1B_MEASUREMENT.md` |
| 2 | Transfer | One dropped PUT ended that file for the visit: no automatic retry, and the only way back was the file picker. | `lib/upload-transfer.ts` (`putWithProgress`, single XHR); `page.tsx` `uploadLegacyDocuments` | H | **fixed here** — one retry on a transient failure, inside the presigned window |
| 3 | Partial failure | The batch summary said how many files failed and why (deduplicated), never which ones, and offered no way to send just those again. | `page.tsx` `uploadLegacyDocuments` notice | M | **fixed here** — names the files, one control re-sends exactly them |
| 4 | Refusal copy | A source over the ceiling is refused as `SOURCE_EXCEEDS_PROCESSING_CEILING`, which had no row in `FAILURE_COPY`; the customer read "This request was refused. (Reference SOURCE_EXCEEDS_PROCESSING_CEILING.)" — a reference number where the limit and the next step belong. | `app/api/uploads/capability/route.ts`; `lib/workspace-failure-copy.ts` | M | **fixed here** |
| 5 | Board copy | The board's own size copy still promised a "250 MB direct-upload limit" (a limit the route stopped issuing) and "files up to 50 MB" for the free evaluation (bounded by the same 5 MiB ceiling). | `components/pipeline-board.tsx` `failureCopy`; `lib/r2-presign.ts` `FOUNDATION_INTAKE_MAX_BYTES`, `FOUNDATION_TRIAL_INTAKE_MAX_BYTES` | M | **fixed here** — both sentences come from the module that owns them |
| 6 | Remaining allowance | Nothing can say how much of today's upload allowance is left: `TrialLimits` carries totals only, and the daily counts live in the admission function. A workspace learns it is out by being refused. | `components/workspace-ultimate-shell.tsx` `TrialLimits`; 0051 daily caps | M | **not done** — needs a read-only limits endpoint (see WO-LI-7 plan, last section) |
| 7 | Daily bytes policy | Every paying workspace gets 2 GiB a day, whatever its plan stores, so a 5 GB folder takes at least three days even when every file is admitted. `upload-limits.ts` (WO-LI-7) computes the better rule and has no caller. | `lib/large-intake/upload-limits.ts`; 0051 `v_day_byte_limit` | M | **infra**: `docs/runbooks/UPLOAD_LIMITS_WIRING_WO_LI-7.md` |
| 8 | Approval lineage (off) | With `INTAKE_APPROVAL_ROLLOUT_ENABLED` on, an uncertain attempt is recovered only by re-selecting the identical files; there is no in-page recovery. Off in production, so no customer meets it today. | `lib/intake-approval-rollout.ts`; `page.tsx` `uploadDocuments` | L | open; a prerequisite for turning the lineage on |
| 9 | Waiting | After a PUT the page says the source reached quarantine and that the board will say what happened. Accurate, but the next minutes are a static sentence plus a per-row progress bar; the reading stage does stream page counts. | `page.tsx` post-transfer notice; `components/pipeline-board.tsx` `statusLabel` | L | open |
| 10 | Local bridge | `nextjs/bridge/tavonel-bridge.py` refuses above 5 MiB in its own copy of the number, and the agent/quote sentences say "5 MiB". After a 1b flip the hosted product would take 25 MiB while the published bridge still refuses 5-25 MiB. The flip runbook already lists these files. | `docs/runbooks/CEILING_STAGE_1B_MEASUREMENT.md` step 6 | L | **infra**, travels with the flip |
| 11 | Worker / CDR | Stage "1b" exists in every processor and every processor's stage table; what is missing is measurement, not code. The two gates most likely to fail are T2 (CDR output under 18 MiB for a 25 MiB source) and T8 (128 MB isolate). | `cdr-cloudrun/app.py` `LIMITS["1b"]`; `foundation-cdr-worker/src/sanitize.ts` stage table; `workers/foundation-ocr-gpu/app.py` `STAGE_LIMITS` (0 and 1 only) | — | **infra**, nothing to change here |

## What this branch changes

`feat/ux-intake-improvements` (from `origin/main` `42ad49da`), client only, no schema, no deploy:

- `lib/upload-transfer.ts` — one automatic retry for a transient failure (`error` / `timeout`), never
  for an HTTP status or a cancel; the retry's own timeout is bounded by what is left of the presigned
  URL's 300 s window; the progress bar restarts at zero; only the in-flight request may settle or
  retry the transfer.
- `lib/upload-retry.ts` — which files of a batch produced no source, with their page counts kept
  aligned, and the sentence the summary was missing.
- `app/workspace/page.tsx` — remembers those files and offers one control that re-sends exactly them;
  a new selection clears the offer.
- `lib/workspace-failure-copy.ts` — `SOURCE_EXCEEDS_PROCESSING_CEILING` answers with the ceiling's own
  numbers and a next step.
- `components/pipeline-board.tsx` — the two stale size sentences are the owning module's.

Not touched on purpose: `shared/intakeCeiling.ts` and every processor constant (the cross-tree test
pins them), the admission function, anything that would need a deploy.
