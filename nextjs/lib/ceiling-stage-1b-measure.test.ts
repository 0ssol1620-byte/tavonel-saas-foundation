import { describe, expect, it } from "vitest";
import { MATRIX, THRESHOLDS, cells, evaluate, percentile, planText, runCount } from "../scripts/ceiling-stage-1b-measure.mjs";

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
    expect(missing).toEqual(["cdrPeakMemoryUtilization", "workerMemoryExceededRuns", "boundaryProbe"]);
  });

  it("fails a CDR output above the 18 MiB bound, and names the threshold", () => {
    const result = evaluate(fullRun((cell, run) => (cell.id === "25MiB-80p" && run === 0 ? { cdr: { httpStatus: 200, seconds: 30, outputBytes: 18 * MIB + 1 } } : {})));
    expect(result.overall).toBe("fail");
    expect(result.verdicts.find((v: { id: string }) => v.id === "cdrOutputBytesMax")?.status).toBe("fail");
  });

  it("fails a CDR refusal inside the ceiling and a slow run", () => {
    const refused = evaluate(fullRun((cell, run) => (cell.id === "10MiB-20p" && run === 1 ? { cdr: { httpStatus: 413, seconds: 1 } } : {})));
    expect(refused.verdicts.find((v: { id: string }) => v.id === "cdrSuccessRate")?.status).toBe("fail");
    const slow = evaluate(fullRun((cell) => (cell.id === "25MiB-80p" ? { cdr: { httpStatus: 200, seconds: 121, outputBytes: MIB } } : {})));
    expect(slow.verdicts.find((v: { id: string }) => v.id === "cdrSecondsMax")?.status).toBe("fail");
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

  it("does not count a short matrix or an unmapped document as a pass", () => {
    const { report, manifest, observations } = fullRun();
    const short = evaluate({ report: { documents: report.documents.slice(1) }, manifest, observations });
    expect(short.verdicts.find((v: { id: string }) => v.id === "matrixComplete")?.status).toBe("fail");
    expect(short.overall).toBe("fail");
    const unmapped = evaluate({ report, manifest: manifest.slice(1), observations });
    expect(unmapped.verdicts.find((v: { id: string }) => v.id === "matrixComplete")?.status).toBe("fail");
  });
});
