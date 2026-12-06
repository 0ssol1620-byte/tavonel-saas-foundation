import { unzipSync } from "fflate";
import { PROCESSING_CEILING } from "../../shared/intakeCeiling";

/*
  How many pages this file really has, before anyone is quoted for it.

  The preflight panel used to divide the file size by 64KB. That is an upper bound, and it was
  labelled as one, but it is a bad number to show somebody who is deciding whether to spend
  money: a 40MB scanned brochure and a 40MB text-layer report quote the same and bill nothing
  like the same. Masterplan 4 asks for the real count where the format states one.

  The rule this module follows is the repository's, not a convenience: never invent data to
  satisfy a schema. Where a format does not state a page count, this returns null with a reason,
  and the caller shows the absence. It does not guess, and there is no byte bound behind it any
  more: `estimateBillablePages` returns null for the same file rather than dividing by 64KB.
*/

export type MeasuredPages = {
  pages: number;
  /** Where the number came from, so the UI can say it and a receipt can cite it. */
  basis: "pdf_page_tree" | "image" | "pptx_slides" | "docx_declared";
};

export type UnmeasuredPages = {
  pages: null;
  reason:
    | "DOCX_PAGE_COUNT_NOT_DECLARED"
    | "SPREADSHEET_COUNTED_AFTER_CONVERSION"
    | "FORMAT_DOES_NOT_STATE_PAGES"
    | "FILE_UNREADABLE"
    /** Not opened at all: the file is already over the byte ceiling, which decides it without a page count. */
    | "NOT_READ_OVER_SIZE_LIMIT"
    /** The page reader (pdf.js) could not be loaded. A fault of this browser session, not of the file. */
    | "PAGE_READER_UNAVAILABLE"
    /** Counting did not finish in time (per file, or for the whole batch). The count is unknown, not zero. */
    | "MEASUREMENT_TIMED_OUT";
};

export type PageCountResult = MeasuredPages | UnmeasuredPages;

/**
 * The part of a measured count the capability route may refuse a file on, before upload.
 *
 * Only a PDF's page tree is counted. A DOCX `<Pages>` is what the last editor wrote, and the CDR
 * re-paginates with its own fonts; a PPTX count includes hidden slides, which the CDR's PDF export
 * leaves out. Either can be over the ceiling for a file that renders under it, so neither is sent.
 * pdf.js and pdfium can still disagree on a malformed page tree; that is accepted as counted.
 */
export function refusablePageCount(
  measured: PageCountResult | null | undefined,
): { declaredPages: number; declaredBasis: "pdf_page_tree" } | Record<string, never> {
  return measured && measured.pages !== null && measured.basis === "pdf_page_tree"
    ? { declaredPages: measured.pages, declaredBasis: "pdf_page_tree" }
    : {};
}

/** Guards a hostile archive: an OOXML file is a ZIP, and a ZIP can be a bomb. */
const MAX_OOXML_BYTES = 64 * 1024 * 1024;

/*
  A spreadsheet has no pages of its own, and the unit it is billed in is now settled: the pages
  of the sanitized PDF it is converted to, counted after that conversion.

  Which is a number this module cannot produce. A sheet is not a page, a print area is not a
  page, and the rendered pagination depends on settings the file may not carry -- so nothing here
  opens the file hoping to guess the renderer's answer. It reports *why* there is no number yet,
  and the preflight says "counted after conversion" instead of quoting a file size.

  ODS and CSV answer the same way as XLSX. All three reach the reader through the same sanitize-
  to-PDF step, so the unit and the moment it is counted are the same for all three; separating
  them would only produce a second sentence saying the same thing.
*/
export function countSpreadsheetPages(): UnmeasuredPages {
  return { pages: null, reason: "SPREADSHEET_COUNTED_AFTER_CONVERSION" };
}

