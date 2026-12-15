#!/usr/bin/env node
/**
 * Stage "1b" (25 MiB / 80 pages) measurement plan and evaluator. WO-CEILING-2.
 *
 *   node scripts/ceiling-stage-1b-measure.mjs plan
 *   node scripts/ceiling-stage-1b-measure.mjs evaluate --report r.json --manifest m.json [--observations o.json]
 *       [--cdr-usd-per-second 0.00016] [--gpu-usd-per-second 0.00031] [--ocr-usd-per-page 0.004]
 *
 * observations.json: { cdrPeakMemoryUtilization: {cell: fraction}, workerMemoryExceeded: {cell: runs},
 *   workerCdrAborts: {cell: runs}, workerTextLayerFirst: "on"|"off", boundary: {exactAccepted, plusOneRefused413} }.
 * Each per-cell map needs every cell: a partial map fails and names the missing cells.
 *
 * This file measures nothing and calls no network. `plan` prints the matrix a person runs against a
 * ZERO-TRAFFIC measurement revision and measurement reader (never a production endpoint), with
 * quarantine-sidecar/cdr-cloudrun/measure_limits.py. `evaluate` reads that tool's report, a manifest
 * naming each fixture's matrix cell by sha256, and the observations only a person can take (Cloud Run
 * peak memory, Cloudflare isolate memory errors, the 25 MiB boundary probe), and says per proposed
 * threshold: pass, fail or not_measured. A threshold with no measurement is never a pass, and the
 * overall answer is "pass" only when every threshold was measured and held.
 *
 * Every threshold below is PROPOSED and UNCALIBRATED. None was derived from a corpus; they are
 * starting values for a reviewer to accept or change, written next to the reason for each.
 * Procedure and deploy order: docs/runbooks/CEILING_STAGE_1B_MEASUREMENT.md.
 *
 * T2 was amended on 2026-12-08 by the founder's delegation: it is `max <= 18 MiB` (exactly
 * `CDR_OUTPUT_BUDGET_BYTES`) together with T1's 50/50 HTTP 200, and the `p95 <= 14 MiB` clause
 * that stood beside it is withdrawn. The output budget exists to spend the bound page by page, so
 * a p95 under the bound contradicts its design; the re-measurement that showed it (max 18,273,822 B,
 * 50/50 runs 200, p95 17.43 MiB) is the evidence for the amendment. The evaluator reports the p50
 * of the outputs as context and gates only the maximum.
 *
 * T7 was amended on 2026-12-09 by the founder's delegation, when production's reader became Mistral
 * OCR 4 (`TAVONEL_OCR_PROVIDER=mistral`). A GPU reader billed per second could be priced from
 * `ocr.seconds`; Mistral bills per page — $4 per 1,000 pages with `include_blocks` (RTR-12, plan and
 * billed) — so the cost clause is stated at $0.004 per page and the evaluator takes
 * `--ocr-usd-per-page` in place of the GPU seconds. $0.004 is the reader's page; the clause is
 * $0.0045 with $0.0005 left for the CDR (a 60 s render over the 20-page cell is $0.00048/page), i.e. 11.25
 * percent of the $0.04 standard page price. The old $0.002 was 5 percent of a per-second reader and
 * no Mistral page could ever meet it.
 * Without the flag the old per-second model is unchanged, which is how the RunPod receipts are read.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The production call path bounds the CDR render, not the CDR's own 300 s request timeout: the worker
 * aborts its POST to the CDR after 60 s (foundation-cdr-worker src/sanitize.ts and
 * src/text-layer-shadow.ts, `AbortSignal.timeout(60_000)`; intake-ceiling-cross-tree.test.ts pins both
 * to this number). An abort is a RetryableError: the queue redelivers (max_retries 10 in wrangler.jsonc),
 * each retry re-posting the whole source, then the message goes to the dead-letter queue. A render that
 * takes 61-300 s therefore passes a direct CDR timing and still ends accepted-then-dropped, paid.
 * The timing thresholds below are derived from this number, not from service.yaml's 300 s.
 *
 * This is the stage-1b gate's number and it stays 60: the gate was measured and passed against it, and
 * raising it would loosen T3. text-layer-shadow.ts is still pinned to it. The CUSTOMER PATH's abort
 * (sanitize.ts) is `CUSTOMER_PATH_CDR_ABORT_SECONDS` below.
 */
