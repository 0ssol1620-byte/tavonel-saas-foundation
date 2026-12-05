import { describe, expect, it } from "vitest";
import { PROCESSING_CEILING } from "../../../shared/intakeCeiling";
import { SPLIT_POLICY } from "../intake/split-plan";
import { planLargeIntake, probeUpperBound, type PlanSource, type ProbeResult } from "./plan";

const PDF = "application/pdf";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const MIB = 1024 * 1024;
const counted = (pages: number): ProbeResult => ({ status: "counted", pages, basis: "page_tree_walked", scannedBytes: 1 });
const unknown = (bytes: number, reason: "COUNT_MISMATCH" | "SCAN_BUDGET_EXHAUSTED" = "COUNT_MISMATCH"): ProbeResult =>
  ({ status: "unknown", reason, lowerBound: 3, upperBound: probeUpperBound(bytes), scannedBytes: 1 });
const source = (id: string, patch: Partial<PlanSource>): PlanSource =>
  ({ id, name: `${id}.pdf`, mime: PDF, bytes: MIB, claimedPages: null, probe: counted(10), ...patch });
const plan = (sources: PlanSource[], splitterAvailable = false) => planLargeIntake(sources, { splitterAvailable });
const only = (sources: PlanSource[], splitterAvailable = false) => plan(sources, splitterAvailable).files[0]!;

describe("planLargeIntake: pages and their basis", () => {
  it("plans a counted PDF that fits, with the server's count and a comparison with the claim", () => {
    expect(only([source("a", { claimedPages: 10 })])).toMatchObject({
      disposition: "ready", pages: { basis: "server_counted", pages: 10 }, claimMatchesServer: true,
      quoteClaim: { claimedPages: 10, claimedBasis: "pdf_page_tree" },
    });
  });

  it("uses the server's count when the claim is wrong, and reports that it was wrong", () => {
    const planned = only([source("a", { claimedPages: 3, probe: counted(60) })]);
    expect(planned).toMatchObject({ disposition: "ready", pages: { basis: "server_counted", pages: 60 }, claimMatchesServer: false });
    expect(planned.quoteClaim.claimedPages).toBe(60);
  });

  it("quotes an unknown count within the byte ceiling at the processing ceiling's pages, and says it is unknown", () => {
    const planned = only([source("a", { bytes: 2 * MIB, probe: unknown(2 * MIB) })]);
    expect(planned).toMatchObject({
      disposition: "ready", pages: { basis: "unknown", reason: "COUNT_MISMATCH", lowerBound: 3, upperBound: PROCESSING_CEILING.maxSourcePages },
      quoteClaim: { claimedPages: null, claimedBasis: null },
    });
  });

  it("never takes a page count from a file's size", () => {
    const small = only([source("a", { bytes: 100, probe: unknown(100) })]);
    const large = only([source("b", { bytes: 4 * MIB, probe: unknown(4 * MIB) })]);
    expect(small.pages).toMatchObject({ upperBound: PROCESSING_CEILING.maxSourcePages });
    expect(large.pages).toMatchObject({ upperBound: PROCESSING_CEILING.maxSourcePages });
  });

  it("refuses an unknown count on a source too large to read in one piece, rather than reserve on a guess", () => {
    const bytes = 40 * MIB;
    const planned = only([source("a", { bytes, probe: unknown(bytes, "SCAN_BUDGET_EXHAUSTED") })]);
    expect(planned).toMatchObject({ disposition: "refused", refusal: { code: "PAGE_COUNT_UNKNOWN" }, pages: { basis: "unknown", upperBound: SPLIT_POLICY.splitSourceMaxPages } });
    expect(planned.refusal?.message).toContain("Nothing is reserved on a guess");
  });

  it("carries a non-PDF's own claim as a claim, and a missing one as not counted", () => {
    expect(only([source("a", { mime: DOCX, name: "a.docx", probe: null, claimedPages: 20 })])).toMatchObject({
      disposition: "ready", pages: { basis: "claimed", pages: 20 }, quoteClaim: { claimedPages: 20, claimedBasis: "docx_declared" },
    });
    expect(only([source("b", { mime: DOCX, name: "b.docx", probe: null })])).toMatchObject({ pages: { basis: "not_counted", upperBound: PROCESSING_CEILING.maxSourcePages } });
  });
});

