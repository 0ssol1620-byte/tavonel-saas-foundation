import { describe, expect, it } from "vitest";
import { bufferSource, probePdf, type ByteSource } from "./pdf-probe";
import { buildPdf, type PdfSpec as Spec } from "./pdf-fixtures";

const bytes = (text: string) => Buffer.from(text, "latin1");

const UPPER = 80;
const probe = (spec: Spec, budget = {}) => probePdf(bufferSource(buildPdf(spec)), { upperBoundPages: UPPER, budget });

describe("probePdf counting", () => {
  it("counts a classic page tree that agrees with its own /Count", async () => {
    expect(await probe({ pages: 3 })).toMatchObject({ status: "counted", pages: 3, basis: "page_tree_walked" });
  });

  it("counts pages stored in a FlateDecode object stream", async () => {
    expect(await probe({ pages: 5, objectStream: true })).toMatchObject({ status: "counted", pages: 5 });
  });

  it("finds a marker that straddles a chunk boundary", async () => {
    for (const chunkBytes of [7, 13, 41, 64]) {
      expect(await probe({ pages: 4 }, { chunkBytes }), String(chunkBytes)).toMatchObject({ status: "counted", pages: 4 });
    }
  });

  it("lets a later definition of an object win, as an incremental update does", async () => {
    const base = buildPdf({ pages: 2 }).toString("latin1");
    const update = `2 0 obj\n<< /Type /Pages /Kids [10 0 R 11 0 R 12 0 R] /Count 3 >>\nendobj\n12 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n`;
    const text = base.replace(/startxref[\s\S]*$/, "") + update;
    const startxref = text.indexOf("xref");
    const patched = `${text}startxref\n${startxref}\n%%EOF\n`;
    expect(await probePdf(bufferSource(bytes(patched)), { upperBoundPages: UPPER })).toMatchObject({ status: "counted", pages: 3 });
  });
});

describe("probePdf says unknown rather than guess", () => {
  it("does not believe a /Count that disagrees with the leaves, and keeps the leaves as the lower bound", async () => {
    const result = await probe({ pages: 3, count: 10_000_000 });
    expect(result).toMatchObject({ status: "unknown", reason: "COUNT_MISMATCH", lowerBound: 3, upperBound: UPPER });
  });

  it("does not believe a /Count that undercounts", async () => {
    expect(await probe({ pages: 6, count: 2 })).toMatchObject({ status: "unknown", reason: "COUNT_MISMATCH", lowerBound: 6 });
  });

  it("names a cyclic page tree", async () => {
    expect(await probe({ pages: 2, cyclic: true, count: 3 })).toMatchObject({ status: "unknown", reason: "PAGE_TREE_CYCLIC" });
  });

  it("names a kid nobody defined", async () => {
    expect(await probe({ pages: 2, missingKid: true, count: 3 })).toMatchObject({ status: "unknown", reason: "PAGE_TREE_INCOMPLETE" });
  });

  it("stops at the depth bound", async () => {
    expect(await probe({ pages: 1, depth: 10 }, { maxTreeDepth: 4 })).toMatchObject({ status: "unknown", reason: "PAGE_TREE_TOO_DEEP" });
    expect(await probe({ pages: 1, depth: 10 })).toMatchObject({ status: "counted", pages: 1 });
  });

  it("calls a file with no end marker truncated", async () => {
    expect(await probe({ pages: 3, noEof: true })).toMatchObject({ status: "unknown", reason: "TRUNCATED_FILE" });
  });

  it("reports a missing startxref and one that points nowhere", async () => {
    expect(await probe({ pages: 3, startxref: "missing" })).toMatchObject({ status: "unknown", reason: "XREF_MISSING" });
    expect(await probe({ pages: 3, startxref: "bad" })).toMatchObject({ status: "unknown", reason: "XREF_OFFSET_INVALID" });
  });

  it("reports an object stream it cannot inflate as the reason the tree is incomplete", async () => {
    expect(await probe({ pages: 3, objectStream: "corrupt" })).toMatchObject({ status: "unknown", reason: "OBJECT_STREAM_UNSUPPORTED" });
  });

  it("does not inflate past its bound (a decompression bomb ends as unknown, not as a crash)", async () => {
    const result = await probe({ pages: 3, objectStream: "bomb" }, { maxInflatedPerStream: 100_000 });
    expect(result).toMatchObject({ status: "unknown", reason: "OBJECT_STREAM_UNSUPPORTED" });
  });

  it("ends as unknown, with the budget as the reason, when the file is larger than the scan budget", async () => {
    expect(await probe({ pages: 3 }, { maxScanBytes: 100 })).toMatchObject({ status: "unknown", reason: "SCAN_BUDGET_EXHAUSTED", upperBound: UPPER });
  });

  it("ends as unknown when the time budget is spent", async () => {
    let clock = 0;
    const result = await probePdf(bufferSource(buildPdf({ pages: 50 })), {
      upperBoundPages: UPPER,
      budget: { chunkBytes: 16, maxMillis: 50 },
      now: () => (clock += 10),
    });
    expect(result).toMatchObject({ status: "unknown", reason: "TIME_BUDGET_EXHAUSTED" });
  });

  it("refuses when even the lower bound is over the upper bound", async () => {
    expect(await probe({ pages: 5, count: 99 }, {})).toMatchObject({ status: "unknown" });
    const over = await probePdf(bufferSource(buildPdf({ pages: 5, count: 99 })), { upperBoundPages: 4 });
    expect(over).toMatchObject({ status: "refused", code: "PAGES_EXCEED_BOUND" });
  });

  it("does not track an unbounded number of objects", async () => {
    expect(await probe({ pages: 30 }, { maxTrackedObjects: 5 })).toMatchObject({ status: "unknown", reason: "TOO_MANY_OBJECTS" });
  });
});

