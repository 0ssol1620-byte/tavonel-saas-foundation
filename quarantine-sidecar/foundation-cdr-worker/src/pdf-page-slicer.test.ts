import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PdfSliceError, SLICER_MAX_PAGES, buildPdfChunk, inspectPdf, planPdfChunks, type PdfSliceErrorCode } from "./pdf-page-slicer";
import { buildFixturePdf, memorySource } from "./test-pdf-fixture";

const KIB = 1024;

/** 87 pages (the cand-053 page count) with uneven image sizes, ~3 chunks at the cap used below. */
const sizes87 = Array.from({ length: 87 }, (_, page) => 6 * KIB + ((page * 7919) % 11) * KIB);

const rejects = async (run: () => Promise<unknown>, code: PdfSliceErrorCode) => {
  await assert.rejects(run, (error: unknown) => {
    assert.ok(error instanceof PdfSliceError, `typed error, got ${String(error)}`);
    assert.equal(error.code, code, error.message);
    return true;
  });
};

describe("pdf-page-slicer on a pdfium-shaped image PDF", () => {
  const fixture = buildFixturePdf({ imageBytes: sizes87 });
  const total = fixture.bytes.byteLength;
  const cap = Math.ceil(total / 3) + 8 * KIB;

  it("plans ~3 chunks: page counts sum to the parent, every chunk <= cap, offsets contiguous", async () => {
    const source = memorySource(fixture.bytes);
    const plan = await planPdfChunks(source, cap);
    assert.equal(plan.parentPageCount, 87);
    assert.equal(plan.parentBytes, total);
    assert.ok(plan.chunks.length >= 3 && plan.chunks.length <= 4, `chunks: ${plan.chunks.length}`);
    let offset = 0;
    for (const [index, chunk] of plan.chunks.entries()) {
      assert.equal(chunk.index, index);
      assert.equal(chunk.pageOffset, offset);
      assert.ok(chunk.byteLength <= cap, `chunk ${index} ${chunk.byteLength} > cap ${cap}`);
      offset += chunk.pageCount;
    }
    assert.equal(offset, 87);
    // Planning reads one small head window per page (8 KiB each), never whole image streams.
    assert.ok(source.reads <= 87 + 8, `planning used ${source.reads} reads`);
    assert.ok(source.bytesRead <= 87 * 8 * KIB + 64 * KIB, `planning read ${source.bytesRead} bytes`);
  });

  it("each chunk is a valid PDF of the declared size; every page's object bytes are identical to the parent's; chunks re-parse with /Count equal", async () => {
    const source = memorySource(fixture.bytes);
    const plan = await planPdfChunks(source, cap);
    const seenPages: number[] = [];
    for (const chunk of plan.chunks) {
      const bytes = await buildPdfChunk(source, plan, chunk.index);
      assert.equal(bytes.byteLength, chunk.byteLength);
      assert.ok(bytes.byteLength <= cap);
      const back = await inspectPdf(memorySource(bytes));
      assert.equal(back.parentPageCount, chunk.pageCount);
      assert.deepEqual(back.pages.map((p) => p.objectNumber), chunk.pages.map((p) => p.objectNumber));
      // The new /Pages node carries the chunk's /Count.
      const text = Buffer.from(bytes).toString("latin1");
      assert.ok(text.includes(`/Count ${chunk.pageCount}/Kids[`));
      for (const page of back.pages) {
        seenPages.push(page.objectNumber);
        for (const num of page.closure) {
          const extent = back.extents.get(num) as { offset: number; end: number };
          assert.deepEqual(bytes.subarray(extent.offset, extent.end), fixture.objects.get(num), `object ${num} differs`);
        }
      }
    }
    assert.deepEqual(seenPages, fixture.pageObjects, "parent order, nothing dropped or repeated");
  });

  it("a PDF this small can be parsed with any cap: a cap that fits everything is not a split", async () => {
    await rejects(() => planPdfChunks(memorySource(fixture.bytes), total * 2), "UNSUPPORTED_STRUCTURE");
  });

  it("the multi-block read path (a chunk larger than one 4 MiB read block) copies verbatim", async () => {
    const big = buildFixturePdf({ imageBytes: [3_000_000, 3_000_000, 3_000_000, 3_000_000] });
    const source = memorySource(big.bytes);
    const plan = await planPdfChunks(source, 7_000_000);
    assert.equal(plan.chunks.length, 2);
    // Real-sized pages (3 MB images): planning touched well under 1% of the 12 MB file.
    assert.ok(source.bytesRead < 64 * KIB, `planning read ${source.bytesRead} of ${big.bytes.byteLength}`);
    for (const chunk of plan.chunks) {
      const bytes = await buildPdfChunk(source, plan, chunk.index);
      const back = await inspectPdf(memorySource(bytes));
      for (const page of back.pages) {
        for (const num of page.closure) {
          const extent = back.extents.get(num) as { offset: number; end: number };
          assert.deepEqual(bytes.subarray(extent.offset, extent.end), big.objects.get(num));
        }
      }
    }
    assert.ok(source.largestRead <= 4 * 1024 * 1024, `largest read ${source.largestRead}`);
  });

  it("a chunk holds one chunk's bytes: the read blocks are never larger than the cap", async () => {
    const source = memorySource(fixture.bytes);
    const plan = await planPdfChunks(source, cap);
    const before = source.largestRead;
    await buildPdfChunk(source, plan, 0);
    assert.ok(source.largestRead <= Math.max(before, cap));
  });
});

