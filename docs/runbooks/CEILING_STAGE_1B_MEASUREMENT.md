# Ceiling stage "1b" (25 MiB / 80 pages): measurement plan and release order

WO-CEILING-2. **Every gate that can be measured in this environment is measured; G1 cannot be.**
The code ships with `INTAKE_CEILING_STAGE = "1b"` in the flip change only (2026-12-09, the release order below);
production still refuses above 5 MiB until that change is deployed, because its processors and its admission CHECK
have not moved yet. T1, T2, T3, T4 and T9 were measured on 2026-12-08 against a zero-traffic measurement service
(`RECEIPT-1b-v2.md`); T3b passed on 2026-12-09 (50 runs, 0 aborted CDR requests). T5-T8 and the 50-run matrix
closed on 2026-12-09 in one campaign (`RECEIPT-1b-campaign-2026-12-09.md`): 10 cells x 5 variants of synthetic
documents, CDR called 70 times and OCR read 50 documents through a measurement Worker on Mistral OCR 4. T5 p95
20.78 s / max 60.15 s against 60 s / 85 s, T6 50/50 answers within 4.5 MB, T7 max $0.004047 a page against the
amended $0.0045, T8 0 memory-limit errors in 5 runs per cell. **Open:** G1 (the founder's corpus census, which has
no corpus in this environment) — it decides whether 1b is worth selling, not whether it stands. Every threshold is
**proposed and uncalibrated**: it was not derived from a corpus, and a pass is evidence for a decision, not the
decision.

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
| CDR `cdr-cloudrun/app.py` | input 25 MiB, pages 80, output 18 MiB, one render range; `/health` shows `intakeCeilingStage: "1b"` and `outputBudgetBytes: 18874368` | new Cloud Run revision, same env **plus `TAVONEL_CDR_OUTPUT_BUDGET=1`** |
| GPU reader `workers/foundation-ocr-gpu` | **unchanged.** Its input is the sanitized PDF (18 MiB, 80 pages): both stage-0 numbers. It does not accept `"1b"` as a stage value and must not be given it | none, if the output gate below holds |
| DB `20261206010000_intake_ceiling_stage_1b.sql` | CHECK and `_unchecked` guards at 26,214,400 (the largest stage) | reviewed production apply |

**Processor files changed by this PR (they need a separate deploy; this PR deploys nothing):**
`quarantine-sidecar/foundation-cdr-worker/src/keys.ts`, `.../src/sanitize.ts`, `.../src/ocr.ts`,
`quarantine-sidecar/cdr-cloudrun/app.py`. The GPU reader and `service.yaml`/`wrangler.jsonc` are untouched: both
keep deploying stage 0 until someone sets the var in a reviewed release.

## Questions the scoping report left open, answered from code

- **Is the CDR's `FileResponse` streamed?** It was read from disk in chunks, but `/v1/disarm` set an explicit
  `content-length` (`app.py`), so on the wire it was a fixed-length response, which Cloud Run's 32 MiB
  non-streaming cap is most likely to count. **Unproven**, and moot for 1b if the output stays 18 MiB: 18 < 32.
  Superseded 2026-12-15 (PR "Raise the CDR response budget to 44 MiB"): `/v1/disarm` now streams the file
  (chunked, no `content-length`, length in `x-tavonel-cdr-output-bytes`) and the stage-1 response budget is
  44 MiB. That is **unmeasured on Cloud Run** until a 0-percent revision answers a >32 MiB response; the
  stage-1b figures in this runbook (18 MiB, 60 s) were measured before it and are not restated.
