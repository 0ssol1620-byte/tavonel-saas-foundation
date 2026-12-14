import { describe, expect, it } from "vitest";
import { INTAKE_CEILING_STAGE, INTAKE_CEILING_STAGES } from "../../../shared/intakeCeiling";
import { planLargeDocumentAdmission } from "../operations-p0";
import { bufferSource, probePdf, type PdfProbe } from "./pdf-probe";
import { buildPdf } from "./pdf-fixtures";
import {
  assemblePartManifest,
  cutSource,
  divideRange,
  estimatedPagesPerPart,
  initialRanges,
  isOperationalSplitCode,
  originalPage,
  partLimitsFor,
  partLimitsForName,
  reconcilePageCounts,
  type CutAnswer,
  type MeasuredPart,
  type PartRange,
  type SourceFacts,
} from "./parts";

const MIB = 1024 * 1024;
const HEX = (n: number) => n.toString(16).padStart(64, "0");
const SOURCE_SHA = HEX(0xabc);
const facts = (pages: number, bytes: number, stage: SourceFacts["stage"] = 0): SourceFacts => ({ pages, bytes, stage });

/** A service whose parts weigh `bytesPerPage` each, so a range is oversize exactly when the stage says it is. */
function service(bytesPerPage: number, stage: SourceFacts["stage"] = 0) {
  const calls: PartRange[] = [];
  const cut = async (range: PartRange): Promise<CutAnswer> => {
    calls.push(range);
    const pages = range.end0 - range.first0;
    const bytes = pages * bytesPerPage;
    const limits = partLimitsFor(stage);
    if (bytes > limits.maxBytes) return { ok: false, code: pages === 1 ? "PART_PAGE_TOO_HEAVY" : "PART_OVERSIZE", bytes };
    return { ok: true, ...range, pages, bytes, sha256: HEX(range.first0 * 1000 + range.end0) };
  };
  return { cut, calls };
}

describe("part limits are the stage in force's, never a second copy", () => {
  it("equals the intake ceiling of every stage", () => {
    for (const stage of [0, 1, "1b"] as const) {
      expect(partLimitsFor(stage)).toEqual({ maxBytes: INTAKE_CEILING_STAGES[stage].maxSourceBytes, maxPages: INTAKE_CEILING_STAGES[stage].maxSourcePages });
    }
    expect(partLimitsFor(0)).toEqual({ maxBytes: 5 * MIB, maxPages: 80 });
    expect(partLimitsFor(1)).toEqual({ maxBytes: 25 * MIB, maxPages: 200 });
  });
  it("refuses a stage that does not exist by name", () => {
    expect(partLimitsForName("7")).toEqual({ ok: false, code: "SPLIT_STAGE_UNKNOWN" });
    expect(partLimitsForName("__proto__")).toEqual({ ok: false, code: "SPLIT_STAGE_UNKNOWN" });
    expect(partLimitsForName("1b")).toEqual({ maxBytes: 25 * MIB, maxPages: 80 });
  });
});

