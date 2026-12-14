/**
 * The size a source has to be under for this deployment to actually process it.
 *
 * The number was written down three times in three trees and drifted: intake admitted 250 MiB
 * (`nextjs/lib/r2-presign.ts`), the Cloudflare CDR worker refused above 5 MiB
 * (`quarantine-sidecar/foundation-cdr-worker/src/keys.ts`) and the Cloud Run rasterizer refused
 * above 5 MiB and 80 pages (`quarantine-sidecar/cdr-cloudrun/app.py`). Everything in between was
 * accepted, stored, billed and then dropped with nothing to show for it.
 *
 * So the ceiling lives here, once, and every party that has an opinion about it reads this file:
 * the capability route that admits an upload, the worker that reads the bytes, the capability
 * manifest `/sources` renders, and migration 0051's CHECK on `requested_bytes`.
 *
 * Two rules for changing a number below:
 *
 *   1. `PROCESSING_CEILING` is a *measurement of the deployed processors*, not a target. Raising
 *      it without raising `MAX_INPUT_BYTES` in `app.py` and `MAX_SOURCE_BYTES` in the worker
 *      re-creates exactly the failure this file exists to remove.
 *   2. The page ceiling cannot be checked at intake, because intake deliberately never decodes
 *      the document. It is disclosed rather than enforced, which is why it appears in
 *      `knownLimitations` and in the refusal a customer reads, and not in an admission check.
 *   3. The processors restate these numbers in trees that cannot import this file: the worker's
 *      `MAX_SOURCE_BYTES` and its OCR result page bound (`src/ocr.ts`), the rasterizer's
 *      `MAX_INPUT_BYTES` and `MAX_PAGES`, and the GPU reader's `MAX_PAGES`. The bounds sized
 *      against an 80-page source sit beside them: the rasterizer's `MAX_OUTPUT_BYTES`, the GPU
 *      reader's `MAX_INPUT_BYTES`, and the worker's OCR text, region and stored `ocr.json` bounds.
 *      `nextjs/lib/intake-ceiling-cross-tree.test.ts` reads every one of them as text and fails
 *      when one disagrees, so changing any of them is a change to that test too.
 */

/** Bytes the Cloudflare worker will read (`src/keys.ts` MAX_SOURCE_BYTES). */
const WORKER_MAX_SOURCE_BYTES = 5 * 1024 * 1024;
/** Bytes the Cloud Run rasterizer will accept (`app.py` MAX_INPUT_BYTES). */
const CDR_MAX_INPUT_BYTES = 5 * 1024 * 1024;
/** Pages the Cloud Run rasterizer will render (`app.py` MAX_PAGES). */
const CDR_MAX_PAGES = 80;

/*
  D1 stage 1 (PROGRAM-2026-11-04 §4.D, "단계 1: 25 MiB / 200쪽"). The same three copies for a
  processor deployed with TAVONEL_INTAKE_CEILING_STAGE=1: worker `STAGE_1_MAX_SOURCE_BYTES`,
  rasterizer `STAGE_1_MAX_INPUT_BYTES` / `STAGE_1_MAX_PAGES`. §4.D calls the numbers measurements,
  not targets. Intake has read these since WO-CEILING-3 (2026-12-14, `INTAKE_CEILING_STAGE` below),
  and no stage-1 gate was measured at 81-200 pages first: the numbers are §4.D's, not a measurement.
*/
const WORKER_STAGE_1_MAX_SOURCE_BYTES = 25 * 1024 * 1024;
const CDR_STAGE_1_MAX_INPUT_BYTES = 25 * 1024 * 1024;
const CDR_STAGE_1_MAX_PAGES = 200;

