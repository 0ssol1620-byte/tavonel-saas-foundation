import { describe, expect, it } from "vitest";
import { PROCESSING_CEILING } from "../../shared/intakeCeiling";
import { SOURCE_FIT_CEILING_SENTENCE, refusalOf, sourceFitReading, type SourceFitFile } from "./source-fit";

/*
  Masterplan §0-2 #2: the pre-payment file check.

  Two things are worth pinning here and neither needs a browser. The verdicts have to be the
  reading chain's own (so a file that reads "refused" on /pricing is refused by the upload
  route), and the event has to say which ceiling was missed without ever naming a file, a page
  count or a byte count. Everything else -- the picker, pdf.js -- is the workspace's machinery
  reused, and `lib/intake/measured-counts.test.ts` already holds it.
*/

const MB = 1024 * 1024;

const file = (overrides: Partial<SourceFitFile> = {}): SourceFitFile => ({
  id: "a.pdf",
  name: "a.pdf",
  mime: "application/pdf",
  bytes: 4 * MB,
  measured: { pages: 12, basis: "pdf_page_tree" },
  ...overrides,
});

describe("the pre-payment file check reads the chain's own ceilings", () => {
  it("confirms a selection that fits, with no filename and no count in the event", () => {
    const reading = sourceFitReading([file(), file({ id: "b.pdf", name: "b.pdf", measured: { pages: 3, basis: "pdf_page_tree" } })]);
    expect(reading.fits).toBe(2);
    expect(reading.refused).toBe(0);
    expect(reading.stillCounting).toBe(false);
    expect(reading.event).toEqual({ name: "preflight_confirmed", detail: { sources: "2" } });
    // The detail keys are the funnel module's own allowlist: a name, a page count or a byte count
    // has no key to travel under.
    expect(Object.keys(reading.event?.detail ?? {})).toEqual(["sources"]);
  });

  it("refuses a PDF over the page ceiling and says which ceiling it missed", () => {
    const reading = sourceFitReading([file({ measured: { pages: PROCESSING_CEILING.maxSourcePages + 1, basis: "pdf_page_tree" } })]);
    expect(reading.refused).toBe(1);
    expect(reading.event).toEqual({ name: "preflight_rejected", detail: { code: "pages", sources: "1" } });
    // The sentence a reader sees names the ceiling and is the planner's, not a second copy.
    expect(reading.inventory.rows[0].sentence).toContain(String(PROCESSING_CEILING.maxSourcePages));
  });

  it("refuses a file over the byte ceiling before it ever counts its pages", () => {
    const reading = sourceFitReading([file({ bytes: PROCESSING_CEILING.maxSourceBytes + 1, measured: { pages: null, reason: "NOT_READ_OVER_SIZE_LIMIT" } })]);
    expect(reading.refused).toBe(1);
    expect(reading.event?.detail).toEqual({ code: "size", sources: "1" });
  });

  it("refuses a format the reading chain does not take", () => {
    const reading = sourceFitReading([file({ id: "notes.xyz", name: "notes.xyz", mime: null, measured: null })]);
    expect(reading.refused).toBe(1);
    expect(reading.event?.detail).toEqual({ code: "format", sources: "1" });
  });

  it("counts a Word file on its size alone and says its pages are checked when it is read", () => {
    const reading = sourceFitReading([
      file({
        id: "brief.docx",
        name: "brief.docx",
        mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        measured: { pages: 40, basis: "docx_declared" },
      }),
    ]);
    expect(reading.fits).toBe(1);
    expect(reading.event).toEqual({ name: "preflight_confirmed", detail: { sources: "1" } });
    // A declared count is reported, never acted on: the row says it is checked after upload.
    expect(reading.inventory.rows[0].pagesNote).toContain("checked after upload");
  });

  it("says nothing until every file has been counted", () => {
    const reading = sourceFitReading([file({ measured: undefined })]);
    expect(reading.stillCounting).toBe(true);
    expect(reading.event).toBeNull();
  });

  it("records nothing for an empty selection", () => {
    expect(sourceFitReading([]).event).toBeNull();
  });

  it("reports one refusal for a selection where only one file misses", () => {
    const reading = sourceFitReading([file(), file({ id: "long.pdf", name: "long.pdf", measured: { pages: 500, basis: "pdf_page_tree" } })]);
    expect(reading.fits).toBe(1);
    expect(reading.event).toEqual({ name: "preflight_rejected", detail: { code: "pages", sources: "1" } });
  });
});

describe("the reason is read from the ceiling, not from the sentence", () => {
  it("puts bytes before pages, because a file over both is refused on size first", () => {
    expect(refusalOf(file({ bytes: PROCESSING_CEILING.maxSourceBytes + 1, measured: { pages: 500, basis: "pdf_page_tree" } }))).toBe("size");
  });

  it("answers `other` for the shapes the selection itself produces", () => {
    expect(refusalOf(file({ bytes: 0 }))).toBe("other");
  });

  it("prints the ceiling it measures against", () => {
    expect(SOURCE_FIT_CEILING_SENTENCE).toContain(`${PROCESSING_CEILING.maxSourceBytes / MB} MB`);
    expect(SOURCE_FIT_CEILING_SENTENCE).toContain(`${PROCESSING_CEILING.maxSourcePages} pages`);
  });
});