describe("planLargeIntake: what is refused, and why", () => {
  it("refuses a counted source over the page ceiling with no splitter, naming the ceiling, and shows what a split would do", () => {
    const planned = only([source("a", { bytes: 3 * MIB, probe: counted(200) })]);
    expect(planned).toMatchObject({ disposition: "refused", refusal: { code: "SPLIT_NOT_AVAILABLE" }, split: { parts: 3, pagesPerPart: 80, available: false } });
    expect(planned.refusal?.message).toContain(`${PROCESSING_CEILING.maxSourcePages} pages`);
  });

  it("plans the same source as needs_splitter when a splitter can take it", () => {
    expect(only([source("a", { bytes: 3 * MIB, probe: counted(200) })], true)).toMatchObject({
      disposition: "needs_splitter", refusal: null, split: { parts: 3, pagesPerPart: 80, available: true },
    });
  });

  it("refuses by the split policy's own limits", () => {
    expect(only([source("a", { bytes: 3 * MIB, probe: counted(SPLIT_POLICY.splitSourceMaxPages + 1) })], true)).toMatchObject({ refusal: { code: "SOURCE_TOO_MANY_PAGES" } });
    expect(only([source("b", { bytes: SPLIT_POLICY.splitSourceMaxBytes + 1, probe: counted(50) })], true)).toMatchObject({ refusal: { code: "SOURCE_TOO_LARGE" } });
    expect(only([source("c", { bytes: 40 * MIB, probe: counted(2) })], true)).toMatchObject({ refusal: { code: "PAGE_EXCEEDS_PART_BYTE_LIMIT" } });
  });

  it("refuses what the probe refused, in plain words", () => {
    const encrypted = only([source("a", { probe: { status: "refused", code: "ENCRYPTED_SOURCE", scannedBytes: 1 } })]);
    expect(encrypted).toMatchObject({ disposition: "refused", refusal: { code: "ENCRYPTED_SOURCE" }, pages: null });
    expect(encrypted.refusal?.message).toContain("Remove the password");
    expect(only([source("b", { probe: { status: "refused", code: "NOT_A_PDF", scannedBytes: 1 } })])).toMatchObject({ refusal: { code: "NOT_A_PDF" } });
    expect(only([source("c", { probe: { status: "refused", code: "PAGES_EXCEED_BOUND", scannedBytes: 1 } })])).toMatchObject({ refusal: { code: "PAGES_EXCEED_BOUND" } });
  });

  it("refuses a PDF nobody opened, a non-PDF over the ceiling, an unknown type, and a missing type", () => {
    expect(only([source("a", { probe: null })])).toMatchObject({ refusal: { code: "PAGE_COUNT_UNKNOWN" } });
    expect(only([source("b", { mime: DOCX, probe: null, bytes: 30 * MIB })])).toMatchObject({ refusal: { code: "NON_PDF_SPLIT_UNSUPPORTED" } });
    expect(only([source("c", { mime: "application/x-msdownload", probe: null })])).toMatchObject({ refusal: { code: "UNQUALIFIED_MIME" } });
    expect(only([source("d", { mime: null, probe: null })])).toMatchObject({ refusal: { code: "MIME_UNKNOWN" } });
  });

  it("refuses a zero-byte, an invalid-size and an archive source", () => {
    expect(only([source("a", { bytes: 0, probe: { status: "refused", code: "EMPTY_SOURCE", scannedBytes: 0 } })])).toMatchObject({ disposition: "refused" });
    expect(only([source("b", { mime: DOCX, probe: null, bytes: -5 })])).toMatchObject({ refusal: { code: "FILE_SIZE_INVALID" } });
    expect(only([source("c", { mime: "application/zip", name: "c.zip", probe: null })]).disposition).toBe("refused");
  });

  it("plans the first of two sources with the same id and refuses the second", () => {
    const planned = plan([source("a", {}), source("a", {})]);
    expect(planned.files.map((file) => file.disposition)).toEqual(["ready", "refused"]);
    expect(planned.files[1]!.refusal?.code).toBe("DUPLICATE_SOURCE_ID");
  });
});

describe("planLargeIntake: totals and digest", () => {
  const mixed = () => plan([
    source("a", { probe: counted(10) }),
    source("b", { bytes: 3 * MIB, probe: counted(200) }),
    source("c", { bytes: 2 * MIB, probe: unknown(2 * MIB) }),
    source("d", { probe: { status: "refused", code: "ENCRYPTED_SOURCE", scannedBytes: 1 } }),
  ]);

  it("counts dispositions, server-counted pages and unknown-page files, and blocks while anything is refused", () => {
    expect(mixed()).toMatchObject({
      blocked: true,
      totals: { files: 4, ready: 2, needsSplitter: 0, refused: 2, pagesServerCounted: 10, unknownPageFiles: 1 },
    });
    expect(plan([source("a", {})]).blocked).toBe(false);
  });

  it("is deterministic, and its digest moves with anything that changes the plan", () => {
    expect(mixed().digest).toBe(mixed().digest);
    expect(mixed().digest).toMatch(/^sha256:[a-f0-9]{64}$/);
    const other = plan([source("a", { probe: counted(11) })]);
    expect(other.digest).not.toBe(plan([source("a", { probe: counted(10) })]).digest);
    expect(plan([source("a", {})], true).digest).not.toBe(plan([source("a", {})], false).digest);
  });

  it("stores no part list: a stored run stays small", () => {
    const text = JSON.stringify(plan([source("a", { bytes: 3 * MIB, probe: counted(SPLIT_POLICY.splitSourceMaxPages) })], true));
    expect(text).not.toContain("partId");
    expect(text.length).toBeLessThan(2000);
  });

  it("derives the unknown-count upper bound from the ceilings, not from bytes", () => {
    expect(probeUpperBound(1)).toBe(PROCESSING_CEILING.maxSourcePages);
    expect(probeUpperBound(PROCESSING_CEILING.maxSourceBytes)).toBe(PROCESSING_CEILING.maxSourcePages);
    expect(probeUpperBound(PROCESSING_CEILING.maxSourceBytes + 1)).toBe(SPLIT_POLICY.splitSourceMaxPages);
  });
});