export const WORKER_CDR_ABORT_SECONDS = 60;

/**
 * The customer path's abort of its CDR request (sanitize.ts `AbortSignal.timeout(280_000)`): a 40+ MiB
 * sanitized PDF is rendered (two-pass ladder: 91-109 s for cand-053) and downloaded inside it, so it is the
 * Cloud Run request timeout less a 20 s margin. intake-ceiling-cross-tree.test.ts pins sanitize.ts to this
 * number and service.yaml to CDR_CLOUD_RUN_TIMEOUT_SECONDS.
 */
export const CUSTOMER_PATH_CDR_ABORT_SECONDS = 280;

/** service.yaml `timeoutSeconds` of the CDR Cloud Run service (was 120). The abort above must stay CDR_ABORT_MARGIN_SECONDS below it. */
export const CDR_CLOUD_RUN_TIMEOUT_SECONDS = 300;
export const CDR_ABORT_MARGIN_SECONDS = 20;

export const MATRIX = Object.freeze({
  sizesMiB: Object.freeze([10, 15, 25]),
  pages: Object.freeze([20, 50, 80]),
  repeats: 5,
  // The stage-0 ceiling, measured the same way, so every number below has a same-condition baseline.
  controls: Object.freeze([{ mib: 5, pages: 80 }]),
});

/**
 * The CDR's output budget in bytes (18 MiB). It is the same number as `MAX_OUTPUT_BYTES` in
 * `quarantine-sidecar/cdr-cloudrun/app.py`, the reader's `MAX_INPUT_BYTES` and the worker's
 * `MAX_SANITIZED_BYTES`, and it is what `/health` reports as `outputBudgetBytes` on a revision with
 * `TAVONEL_CDR_OUTPUT_BUDGET=1`. T2 is stated against it exactly, not against an approximation of it.
 */
export const CDR_OUTPUT_BUDGET_BYTES = 18_874_368;

/** Proposed, uncalibrated. `limit` is in the unit named by `unit`. */
export const THRESHOLDS = Object.freeze({
  uncalibrated: true,
  // T1 and the byte clause below are one pair, as the founder delegated on 2026-12-08: 50/50 HTTP 200 and a
  // maximum at the output budget. There is no p95 byte clause any more, and `cdrOutputBytesP95` must not come
  // back: the output budget chooses, page by page, the most faithful encoding that fits "the remaining budget
  // divided by the pages remaining", so a document that can fill the bound does exactly that. On the
  // 2026-12-08 re-measurement (51 fixtures, budget on) 47 of 50 runs landed between 16.4 and 17.43 MiB and a
  // p95 of 14 MiB failed by construction, not because anything was wrong. See the runbook's T2 note.
  cdrSuccessRate: { limit: 1, unit: "fraction of runs, HTTP 200 (T1: 50 of 50)", why: "a refusal inside the ceiling is the accepted-then-dropped failure; the matrix is complete or this cannot pass, so 1 means every run" },
  cdrOutputBytesMax: { limit: CDR_OUTPUT_BUDGET_BYTES, unit: "bytes (T2: max at outputBudgetBytes)", why: "the CDR's output budget, the reader's MAX_INPUT_BYTES and the worker's MAX_SANITIZED_BYTES are 18 MiB = 18,874,368 B; over it the run is refused by name after it was paid for, and the budget spends up to it on purpose" },
  cdrSecondsP95: { limit: WORKER_CDR_ABORT_SECONDS * 0.7, unit: "seconds, CDR called directly", why: "70 percent of the worker's 60 s abort of its CDR request: the production call path, not service.yaml's 120 s" },
  cdrSecondsMax: { limit: WORKER_CDR_ABORT_SECONDS * 0.9, unit: "seconds, CDR called directly", why: "the 60 s abort minus a 10 percent margin for the 25 MiB upload and the response that a direct call does not pay; proposed, the margin is a guess" },
  workerCdrAbortRuns: { limit: 0, unit: "runs through the measurement Worker whose CDR request was aborted", why: "the production path itself: the direct timings above are a proxy, this is the arbiter, and it is observed once per cell" },
  cdrPeakMemoryUtilization: { limit: 0.8, unit: "fraction of 4 GiB, from Cloud Monitoring", why: "headroom under the container limit, concurrency 1" },
  ocrRangeSecondsP95: { limit: 60, unit: "seconds per 8-page range", why: "the wrangler.jsonc sizing keeps a range plus a 30 s cold start under 60 s" },
  ocrRangeSecondsMax: { limit: 85, unit: "seconds per range", why: "the per-range request bound in src/ocr.ts" },
  ocrAnswerBytesWithinCoreRequest: { limit: 0.95, unit: "fraction of runs with summed range answers <= 4.5 MB", why: "a proxy for ocr.json against the 4.5 MB Core request bound (core-runtime-v2.ts); the stored ocr.json is the real figure and should replace the proxy" },
  costPerPageUsdMax: { limit: 0.0045, unit: "USD per page, CDR seconds plus the reader's billed page (Mistral OCR 4: $0.004/page)", why: "amended 2026-12-09 with the founder's delegation: the mistral reader bills per page, not per GPU second, and $0.004 is the rate RTR-12 measured (plan and billed); the remaining $0.0005 is the CDR share (a 60 s render over the 20-page cell at $0.00016/s is $0.00048/page), so the clause is 11.25 percent of the 4 units x $0.01 standard page price" },
  workerMemoryExceededRuns: { limit: 0, unit: "runs reporting a Worker memory-limit error, observed once per cell, with the text-layer shadow flag in its production state", why: "the 128 MB isolate holds the source for the whole run, a Blob copy for the CDR request, the sanitized response and, with the shadow on, a second 25 MiB Blob and FormData (runbook arithmetic)" },
  boundaryProbe: { limit: true, unit: "25 MiB accepted and 25 MiB + 1 refused 413 by name, on the measurement CDR", why: "the ceiling is exactly the number written down" },
});

