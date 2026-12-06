# Ceiling stage "1b" (25 MiB / 80 pages): measurement plan and release order

WO-CEILING-2. **Nothing here has been run.** The code ships with `INTAKE_CEILING_STAGE = 0`; production
still refuses above 5 MiB. Flipping to `"1b"` is a separate, independently reviewed change made after the
measurement below. Every threshold in this file is **proposed and uncalibrated**: it was not derived from a
corpus, and a pass is evidence for a decision, not the decision.

## Why this stage exists

The founder's case is image-heavy PDFs of 10-50 MB, which 5 MiB refuses. Stage 1 (25 MiB / 200 pages) does not
help a long dense manual, because the compile reads bind the page count, not the bytes: the Core request is
4.5 MB (`nextjs/lib/core-runtime-v2.ts`) and the OCR read per compile is 9 MB
(`nextjs/lib/collection-compile-run.ts`); a 73-page dense scan already carries 4.28 MB of regions
(ADR-0006). Stage 1b raises **bytes only**, to 25 MiB, and leaves pages at 80. `shared/intakeCeiling.ts` states
it as stage-1 bytes with stage-0 pages; no processor has a private 1b number to drift.

The key you set on a processor is `TAVONEL_INTAKE_CEILING_STAGE=1b`. Stages `0` and `1` keep their numbers.

## What 1b changes, tree by tree