- **GPU reader `MAX_INPUT_BYTES`.** 18 MiB, equal to the CDR's output bound (pinned). Unchanged at 1b.
- **CDR output for a 25 MiB, 80-page input: worst case, derived.** The CDR renders each page and embeds the bitmap in
  an image-only PDF (`page_image.set_bitmap`, Flate), so output size follows the rendered content, not the input
  bytes. The derivation: the raster budget `MAX_RENDER_PIXELS_TOTAL` is 80,000,000 px, which is at most
  80,000,000 x 3 = 240,000,000 B of raw RGB (about 229 MiB). The 18 MiB refusal is 18,874,368 B, so a document that
  uses the whole budget fits only if Flate averages better than 240,000,000 / 18,874,368 = **12.7 : 1**
  (about 236 KB of output per page over 80 pages). Incompressible pages compress about 1 : 1 and would be refused
  after the CDR was paid; text-sparse scans compress far better than 12.7 : 1. Smaller render areas lower the raw
  figure in proportion. So **18 MiB is a refusal bound, not an analytic guarantee**, and the 80-page / 18 MiB pair
  was sized against 5 MiB inputs. Gate T2 (below) was the arbiter, and it has since been measured and held with the
  output budget on (max 18,273,822 B, 50/50 runs 200). Without the budget the answer changes: the same fixtures
  rendered lossless Flate came out 31-128+ MiB, which is why the CDR revision in the release order carries
  `TAVONEL_CDR_OUTPUT_BUDGET=1`. Had T2 failed, the options were: accept the named refusal (fail closed, but paid and exactly
  the customers the stage is for), raise the output bound together in the CDR, the worker and the reader to at
  most about 30 MiB (below the 32 MiB response cap; a reader release), or change how pages are encoded (a
  Protected-Core change: compatibility contract, shadow, benchmark, ADR). None is chosen here.
- **Worker isolate (128 MB).** Held at once for one source, in the order the code takes them:
  1. the source `ArrayBuffer` (`ctx.bytes`, 25 MiB), which stays referenced for the whole `sanitizeObject`
     (through `finishWholeDocument` and OCR), not only until the CDR request;
  2. the `Blob` copy inside the CDR `FormData` (25 MiB);
  3. whatever workerd buffers when it turns that `FormData` into a request body (a possible third 25 MiB;
     **unverified**, not counted below);
  4. the sanitized response buffered up to its bound (18 MiB, plus the chunk list while `boundedResponseBytes`
     assembles it, up to 2 x 18 MiB);
  5. with the text-layer shadow on (`text-layer-shadow.ts`), a second 25 MiB `Blob` and `FormData` for its own
     CDR request while `ctx.bytes` is still alive (+25 MiB at its peak);
  6. the R2 object handle and the JS heap with the parsed OCR JSON (not sized).
  Counting 1, 2 and 4 gives 25 + 25 + 36 = 86 MiB; with 5 it is up to 111 MiB, against a 128 MB limit that includes
  the heap, items 3 and 6 still excluded. **Tight, and measured on 2026-12-09:** T8 ran the whole path with the shadow
  flag in its production state, 5 runs per cell across 10 cells, and saw 0 memory-limit errors
  (`RECEIPT-1b-campaign-2026-12-09.md`). The evaluator refuses a memory observation without
  `workerTextLayerFirst`). Cheap mitigation if it fails (a code change, not made here): drop the source reference
  before reading the response, and build the `FormData` blob without keeping `bytes` alive.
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
| T2 CDR output bytes | measurement CDR with the output budget on (`TAVONEL_CDR_OUTPUT_BUDGET=1`), **max only** | max <= 18 MiB (`outputBudgetBytes` 18,874,368), **with T1 at 50/50** | the pinned handoff bound, now the whole byte clause **and the founder-delegated pair with T1** (amended 2026-12-08, see the note below). A p95 under the bound cannot hold beside a budget that spends it |
| T3 CDR wall time | measurement CDR, called directly | p95 <= 42 s, max <= 54 s | 70% and 90% of the **worker's 60 s abort** (below), not of the CDR's 300 s timeout |
| T3b worker CDR aborts | measurement Worker, once per cell | 0 runs whose CDR request was aborted | the production call path itself; the arbiter for T3 |
| T4 CDR peak memory | Cloud Monitoring, per cell | <= 80% of 4 GiB | concurrency 1 |
| T5 OCR per range | measurement reader | p95 <= 60 s, max <= 85 s per 8-page range | `wrangler.jsonc` sizing, `ocr.ts` bound |
| T6 OCR answer bytes | summed range answers (proxy for `ocr.json`; replace with the stored object) | >= 95% of runs <= 4.5 MB | the Core request bound |
| T7 cost per page | CDR seconds x $0.00016/s + the reader's billed page ($0.004 on Mistral OCR 4) | <= $0.0045 | the reader bills per page, not per GPU second (amended 2026-12-09); $0.0005 above the reader's $0.004 is the CDR share (a 60 s render over the 20-page cell is $0.00048/page); 11.25% of the $0.04 standard page price; a calc, not a receipt |
| T8 worker memory | measurement Worker, 3 runs per cell, every cell, text-layer shadow flag in its production state | 0 memory-limit errors | 128 MB isolate |
| T9 boundary | measurement CDR | 25 MiB accepted; 25 MiB + 1 refused 413 by name | the number written down is the number enforced |