describe("initialRanges", () => {
  it("covers every page once, in order, within the stage's page limit", () => {
    const ranges = initialRanges(facts(1000, 100 * MIB), 80) as PartRange[];
    expect(ranges[0]).toEqual({ first0: 0, end0: 80 });
    expect(ranges.at(-1)).toEqual({ first0: 960, end0: 1000 });
    expect(ranges.length).toBe(13);
    ranges.forEach((range, index) => { expect(range.first0).toBe(index === 0 ? 0 : ranges[index - 1]!.end0); expect(range.end0 - range.first0).toBeLessThanOrEqual(80); });
  });
  it("never starts above the stage's page limit even when asked to", () => {
    const ranges = initialRanges(facts(400, 50 * MIB, 0), 500) as PartRange[];
    expect(Math.max(...ranges.map((r) => r.end0 - r.first0))).toBe(80);
  });
  it("refuses the policy's limits by name before any call", () => {
    expect(initialRanges(facts(10_001, 1 * MIB))).toMatchObject({ ok: false, code: "SOURCE_PAGE_COUNT_EXCEEDED" });
    expect(initialRanges(facts(10, 2 * 1024 * MIB + 1))).toMatchObject({ ok: false, code: "SOURCE_TOO_LARGE" });
    expect(initialRanges(facts(10_000, 1280 * MIB))).toMatchObject({ ok: false, code: "SPLIT_PART_LIMIT_EXCEEDED" });
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(initialRanges(facts(bad, MIB))).toMatchObject({ ok: false, code: "RANGE_INVALID" });
      expect(initialRanges(facts(10, bad))).toMatchObject({ ok: false, code: "RANGE_INVALID" });
    }
  });
  it("the 2 GiB / 10,000-page source needs stage 1 parts, which is finding F-1 stated as arithmetic", () => {
    expect(initialRanges(facts(10_000, 2048 * MIB, 0))).toMatchObject({ ok: false, code: "SPLIT_PART_LIMIT_EXCEEDED" });
    expect(initialRanges(facts(10_000, 2048 * MIB, 1))).toHaveLength(82); // DESIGN F-1: "about 82 parts"
  });
  it("agrees with the existing admission planner on the part count where both have an answer", () => {
    // The server planner carries the active stage's part caps (25 MiB / 200 pages at stage 1), so the client is
    // asked for the same stage: stage 0's 5 MiB parts would answer a different question.
    for (const [pages, mib] of [[3000, 300], [1000, 500], [10_000, 100]] as const) {
      const plan = planLargeDocumentAdmission({
        workspaceKey: "pilot-abc", documentId: "11111111-1111-4111-8111-111111111111", fileName: "a.pdf", mimeType: "application/pdf",
        byteSize: mib * MIB, pageCount: pages, sourceSha256: `sha256:${SOURCE_SHA}`,
      });
      if (!plan.ok) throw new Error(plan.code);
      expect(initialRanges(facts(pages, mib * MIB, INTAKE_CEILING_STAGE))).toHaveLength(plan.parts.length);
    }
  });
});

describe("estimatedPagesPerPart is a starting guess capped by the stage", () => {
  it("follows the average page weight and never exceeds the page limit", () => {
    expect(estimatedPagesPerPart(facts(1000, 500 * MIB))).toBe(10);
    expect(estimatedPagesPerPart(facts(100, 1 * MIB))).toBe(80);
    expect(estimatedPagesPerPart(facts(2, 100 * MIB))).toBe(1);
    expect(estimatedPagesPerPart(facts(0, 100))).toBe(1);
  });
});

describe("divideRange", () => {
  it("halves a range without losing or repeating a page and refuses a single page", () => {
    expect(divideRange({ first0: 0, end0: 5 })).toEqual([{ first0: 0, end0: 3 }, { first0: 3, end0: 5 }]);
    expect(divideRange({ first0: 7, end0: 9 })).toEqual([{ first0: 7, end0: 8 }, { first0: 8, end0: 9 }]);
    expect(divideRange({ first0: 4, end0: 5 })).toBeNull();
    expect(divideRange({ first0: 4, end0: 4 })).toBeNull();
  });
});