const cellId = (mib, pages) => `${mib}MiB-${pages}p`;

export function cells() {
  const grid = MATRIX.sizesMiB.flatMap((mib) => MATRIX.pages.map((pages) => ({ id: cellId(mib, pages), mib, pages, control: false })));
  return [...grid, ...MATRIX.controls.map(({ mib, pages }) => ({ id: cellId(mib, pages), mib, pages, control: true }))];
}

export const runCount = () => cells().length * MATRIX.repeats;

/** Nearest-rank percentile; null for no data. */
export function percentile(values, q) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
}

/**
 * A per-cell observation counts only when every matrix cell has one: an observation for some cells is a
 * failure that names the missing ones, never a pass on the cells that were looked at.
 */
function perCell(map, test) {
  const values = map && typeof map === "object" ? map : {};
  const missing = cells().map((cell) => cell.id).filter((id) => !Number.isFinite(values[id]));
  const seen = Object.keys(values).length;
  if (seen === 0) return { status: "not_measured", detail: "no observation" };
  if (missing.length > 0) return { status: "fail", detail: `not observed for: ${missing.join(", ")}` };
  return { status: Object.values(values).every(test) ? "pass" : "fail", detail: JSON.stringify(values) };
}
const perCellVerdict = (id, map, test) => ({ id, ...perCell(map, test) });

const verdict = (id, measured, passed, detail) => ({ id, status: measured ? (passed ? "pass" : "fail") : "not_measured", detail });

/**
 * report: measure_limits.py output (documents[]); manifest: [{ sha256, cell }];
 * observations: { cdrPeakMemoryUtilization?: { [cell]: fraction }, workerMemoryExceeded?: { [cell]: runs },
 *                 boundary?: { exactAccepted: boolean, plusOneRefused413: boolean } }.
 */
/** @type {{ cdr: number, gpu: number, ocrPerPage?: number | null }} */
const DEFAULT_RATES = { cdr: 0.00016, gpu: 0.00031, ocrPerPage: null };