/** Slides, counted from the package rather than inferred. */
export function countPptxSlides(bytes: Uint8Array): PageCountResult {
  if (bytes.byteLength > MAX_OOXML_BYTES) return { pages: null, reason: "FILE_UNREADABLE" };
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes, { filter: (file) => /^ppt\/slides\/slide\d+\.xml$/i.test(file.name) });
  } catch {
    return { pages: null, reason: "FILE_UNREADABLE" };
  }
  const slides = Object.keys(entries).length;
  if (slides < 1) return { pages: null, reason: "FORMAT_DOES_NOT_STATE_PAGES" };
  return { pages: slides, basis: "pptx_slides" };
}

/*
  Word's own page count, if Word wrote one.

  There is no page count in a .docx in any structural sense -- pagination is a property of a
  rendering, and the file describes a document. What `docProps/app.xml` carries is the count
  from the last application that saved it, which is exactly the "page equivalent" a customer
  means when they look at the file. When it is absent (a generated document, a converter that
  did not write app.xml) there is nothing here to read, and this says so.
*/
export function countDocxPages(bytes: Uint8Array): PageCountResult {
  if (bytes.byteLength > MAX_OOXML_BYTES) return { pages: null, reason: "FILE_UNREADABLE" };
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(bytes, { filter: (file) => file.name.toLowerCase() === "docprops/app.xml" });
  } catch {
    return { pages: null, reason: "FILE_UNREADABLE" };
  }
  const app = Object.values(entries)[0];
  if (!app) return { pages: null, reason: "DOCX_PAGE_COUNT_NOT_DECLARED" };
  const match = new TextDecoder().decode(app).match(/<Pages>(\d+)<\/Pages>/i);
  const pages = match ? Number(match[1]) : NaN;
  if (!Number.isSafeInteger(pages) || pages < 1) return { pages: null, reason: "DOCX_PAGE_COUNT_NOT_DECLARED" };
  return { pages, basis: "docx_declared" };
}

export type PdfPageReader = (bytes: Uint8Array) => Promise<number | null>;

/** Thrown by a PdfPageReader that could not start, as opposed to returning null for a file it could not open. */
export class PdfReaderUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("The PDF page reader could not be loaded.", { cause });
    this.name = "PdfReaderUnavailableError";
  }
}

/** pdf.js exceptions that are about the file, not about the reader. */
const PER_FILE_PDF_ERRORS = new Set(["PasswordException", "InvalidPDFException", "MissingPDFException", "FormatError"]);

/**
 * pdf.js, loaded only when a PDF is actually present.
 *
 * Reading the page tree is all this needs, so the fetch and stream options are off: a local
 * File is already in memory and there is nothing to stream. The document is destroyed
 * immediately, because holding 128 of them open to learn 128 integers is how a preflight of a
 * folder becomes a tab crash.
 */
export const readPdfPageCount: PdfPageReader = async (bytes) => {
  let pdfjs: typeof import("pdfjs-dist");
  try {
    pdfjs = await import("pdfjs-dist");
    pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();
  } catch (error) {
    throw new PdfReaderUnavailableError(error);
  }
  try {
    const task = pdfjs.getDocument({ data: bytes, disableAutoFetch: true, disableStream: true });
    const document = await task.promise;
    const pages = document.numPages;
    await task.destroy();
    return Number.isSafeInteger(pages) && pages >= 1 ? pages : null;
  } catch (error) {
    // The worker failing to start is the reader's fault; anything else is this file.
    const name = error instanceof Error ? error.name : "";
    if (!PER_FILE_PDF_ERRORS.has(name) && error instanceof Error && /worker/i.test(error.message)) throw new PdfReaderUnavailableError(error);
    return null;
  }
};

const OOXML = {
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "pptx",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "docx",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "spreadsheet",
  "application/vnd.oasis.opendocument.spreadsheet": "spreadsheet",
  "text/csv": "spreadsheet",
} as const;

const SPREADSHEET_NAME = /\.(?:xlsx|ods|csv)$/;

export type PageCountInput = {
  mimeType: string;
  name: string;
  /**
   * The file's size, when known. A PDF or OOXML file over the byte ceiling is refused on size alone,
   * so it is not read just to count pages.
   */
  size?: number;
  bytes: () => Promise<Uint8Array>;
};

