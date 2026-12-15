import { describe, expect, it } from "vitest";
import { CDR_ABORT_MARGIN_SECONDS, CDR_CLOUD_RUN_TIMEOUT_SECONDS, CDR_OUTPUT_BUDGET_BYTES, CUSTOMER_PATH_CDR_ABORT_SECONDS, MATRIX, THRESHOLDS, WORKER_CDR_ABORT_SECONDS, cells, evaluate, percentile, planText, runCount } from "../scripts/ceiling-stage-1b-measure.mjs";

/*
  The evaluator of the stage-1b measurement plan (docs/runbooks/CEILING_STAGE_1B_MEASUREMENT.md).
  It is exercised here on fabricated reports only: nothing in this file is a measurement, and the
  thresholds it checks are proposed and uncalibrated.
*/

const MIB = 1024 * 1024;

function documentFor(cell: { id: string; mib: number; pages: number }, run: number, over: Record<string, unknown> = {}) {
  return {
    sourceBytes: cell.mib * MIB, sourceSha256: `sha256:${cell.id}-${run}`, pages: cell.pages,
    cdr: { httpStatus: 200, seconds: 30, outputBytes: 9 * MIB },
    ocr: { complete: true, seconds: 60, ranges: [{ range: "0-8", httpStatus: 200, seconds: 20, answerBytes: 200_000 }] },
    ...over,
  };
}

function fullRun(over: (cell: { id: string }, run: number) => Record<string, unknown> = () => ({})) {
  const docs: ReturnType<typeof documentFor>[] = [];
  const manifest: { sha256: string; cell: string }[] = [];
  for (const cell of cells()) {
    for (let run = 0; run < MATRIX.repeats; run++) {
      const doc = documentFor(cell, run, over(cell, run));
      docs.push(doc);
      manifest.push({ sha256: doc.sourceSha256, cell: cell.id });
    }
  }
  const observations = {
    cdrPeakMemoryUtilization: Object.fromEntries(cells().map((cell) => [cell.id, 0.5])),
    workerMemoryExceeded: Object.fromEntries(cells().map((cell) => [cell.id, 0])),
    workerCdrAborts: Object.fromEntries(cells().map((cell) => [cell.id, 0])),
    workerTextLayerFirst: "off",
    boundary: { exactAccepted: true, plusOneRefused413: true },
  };
  return { report: { documents: docs }, manifest, observations };
}

describe("stage 1b measurement plan", () => {
  it("is 10 cells (3 sizes x 3 page counts and the 5 MiB / 80 page control) of 5 runs each", () => {
    expect(cells()).toHaveLength(10);
    expect(cells().filter((cell) => cell.control)).toEqual([{ id: "5MiB-80p", mib: 5, pages: 80, control: true }]);
    expect(runCount()).toBe(50);
    expect(Math.max(...MATRIX.pages)).toBe(80);
    expect(Math.max(...MATRIX.sizesMiB)).toBe(25);
  });

  it("says in its own output that the thresholds are uncalibrated", () => {
    expect(THRESHOLDS.uncalibrated).toBe(true);
    expect(planText().uncalibrated).toBe(true);
    expect(evaluate(fullRun()).uncalibrated).toBe(true);
  });

  it("uses nearest-rank percentiles and none for no data", () => {
    expect(percentile([], 0.95)).toBeNull();
    expect(percentile([1, 2, 3, 4, 5], 0.5)).toBe(3);
    expect(percentile([1, 2, 3, 4, 5], 0.95)).toBe(5);
  });
});