export function evaluate({ report, manifest, observations = {}, rates = DEFAULT_RATES }) {
  const cellOf = new Map(manifest.map((entry) => [entry.sha256, entry.cell]));
  const knownCells = new Set(cells().map((cell) => cell.id));
  const runs = report.documents.map((doc) => ({ doc, cell: cellOf.get(doc.sourceSha256) ?? null }));
  const unmapped = runs.filter((run) => run.cell === null || !knownCells.has(run.cell)).length;
  const T = THRESHOLDS;
  const mapped = runs.filter((run) => run.cell !== null && knownCells.has(run.cell));
  const have = (cell) => mapped.filter((run) => run.cell === cell.id).length;
  const missingRuns = cells().filter((cell) => have(cell) < MATRIX.repeats).map((cell) => `${cell.id}: ${have(cell)}/${MATRIX.repeats}`);

  const ok = mapped.filter((run) => run.doc.cdr?.httpStatus === 200);
  const outputs = ok.map((run) => run.doc.cdr.outputBytes).filter(Number.isFinite);
  const cdrSeconds = mapped.map((run) => run.doc.cdr?.seconds).filter(Number.isFinite);
  const ranges = ok.flatMap((run) => run.doc.ocr?.ranges ?? []);
  const rangeSeconds = ranges.map((range) => range.seconds).filter(Number.isFinite);
  const withOcr = ok.filter((run) => run.doc.ocr?.complete === true);
  const answerSum = (run) => run.doc.ocr.ranges.reduce((total, range) => total + (range.answerBytes ?? 0), 0);
  // T7's reader term: a per-page reader (Mistral OCR 4) is priced per page; a per-second reader
  // (the RunPod GPU endpoint) keeps the ledger's GPU second rate. Never both.
  const perPage = Number.isFinite(rates.ocrPerPage) && rates.ocrPerPage > 0;
  const readerCost = (run) => perPage ? run.doc.pages * rates.ocrPerPage : run.doc.ocr.seconds * rates.gpu;
  const costs = withOcr.filter((run) => Number.isInteger(run.doc.pages) && run.doc.pages > 0)
    .map((run) => (run.doc.cdr.seconds * rates.cdr + readerCost(run)) / run.doc.pages);

  const boundary = observations.boundary;
  const flag = observations.workerTextLayerFirst;
  const shadowStated = flag === "on" || flag === "off";
  // Every run must have been observed end to end: a CDR answer, and for a 200 a complete OCR read.
  const unobserved = mapped.filter((run) => !Number.isFinite(run.doc.cdr?.httpStatus)
    || (run.doc.cdr.httpStatus === 200 && !(run.doc.ocr?.complete === true && Array.isArray(run.doc.ocr.ranges) && run.doc.ocr.ranges.length > 0 && Number.isInteger(run.doc.pages)))).length;
  const memory = perCell(observations.workerMemoryExceeded, (n) => n <= T.workerMemoryExceededRuns.limit);
  const complete = missingRuns.length === 0 && unmapped === 0;

  const verdicts = [
    verdict("matrixComplete", true, complete, complete ? `${mapped.length} runs` : `unmapped ${unmapped}; short: ${missingRuns.join(", ")}`),
    verdict("cdrSuccessRate", mapped.length > 0, ok.length / Math.max(1, mapped.length) >= T.cdrSuccessRate.limit, `${ok.length}/${mapped.length} runs`),
    verdict("cdrOutputBytesMax", outputs.length > 0, Math.max(...outputs) <= T.cdrOutputBytesMax.limit, `max ${Math.max(...outputs)} of ${outputs.length} outputs, p50 ${percentile(outputs, 0.5)} (reported, not gated: the budget fills to the bound by design)`),
    verdict("cdrSecondsP95", cdrSeconds.length > 0, percentile(cdrSeconds, 0.95) <= T.cdrSecondsP95.limit, `p50 ${percentile(cdrSeconds, 0.5)} p95 ${percentile(cdrSeconds, 0.95)} of ${cdrSeconds.length} runs`),
    verdict("cdrSecondsMax", cdrSeconds.length > 0, Math.max(...cdrSeconds) <= T.cdrSecondsMax.limit, `max ${Math.max(...cdrSeconds)}`),
    verdict("everyRunObserved", true, unobserved === 0, `${unobserved} of ${mapped.length} runs lack a CDR answer or, on a 200, a complete OCR read`),
    perCellVerdict("cdrPeakMemoryUtilization", observations.cdrPeakMemoryUtilization, (v) => v <= T.cdrPeakMemoryUtilization.limit),
    perCellVerdict("workerCdrAbortRuns", observations.workerCdrAborts, (n) => n <= T.workerCdrAbortRuns.limit),
    verdict("ocrRangeSecondsP95", rangeSeconds.length > 0, percentile(rangeSeconds, 0.95) <= T.ocrRangeSecondsP95.limit, `p50 ${percentile(rangeSeconds, 0.5)} p95 ${percentile(rangeSeconds, 0.95)} of ${rangeSeconds.length} ranges`),
    verdict("ocrRangeSecondsMax", rangeSeconds.length > 0, Math.max(...rangeSeconds) <= T.ocrRangeSecondsMax.limit, `max ${Math.max(...rangeSeconds)}`),
    verdict("ocrAnswerBytesWithinCoreRequest", withOcr.length > 0,
      withOcr.filter((run) => answerSum(run) <= 4.5e6).length / Math.max(1, withOcr.length) >= T.ocrAnswerBytesWithinCoreRequest.limit,
      `${withOcr.filter((run) => answerSum(run) <= 4.5e6).length}/${withOcr.length} runs`),
    verdict("costPerPageUsdMax", costs.length > 0, Math.max(...costs) <= T.costPerPageUsdMax.limit, `max ${Math.max(...costs)} over ${costs.length} runs, ${perPage ? `cdr ${rates.cdr}/s + reader ${rates.ocrPerPage}/page` : `cdr ${rates.cdr}/s gpu ${rates.gpu}/s`} (calc, not a receipt)`),
    { id: "workerMemoryExceededRuns", ...(memory.status !== "not_measured" && !shadowStated
      ? { status: "fail", detail: `observations.workerTextLayerFirst must be "on" or "off" (the shadow's production state); ${memory.detail}` } : memory) },
    verdict("boundaryProbe", boundary !== undefined, boundary?.exactAccepted === true && boundary?.plusOneRefused413 === true, JSON.stringify(boundary ?? null)),
  ];
  const overall = verdicts.some((v) => v.status === "fail") ? "fail" : verdicts.every((v) => v.status === "pass") ? "pass" : "incomplete";
  return {
    uncalibrated: true,
    note: "Proposed thresholds, not calibrated against any corpus. A pass here is not the founder's decision to flip INTAKE_CEILING_STAGE.",
    overall, verdicts, runs: mapped.length,
  };
}

