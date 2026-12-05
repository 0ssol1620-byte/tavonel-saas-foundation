import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PROCESSING_CEILING } from "../../../shared/intakeCeiling";
import type { PageCountResult } from "../page-count";
import { buildIntakeInventory, uploadHoldReason, type InventoryFileInput } from "./inventory";
import { countsInOrder, unmeasured, withoutReaderFailures } from "./measured-counts";

const PDF = "application/pdf";
const MB = 1024 * 1024;
const pages = (count: number): PageCountResult => ({ pages: count, basis: "pdf_page_tree" });

/** What the workspace does for each row: the file's own count, looked up by the file, never by position. */
function inventoryFor(files: { file: object; name: string; bytes: number }[], measured: Map<object, PageCountResult>) {
  const rows: InventoryFileInput[] = files.map((entry) => ({ id: entry.name, name: entry.name, mime: PDF, bytes: entry.bytes, measured: measured.get(entry.file) }));
  return buildIntakeInventory(rows);
}

describe("page counts are kept against the file, not its position", () => {
  const tooLong = PROCESSING_CEILING.maxSourcePages + 20;
  const a = { file: {}, name: "a.pdf", bytes: 6 * MB };
  const b = { file: {}, name: "b.pdf", bytes: MB };
  const measured = new Map<object, PageCountResult>([[a.file, pages(2)], [b.file, pages(tooLong)]]);

  it("removing an earlier file leaves the later PDF with its own count, never the removed file's", () => {
    // Before: a (held on size) and b (held on pages). Remove a: b moves to index 0.
    expect(inventoryFor([a, b], measured).rows.map((row) => row.verdict)).toEqual(["too_large", "too_large"]);
    const after = inventoryFor([b], measured);
    expect(after.rows[0]).toMatchObject({ name: "b.pdf", verdict: "too_large", holds: true, pages: tooLong });
    expect(after.rows[0]?.sentence).toContain(`${tooLong} pages`);
    expect(after.rows[0]?.sentence).not.toContain("Fits");
    expect(countsInOrder([b.file], measured)).toEqual([pages(tooLong)]);
  });

  it("a file with no count of its own says it is being checked and holds the upload, whatever sits at its old index", () => {
    const fresh = { file: {}, name: "c.pdf", bytes: MB };
    // c takes the position a's count used to hold; a's count must not appear on it.
    const inventory = inventoryFor([fresh, b], measured);
    expect(inventory.rows[0]).toMatchObject({ name: "c.pdf", verdict: "counting", pages: null });
    expect(inventory.rows[0]?.sentence).toMatch(/checking/i);
    expect(countsInOrder([fresh.file, b.file], measured)).toBeNull();
    expect(unmeasured([fresh.file, b.file], measured)).toEqual([fresh.file]);
    expect(uploadHoldReason(countsInOrder([fresh.file, b.file], measured), inventory.summary)).toMatch(/Still checking page counts/);
  });

  it("holds the upload while any count is pending, then only for a decision, then not at all", () => {
    const pending = countsInOrder([a.file, b.file], new Map([[a.file, pages(2)]]));
    expect(pending).toBeNull();
    expect(uploadHoldReason(pending, { needDecision: 0 })).toMatch(/Still checking/);
    expect(uploadHoldReason([pages(1)], { needDecision: 2 })).toMatch(/2 files need a decision/);
    expect(uploadHoldReason([pages(1)], { needDecision: 0 })).toBeNull();
    // An emptied selection is a finished count of nothing.
    expect(countsInOrder([], new Map())).toEqual([]);
  });

  it("a retry forgets only the files whose page reader failed", () => {
    const failed = { file: {}, name: "f.pdf", bytes: MB };
    const all = new Map<object, PageCountResult>([[a.file, pages(2)], [failed.file, { pages: null, reason: "PAGE_READER_UNAVAILABLE" }], [b.file, { pages: null, reason: "FILE_UNREADABLE" }]]);
    const next = withoutReaderFailures(all);
    expect([...next.keys()]).toEqual([a.file, b.file]);
    expect(unmeasured([a.file, failed.file, b.file], next)).toEqual([failed.file]);
  });
});

describe("the workspace page wires the counts by file and holds on them", () => {
  const source = readFileSync(new URL("../../app/workspace/page.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  it("derives the count list from the files, never stores it by position", () => {
    expect(source).toContain("countsInOrder(stagedSelection.files.map((entry) => entry.file), measuredByFile)");
    expect(source).not.toContain("setStagedPageCounts");
    expect(source).toContain("measured: measuredByFile.get(entry.file),");
  });
  it("keeps the button disabled and both start handlers held while a count is pending", () => {
    expect(source).toContain("disabled={busy || !stagedPageCounts || !stagedVerdict.ok || !intakeOpen} onClick={() => void startStagedCompile()}");
    expect(source.match(/if \(uploadHold\) \{ setNotice\(uploadHold\); return/g)).toHaveLength(2);
  });
  it("reads only files not yet counted, and never a file already over the size limit", () => {
    expect(source).toContain("unmeasured(stagedSelection.files.map((entry) => entry.file), measuredByFile)");
    expect(source).toContain("size: entry.file.size,");
  });
});