describe("cutSource", () => {
  it("measures every part and returns them in page order", async () => {
    const { cut, calls } = service(10_000);
    const result = await cutSource(facts(200, 2 * MIB), cut, 80);
    if (!result.ok) throw new Error(result.code);
    expect(result.parts.map((p) => [p.first0, p.end0])).toEqual([[0, 80], [80, 160], [160, 200]]);
    expect(result.calls).toBe(3);
    expect(calls).toHaveLength(3);
  });

  it("divides an oversize part again, down to parts that fit, and still covers every page once", async () => {
    // 200 KiB a page: 80 pages = 16 MiB (> 5 MiB), 40 = 8 MiB, 20 = 4 MiB fits.
    const { cut } = service(200 * 1024);
    const result = await cutSource(facts(160, 30 * MIB), cut, 80);
    if (!result.ok) throw new Error(result.code);
    expect(result.parts.every((p) => p.bytes <= 5 * MIB && p.pages <= 80)).toBe(true);
    expect(result.parts.map((p) => p.pages).reduce((a, b) => a + b, 0)).toBe(160);
    expect(assemblePartManifest({ sha256: SOURCE_SHA, bytes: 30 * MIB, pages: 160, stage: 0 }, result.parts).ok).toBe(true);
    expect(result.calls).toBeGreaterThan(2);
  });

  it("a single page heavier than the stage's bytes is a named refusal with its original page number", async () => {
    const heavy = async (range: PartRange): Promise<CutAnswer> =>
      range.first0 <= 41 && range.end0 > 41 ? { ok: false, code: range.end0 - range.first0 === 1 ? "PART_PAGE_TOO_HEAVY" : "PART_OVERSIZE", bytes: 9 * MIB }
        : { ok: true, ...range, pages: range.end0 - range.first0, bytes: 1000, sha256: HEX(range.first0) };
    const result = await cutSource(facts(100, 30 * MIB), heavy, 40);
    expect(result).toEqual({ ok: false, code: "PART_PAGE_TOO_HEAVY", detail: { firstPage: 42, bytes: 9 * MIB } });
  });

  it("stops a split whose parts would pass the part limit before it spends more calls", async () => {
    // 1 MiB a page at stage 0 is 4 pages a part: 2,000 pages is 500 parts.
    const { cut, calls } = service(MIB);
    const result = await cutSource(facts(2000, 2000 * MIB), cut, 4);
    expect(result).toMatchObject({ ok: false, code: "SPLIT_PART_LIMIT_EXCEEDED" });
    expect(calls).toHaveLength(0);
    const tight = service(MIB + 1);
    const grows = await cutSource(facts(1000, 1000 * MIB), tight.cut, 5);
    expect(grows).toMatchObject({ ok: false, code: "SPLIT_PART_LIMIT_EXCEEDED" });
    expect(tight.calls.length).toBeLessThanOrEqual(2 * 256);
  });

  it("returns a service refusal as it is and does not divide for any other code", async () => {
    for (const code of ["SOURCE_ENCRYPTED", "SOURCE_MALFORMED", "SPLIT_TIMEOUT", "SPLIT_CHILD_FAILED", "TRANSFER_FAILED", "SPLIT_UNAVAILABLE"] as const) {
      const calls: PartRange[] = [];
      const result = await cutSource(facts(160, 30 * MIB), async (range) => { calls.push(range); return { ok: false, code }; }, 80);
      expect(result).toEqual({ ok: false, code });
      expect(calls).toHaveLength(1);
    }
    expect(isOperationalSplitCode("TRANSFER_FAILED")).toBe(true);
    expect(isOperationalSplitCode("SPLIT_TIMEOUT")).toBe(false);
    expect(isOperationalSplitCode("SPLIT_CHILD_FAILED")).toBe(false);
  });

  it("never believes an answer that does not describe the range it was asked for", async () => {
    const lies: Record<string, (range: PartRange) => CutAnswer> = {
      "another range": (r) => ({ ok: true, first0: r.first0 + 1, end0: r.end0 + 1, pages: r.end0 - r.first0, bytes: 10, sha256: HEX(1) }),
      "a wrong page count": (r) => ({ ok: true, ...r, pages: r.end0 - r.first0 - 1, bytes: 10, sha256: HEX(1) }),
      "zero bytes": (r) => ({ ok: true, ...r, pages: r.end0 - r.first0, bytes: 0, sha256: HEX(1) }),
      "a bad digest": (r) => ({ ok: true, ...r, pages: r.end0 - r.first0, bytes: 10, sha256: "XYZ" }),
    };
    for (const [label, lie] of Object.entries(lies)) {
      expect(await cutSource(facts(100, 10 * MIB), async (r) => lie(r), 80), label).toEqual({ ok: false, code: "SPLIT_CHILD_FAILED" });
    }
  });

  it("refuses a part over the stage's bytes even when the service called it ok", async () => {
    const over = async (r: PartRange): Promise<CutAnswer> => ({ ok: true, ...r, pages: r.end0 - r.first0, bytes: 5 * MIB + 1, sha256: HEX(1) });
    expect(await cutSource(facts(10, 4 * MIB), over, 10)).toMatchObject({ ok: false, code: "PART_OVERSIZE" });
    const exact = async (r: PartRange): Promise<CutAnswer> => ({ ok: true, ...r, pages: r.end0 - r.first0, bytes: 5 * MIB, sha256: HEX(1) });
    expect(await cutSource(facts(10, 4 * MIB), exact, 10)).toMatchObject({ ok: true });
  });

  it("a stage 1 part may be 25 MiB and 200 pages where stage 0 may not", async () => {
    const { cut } = service(MIB / 2, 1);
    const result = await cutSource(facts(400, 200 * MIB, 1), cut, 50);
    if (!result.ok) throw new Error(result.code);
    expect(result.parts).toHaveLength(8);
    expect((await cutSource(facts(400, 200 * MIB, 0), service(MIB / 2, 0).cut, 50))).toMatchObject({ ok: true });
    expect(partLimitsFor(0).maxBytes).toBeLessThan(partLimitsFor(1).maxBytes);
  });
});