**T2's `p95 <= 14 MiB` clause is withdrawn (amended 2026-12-08, on the founder's delegation).** T2 is now
`max <= 18 MiB` — exactly `outputBudgetBytes` = 18,874,368 B — **together with T1 at 50/50 HTTP 200**, and the
evaluator gates nothing else on output size.

- What was measured (`quarantine-sidecar/cdr-cloudrun` measurement service, 51 synthetic fixtures, 50 runs, one
  call per document, read-only, production untouched): with the 7-rung output budget (`PR #298` / `fed6fc75` on
  `main`) **T1 was 50/50 HTTP 200**, the maximum output was **18,273,822 B (17.43 MiB)**, and the p50 was 17.31 MiB.
  The first pass, with 5 rungs, was 46/50: four 80-page halftone and noise documents were refused with the named
  422 after the budget ran out.
- Why the p95 could not hold: the budget gives each page "the remaining budget divided by the pages remaining"
  and picks the most faithful encoding that fits, so a document that can fill 18 MiB fills it. 47 of the 50 runs
  landed between 16.4 and 17.43 MiB and only 3 were under 14 MiB. `p95 <= 14 MiB` was proposed before the budget
  existed (as "the bound is not the typical case"); beside this encoder it fails by construction, and satisfying
  it would mean spending the budget less purposefully, not making anything better.
- What the amendment does not say: that the output is readable. Grey q45 (105 pages) and grey q60 (217 pages) and
  RGB q60 (229 pages) were encoded but never OCR'd. T5, T6 and T7 — which need a measurement reader — were the gates
  for that, and the 2026-12-09 campaign measured them on Mistral OCR 4 (T5 p95 20.78 s / max 60.15 s, T6 50/50 within
  4.5 MB, T7 max $0.004047 a page; `RECEIPT-1b-campaign-2026-12-09.md`).
- Where the evidence lives: `RECEIPT-1b-v2.md` §4 (per-gate verdicts) and §6.1 (the p95 conflict), §5 (per-cell
  table), §9 (artifacts) in the campaign workspace; the raw `report-v2.json` / `report-v3.json` beside it. The
  amendment is a change to this runbook and to `ceiling-stage-1b-measure.mjs` and its test; it changes no
  threshold that was measured and held.

**T7 is amended to `<= $0.0045` per page (amended 2026-12-09, on the founder's delegation).** Production's reader
became Mistral OCR 4 on 2026-12-09 (`TAVONEL_OCR_PROVIDER=mistral`, worker version `6f14502d`), and it bills per page:
**$4 per 1,000 pages** with `include_blocks` — RTR-12's measured "plan and billed" rate — not per GPU second. The old
`$0.002` clause was 5% of the $0.04 standard page price for a per-second reader and no Mistral page can meet it; the
amended clause accepts the reader's $0.004 and leaves $0.0005 for the CDR's measured share. The evaluator takes
`--ocr-usd-per-page 0.004` in place of `--gpu-usd-per-second`; without the flag the per-second model is unchanged, so the
RunPod receipts still read as they were. What this does not say: that $0.004 is a good price for the product (it is 10%
of a standard page, against 5% before) — that is a pricing decision beside the gate, noted here so it is not hidden in a
number.

**Why T3 is bounded by 60 s and not the CDR's request timeout.** The production call path is worker -> CDR, and the worker aborts that
request after 60 s (`sanitize.ts` and `text-layer-shadow.ts`, `AbortSignal.timeout(60_000)`; pinned to
`WORKER_CDR_ABORT_SECONDS` in `ceiling-stage-1b-measure.mjs` by `intake-ceiling-cross-tree.test.ts`). An abort is a
`RetryableError`; the queue redelivers (`max_retries` 10 in `wrangler.jsonc`), each retry re-posting the whole
source, then the message goes to the dead-letter queue: accepted, paid, dropped. A render of 61-120 s therefore
passes a direct CDR timing against the CDR's old 120 s timeout and still ends in the DLQ, which is why 84 s / 120 s was
the wrong bound. T3 states the direct-call proxy with a 10% margin for the 25 MiB upload and the response that a
direct call does not pay (the margin is proposed, not measured); T3b is the arbiter, observed by running the same
cells through the measurement Worker, and a single abort fails it. Both are UNCALIBRATED.

Since 2026-12-15 the customer path's abort (`sanitize.ts`) is 280 s (`CUSTOMER_PATH_CDR_ABORT_SECONDS`; 110 s before
this change, 60 s before #434) and the CDR Cloud Run request timeout is 300 s (`service.yaml` `timeoutSeconds`,
`CDR_CLOUD_RUN_TIMEOUT_SECONDS`; was 120 s), both pinned by `intake-ceiling-cross-tree.test.ts`, which also asserts the
20 s margin. cand-053 (87 pages, 41.9 MiB output) took 109.4 s and 91.5 s in the two-pass ladder, at the old 110 s edge. The
Cloud Run timeout must be live before the worker with the 280 s abort is deployed. The stage-1b gate above is deliberately left at 60 s (it was measured against it; `text-layer-shadow.ts` also stays 60 s).