| Tree | 1b reads as | Deploy needed |
|---|---|---|
| `shared/intakeCeiling.ts` (intake, UI, manifest) | 25 MiB / 80 pages; `OCR_JSON_MAX_BYTES` stays 24 MiB | Foundation build, at the flip only |
| Worker `foundation-cdr-worker` `keys.ts`, `sanitize.ts`, `ocr.ts` | source bytes 25 MiB (stage 1's), sanitized PDF 18 MiB, OCR bounds stage 0's (80 pages) | worker version upload, var `TAVONEL_INTAKE_CEILING_STAGE=1b` |
| CDR `cdr-cloudrun/app.py` | input 25 MiB, pages 80, output 18 MiB, one render range; `/health` shows `intakeCeilingStage: "1b"` | new Cloud Run revision, same env |
| GPU reader `workers/foundation-ocr-gpu` | **unchanged.** Its input is the sanitized PDF (18 MiB, 80 pages): both stage-0 numbers. It does not accept `"1b"` as a stage value and must not be given it | none, if the output gate below holds |
| DB `20261206010000_intake_ceiling_stage_1b.sql` | CHECK and `_unchecked` guards at 26,214,400 (the largest stage) | reviewed production apply |

**Processor files changed by this PR (they need a separate deploy; this PR deploys nothing):**
`quarantine-sidecar/foundation-cdr-worker/src/keys.ts`, `.../src/sanitize.ts`, `.../src/ocr.ts`,
`quarantine-sidecar/cdr-cloudrun/app.py`. The GPU reader and `service.yaml`/`wrangler.jsonc` are untouched: both
keep deploying stage 0 until someone sets the var in a reviewed release.

## Questions the scoping report left open, answered from code

- **Is the CDR's `FileResponse` streamed?** It is read from disk in chunks, but `/v1/disarm` sets an explicit
  `content-length` (`app.py`), so on the wire it is a fixed-length response, which Cloud Run's 32 MiB
  non-streaming cap is most likely to count. **Unproven**, and moot for 1b if the output stays 18 MiB: 18 < 32.
  It matters again the moment anyone raises the output bound past about 30 MiB.
- **GPU reader `MAX_INPUT_BYTES`.** 18 MiB, equal to the CDR's output bound (pinned). Unchanged at 1b.
- **CDR output for a 25 MiB, 80-page input: worst case.** There is no analytic bound below 18 MiB. The CDR
  renders each page and embeds the bitmap in an image-only PDF (`page_image.set_bitmap`), so output size follows
  the rendered content. The only hard limits are the pixel budgets (`MAX_RENDER_PIXELS_TOTAL` = 80 M pixels, so
  at most 240 MB of raw RGB before compression) and the 18 MiB refusal. A photographic 80-page document can
  render far over 18 MiB; a text-sparse scan renders far under. **The 18 MiB bound at 80 pages is a refusal, not a
  guarantee, and the 80-page / 18 MiB pair was sized against 5 MiB inputs.** This is the first thing to
  measure (T2 below). If it fails, the options are: accept the named refusal (fail closed, but paid and exactly
  the customers the stage is for), raise the output bound together in the CDR, the worker and the reader to at
  most about 30 MiB (below the 32 MiB response cap; a reader release), or change how pages are encoded (a
  Protected-Core change: compatibility contract, shadow, benchmark, ADR). None is chosen here.
- **Worker isolate (128 MB).** Held at once for one source: the source `ArrayBuffer` (25 MiB), the `Blob` copy
  inside the CDR `FormData` (25 MiB), then the sanitized response buffered up to its bound (18 MiB, plus the
  chunk list while `boundedResponseBytes` assembles it, up to 2 x 18 MiB). Arithmetic gives roughly 25 + 25 + 36 =
  86 MiB before the JS heap and parsed OCR JSON, against a 128 MB limit that includes the heap. **Unmeasured and
  tight.** Cheap mitigation if it fails (a code change, not made here): drop the source reference before reading the
  response, and build the `FormData` blob without keeping `bytes` alive.
- **clamd.** The scanner's documented `StreamMaxLength` is 100 MB (`cdr-cloudrun/README.md`), above 25 MiB; the
  README's own empirical check was a 4.9 MiB scan. A clean scan of a 25 MiB fixture is part of T1.
- **Cloud Run request.** HTTP/1 request cap 32 MiB; 25 MiB plus multipart framing fits.
- **Browser upload.** `UPLOAD_TIMEOUT_MS` now scales with the ceiling (5 MiB: 120 s, 25 MiB: 600 s), keeping the
  same 43 KiB/s floor. The presigned URL's 300 s is the time to start the PUT, not to finish it; the DB admission
  window (10 minutes) is the other bound. Neither has been exercised at 25 MiB on a slow link.
- **Triage.** `FOUNDATION_TRIAGE_MAX_SOURCE_BYTES` and the seal-fencing check now derive from the ceiling. Triage
  reads the object through a Vercel function and is off (`INTAKE_TRIAGE_ROLLOUT_ENABLED = false`); do not enable it
  at 1b before that function's memory is measured at 25 MiB.
- **Approval lineage.** Its SQL (`20261003120000`) checks `byteLength` with `^[0-9]{1,7}$` and 26,214,400 has eight
  digits. The lineage is off in production; `intake-ceiling-cross-tree.test.ts` fails if a ceiling above
  9,999,999 bytes meets an enabled lineage.
- **Pricing fingerprint.** It includes `max_source_pages` (unchanged at 1b) but the byte ceiling feeds the
  quote's limits; capabilities minted before the flip should be re-checked in a fresh-account run after it.

## Measurement matrix (proposed)

3 sizes (10, 15, 25 MiB) x 3 page counts (20, 50, 80) = 9 cells, plus one control cell (5 MiB / 80 pages, the
stage-0 ceiling, measured the same way) = **10 cells x 5 repeats = 50 document runs**. `node
nextjs/scripts/ceiling-stage-1b-measure.mjs plan` prints it. Fixtures are synthetic and generated by us from
image content of controlled complexity (photographic, mixed, text-sparse scan) and are named only by sha256 in
the receipt; no customer file is used and none is parsed locally. The target-corpus byte/page census (G1: what share
of the founder's 10-50 MB PDFs is under 25 MiB and 80 pages) is a separate, unmeasured input and decides whether
1b is worth shipping at all.

Run against **zero-traffic measurement services, never production**: a separate Cloud Run service (not a revision
or tag of the production one: `cdr-cloudrun/README.md`) with `TAVONEL_CDR_MAX_INPUT_BYTES=26214400`,
`TAVONEL_CDR_MAX_PAGES=80` and `TAVONEL_CDR_MAX_OUTPUT_BYTES=134217728`, so the true output is observed instead of
refused; a measurement reader endpoint; for the worker, a separately named Worker bound to a measurement bucket.
Delete them afterwards and record production `/health` without `measurementLimits` before and after. Paid GPU
seconds are a spend: the calculated cost of the OCR half is about 50 runs x 50 pages x 2.41 s x $0.00031 =
under $2 (calc, not a receipt); it needs the founder-delegated spend step, not an agent's decision.

| Id | Measured on | Proposed threshold (UNCALIBRATED) | Reason |
|---|---|---|---|
| T1 CDR success | all 50 runs | 100% HTTP 200 | a refusal inside the ceiling is accepted-then-dropped |
| T2 CDR output bytes | measurement CDR | max <= 18 MiB, p95 <= 14 MiB | the pinned handoff bound, and headroom under it |
| T3 CDR wall time | measurement CDR | p95 <= 84 s, max < 120 s | 70% of the request timeout |
| T4 CDR peak memory | Cloud Monitoring, per cell | <= 80% of 4 GiB | concurrency 1 |
| T5 OCR per range | measurement reader | p95 <= 60 s, max <= 85 s per 8-page range | `wrangler.jsonc` sizing, `ocr.ts` bound |
| T6 OCR answer bytes | summed range answers (proxy for `ocr.json`; replace with the stored object) | >= 95% of runs <= 4.5 MB | the Core request bound |
| T7 cost per page | CDR + GPU seconds x ledger rates ($0.00016/s, $0.00031/s) | <= $0.002 | 5% of the $0.04 standard page price; a calc, not a receipt |
| T8 worker memory | measurement Worker, 3 runs per cell | 0 memory-limit errors | 128 MB isolate |
| T9 boundary | measurement CDR | 25 MiB accepted; 25 MiB + 1 refused 413 by name | the number written down is the number enforced |

p50 and p95 are reported per cell; with 5 repeats a p95 is the maximum, so a cell's p95 is not a stable estimate
and the proposal is to read it as "worst of five". `ceiling-stage-1b-measure.mjs evaluate` returns pass, fail or
`not_measured` per row and "pass" overall only if every row was measured and held.

## Release order, with rollback for each step

Record every rollback id in the campaign ledger **before** the step. Receiving side first where the chain has one.
A step that fails stops the sequence.

0. Measure (above); independent review of the receipts and of the flip PR. The constant stays 0 until step 6.
1. **Worker.** `wrangler versions upload` with var `TAVONEL_INTAKE_CEILING_STAGE=1b`, check bindings, promote.
   Until the CDR moves, a 5-25 MiB source is refused by the CDR with a named 413 (fail closed).
   Rollback: `wrangler versions deploy <previous>@100%`.
2. **CDR.** New Cloud Run revision from `quarantine-sidecar/cdr-cloudrun` with the same env; verify `/health` shows
   `intakeCeilingStage: "1b"`, and run the T9 boundary pair. Rollback: send traffic to the previous revision.
3. **GPU reader.** No release and no env change. Verify, once, that the live endpoint still reads one 18 MiB
   sanitized PDF; do **not** set `TAVONEL_INTAKE_CEILING_STAGE` on it (it refuses `1b` at boot by design).
   If T2 fails and the output bound is raised, this step becomes a real release with its own rollback.
4. **Migration** `20261206010000_intake_ceiling_stage_1b.sql`: independent review, rebuild the `_unchecked` body from
   `pg_get_functiondef` on production and stop on any difference from the file, hosted `db-rehearsal` green, then
   apply through the Supabase connector. It is behaviour-neutral until step 6. Rollback:
   `supabase/drafts/rollback-20261206010000-intake-ceiling-stage-1b.sql` (refuses while an admission above 5 MiB
   exists), and record the removed schema version.
5. **Fresh-account check at stage 0** (nothing should have changed): 5 MiB + 1 still refused with the 413 and its
   named limit.
6. **Constant flip**, last and alone: `INTAKE_CEILING_STAGE = "1b"`, the assertions in
   `intake-ceiling-cross-tree.test.ts` that pin 0, the source-agent literals
   (`nextjs/public/developer/tavonel-source-agent.py` and its `channel.json` hash, a published asset), and
   `source-agent-operations.md`. One Foundation build (billable: batch). Rollback: constant back to 0 first, then
   the processors only if needed. This is the opposite order from RELEASE_ORDER.md's stage-1 rollback, on purpose:
   at stage 1 a processor ahead of intake processes 81-200 pages under an "80 pages" notice, but at 1b the pages
   did not move, so "processors 1b, intake 0" only means processors that would admit more than intake ever sends.
   The other mixed state ("intake 1b, processors 0") is the accepted-then-refused one.
7. Post-flip proof on a fresh account: a 25 MiB image-heavy PDF end to end; watch the DLQ, CDR 5xx, RunPod spend and
   the compile 413 rate for the first day.

## Not verified here

Live CDR revision and settings, live worker version and vars, the RunPod release, production's migration head,
Cloud Run's streaming classification of `FileResponse`, every number in the matrix, peak memory anywhere, the
target-corpus distribution, Vercel function memory at 25 MiB, upload on a slow link, whether processing stops when
claimed pages differ from actual pages before OCR (the page count at intake is the browser's claim), and the hosted
`db-rehearsal` result of the migration and the edited pgTAP files.