describe("pdf-page-slicer refuses what it does not understand (typed error, never a silent fallback)", () => {
  const base = { imageBytes: Array.from({ length: 12 }, () => 5 * KIB) };
  const cap = 30 * KIB;

  it("encrypted (/Encrypt in the trailer)", async () => {
    const f = buildFixturePdf({ ...base, trailerExtra: "/Encrypt 99 0 R" });
    await rejects(() => planPdfChunks(memorySource(f.bytes), cap), "ENCRYPTED");
  });

  it("an xref stream (not the classic table pdfium writes)", async () => {
    const f = buildFixturePdf({ ...base, xrefStream: true });
    await rejects(() => planPdfChunks(memorySource(f.bytes), cap), "XREF_NOT_CLASSIC");
  });

  it("an incremental update (/Prev)", async () => {
    const f = buildFixturePdf({ ...base, trailerExtra: "/Prev 17" });
    await rejects(() => planPdfChunks(memorySource(f.bytes), cap), "INCREMENTAL_UPDATE");
  });

  it("a hybrid xref (/XRefStm)", async () => {
    const f = buildFixturePdf({ ...base, trailerExtra: "/XRefStm 17" });
    await rejects(() => planPdfChunks(memorySource(f.bytes), cap), "XREF_NOT_CLASSIC");
  });

  it("a page larger than the chunk cap", async () => {
    const f = buildFixturePdf({ imageBytes: [5 * KIB, 40 * KIB, 5 * KIB] });
    await rejects(() => planPdfChunks(memorySource(f.bytes), cap), "PAGE_TOO_LARGE");
  });

  it("truncated: the tail is cut, or the xref table is cut mid-entry", async () => {
    const f = buildFixturePdf(base);
    await rejects(() => planPdfChunks(memorySource(f.bytes.slice(0, f.bytes.byteLength - 40)), cap), "TRUNCATED");
    // Keep startxref/%%EOF but damage an xref entry.
    const text = Buffer.from(f.bytes).toString("latin1");
    const damaged = text.replace(/(\d{10}) 00000 n/u, "$1 0000 n");
    await rejects(() => planPdfChunks(memorySource(Uint8Array.from(Buffer.from(damaged, "latin1"))), cap), "XREF_INVALID");
  });

  it("garbage: random bytes, empty, text, a tiny file", async () => {
    const noise = new Uint8Array(4096).map((_, i) => (i * 37 + 11) & 0xff);
    await rejects(() => planPdfChunks(memorySource(noise), cap), "NOT_A_PDF");
    await rejects(() => planPdfChunks(memorySource(new Uint8Array(0)), cap), "NOT_A_PDF");
    await rejects(() => planPdfChunks(memorySource(new TextEncoder().encode("%PDF-1.7\nhello, not a pdf at all, just words\n".repeat(4))), cap), "TRUNCATED");
    // Header + a plausible tail that points nowhere.
    const lie = new TextEncoder().encode(`%PDF-1.7\n${"x".repeat(200)}\nstartxref\n999999\n%%EOF\n`);
    await rejects(() => planPdfChunks(memorySource(lie), cap), "XREF_INVALID");
  });

  it("an inherited attribute on the /Pages node (the page tree cannot be split without resolving it)", async () => {
    const f = buildFixturePdf({ ...base, pagesExtra: "/MediaBox[0 0 100 100]" });
    await rejects(() => planPdfChunks(memorySource(f.bytes), cap), "UNSUPPORTED_STRUCTURE");
  });

  it("a Catalog with anything beyond /Type and /Pages", async () => {
    const f = buildFixturePdf({ ...base, catalogExtra: "/OpenAction 3 0 R" });
    await rejects(() => planPdfChunks(memorySource(f.bytes), cap), "UNSUPPORTED_STRUCTURE");
  });

  it("a page that points back at the page tree", async () => {
    const f = buildFixturePdf({ ...base, pageExtra: () => "/Annots[<</P 2 0 R>>]" });
    await rejects(() => planPdfChunks(memorySource(f.bytes), cap), "UNSUPPORTED_STRUCTURE");
  });

  it("a source that fails or lies about a read is a typed read failure", async () => {
    const f = buildFixturePdf(base);
    const failing = { size: f.bytes.byteLength, read: async () => { throw new Error("r2 down"); } };
    await rejects(() => planPdfChunks(failing, cap), "SOURCE_READ_FAILED");
    const short = { size: f.bytes.byteLength, read: async (_o: number, length: number) => new Uint8Array(Math.max(0, length - 1)) };
    await rejects(() => planPdfChunks(short, cap), "SOURCE_READ_FAILED");
  });

  it("an object that is not bounded by endobj is refused at build time, not copied", async () => {
    const f = buildFixturePdf(base);
    const plan = await planPdfChunks(memorySource(f.bytes), cap);
    const text = Buffer.from(f.bytes).toString("latin1");
    // Overwrite the first image object's "endobj" with spaces: same length, so every offset is still valid.
    const at = text.indexOf("endstream\r\nendobj", text.indexOf("/Subtype/Image"));
    const broken = Uint8Array.from(Buffer.from(text.slice(0, at + 11) + "      " + text.slice(at + 17), "latin1"));
    await rejects(() => buildPdfChunk(memorySource(broken), plan, 0), "OBJECT_INVALID");
  });

  it("self-check: a chunk whose own re-parse disagrees with the plan is a typed rejection, never returned", async () => {
    const f = buildFixturePdf(base);
    const plan = await planPdfChunks(memorySource(f.bytes), cap);
    // Same length, so every offset still lands, but the first page now claims another /Parent: the output cannot re-parse as planned.
    const text = Buffer.from(f.bytes).toString("latin1");
    const tampered = Uint8Array.from(Buffer.from(text.replace("/Parent 2 0 R", "/Parent 9 0 R"), "latin1"));
    await rejects(() => buildPdfChunk(memorySource(tampered), plan, 0), "SELF_CHECK_FAILED");
    // And the untouched source passes its own check for every chunk.
    for (const chunk of plan.chunks) await buildPdfChunk(memorySource(f.bytes), plan, chunk.index);
  });

  it("an array with thousands of items is refused while parsing, not after", async () => {
    const f = buildFixturePdf({ imageBytes: Array.from({ length: 5001 }, () => 1) });
    await rejects(() => planPdfChunks(memorySource(f.bytes), 2048), "OBJECT_INVALID");
  });

  it(`more than ${SLICER_MAX_PAGES} pages is refused`, async () => {
    const f = buildFixturePdf({ imageBytes: Array.from({ length: SLICER_MAX_PAGES + 1 }, () => 64) });
    await rejects(() => planPdfChunks(memorySource(f.bytes), 2048), "TOO_MANY_PAGES");
  });
});