describe("assemblePartManifest", () => {
  const part = (first0: number, end0: number, bytes = 1000, sha = HEX(first0 + 1)): MeasuredPart => ({ first0, end0, pages: end0 - first0, bytes, sha256: sha });
  const source = { sha256: SOURCE_SHA, bytes: 10 * MIB, pages: 100, stage: 0 as const };

  it("numbers parts from 1 with original page numbers and the offset a citation needs", () => {
    const result = assemblePartManifest(source, [part(80, 100), part(0, 80)]);
    if (!result.ok) throw new Error(result.code);
    expect(result.manifest.parts).toEqual([
      { ordinal: 1, firstPage: 1, lastPage: 80, pageCount: 80, pageOffset: 0, bytes: 1000, sha256: HEX(1) },
      { ordinal: 2, firstPage: 81, lastPage: 100, pageCount: 20, pageOffset: 80, bytes: 1000, sha256: HEX(81) },
    ]);
    expect(originalPage(result.manifest.parts[1]!, 1)).toBe(81);
    expect(originalPage(result.manifest.parts[1]!, 20)).toBe(100);
  });

  it("refuses a gap, an overlap, a short list, a long list and an empty list", () => {
    const expectRefusal = (parts: MeasuredPart[], code: string) => expect(assemblePartManifest(source, parts)).toMatchObject({ ok: false, code });
    expectRefusal([part(0, 40), part(41, 100)], "SPLIT_PARTS_NOT_CONTIGUOUS");
    expectRefusal([part(0, 50), part(40, 100)], "SPLIT_PARTS_NOT_CONTIGUOUS");
    expectRefusal([part(0, 50), part(50, 99)], "SPLIT_PARTS_NOT_CONTIGUOUS");
    expectRefusal([part(1, 100)], "SPLIT_PARTS_NOT_CONTIGUOUS");
    expectRefusal([part(0, 50), part(50, 101)], "SPLIT_PARTS_NOT_CONTIGUOUS");
    expectRefusal([], "SPLIT_PARTS_NOT_CONTIGUOUS");
  });

  it("refuses a part over the stage's bytes or pages and a part whose count is not its range", () => {
    expect(assemblePartManifest(source, [part(0, 80, 5 * MIB + 1), part(80, 100)])).toMatchObject({ ok: false, code: "PART_OVERSIZE" });
    expect(assemblePartManifest(source, [part(0, 81), part(81, 100)])).toMatchObject({ ok: false, code: "PART_OVERSIZE" });
    expect(assemblePartManifest(source, [{ ...part(0, 100), pages: 99 }])).toMatchObject({ ok: false, code: "RANGE_INVALID" });
    expect(assemblePartManifest({ ...source, stage: 1 }, [part(0, 100, 20 * MIB)])).toMatchObject({ ok: true });
  });

  it("refuses malformed digests, bytes and more parts than the policy", () => {
    expect(assemblePartManifest(source, [part(0, 100, 1000, "ABC")])).toMatchObject({ ok: false, code: "SPLIT_CHILD_FAILED" });
    expect(assemblePartManifest(source, [part(0, 100, 0)])).toMatchObject({ ok: false, code: "SPLIT_CHILD_FAILED" });
    expect(assemblePartManifest({ ...source, sha256: "nope" }, [part(0, 100)])).toMatchObject({ ok: false, code: "RANGE_INVALID" });
    const many = Array.from({ length: 257 }, (_, i) => part(i, i + 1));
    expect(assemblePartManifest({ ...source, pages: 257 }, many)).toMatchObject({ ok: false, code: "SPLIT_PART_LIMIT_EXCEEDED" });
    expect(assemblePartManifest({ ...source, pages: 256 }, many.slice(0, 256))).toMatchObject({ ok: true });
  });

  it("originalPage is the inverse of the offset and never clamps", () => {
    const entry = { ordinal: 2, firstPage: 81, lastPage: 100, pageCount: 20, pageOffset: 80, bytes: 1, sha256: HEX(1) };
    for (const bad of [0, -1, 21, 1.5, Number.NaN]) expect(originalPage(entry, bad)).toBeNull();
  });
});

