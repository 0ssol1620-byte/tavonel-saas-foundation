import { PROCESSING_CEILING } from "../../../shared/intakeCeiling";
import { exceedsNativeTextCeiling, nativeTextUploadMimes, normalizeDocumentMimeType, qualifiedDocumentInputs, validateQualifiedDocumentInput } from "../../../shared/qualifiedDocumentInputs";
import {
  COMPILE_MAX_DOCUMENTS,
  CORPUS_MAX_DOCUMENTS,
  corpusPartsSentence,
  fileSizeLabel,
  overPerFileCeilingSentence,
} from "../compile-limits";
import type { PageCountResult } from "../page-count";
import { planIntake, type FileVerdict, type IntakeFileInput } from "./split-plan";

/*
  The pre-upload inventory: one plain verdict per chosen file, before any byte is sent.

  A pure view model. It reads what the page already holds (name, size, declared type, the page
  count the browser read out of the file itself) and says what will happen to each file, so the
  person decides while nothing has been spent. It sends nothing, opens nothing, and adds no
  dependency: page counts come from `measureSelection` (`lib/page-count.ts`, pdf.js, already in
  the workspace bundle).

  The verdicts are `planIntake`'s (`lib/intake/split-plan.ts`) with `splitting: false` until a
  splitter ships, so a file past the ceiling is refused with the ceiling it missed and never
  promised a split. What is refused HOLDS the upload: it is neither sent nor dropped, the person
  removes it or chooses to skip it, and a skipped file stays on the list.

  What it does not claim:
    - "unknown" is a PDF whose page count this browser could not read: a password, a damaged file,
      a page reader that did not load, or a count that took too long. The cause is named, never
      guessed between. It does NOT hold the upload and no number is invented for it: it goes up with
      no declared page count, the server counts its pages, and the page ceiling is enforced there.
      The byte ceiling is still judged here, so an unopened PDF over it is refused like any other.
    - "unreadable" is only the planner's known-encrypted refusal, which holds.
    - "possible duplicate" is the same name and size under another path. Nothing is hashed before
      upload, so it is a flag, not a verdict, and it does not hold anything.
    - a page count exists only for a PDF (its page tree) or an image. A Word, slide or sheet file
      is judged on size now, and its pages are checked after upload; the row says so.
*/

export type InventoryVerdict =
  | "counting"
  | "fits"
  | "will_split"
  | "too_large"
  | "unsupported"
  | "unreadable"
  | "unknown"
  | "duplicate";

export type InventoryFileInput = {
  /** Unique within the selection: the relative path. A repeated id is a duplicate selection. */
  id: string;
  name: string;
  /** The type the upload will declare; null when none is known. */
  mime: string | null;
  bytes: number;
  /** Undefined while pages are still being counted; null when counting was not possible. */
  measured?: PageCountResult | null;
};

export type SkippedFile = { id: string; name: string; sentence: string };

export type InventoryRow = {
  id: string;
  name: string;
  verdict: InventoryVerdict;
  /** One sentence a customer can act on. */
  sentence: string;
  bytes: number;
  /** Counted pages (PDF page tree, or an image's one page); null when the format states none before it is read. */
  pages: number | null;
  /** What the page figure is, or why there is none. Never empty. */
  pagesNote: string;
  /** True when this row stops the upload until the person removes it or skips it. */
  holds: boolean;
  /** Parts, when the verdict is will_split. */
  parts: number | null;
  /** Another file with the same name and size, when there is one. A flag, not a verdict. */
  possibleDuplicateOf: string | null;
};

export type InventorySummary = {
  /** Chosen files, not counting files the page already filtered out as unsupported formats. */
  chosen: number;
  /** Files that will be uploaded and processed as the list stands. */
  processed: number;
  /** Files that need a decision: remove or skip. */
  needDecision: number;
  /** Chosen earlier and skipped by the person; still listed. */
  skipped: number;
  /** Selection-time filter: formats that are never uploaded. */
  alreadyExcluded: number;
  stillCounting: number;
  /** Pages of the files that will be processed and have a count; the rest are named, not folded in as zero. */
  pagesCounted: number;
  filesWithoutPageCount: number;
  /** compile batches, from COMPILE_MAX_DOCUMENTS; 0 when nothing is processed. */
  batches: number;
  /** Null when one compile carries everything. Says "separate Worlds" because the parts are not merged. */
  batchSentence: string | null;
  /** True while the person has a decision to make, or the run is over the corpus limit. */
  held: boolean;
  /** The line above the list. */
  headline: string;
};

export type Inventory = { rows: InventoryRow[]; skipped: SkippedFile[]; excluded: string[]; summary: InventorySummary };