p50 and p95 are reported per cell; with 5 repeats a p95 is the maximum, so a cell's p95 is not a stable estimate
and the proposal is to read it as "worst of five". That rule is why the output size is gated only at its maximum and
its p50 is printed beside it as context: the output budget fills the bound on purpose, and the five repeats of a
cell are five fixtures, not five samples of one distribution. `ceiling-stage-1b-measure.mjs evaluate` returns pass, fail or
`not_measured` per row and "pass" overall only if every row was measured and held. A per-cell observation (CDR peak
memory, worker memory, worker CDR aborts) counts only when **every** cell has one: an observation for some cells fails
that row and names the cells that are missing. Every run must also have a CDR answer and, on a 200, a complete OCR
read, or `everyRunObserved` fails.

## Release order, with rollback for each step

Record every rollback id in the campaign ledger **before** the step. Receiving side first where the chain has one.
A step that fails stops the sequence.

0. Measure (above); independent review of the receipts and of the flip PR. The constant stays 0 until step 6. **Done
   for the CDR half** (2026-12-08: T1 50/50, T2 max 17.43 MiB, T3 p95 23.7 s, T4 sampled, T9 413 by name —
   `RECEIPT-1b-v2.md`). **Measured since:** T3b (50 runs, 0 aborted CDR requests), and on 2026-12-09 one campaign
   closed T5-T8 and the 50-run matrix (`RECEIPT-1b-campaign-2026-12-09.md`): T4 17.3% of 4 GiB, T5 p95 20.78 s /
   max 60.15 s, T6 50/50 within 4.5 MB, T7 max $0.004047 a page against the amended $0.0045, T8 0 memory-limit
   errors in 5 runs per cell, T9 25 MiB accepted and +1 B refused by name. **Still open:** G1 (the founder's corpus). The receiver side and the
   credential check are ready — Cloudflare is reachable through the operator PC's logged-in `wrangler` OAuth
   session (account `b74ca1a71497588b939c11b7614ff39d`, scopes include `workers_scripts:write`), and that session
   lists the Worker `tavonel-foundation-cdr` (version `6a5c38ef`), the bucket `tavonel-saas-foundation-quarantine`
   and the queues `foundation-quarantine-created` / `-dead-letter`; a measurement Worker needs its own name and its
   own bucket. Call time is spent only with the founder's spend step: the OCR half is under $2 (calc), the
   measurement CDR about $0.5 per campaign (calc).
1. **Worker.** `wrangler versions upload` with var `TAVONEL_INTAKE_CEILING_STAGE=1b`, check bindings, promote.
   Until the CDR moves, a 5-25 MiB source is refused by the CDR with a named 413 (fail closed).
   Rollback: `wrangler versions deploy <previous>@100%`.
2. **CDR.** New Cloud Run revision from `quarantine-sidecar/cdr-cloudrun` with the same env **and
   `TAVONEL_CDR_OUTPUT_BUDGET=1`**; verify `/health` shows `intakeCeilingStage: "1b"` and
   `outputBudgetBytes: 18874368`, and run the T9 boundary pair. Without the switch the revision renders the same
   lossless Flate output T2 was measured to fail (31-128+ MiB); the 2026-12-08 re-measurement passed only with it.
   Rollback: send traffic to the previous revision.
3. **Reader.** Since 2026-12-09 the Foundation worker reads through Mistral OCR 4 (`TAVONEL_OCR_PROVIDER=mistral`,
   worker version `6f14502d` at 100%, rollback `590158df`), so the RunPod GPU reader below is no longer on the live
   path; it stays deployed and unchanged as the fallback and still refuses `1b` at boot by design. Verify, once, that
   one 18 MiB sanitized PDF still reads end to end (measured 2026-12-09: whole document 9.34 s, 454 KB answer; 8-page
   ranges 9.56 s / 12.30 s). If T2 fails and the output bound is raised, the reader's input bound moves with it and
   the RunPod endpoint becomes a real release with its own rollback.
4. **Migration** `20261206010000_intake_ceiling_stage_1b.sql`, **applied as late as possible: after steps 0-3 and
   immediately before step 6, never "early to get it out of the way".** Independent review, rebuild the `_unchecked`
   body from `pg_get_functiondef` on production and stop on any difference from the file, hosted `db-rehearsal`
   green, then apply through the Supabase connector. The file is one transaction (`begin;` ... `commit;`), so
   the byte CHECK is never absent. It is behaviour-neutral until step 6, but not harmless in the meantime: before it,
   the database is a second fence at 5 MiB behind the application route; after it, the database admits 25 MiB while
   the route still refuses above 5 MiB, so a future service-role caller or an application regression is no longer
   caught at 5 MiB. Today the route is the RPC's only caller, and the RPC is `service_role`-only. Rollback:
   `supabase/drafts/rollback-20261206010000-intake-ceiling-stage-1b.sql` (refuses while an admission above 5 MiB
   exists), and record the removed schema version. If the migration body bytes ever change, regenerate and re-verify
   the pgTAP md5 pins (`dd766bf3...` for the new body, `968fafde...` for the old one) and the rollback draft.
5. **Fresh-account check at stage 0** (nothing should have changed): 5 MiB + 1 still refused with the 413 and its
   named limit.
6. **Constant flip**, last and alone: `INTAKE_CEILING_STAGE = "1b"`, the assertions in
   `intake-ceiling-cross-tree.test.ts` that pin 0, the source-agent literals
   (`nextjs/public/developer/tavonel-source-agent.py` and its `channel.json` hash, a published asset), and
   `source-agent-operations.md`, **and the local bridge's own copies of the 5 MiB**: `nextjs/bridge/tavonel-bridge.py`
   `MAX_FILE_BYTES` (read and skip at the sites that use it), the sentence "larger than the 5 MiB a single file may
   be" in `nextjs/bridge/quote.py`, `nextjs/bridge/RELEASE_NOTES.md`, and `quarantine-sidecar/cdr-cloudrun/README.md`.
   The bridge is a published, independently versioned tool that cannot import `shared/intakeCeiling.ts`; it keeps
   refusing 5-25 MiB files locally, with the old sentence, until it is republished (fail closed, but the visible "5
   MiB" the stage exists to remove). `MAX_FILE_BYTES` is pinned to the active stage by
   `intake-ceiling-cross-tree.test.ts`, and so is the quote sentence, so the flip build fails until both move.
   One Foundation build (billable: batch). Rollback: constant back to 0 first, then the processors only if needed, then
   the migration (see the rollback order below). This is the opposite order from RELEASE_ORDER.md's stage-1 rollback, on purpose:
   at stage 1 a processor ahead of intake processes 81-200 pages under an "80 pages" notice, but at 1b the pages
   did not move, so "processors 1b, intake 0" only means processors that would admit more than intake ever sends.
   The other mixed state ("intake 1b, processors 0") is the accepted-then-refused one.

**Rollback order is the reverse: constant, then processors, then migration**, with the stage-0 check (5 MiB + 1 refused
with the same 413 and named limit, 80 pages the same) repeated after **each** step. The migration goes last only if no
admission above 5 MiB exists; its rollback draft refuses otherwise.

7. Post-flip proof on a fresh account: a 25 MiB image-heavy PDF end to end; watch the DLQ, CDR 5xx, RunPod spend and
   the compile 413 rate for the first day.

## Not verified here

T5-T8 and the 50-run matrix behind them, measured on 2026-12-09 (`RECEIPT-1b-campaign-2026-12-09.md`): the
campaign ran its own measurement CDR and its own measurement Worker (OCR included, text-layer shadow in its
production state, 5 runs per cell) over 50 synthetic documents in 10 cells x 5 variants, and G1, which needs a
corpus this environment does not have. T3b has since been measured (50 runs, 0 aborted CDR requests). Live
production settings have since been read: the Cloud Run service `tavonel-cdr-validation-0909` serves
`00004-qsb` at 100% with no `TAVONEL_INTAKE_CEILING_STAGE` and no `TAVONEL_CDR_OUTPUT_BUDGET` in its container
env, and `/health` answers without `intakeCeilingStage`/`outputBudgetBytes` — stage 0, budget off. The Cloudflare
Worker `tavonel-foundation-cdr` serves version `6f14502d` (2026-12-09, `TAVONEL_OCR_PROVIDER=mistral`; rollback
`590158df`) with no `TAVONEL_INTAKE_CEILING_STAGE` binding — stage 0. Still unverified: the Worker's live
vars and secrets, the RunPod release, production's migration head, Cloud Run's streaming classification of
`FileResponse`, peak memory anywhere, the target-corpus distribution (G1), Vercel function memory at 25 MiB,
upload on a slow link, whether processing stops when claimed pages differ from actual pages before OCR (the page
count at intake is the browser's claim), and the hosted `db-rehearsal` result of the migration and the edited
pgTAP files.

## Reader choice for the slow documents: Mistral OCR 4 (`TAVONEL_OCR_PROVIDER=mistral`)

> Current state: Mistral (`mistral-ocr-4-1`, Zero Data Retention on) is the sole production OCR path. The RunPod
> figures in this runbook are measurements of the legacy reader.

The measurements above decided the reader, not only the ceiling. On the 18 MB / 80-page refined PDF the RunPod
reader answered 9 of 10 ranges in 7.4-31.2 s and then returned **502 at 34.0 s**; on the halftone/photo document
**every** range was 502 and the endpoint stopped answering `/ping` (Part 3 receipt, §4). Waiting longer is not a
fix: the load balancer cuts the request before the 85 s reader budget, and a wedged worker answers nothing at all.
W36-08 had already made `Mistral OCR 4` the only admitted paid reader on the degraded stratum that these documents
are (RTR-12: degraded recall 0.8997 against RapidOCR's 0.1113, $0.00703 per trusted page).

`quarantine-sidecar/foundation-cdr-worker/src/mistral-ocr.ts` answers the same `/v1/ocr` contract from Mistral when
`TAVONEL_OCR_PROVIDER=mistral` and a dashboard-only `MISTRAL_API_KEY` are set; unset/`reader` leaves the RunPod path
unchanged. It sends the sanitized PDF once, inline, to `/v1/ocr` with `include_blocks` (no `/v1/files` upload or
delete since 2026-12-21), and
serves every range of that dispatch from the one answer, so an 80-page source is one page charge instead of ten.
Each block becomes one region (pixel corners to `bbox1000`, the block's own confidence, `authority: "unknown"`);
markdown without blocks becomes one whole-page region; a page with neither is `no_text`.

Measured 2026-12-09 through that adapter deployed as a measurement-only Worker (deleted after measuring) with the
same request the foundation worker sends, on synthetic image-only fixtures that are the CDR-output shape:

| request (18,874,368 B, 80 pages, text rendered) | HTTP | Worker total | answer |
|---|---|---|---|
| range `0-8` | 200 | 9.56 s | pageCount 80, 8/8 pages `ok`, 40 regions, 27 KB |
| range `72-80` | 200 | 12.30 s | clamped at the document, 40 regions |
| whole document | 200 | 9.34 s | pageCount 80, 505 regions, 178,252 chars, 454 KB |
| halftone noise, range `0-8` | 422 | 12.69 s | `OCR found no text on any page` (refused, not written empty) |

A 422 here is the worker's own `OCR_HTTP_REJECTED` semantics: a document nobody can read is parked for a person,
not billed as a read.

**Not proven by this:** OCR quality on real customer scans (the fixtures are synthetic), a 25 MiB source through
the CDR and the reader together (the reader's input is the 18 MiB CDR output, which is what was measured), the
Mistral-to-Cloudflare egress time from the production region on a slow link, and any compile-side threshold. The
provider also sends sanitized page images to a third party, which is a customer-data decision this runbook does
not make; the switch stays off until that decision exists.