/*
  Stage "1b": 25 MiB / 80 pages, the bytes-only stage (WO-CEILING-2). Real PDFs with images are
  10-50 MB, and the compile reads that bind the page count are unchanged (Core request 4.5 MB,
  9 MB OCR read per compile), so pages stay at the stage-0 80 while bytes take stage 1's 25 MiB.
  It has no private copies of its own: bytes are the stage-1 copies above, pages are
  `CDR_MAX_PAGES`. Every bound downstream of the ceiling (the 18 MiB sanitized PDF, the reader's
  input, the OCR text, region and `ocr.json` bounds) stays the stage-0 bound, because the pages
  did not move. That is NOT a measurement that a 25 MiB image-heavy source renders under 18 MiB:
  the CDR re-renders pages to an image-only PDF whose size follows the page content. What follows
  from the code is only a ceiling on the raw bytes: the 80,000,000 px render budget is at most
  240,000,000 B of RGB, 12.7 times 18 MiB, so 18 MiB holds only if Flate compresses the document
  better than 12.7:1 and is a refusal bound, not a guarantee. Gate T2 of the runbook is the arbiter
  and, if it does not hold, the first number to revisit. It is
  named "1b" so stages 0 and 1 keep their numbers. Inactive until measured:
  docs/runbooks/CEILING_STAGE_1B_MEASUREMENT.md.
*/

/**
 * The worker's stored `ocr.json` bound for an 80-page source (`src/ocr.ts` STAGE_0_OCR_BOUNDS
 * persistedBytes), and the compile's read bound with it (#189). Every other stage's bound is this
 * one per page times its page ceiling: derived, not measured.
 */
const OCR_JSON_BYTES_FOR_80_PAGES = 24 * 1024 * 1024;

export const INTAKE_CEILING_STAGES = {
  0: { maxSourceBytes: Math.min(WORKER_MAX_SOURCE_BYTES, CDR_MAX_INPUT_BYTES), maxSourcePages: CDR_MAX_PAGES },
  1: { maxSourceBytes: Math.min(WORKER_STAGE_1_MAX_SOURCE_BYTES, CDR_STAGE_1_MAX_INPUT_BYTES), maxSourcePages: CDR_STAGE_1_MAX_PAGES },
  "1b": { maxSourceBytes: Math.min(WORKER_STAGE_1_MAX_SOURCE_BYTES, CDR_STAGE_1_MAX_INPUT_BYTES), maxSourcePages: CDR_MAX_PAGES },
} as const;

export type IntakeCeilingStage = keyof typeof INTAKE_CEILING_STAGES;

/**
 * The stage intake admits. A code constant, not an environment flag, so `/sources`, the pricing
 * page and the refusal a customer reads are one build's numbers on server and client alike
 * (§4.D: "한도는 flag가 아니라 코드 상수(측정값)다").
 *
 * Flips only after the processors and the admission CHECKs are ahead of it (RELEASE_ORDER.md,
 * "W2-D"): raising it before them is the accepted-then-dropped failure this file exists to prevent.
 *
 * WO-CEILING-2, 2026-12-09: `"1b"` (25 MiB, 80 pages), the bytes-only stage. What is measured and
 * held (docs/runbooks/CEILING_STAGE_1B_MEASUREMENT.md, PR #303, `RECEIPT-1b-campaign-2026-12-09.md`):
 * T1 50/50 HTTP 200, T2 max 18,274,816 B with the CDR output budget on, T3 p95 15.43 s, T3b 0 aborted
 * CDR requests over 50 runs, T4 17.3% of 4 GiB, T5 p95 20.78 s / max 60.15 s against 60 s / 85 s, T6
 * 50/50 answers within 4.5 MB, T7 max $0.004047 a page against the amended $0.0045, T8 0 memory-limit
 * errors in 5 runs per cell, T9 25 MiB accepted and +1 B refused by name — a 10-cell x 5-variant matrix
 * of 50 synthetic documents through the worker (Mistral OCR 4), 70 direct CDR calls. What is still open,
 * and does not block the flip: G1 (what share of the founder's 10-50 MB PDFs fits in 25 MiB / 80 pages;
 * the corpus has not been supplied). The migration `20261206010000_intake_ceiling_stage_1b.sql` is applied
 * immediately before this constant moves, never earlier: between the two, the database admits 25 MiB while
 * the route still refuses above 5 MiB, so a service-role caller is no longer fenced at 5 MiB.
 *
 * WO-CEILING-3, 2026-12-14: stage `1` (25 MiB, 200 pages), an owner decision. The stage is raised for the
 * Jev benchmark window, whose corpus holds sources of 81-200 pages. Per the release order the
 * processors were moved ahead of this constant: the worker var, the CDR stage-1 revision and the
 * RunPod reader's TAVONEL_OCR_MAX_PAGES. Behaviour for 81-200-page sources is UNMEASURED end to end:
 * the 1b receipt above measured 80 pages only, and no receipt shows what intake, the CDR, the worker
 * and the compile do with a 101-page source or a 200-page one. Nothing here is a measured claim at
 * those page counts; the stage is a deployment-wide switch, not a per-workspace one.
 */