export type InventoryOptions = {
  /** Until a splitter ships this stays false and a file past the ceiling is refused, not promised a split. */
  splitting?: boolean;
  skipped?: readonly SkippedFile[];
  /** Names the selection step already filtered out as formats we do not read. */
  excluded?: readonly string[];
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
const mb = fileSizeLabel;

/** The sentence that holds the upload while any file needs a decision, or null. One source for the button, the guards and the notice. */
export function inventoryHoldSentence(summary: Pick<InventorySummary, "needDecision">): string | null {
  const count = summary.needDecision;
  return count > 0
    ? `${count} file${count === 1 ? " needs" : "s need"} a decision before anything is uploaded. Remove ${count === 1 ? "it" : "them"}, or choose Skip these files.`
    : null;
}

/**
 * Why the upload cannot start yet, or null. Page counts that are not all in hold it exactly as a
 * refused file does: a count that is not measured is never assumed, so Compile waits for it.
 */
export function uploadHoldReason(
  counts: readonly unknown[] | null,
  summary: Pick<InventorySummary, "needDecision">,
): string | null {
  if (counts === null) return "Still checking page counts in this browser. Upload and compile unlocks when every file is checked.";
  return inventoryHoldSentence(summary);
}

/**
 * The type the upload will declare for a file: its own when intake accepts it, else the one its
 * name says. Same rule the preflight review applies, in one place.
 */
export function resolveUploadMime(name: string, declared: string | null | undefined): string | null {
  const normalized = declared ? normalizeDocumentMimeType(declared) : "";
  if (normalized && validateQualifiedDocumentInput({ originalFilename: name, declaredMimeType: normalized }).valid) return normalized;
  return [...Object.keys(qualifiedDocumentInputs), ...nativeTextUploadMimes()].find((candidate) => validateQualifiedDocumentInput({ originalFilename: name, declaredMimeType: candidate }).valid) ?? null;
}

function pagesOf(measured: PageCountResult | null | undefined): { pages: number | null; pagesNote: string } {
  if (measured === undefined) return { pages: null, pagesNote: "Checking its page count in this browser." };
  if (measured === null) return { pages: null, pagesNote: "Pages are checked after upload." };
  if (measured.pages === null) {
    if (measured.reason === "FILE_UNREADABLE") return { pages: null, pagesNote: "Could not be opened here to count its pages." };
    if (measured.reason === "PAGE_READER_UNAVAILABLE") return { pages: null, pagesNote: "Its pages could not be counted: the page reader did not load." };
    if (measured.reason === "MEASUREMENT_TIMED_OUT") return { pages: null, pagesNote: "Its pages could not be counted: counting took too long." };
    if (measured.reason === "NOT_READ_OVER_SIZE_LIMIT") return { pages: null, pagesNote: "Not opened: the size alone decides it." };
    return { pages: null, pagesNote: "Pages are checked after upload." };
  }
  if (measured.basis === "pdf_page_tree") return { pages: measured.pages, pagesNote: `${plural(measured.pages, "page")}, counted in this browser.` };
  if (measured.basis === "image") return { pages: 1, pagesNote: "1 page." };
  // pptx slides and a docx's own saved count are not what the reader will render, so they are not a verdict input.
  return { pages: measured.pages, pagesNote: `${plural(measured.pages, "page")} as the file states it; checked after upload.` };
}

const isPdf = (mime: string | null) => mime === "application/pdf";

function rowFromVerdict(
  input: InventoryFileInput,
  verdict: FileVerdict,
  base: Pick<InventoryRow, "pages" | "pagesNote">,
  allowSplit: boolean,
): Omit<InventoryRow, "possibleDuplicateOf"> {
  const common = { id: input.id, name: input.name, bytes: input.bytes, ...base };
  if (verdict.kind === "fits") {
    return {
      ...common, verdict: "fits", holds: false, parts: null,
      sentence: verdict.pageCheck === "counted"
        ? `Fits: ${mb(input.bytes)}, ${plural(verdict.pages ?? 0, "page")}.`
        : `Fits by size (${mb(input.bytes)}). Its pages are checked after upload.`,
    };
  }
  if (verdict.kind === "split") {
    return {
      ...common, verdict: "will_split", holds: false, parts: verdict.parts.length,
      sentence: `Will be split into ${plural(verdict.parts.length, "part")} of up to ${verdict.pagesPerPart} pages.`,
    };
  }
  if (verdict.code === "DUPLICATE_SOURCE_ID") {
    return { ...common, verdict: "duplicate", holds: true, parts: null, sentence: `${input.name} was selected twice. Remove one, or skip it.` };
  }
  if (verdict.code === "ENCRYPTED_SOURCE") {
    return { ...common, verdict: "unreadable", holds: true, parts: null, sentence: verdict.message };
  }
  // Until a splitter ships, every "too large" is the per-file ceiling, said plainly; the planner's split-limit wording would promise a feature.
  // A text file over its own 5 MiB ceiling keeps the planner's sentence; the general one names 25 MB.
  if (verdict.kind === "too_large" && !allowSplit && !exceedsNativeTextCeiling(input.mime ?? "", input.bytes)) {
    return { ...common, verdict: "too_large", holds: true, parts: null, sentence: overPerFileCeilingSentence(input.name, { bytes: input.bytes, pages: isPdf(input.mime) ? base.pages : null }) };
  }
  return { ...common, verdict: verdict.kind, holds: true, parts: null, sentence: verdict.message };
}

function planRow(input: InventoryFileInput, allowSplit: boolean): Omit<InventoryRow, "possibleDuplicateOf"> {
  const base = pagesOf(input.measured);
  const common = { id: input.id, name: input.name, bytes: input.bytes, ...base };

  if (isPdf(input.mime) && input.measured === undefined) {
    return { ...common, verdict: "counting", holds: false, parts: null, sentence: "Checking its page count in this browser." };
  }
  // A PDF whose page tree did not open: size still decides, pages cannot. It is `unknown`, not held: the quote is
  // information, not authorisation, and the server counts and enforces the page ceiling. No page count is declared for it.
  if (isPdf(input.mime) && Number.isSafeInteger(input.bytes) && input.bytes > 0 && (input.measured == null || input.measured.pages === null)) {
    if (Number.isSafeInteger(input.bytes) && input.bytes > PROCESSING_CEILING.maxSourceBytes) {
      return { ...common, verdict: "too_large", holds: true, parts: null, sentence: overPerFileCeilingSentence(input.name, { bytes: input.bytes, pages: null }) };
    }
    const reason = input.measured?.pages === null ? input.measured.reason : null;
    const cause = reason === "PAGE_READER_UNAVAILABLE" ? "the page reader did not load in this browser"
      : reason === "MEASUREMENT_TIMED_OUT" ? "counting took too long"
        : "it may be password-protected or damaged";
    return {
      ...common, verdict: "unknown", holds: false, parts: null,
      sentence: `${input.name}: page count unavailable here (${cause}). The server counts its pages after upload and enforces the page limit.`,
    };
  }
  // Only a PDF's page tree decides anything about pages (`refusablePageCount` makes the same call).
  const planned: IntakeFileInput = {
    id: input.id,
    name: input.name,
    mime: input.mime,
    bytes: input.bytes,
    pages: isPdf(input.mime) && input.measured?.pages != null ? input.measured.pages : null,
  };
  const verdict = planIntake([planned], { splitting: allowSplit }).files[0] as FileVerdict;
  return rowFromVerdict(input, verdict, base, allowSplit);
}

/** Build the inventory for the files as they stand. Order in, order out. */
export function buildIntakeInventory(files: readonly InventoryFileInput[], options: InventoryOptions = {}): Inventory {
  const allowSplit = options.splitting === true;
  const seen = new Set<string>();
  const firstBySignature = new Map<string, string>();
  const rows: InventoryRow[] = files.map((input) => {
    const duplicateId = seen.has(input.id);
    seen.add(input.id);
    const row = duplicateId
      ? {
        id: input.id, name: input.name, bytes: input.bytes, ...pagesOf(input.measured),
        verdict: "duplicate" as const, holds: true, parts: null,
        sentence: `${input.name} was selected twice. Remove one, or skip it.`,
      }
      : planRow(input, allowSplit);
    const signature = `${input.name.split("/").pop()}\u0000${input.bytes}`;
    const earlier = duplicateId ? null : firstBySignature.get(signature) ?? null;
    if (!duplicateId && !firstBySignature.has(signature)) firstBySignature.set(signature, input.id);
    return {
      ...row,
      possibleDuplicateOf: earlier,
      sentence: earlier && row.verdict === "fits"
        ? `${row.sentence} Same name and size as ${earlier}; both will be processed unless you skip one.`
        : row.sentence,
    };
  });

  const skipped = [...(options.skipped ?? [])];
  const excluded = [...(options.excluded ?? [])];
  const needDecision = rows.filter((row) => row.holds).length;
  const processedRows = rows.filter((row) => !row.holds);
  const processed = processedRows.length;
  const counted = processedRows.filter((row) => row.pages !== null && row.verdict !== "counting");
  const batches = processed === 0 ? 0 : Math.ceil(processed / COMPILE_MAX_DOCUMENTS);
  const overRun = processed > CORPUS_MAX_DOCUMENTS;
  const stillCounting = rows.filter((row) => row.verdict === "counting").length;

  const headline = rows.length === 0
    ? "No files chosen."
    : [
      `${plural(processed, "file")} will be processed`,
      needDecision > 0 ? `${needDecision} need${needDecision === 1 ? "s" : ""} a decision before anything is uploaded` : null,
      skipped.length > 0 ? `${skipped.length} skipped` : null,
    ].filter(Boolean).join(" · ") + ".";

  return {
    rows,
    skipped,
    excluded,
    summary: {
      chosen: rows.length,
      processed,
      needDecision,
      skipped: skipped.length,
      alreadyExcluded: excluded.length,
      stillCounting,
      pagesCounted: counted.reduce((total, row) => total + (row.pages ?? 0), 0),
      filesWithoutPageCount: processedRows.filter((row) => row.pages === null && row.verdict !== "counting").length,
      batches,
      batchSentence: corpusPartsSentence(processed),
      held: needDecision > 0 || overRun,
      headline,
    },
  };
}