/**
 * The real page count for one file, or an honest null.
 *
 * `readPdf` is injectable so this can be exercised without a PDF engine; production passes
 * `readPdfPageCount` and nothing else ever should.
 */
export async function measurePages(
  input: PageCountInput,
  readPdf: PdfPageReader = readPdfPageCount,
): Promise<PageCountResult> {
  const mime = input.mimeType.toLowerCase();
  const name = input.name.toLowerCase();

  // One image is one page, and this was already true before the format-aware pass. It is here
  // so every answer comes from one place.
  if (mime.startsWith("image/")) return { pages: 1, basis: "image" };

  const overCeiling = input.size !== undefined && input.size > PROCESSING_CEILING.maxSourceBytes;
  if (mime === "application/pdf" || name.endsWith(".pdf")) {
    if (overCeiling) return { pages: null, reason: "NOT_READ_OVER_SIZE_LIMIT" };
    try {
      const pages = await readPdf(await input.bytes());
      return pages === null ? { pages: null, reason: "FILE_UNREADABLE" } : { pages, basis: "pdf_page_tree" };
    } catch (error) {
      if (error instanceof PdfReaderUnavailableError) return { pages: null, reason: "PAGE_READER_UNAVAILABLE" };
      throw error;
    }
  }

  const kind = OOXML[mime as keyof typeof OOXML]
    ?? (name.endsWith(".pptx") ? "pptx"
      : name.endsWith(".docx") ? "docx"
        : SPREADSHEET_NAME.test(name) ? "spreadsheet" : null);
  if (kind === "spreadsheet") return countSpreadsheetPages();
  if (overCeiling && (kind === "pptx" || kind === "docx")) return { pages: null, reason: "NOT_READ_OVER_SIZE_LIMIT" };
  if (kind === "pptx") return countPptxSlides(await input.bytes());
  if (kind === "docx") return countDocxPages(await input.bytes());

  // ODT, plain text and anything else. A format that does not state a page count has no page
  // count here: nothing downstream turns this into a number, and the preflight shows its
  // absence rather than a figure derived from the file's size.
  return { pages: null, reason: "FORMAT_DOES_NOT_STATE_PAGES" };
}

/** Counting a file may hold Compile only while it runs: 10 s per file, 60 s for the whole selection. */
export const MEASURE_PER_FILE_MS = 10_000;
export const MEASURE_BATCH_MS = 60_000;

/**
 * Measure a whole selection without freezing the tab.
 *
 * Bounded because each PDF costs a page-tree parse and a folder drop can be 128 of them, and
 * yielding between batches because a preflight that locks the UI for six seconds reads as a
 * crash. Nothing here fails the selection: a file that cannot be measured carries its reason,
 * and the panel shows that reason instead of a page number.
 */
export async function measureSelection(
  inputs: readonly PageCountInput[],
  options: { concurrency?: number; readPdf?: PdfPageReader; onProgress?: (done: number) => void; perFileMs?: number; batchMs?: number } = {},
): Promise<PageCountResult[]> {
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const perFileMs = options.perFileMs ?? MEASURE_PER_FILE_MS;
  const deadline = Date.now() + (options.batchMs ?? MEASURE_BATCH_MS);
  const results = new Array<PageCountResult>(inputs.length);
  let cursor = 0;
  let done = 0;

  const run = async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= inputs.length) return;
      // A count that is still not in by its deadline is `unknown`, so a held-while-counting upload is always released.
      const budget = Math.min(perFileMs, deadline - Date.now());
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<PageCountResult>((resolve) => {
        timer = setTimeout(() => resolve({ pages: null, reason: "MEASUREMENT_TIMED_OUT" }), Math.max(0, budget));
      });
      try {
        results[index] = await Promise.race([measurePages(inputs[index], options.readPdf ?? readPdfPageCount), timedOut]);
      } catch {
        results[index] = { pages: null, reason: "FILE_UNREADABLE" };
      } finally {
        clearTimeout(timer);
      }
      done += 1;
      options.onProgress?.(done);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, inputs.length) }, run));
  return results;
}