export function planText() {
  return {
    stage: "1b (25 MiB, 80 pages)",
    uncalibrated: true,
    cells: cells(),
    repeatsPerCell: MATRIX.repeats,
    documentRuns: runCount(),
    thresholds: THRESHOLDS,
    commands: [
      "TAVONEL_CDR_HMAC=... TAVONEL_CDR_ID_TOKEN=... python quarantine-sidecar/cdr-cloudrun/measure_limits.py --cdr-url https://<zero-traffic-measurement-revision>/v1/disarm --out cdr-only.json <fixtures>   # CDR only, no paid OCR",
      "... same, with --ocr-url <measurement reader> --allow-paid-ocr (TAVONEL_OCR_HMAC, RUNPOD_API_KEY)   # paid GPU seconds: a founder-delegated spend under USD 100",
      "node nextjs/scripts/ceiling-stage-1b-measure.mjs evaluate --report cdr-and-ocr.json --manifest manifest.json --observations observations.json",
    ],
  };
}

function arg(argv, name) {
  const at = argv.indexOf(name);
  return at >= 0 ? argv[at + 1] : undefined;
}

export function main(argv) {
  const [command] = argv;
  if (command === "plan") {
    console.log(JSON.stringify(planText(), null, 2));
    return 0;
  }
  if (command === "evaluate") {
    const read = (name) => JSON.parse(readFileSync(arg(argv, name) ?? (() => { throw new Error(`${name} is required`); })(), "utf8"));
    const optional = arg(argv, "--observations");
    const result = evaluate({
      report: read("--report"), manifest: read("--manifest"),
      observations: optional ? JSON.parse(readFileSync(optional, "utf8")) : {},
      rates: {
        cdr: Number(arg(argv, "--cdr-usd-per-second") ?? 0.00016),
        gpu: Number(arg(argv, "--gpu-usd-per-second") ?? 0.00031),
        ocrPerPage: arg(argv, "--ocr-usd-per-page") === undefined ? null : Number(arg(argv, "--ocr-usd-per-page")),
      },
    });
    console.log(JSON.stringify(result, null, 2));
    return result.overall === "pass" ? 0 : 1;
  }
  console.error("usage: ceiling-stage-1b-measure.mjs plan | evaluate --report r.json --manifest m.json [--observations o.json]");
  return 2;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main(process.argv.slice(2)));