describe("probePdf refuses what it must", () => {
  it("refuses an /Encrypt in the trailer and in an xref stream", async () => {
    expect(await probe({ pages: 3, encrypt: "trailer" })).toMatchObject({ status: "refused", code: "ENCRYPTED_SOURCE" });
    expect(await probe({ pages: 3, objectStream: true, encrypt: "xrefstream" })).toMatchObject({ status: "refused", code: "ENCRYPTED_SOURCE" });
  });

  it("refuses a file that is not a PDF and an empty one", async () => {
    expect(await probePdf(bufferSource(bytes("PK\u0003\u0004 not a pdf")), { upperBoundPages: UPPER })).toMatchObject({ status: "refused", code: "NOT_A_PDF" });
    expect(await probePdf(bufferSource(new Uint8Array(0)), { upperBoundPages: UPPER })).toMatchObject({ status: "refused", code: "EMPTY_SOURCE" });
  });

  it("reports an unreadable source as an operational failure, not a verdict on the document", async () => {
    const failing: ByteSource = { size: 5000, read: async () => { throw new Error("socket closed"); } };
    expect(await probePdf(failing, { upperBoundPages: UPPER })).toMatchObject({ status: "read_failed" });
    const failsLater: ByteSource = {
      size: buildPdf({ pages: 3 }).length,
      read: (() => { let calls = 0; const whole = buildPdf({ pages: 3 }); return async (s: number, e: number) => { if ((calls += 1) > 3) throw new Error("late"); return whole.subarray(s, e); }; })(),
    };
    expect(await probePdf(failsLater, { upperBoundPages: UPPER })).toMatchObject({ status: "read_failed" });
  });

  it("never reads more than the budget plus its head, tail and xref probes", async () => {
    const whole = buildPdf({ pages: 40 });
    let read = 0;
    const source: ByteSource = { size: whole.length, read: async (s, e) => { const out = whole.subarray(s, e); read += out.length; return out; } };
    await probePdf(source, { upperBoundPages: UPPER, budget: { maxScanBytes: 200, chunkBytes: 64 } });
    expect(read).toBeLessThanOrEqual(200 + 1024 + 4096 + 32);
  });
});
