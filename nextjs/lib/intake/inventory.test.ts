import { describe, expect, it } from "vitest";
import { PROCESSING_CEILING } from "../../../shared/intakeCeiling";
import { COMPILE_MAX_DOCUMENTS, CORPUS_MAX_DOCUMENTS } from "../compile-limits";
import { buildIntakeInventory, resolveUploadMime, type InventoryFileInput } from "./inventory";

const PDF = "application/pdf";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const MB = 1024 * 1024;
const pdf = (id: string, pages: number, bytes = MB): InventoryFileInput => ({
  id, name: id, mime: PDF, bytes, measured: { pages, basis: "pdf_page_tree" },
});

describe("pre-upload inventory", () => {
  it("says a PDF within both ceilings fits, with its counted pages", () => {
    const inventory = buildIntakeInventory([pdf("a.pdf", PROCESSING_CEILING.maxSourcePages)]);
    const [row] = inventory.rows;
    expect(row).toMatchObject({ verdict: "fits", holds: false, pages: PROCESSING_CEILING.maxSourcePages });
    expect(row?.sentence).toContain("Fits");
    expect(inventory.summary).toMatchObject({ processed: 1, needDecision: 0, held: false, pagesCounted: PROCESSING_CEILING.maxSourcePages });
  });

  it("holds a PDF one page over the ceiling and names the limit it missed", () => {
    const inventory = buildIntakeInventory([pdf("manual.pdf", PROCESSING_CEILING.maxSourcePages + 1)]);
    const [row] = inventory.rows;
    expect(row).toMatchObject({ verdict: "too_large", holds: true });
    expect(row?.sentence).toContain("too long for now");
    expect(row?.sentence).toContain(`${PROCESSING_CEILING.maxSourcePages + 1} pages`);
    expect(row?.sentence).toContain("another route");
    expect(inventory.summary).toMatchObject({ processed: 0, needDecision: 1, held: true });
  });

  it("holds a file one byte over the ceiling, and does not promise a split", () => {
    const inventory = buildIntakeInventory([pdf("scan.pdf", 10, PROCESSING_CEILING.maxSourceBytes + 1)]);
    expect(inventory.rows[0]).toMatchObject({ verdict: "too_large", holds: true });
    expect(inventory.rows[0]?.sentence).not.toMatch(/will be split/i);
    expect(buildIntakeInventory([pdf("edge.pdf", 10, PROCESSING_CEILING.maxSourceBytes)]).rows[0]?.verdict).toBe("fits");
  });

  it("only offers a split when a splitter is declared, and says how many parts", () => {
    const inventory = buildIntakeInventory([pdf("big.pdf", PROCESSING_CEILING.maxSourcePages * 3, 2 * MB)], { splitting: true });
    expect(inventory.rows[0]).toMatchObject({ verdict: "will_split", holds: false, parts: 3 });
    expect(inventory.rows[0]?.sentence).toContain("3 parts");
    expect(buildIntakeInventory([pdf("big.pdf", PROCESSING_CEILING.maxSourcePages * 3, 2 * MB)]).rows[0]?.verdict).toBe("too_large");
  });

  it("does not guess pages for a Word file: judged on size, pages checked after upload", () => {
    const fits = buildIntakeInventory([{ id: "a.docx", name: "a.docx", mime: DOCX, bytes: MB, measured: { pages: 400, basis: "docx_declared" } }]).rows[0];
    expect(fits).toMatchObject({ verdict: "fits", holds: false });
    expect(fits?.sentence).toContain("checked after upload");
    const none = buildIntakeInventory([{ id: "b.docx", name: "b.docx", mime: DOCX, bytes: MB, measured: { pages: null, reason: "DOCX_PAGE_COUNT_NOT_DECLARED" } }]);
    expect(none.rows[0]?.pagesNote).toBe("Pages are checked after upload.");
    expect(none.summary.filesWithoutPageCount).toBe(1);
    expect(none.summary.pagesCounted).toBe(0);
  });

  it("holds a non-PDF over the byte ceiling without saying 'pages'", () => {
    const row = buildIntakeInventory([{ id: "big.docx", name: "big.docx", mime: DOCX, bytes: PROCESSING_CEILING.maxSourceBytes + 1, measured: { pages: 900, basis: "docx_declared" } }]).rows[0];
    expect(row).toMatchObject({ verdict: "too_large", holds: true });
    expect(row?.sentence).not.toContain("900");
  });

  it("holds an unsupported type and an empty file", () => {
    const inventory = buildIntakeInventory([
      { id: "a.exe", name: "a.exe", mime: "application/x-msdownload", bytes: 10 },
      { id: "e.pdf", name: "e.pdf", mime: PDF, bytes: 0, measured: null },
      { id: "n.pdf", name: "n.pdf", mime: null, bytes: 10 },
    ]);
    expect(inventory.rows.map((row) => row.verdict)).toEqual(["unsupported", "unsupported", "unsupported"]);
    expect(inventory.rows.every((row) => row.holds)).toBe(true);
    expect(inventory.summary.needDecision).toBe(3);
  });

  it("leaves a PDF this browser could not count as unknown: not held, no page number invented", () => {
    const inventory = buildIntakeInventory([{ id: "p.pdf", name: "p.pdf", mime: PDF, bytes: MB, measured: { pages: null, reason: "FILE_UNREADABLE" } }]);
    const row = inventory.rows[0];
    expect(row).toMatchObject({ verdict: "unknown", holds: false, pages: null });
    expect(row?.sentence).toMatch(/page count unavailable here/);
    expect(row?.sentence).toMatch(/password-protected or damaged/);
    expect(row?.sentence).toMatch(/server counts its pages after upload/);
    expect(inventory.summary).toMatchObject({ processed: 1, needDecision: 0, held: false, pagesCounted: 0, filesWithoutPageCount: 1 });
    expect(buildIntakeInventory([{ id: "q.pdf", name: "q.pdf", mime: PDF, bytes: MB, measured: null }]).rows[0]).toMatchObject({ verdict: "unknown", holds: false });
  });

  it("names the cause: a reader that did not load or a count that timed out is not called a damaged file", () => {
    const reader = buildIntakeInventory([{ id: "p.pdf", name: "p.pdf", mime: PDF, bytes: MB, measured: { pages: null, reason: "PAGE_READER_UNAVAILABLE" } }]).rows[0];
    expect(reader).toMatchObject({ verdict: "unknown", holds: false });
    expect(reader?.sentence).toMatch(/page reader did not load/);
    expect(reader?.sentence).not.toMatch(/password|damaged/);
    expect(reader?.pagesNote).toMatch(/page reader did not load/);
    const slow = buildIntakeInventory([{ id: "s.pdf", name: "s.pdf", mime: PDF, bytes: MB, measured: { pages: null, reason: "MEASUREMENT_TIMED_OUT" } }]).rows[0];
    expect(slow).toMatchObject({ verdict: "unknown", holds: false });
    expect(slow?.sentence).toMatch(/counting took too long/);
  });

  it("states a size at the exact boundary unambiguously, and a clear excess in MB", () => {
    const max = PROCESSING_CEILING.maxSourceBytes;
    const edge = buildIntakeInventory([pdf("edge.pdf", 10, max + 1)]).rows[0];
    expect(edge?.verdict).toBe("too_large");
    expect(edge?.sentence).toContain(`${(max + 1).toLocaleString("en-US")} bytes, over the ${max.toLocaleString("en-US")}-byte limit`);
    expect(edge?.sentence).not.toMatch(/\b5\.0+ MB;/);
    expect(buildIntakeInventory([pdf("fit.pdf", 10, max)]).rows[0]?.sentence).toContain("5.00 MB");
    expect(buildIntakeInventory([pdf("big.pdf", 10, 6 * MB)]).rows[0]?.sentence).toContain("6.00 MB");
  });

  it("still refuses an unopened PDF that is over the byte ceiling, which needs no page count", () => {
    const row = buildIntakeInventory([{ id: "p.pdf", name: "p.pdf", mime: PDF, bytes: PROCESSING_CEILING.maxSourceBytes + 1, measured: null }]).rows[0];
    expect(row).toMatchObject({ verdict: "too_large", holds: true });
  });

  it("says it is checking while pages are not yet read (the page keeps Compile held until they are)", () => {
    const inventory = buildIntakeInventory([{ id: "p.pdf", name: "p.pdf", mime: PDF, bytes: MB }]);
    expect(inventory.rows[0]).toMatchObject({ verdict: "counting", holds: false });
    expect(inventory.rows[0]?.sentence).toMatch(/Checking its page count/);
    expect(inventory.summary.stillCounting).toBe(1);
    expect(inventory.summary.pagesCounted).toBe(0);
  });

  it("holds a repeated selection id and flags (not holds) the same name and size from another folder", () => {
    const duplicate = buildIntakeInventory([pdf("a.pdf", 5), pdf("a.pdf", 5)]);
    expect(duplicate.rows.map((row) => row.verdict)).toEqual(["fits", "duplicate"]);
    expect(duplicate.summary.needDecision).toBe(1);
    const lookalike = buildIntakeInventory([pdf("x/a.pdf", 5), pdf("y/a.pdf", 5)]);
    expect(lookalike.rows[1]).toMatchObject({ verdict: "fits", holds: false, possibleDuplicateOf: "x/a.pdf" });
    expect(lookalike.rows[1]?.sentence).toContain("Same name and size");
    expect(lookalike.summary.held).toBe(false);
  });

  it("keeps skipped and already-excluded files visible and out of the processed count", () => {
    const inventory = buildIntakeInventory([pdf("a.pdf", 5)], {
      skipped: [{ id: "m.pdf", name: "m.pdf", sentence: "m.pdf is too long for now." }],
      excluded: ["notes.xyz"],
    });
    expect(inventory.skipped).toHaveLength(1);
    expect(inventory.excluded).toEqual(["notes.xyz"]);
    expect(inventory.summary).toMatchObject({ processed: 1, skipped: 1, alreadyExcluded: 1, held: false });
    expect(inventory.summary.headline).toBe("1 file will be processed · 1 skipped.");
  });

  it("summarises: N will be processed, M need a decision", () => {
    const inventory = buildIntakeInventory([pdf("a.pdf", 5), pdf("b.pdf", 500), pdf("c.pdf", 700)]);
    expect(inventory.summary.headline).toBe("1 file will be processed · 2 need a decision before anything is uploaded.");
  });

  it("tells the truth about batches: separate Worlds, never one merged World", () => {
    const files = Array.from({ length: COMPILE_MAX_DOCUMENTS + 1 }, (_, index) => pdf(`f${index}.pdf`, 3, MB + index));
    const { summary } = buildIntakeInventory(files);
    expect(summary.batches).toBe(2);
    expect(summary.batchSentence).toContain(`${COMPILE_MAX_DOCUMENTS + 1} files, processed in 2 batches`);
    expect(summary.batchSentence).toContain("2 separate Worlds");
    expect(summary.batchSentence).toContain("not merged");
    expect(summary.batchSentence).not.toMatch(/merge into one/i);
    expect(buildIntakeInventory(files.slice(0, COMPILE_MAX_DOCUMENTS)).summary.batchSentence).toBeNull();
  });

  it("holds a run over the corpus limit", () => {
    const files = Array.from({ length: CORPUS_MAX_DOCUMENTS + 1 }, (_, index) => pdf(`f${index}.pdf`, 1, MB + index));
    expect(buildIntakeInventory(files).summary).toMatchObject({ held: true, needDecision: 0 });
  });

  it("handles an empty selection and returns skipped files only", () => {
    expect(buildIntakeInventory([]).summary).toMatchObject({ chosen: 0, processed: 0, batches: 0, batchSentence: null, held: false, headline: "No files chosen." });
  });

  it("resolves the type the upload will declare from the name when the browser gave none", () => {
    expect(resolveUploadMime("a.pdf", "")).toBe(PDF);
    expect(resolveUploadMime("a.pdf", PDF)).toBe(PDF);
    expect(resolveUploadMime("a.unknownext", "")).toBeNull();
  });
});