export const INTAKE_CEILING_STAGE: IntakeCeilingStage = 1;

/** Everything a stage decides, under the names this module exports for the active stage. */
export function intakeCeilingFor(stage: IntakeCeilingStage) {
  const ceiling = INTAKE_CEILING_STAGES[stage];
  const mib = ceiling.maxSourceBytes / (1024 * 1024);
  return {
    PROCESSING_CEILING: ceiling,
    PROCESSING_CEILING_MIB: mib,
    /*
      The same two ceilings as manifest tokens, so `/sources` and a refusal cannot drift apart.
      `words()` in the capability table renders a token by replacing underscores with spaces, so
      these read as sentences in the Known limitations column.
    */
    PROCESSING_CEILING_LIMITATIONS: [
      `at_most_${mib}_mib_per_source`,
      `at_most_${ceiling.maxSourcePages}_pages_per_source`,
    ] as const,
    /** One sentence a customer can act on. Used by the refusal copy and the typed 413. */
    PROCESSING_CEILING_SENTENCE:
      `TAVONEL processes sources up to ${mib} MB and ${ceiling.maxSourcePages} pages.`,
    /*
      How long the capability route's presigned PUT stays valid, in seconds: 300 s at 5 MiB, and
      the same 43 KiB/s upload floor scaled with the ceiling (1,500 s at 25 MiB). It is derived
      here for the same reason the byte ceiling is: the browser's own transfer budget
      (`UPLOAD_TIMEOUT_MS` in `nextjs/lib/upload-transfer.ts`) is two attempts at that floor, and a
      window shorter than the budget would start the retry against an already-expired URL. The
      capability route signs with this number and the browser restates it, so both move together.
    */
    PRESIGNED_PUT_WINDOW_SECONDS: (ceiling.maxSourceBytes / (5 * 1024 * 1024)) * 300,
    /** The largest `ocr.json` the worker stores for this stage, and so the compile's read bound. */
    OCR_JSON_MAX_BYTES: (OCR_JSON_BYTES_FOR_80_PAGES / 80) * ceiling.maxSourcePages,
  };
}

const ACTIVE = intakeCeilingFor(INTAKE_CEILING_STAGE);

export const PROCESSING_CEILING = ACTIVE.PROCESSING_CEILING;
export const PROCESSING_CEILING_MIB = ACTIVE.PROCESSING_CEILING_MIB;
export const PROCESSING_CEILING_LIMITATIONS = ACTIVE.PROCESSING_CEILING_LIMITATIONS;
export const PROCESSING_CEILING_SENTENCE = ACTIVE.PROCESSING_CEILING_SENTENCE;
export const OCR_JSON_MAX_BYTES = ACTIVE.OCR_JSON_MAX_BYTES;
export const PRESIGNED_PUT_WINDOW_SECONDS = ACTIVE.PRESIGNED_PUT_WINDOW_SECONDS;
