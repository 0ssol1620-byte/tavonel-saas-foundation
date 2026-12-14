import { describe, expect, it } from "vitest";
import { PROCESSING_CEILING } from "../../../shared/intakeCeiling";
import { SPLIT_POLICY } from "../intake/split-plan";
import { applyTrustedCounts, planLargeIntake, probeUpperBound, type PlanSource, type ProbeResult, type TrustedCount } from "./plan";

const PDF = "application/pdf";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const MIB = 1024 * 1024;
const OVER = Math.round(PROCESSING_CEILING.maxSourcePages * 2.5); // three part-sized chunks: over the page ceiling at any stage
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
      disposition: "ready", pages: { basis: "server_probe_advisory", pages: 10 }, claimMatchesServer: true,
      quoteClaim: { claimedPages: 10, claimedBasis: "pdf_page_tree" },
    });
  });

  it("uses the server's count when the claim is wrong, and reports that it was wrong", () => {
    const planned = only([source("a", { claimedPages: 3, probe: counted(60) })]);
    expect(planned).toMatchObject({ disposition: "ready", pages: { basis: "server_probe_advisory", pages: 60 }, claimMatchesServer: false });
    expect(planned.quoteClaim.claimedPages).toBe(60);
  });

  it("does not price or refuse a PDF it could not count: it waits for the worker's exact count, with a sentence that says so", () => {
    const planned = only([source("a", { bytes: 2 * MIB, probe: unknown(2 * MIB) })]);
    expect(planned).toMatchObject({
      disposition: "needs_worker_count", pages: { basis: "unknown", reason: "COUNT_MISMATCH", lowerBound: 3, upperBound: PROCESSING_CEILING.maxSourcePages },
      quoteClaim: { claimedPages: null, claimedBasis: null }, refusal: null, split: null, verdictKind: null,
    });
    expect(planned.notice).toContain("We could not count this document's pages here. Our processing step counts them exactly before any charge, and you approve the exact quote first.");
  });

  it("never takes a page count from a file's size, whatever the size", () => {
    for (const bytes of [100, 4 * MIB, 40 * MIB, 3000 * MIB]) {
      const planned = only([source("a", { bytes, probe: unknown(bytes, "SCAN_BUDGET_EXHAUSTED") })]);
      expect(planned).toMatchObject({ disposition: "needs_worker_count", quoteClaim: { claimedPages: null, claimedBasis: null }, refusal: null });
      expect(planned.pages).toMatchObject({ basis: "unknown", upperBound: probeUpperBound(bytes) });
    }
  });

  it("does not stop the run for a PDF too large to read in one piece: it waits, it is not refused", () => {
    const bytes = 40 * MIB;
    const planned = only([source("a", { bytes, probe: unknown(bytes, "SCAN_BUDGET_EXHAUSTED") })]);
    expect(planned).toMatchObject({ disposition: "needs_worker_count", pages: { basis: "unknown", upperBound: SPLIT_POLICY.splitSourceMaxPages } });
    expect(planned.notice).toContain("exact quote");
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
    const planned = only([source("a", { bytes: 3 * MIB, probe: counted(OVER) })]);
    expect(planned).toMatchObject({ disposition: "refused", refusal: { code: "SPLIT_NOT_AVAILABLE" }, split: { parts: 3, pagesPerPart: PROCESSING_CEILING.maxSourcePages, available: false } });
    expect(planned.refusal?.message).toContain(`${PROCESSING_CEILING.maxSourcePages} pages`);
  });

  it("plans the same source as needs_splitter when a splitter can take it", () => {
    expect(only([source("a", { bytes: 3 * MIB, probe: counted(OVER) })], true)).toMatchObject({
      disposition: "needs_splitter", refusal: null, split: { parts: 3, pagesPerPart: PROCESSING_CEILING.maxSourcePages, available: true },
    });
  });

  it("refuses by the split policy's own limits", () => {
    expect(only([source("a", { bytes: 3 * MIB, probe: counted(SPLIT_POLICY.splitSourceMaxPages + 1) })], true)).toMatchObject({ refusal: { code: "SOURCE_TOO_MANY_PAGES" } });
    expect(only([source("b", { bytes: SPLIT_POLICY.splitSourceMaxBytes + 1, probe: counted(50) })], true)).toMatchObject({ refusal: { code: "SOURCE_TOO_LARGE" } });
    expect(only([source("c", { bytes: 60 * MIB, probe: counted(2) })], true)).toMatchObject({ refusal: { code: "PAGE_EXCEEDS_PART_BYTE_LIMIT" } });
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
    source("b", { bytes: 3 * MIB, probe: counted(OVER) }),
    source("c", { bytes: 2 * MIB, probe: unknown(2 * MIB) }),
    source("d", { probe: { status: "refused", code: "ENCRYPTED_SOURCE", scannedBytes: 1 } }),
  ]);

  it("counts dispositions, server-counted pages and unknown-page files, and blocks while anything is refused or waits for a count", () => {
    expect(mixed()).toMatchObject({
      blocked: true,
      totals: { files: 4, ready: 1, needsSplitter: 0, needsWorkerCount: 1, refused: 2, pagesServerCounted: 10, unknownPageFiles: 1 },
    });
    expect(plan([source("a", { probe: unknown(MIB) })]).blocked).toBe(true);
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

describe("applyTrustedCounts: the path a worker's count takes into a plan", () => {
  const hash = (c: string) => `sha256:${c.repeat(64)}`;
  const waiting = () => plan([
    source("a", { probe: counted(10), sha256: hash("a") }),
    source("b", { bytes: 2 * MIB, probe: unknown(2 * MIB), sha256: hash("b") }),
    source("c", { bytes: 40 * MIB, probe: unknown(40 * MIB, "SCAN_BUDGET_EXHAUSTED"), sha256: hash("c") }),
  ]);
  /** The worker's answer for file `id` of the plan above: pages, and the hash and size of the bytes it counted. */
  const count = (id: "a" | "b" | "c", pages: number, patch: Partial<TrustedCount> = {}): TrustedCount =>
    ({ pages, sha256: hash(id), bytes: id === "b" ? 2 * MIB : id === "c" ? 40 * MIB : MIB, ...patch });

  it("turns a waiting file into a counted one, decided by the shared planner, and leaves every other file alone", () => {
    const before = waiting();
    const after = applyTrustedCounts(before, { b: count("b", 12), a: count("a", 99) });
    expect(after.files[0]).toEqual(before.files[0]);
    expect(after.files[1]).toMatchObject({
      disposition: "ready", pages: { basis: "worker_counted", pages: 12 }, quoteClaim: { claimedPages: 12, claimedBasis: "pdf_page_tree" }, notice: null,
    });
    expect(after.files[2]).toEqual(before.files[2]);
    expect(after.totals).toMatchObject({ needsWorkerCount: 1, unknownPageFiles: 1, pagesServerCounted: 22 });
    expect(after.digest).not.toBe(before.digest);
    expect(before.files[1]!.disposition).toBe("needs_worker_count");
  });

  it("keeps waiting for a count that is not a positive safe integer, and for an id it does not have", () => {
    const bad = applyTrustedCounts(waiting(), { b: count("b", 0), c: count("c", -3), d: count("a", 5) });
    expect(bad.files.map((file) => file.disposition)).toEqual(["ready", "needs_worker_count", "needs_worker_count"]);
    for (const value of [Number.NaN, 1.5, Number.MAX_SAFE_INTEGER + 2, Infinity]) {
      expect(applyTrustedCounts(waiting(), { b: count("b", value) }).files[1]!.disposition).toBe("needs_worker_count");
    }
    expect(applyTrustedCounts(waiting(), JSON.parse(`{"__proto__": {"pages": 5, "sha256": "${hash("b")}", "bytes": ${2 * MIB}}, "b": {"pages": 4, "sha256": "${hash("b")}", "bytes": ${2 * MIB}}}`) as Record<string, TrustedCount>).files[1]).toMatchObject({ pages: { basis: "worker_counted", pages: 4 } });
  });

  it("applies the ceilings to the worker's number as to any other: too many pages is refused with the ceiling it missed", () => {
    const huge = applyTrustedCounts(waiting(), { c: count("c", SPLIT_POLICY.splitSourceMaxPages + 1) });
    expect(huge.files[2]).toMatchObject({ disposition: "refused", pages: { basis: "worker_counted" } });
  });

  it("takes a count only for the file it was made from: another file's hash, another size, a missing or malformed hash all leave it waiting", () => {
    const stays = (claim: TrustedCount, id = "b") => applyTrustedCounts(waiting(), { [id]: claim }).files.find((file) => file.id === id)!.disposition === "needs_worker_count";
    expect(stays(count("b", 12, { sha256: hash("c") }))).toBe(true);
    expect(stays(count("b", 12, { sha256: hash("B") }))).toBe(true);
    expect(stays(count("b", 12, { sha256: "b".repeat(64) }))).toBe(true);
    expect(stays(count("b", 12, { bytes: 2 * MIB + 1 }))).toBe(true);
    expect(stays(count("b", 12, { sha256: "" }))).toBe(true);
    // The same count made for file c, offered under b's id: refused. Offered under its own id: taken.
    expect(stays(count("c", 12), "b")).toBe(true);
    expect(stays(count("c", 12), "c")).toBe(false);
    // A plan item that was made without a recorded content hash cannot be matched at all.
    const unbound = plan([source("u", { bytes: 2 * MIB, probe: unknown(2 * MIB) })]);
    expect(unbound.files[0]!.sha256).toBeNull();
    expect(applyTrustedCounts(unbound, { u: { pages: 12, sha256: hash("b"), bytes: 2 * MIB } }).files[0]!.disposition).toBe("needs_worker_count");
    // The binding survives the count: the counted item still names the content it was counted from.
    expect(applyTrustedCounts(waiting(), { b: count("b", 12) }).files[1]!.sha256).toBe(hash("b"));
  });

  it("is done when every waiting file has its count: nothing is blocked any more", () => {
    expect(waiting().blocked).toBe(true);
    const done = applyTrustedCounts(waiting(), { b: count("b", 12), c: count("c", 30) });
    expect(done.totals.needsWorkerCount).toBe(0);
    expect(done.blocked).toBe(done.totals.refused > 0);
  });
});