describe("stage 1b evaluation", () => {
  it("passes only when every threshold was measured and held", () => {
    const result = evaluate(fullRun());
    expect(result.verdicts.filter((v: { status: string }) => v.status !== "pass")).toEqual([]);
    expect(result.overall).toBe("pass");
  });

  it("is incomplete, never pass, with no observations (memory and the boundary probe are not in a report)", () => {
    const { report, manifest } = fullRun();
    const result = evaluate({ report, manifest });
    expect(result.overall).toBe("incomplete");
    const missing = result.verdicts.filter((v: { status: string }) => v.status === "not_measured").map((v: { id: string }) => v.id);
    expect(missing).toEqual(["cdrPeakMemoryUtilization", "workerCdrAbortRuns", "workerMemoryExceededRuns", "boundaryProbe"]);
  });

  it("fails a CDR output above the 18 MiB bound, and names the threshold", () => {
    const result = evaluate(fullRun((cell, run) => (cell.id === "25MiB-80p" && run === 0 ? { cdr: { httpStatus: 200, seconds: 30, outputBytes: 18 * MIB + 1 } } : {})));
    expect(result.overall).toBe("fail");
    expect(result.verdicts.find((v: { id: string }) => v.id === "cdrOutputBytesMax")?.status).toBe("fail");
  });

  it("states T2 as max at the output budget together with T1 50/50, and no p95 byte clause", () => {
    // The founder delegated this on 2026-12-08: the output budget spends up to its bound page by page, so a
    // p95 under the bound contradicts the design and the withdrawn clause must not return.
    expect(CDR_OUTPUT_BUDGET_BYTES).toBe(18 * MIB);
    expect(CDR_OUTPUT_BUDGET_BYTES).toBe(18_874_368);
    expect(THRESHOLDS.cdrOutputBytesMax.limit).toBe(CDR_OUTPUT_BUDGET_BYTES);
    expect(THRESHOLDS).not.toHaveProperty("cdrOutputBytesP95");
    const ids = evaluate(fullRun()).verdicts.map((v: { id: string }) => v.id);
    expect(ids).not.toContain("cdrOutputBytesP95");
  });

  it("passes the re-measured worst output (18,273,822 B) and fails one byte over the budget", () => {
    // 18,273,822 B = 17.43 MiB, the maximum of the 2026-12-08 re-measurement (50/50 runs 200).
    const remeasured = evaluate(fullRun((cell) => (cell.id === "25MiB-80p" ? { cdr: { httpStatus: 200, seconds: 25, outputBytes: 18_273_822 } } : {})));
    expect(remeasured.verdicts.find((v: { id: string }) => v.id === "cdrOutputBytesMax")?.status).toBe("pass");
    expect(remeasured.overall).toBe("pass");
    const over = evaluate(fullRun((cell) => (cell.id === "25MiB-80p" ? { cdr: { httpStatus: 200, seconds: 25, outputBytes: CDR_OUTPUT_BUDGET_BYTES + 1 } } : {})));
    expect(over.verdicts.find((v: { id: string }) => v.id === "cdrOutputBytesMax")?.status).toBe("fail");
    expect(over.overall).toBe("fail");
  });

  it("fails T1 on a single refusal, so 49 of 50 is not the 50/50 the amendment asks for", () => {
    const one = evaluate(fullRun((cell, run) => (cell.id === "25MiB-80p" && run === 4 ? { cdr: { httpStatus: 422, seconds: 21 } } : {})));
    const t1 = one.verdicts.find((v: { id: string }) => v.id === "cdrSuccessRate");
    expect(t1?.status).toBe("fail");
    expect(t1?.detail).toBe("49/50 runs");
    expect(one.overall).toBe("fail");
  });

  it("fails a CDR refusal inside the ceiling and a slow run", () => {
    const refused = evaluate(fullRun((cell, run) => (cell.id === "10MiB-20p" && run === 1 ? { cdr: { httpStatus: 413, seconds: 1 } } : {})));
    expect(refused.verdicts.find((v: { id: string }) => v.id === "cdrSuccessRate")?.status).toBe("fail");
    const slow = evaluate(fullRun((cell) => (cell.id === "25MiB-80p" ? { cdr: { httpStatus: 200, seconds: 121, outputBytes: MIB } } : {})));
    expect(slow.verdicts.find((v: { id: string }) => v.id === "cdrSecondsMax")?.status).toBe("fail");
  });

  it("bounds the CDR render by the worker's 60 s abort, not the CDR's 300 s: a 61 s render cannot pass", () => {
    expect(WORKER_CDR_ABORT_SECONDS).toBe(60);
    expect(THRESHOLDS.cdrSecondsMax.limit).toBeLessThan(WORKER_CDR_ABORT_SECONDS);
    expect(THRESHOLDS.cdrSecondsP95.limit).toBeLessThan(THRESHOLDS.cdrSecondsMax.limit);
    // 84 s p95 / 120 s max were the thresholds before: a 61 s render passed them and was DLQ'd in production.
    const sixtyOne = evaluate(fullRun((cell) => (cell.id === "25MiB-80p" ? { cdr: { httpStatus: 200, seconds: 61, outputBytes: MIB } } : {})));
    expect(sixtyOne.verdicts.find((v: { id: string }) => v.id === "cdrSecondsMax")?.status).toBe("fail");
    expect(sixtyOne.overall).toBe("fail");
    const base = fullRun();
    const aborted = evaluate({ ...base, observations: { ...base.observations, workerCdrAborts: { ...base.observations.workerCdrAborts, "25MiB-80p": 1 } } });
    expect(aborted.verdicts.find((v: { id: string }) => v.id === "workerCdrAbortRuns")?.status).toBe("fail");
  });

  it("keeps the 1b gate on the 60 s abort while the customer path aborts at 280 s, 20 s inside Cloud Run's 300 s", () => {
    expect(CUSTOMER_PATH_CDR_ABORT_SECONDS).toBe(280);
    expect(CDR_CLOUD_RUN_TIMEOUT_SECONDS).toBe(300);
    expect(CDR_ABORT_MARGIN_SECONDS).toBe(20);
    expect(CUSTOMER_PATH_CDR_ABORT_SECONDS).toBeLessThanOrEqual(CDR_CLOUD_RUN_TIMEOUT_SECONDS - CDR_ABORT_MARGIN_SECONDS);
    expect(CUSTOMER_PATH_CDR_ABORT_SECONDS).toBeGreaterThan(WORKER_CDR_ABORT_SECONDS);
  });

  it("fails, not passes, when a per-cell observation covers only some cells or the shadow flag is unstated", () => {
    const base = fullRun();
    const partial = { ...base.observations.cdrPeakMemoryUtilization } as Record<string, number>;
    delete partial["25MiB-80p"];
    const one = evaluate({ ...base, observations: { ...base.observations, cdrPeakMemoryUtilization: partial } });
    const peak = one.verdicts.find((v: { id: string }) => v.id === "cdrPeakMemoryUtilization");
    expect(peak?.status).toBe("fail");
    expect(peak?.detail).toContain("25MiB-80p");
    expect(one.overall).toBe("fail");
    const single = evaluate({ ...base, observations: { ...base.observations, workerMemoryExceeded: { "25MiB-80p": 0 } } });
    expect(single.verdicts.find((v: { id: string }) => v.id === "workerMemoryExceededRuns")?.status).toBe("fail");
    const noFlag = evaluate({ ...base, observations: { ...base.observations, workerTextLayerFirst: undefined } });
    expect(noFlag.verdicts.find((v: { id: string }) => v.id === "workerMemoryExceededRuns")?.status).toBe("fail");
    expect(noFlag.overall).toBe("fail");
  });

  it("fails a run that has no complete OCR read, so the matrix is observed end to end", () => {
    const result = evaluate(fullRun((cell, run) => (cell.id === "15MiB-50p" && run === 2 ? { ocr: undefined } : {})));
    expect(result.verdicts.find((v: { id: string }) => v.id === "everyRunObserved")?.status).toBe("fail");
    expect(result.overall).toBe("fail");
  });

  it("fails the boundary probe, a worker memory error and a cost over the line", () => {
    const base = fullRun();
    const probe = evaluate({ ...base, observations: { ...base.observations, boundary: { exactAccepted: true, plusOneRefused413: false } } });
    expect(probe.verdicts.find((v: { id: string }) => v.id === "boundaryProbe")?.status).toBe("fail");
    const worker = evaluate({ ...base, observations: { ...base.observations, workerMemoryExceeded: { "25MiB-80p": 1 } } });
    expect(worker.verdicts.find((v: { id: string }) => v.id === "workerMemoryExceededRuns")?.status).toBe("fail");
    const dear = evaluate(fullRun(() => ({ ocr: { complete: true, seconds: 1000, ranges: [{ seconds: 20, answerBytes: 1 }] } })));
    expect(dear.verdicts.find((v: { id: string }) => v.id === "costPerPageUsdMax")?.status).toBe("fail");
  });

  it("prices a per-page reader at its own rate, and keeps the per-second model when no page rate is given", () => {
    // Mistral OCR 4 bills per page ($0.004, RTR-12): a 1,000 s read costs the same as a 10 s one, so the
    // GPU seconds below must not be priced. The clause carries $0.0005 for the CDR on top.
    const rates = { cdr: 0.00016, gpu: 0.00031, ocrPerPage: 0.004 };
    const slowRead = { ocr: { complete: true, seconds: 1000, ranges: [{ range: "0-8", httpStatus: 200, seconds: 20, answerBytes: 200_000 }] } };
    const perPage = evaluate({ ...fullRun(() => slowRead), rates });
    expect(perPage.verdicts.find((v: { id: string }) => v.id === "costPerPageUsdMax")?.status).toBe("pass");
    expect(perPage.verdicts.find((v: { id: string }) => v.id === "costPerPageUsdMax")?.detail).toContain("reader 0.004/page");
    // The same 1,000 s read on the per-second (RunPod) model is over the line, as before.
    const perSecond = evaluate({ ...fullRun(() => slowRead), rates: { cdr: 0.00016, gpu: 0.00031 } });
    expect(perSecond.verdicts.find((v: { id: string }) => v.id === "costPerPageUsdMax")?.status).toBe("fail");
    // 120 s of CDR over the 20-page cell is $0.00096/page on top of $0.004: over $0.0045.
    const dearCdr = evaluate({ ...fullRun((cell) => (cell.id === "10MiB-20p" ? { cdr: { httpStatus: 200, seconds: 120, outputBytes: 9 * MIB } } : {})), rates });
    expect(dearCdr.verdicts.find((v: { id: string }) => v.id === "costPerPageUsdMax")?.status).toBe("fail");
    expect(THRESHOLDS.costPerPageUsdMax.limit).toBe(0.0045);
  });

  it("does not count a short matrix or an unmapped document as a pass", () => {
    const { report, manifest, observations } = fullRun();
    const short = evaluate({ report: { documents: report.documents.slice(1) }, manifest, observations });
    expect(short.verdicts.find((v: { id: string }) => v.id === "matrixComplete")?.status).toBe("fail");
    expect(short.overall).toBe("fail");
    const unmapped = evaluate({ report, manifest: manifest.slice(1), observations });
    expect(unmapped.verdicts.find((v: { id: string }) => v.id === "matrixComplete")?.status).toBe("fail");
  });
});