describe("reconcilePageCounts", () => {
  const unknown = (reason: Extract<PdfProbe, { status: "unknown" }>["reason"], lowerBound: number, upperBound: number): PdfProbe =>
    ({ status: "unknown", reason, lowerBound, upperBound, scannedBytes: 0 });

  it("agrees only when the independent probe counted the same number", () => {
    expect(reconcilePageCounts(7, { status: "counted", pages: 7, basis: "page_tree_walked", scannedBytes: 1 })).toEqual({ ok: true, basis: "probe_agrees" });
    expect(reconcilePageCounts(7, { status: "counted", pages: 8, basis: "page_tree_walked", scannedBytes: 1 })).toMatchObject({ ok: false, code: "SPLIT_PAGE_COUNT_DISAGREE" });
  });

  it("labels a probe that ran out of budget as undecided, never as an agreement, and refuses a count outside its bounds", () => {
    expect(reconcilePageCounts(7, unknown("SCAN_BUDGET_EXHAUSTED", 3, 80))).toEqual({ ok: true, basis: "probe_undecided" });
    expect(reconcilePageCounts(2, unknown("SCAN_BUDGET_EXHAUSTED", 3, 80))).toMatchObject({ ok: false, code: "SPLIT_PAGE_COUNT_DISAGREE" });
    expect(reconcilePageCounts(81, unknown("SCAN_BUDGET_EXHAUSTED", 3, 80))).toMatchObject({ ok: false, code: "SPLIT_PAGE_COUNT_DISAGREE" });
  });

  it("refuses when the probe says two readers could read the tree differently", () => {
    for (const reason of ["PAGE_TREE_CYCLIC", "PAGE_TREE_TOO_DEEP", "COUNT_MISMATCH", "XREF_MISMATCH", "PAGE_TREE_INVALID", "AMBIGUOUS_STRUCTURE", "OBJECTS_INSIDE_STREAM"] as const) {
      expect(reconcilePageCounts(3, unknown(reason, 3, 80)), reason).toMatchObject({ ok: false, code: "SPLIT_PAGE_COUNT_DISAGREE" });
    }
  });

  it("maps a probe refusal and a failed read to a named code", () => {
    expect(reconcilePageCounts(3, { status: "refused", code: "ENCRYPTED_SOURCE", scannedBytes: 0 })).toEqual({ ok: false, code: "SOURCE_ENCRYPTED" });
    expect(reconcilePageCounts(3, { status: "refused", code: "PAGES_EXCEED_BOUND", scannedBytes: 0 })).toEqual({ ok: false, code: "SOURCE_PAGE_COUNT_EXCEEDED" });
    expect(reconcilePageCounts(3, { status: "read_failed", scannedBytes: 0 })).toEqual({ ok: false, code: "SOURCE_PAGE_COUNT_UNVERIFIED" });
    expect(reconcilePageCounts(0, { status: "counted", pages: 0, basis: "page_tree_walked", scannedBytes: 0 })).toEqual({ ok: false, code: "SOURCE_PAGE_COUNT_UNVERIFIED" });
  });

  it("works on the real probe: a splitter that says three over a tree that lies about itself is refused, not agreed with", async () => {
    const real = (spec: Parameters<typeof buildPdf>[0]) => probePdf(bufferSource(buildPdf(spec)), { upperBoundPages: 80 });
    expect(reconcilePageCounts(3, await real({ pages: 3 }))).toEqual({ ok: true, basis: "probe_agrees" });
    // pdfium returns the true leaf count 3 for each of these (split_core tests record it); the probe does not agree.
    for (const [label, spec] of [["a /Count of 5", { pages: 3, count: 5 }], ["a /Count of ten million", { pages: 3, count: 10_000_000 }], ["a cyclic page tree", { pages: 3, cyclic: true }]] as const) {
      expect(reconcilePageCounts(3, await real(spec)), label).toMatchObject({ ok: false, code: "SPLIT_PAGE_COUNT_DISAGREE" });
    }
    // A pointer pdfium would repair is the probe's "unknown" with a budget-type reason, and is labelled undecided, not agreed.
    expect(reconcilePageCounts(3, await real({ pages: 3, startxref: "bad" }))).toEqual({ ok: true, basis: "probe_undecided" });
  });
});
