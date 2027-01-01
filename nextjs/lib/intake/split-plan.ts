import { PROCESSING_CEILING } from "../../../shared/intakeCeiling";
import { NATIVE_TEXT_INPUTS_LIVE, nativeTextExtension } from "../../../shared/nativeTextInputs";
import { NATIVE_TEXT_CEILING_REFUSAL, exceedsNativeTextCeiling, normalizeDocumentMimeType, qualifiedDocumentInputs } from "../../../shared/qualifiedDocumentInputs";

/*
  What will happen to each selected file, decided before a byte moves.

  A pure planner and nothing else: it reads per-file metadata the caller already has (size, MIME,
  a counted page tree) and returns, for every file, one of four verdicts -- it fits as is, it will
  be split into compliant parts, it is too large for anything we do, or it is unsupported. It
  opens no file, hashes nothing, uploads nothing and is not wired into any screen. The upload
  flow, the bridge and the CLI can all call the same function, which is the reason it is a module
  with no browser, no Node and no network in it: `node:crypto` is deliberately absent, because
  this file is meant for the client bundle (see corpus-batching.ts, which fails a build for the
  same import).

  The split arithmetic is `planLargeDocumentAdmission` in `lib/operations-p0.ts`, restated, not
  reinvented: the same average-page byte estimate, the same page cap per part, the same part
  limit, the same refusal codes where one exists. That module imports `node:crypto`, so it cannot
  be imported here; `split-plan.test.ts` imports it in Node and fails when the two disagree
  about the policy numbers or about a part count, so the client's promise and the server's
  admission cannot drift.

  Evidence integrity is the reason parts carry their own geometry. A part is not a new document:
  it is pages `firstPage..lastPage` of one logical source, so every part names that source
  (`partOf`), its place in the sequence, and `pageOffset`, the number to add to a part-local page
  to get the page in the original file. A citation made inside part 3 therefore still resolves to
  the page a person would turn to in the PDF they own. `originalPageNumber` is that arithmetic
  and `partContainingPage` is its inverse; both refuse an out-of-range page rather than clamp it.

  What this does not claim: part byte sizes are estimates from the file's average page weight,
  so every part says `requiresByteVerification` and the splitter must measure its output and
  divide again where a part is over (P0_LARGE_DOCUMENTS.md steps 4-5). Nothing here proves a
  split is possible; it proves only that a split is not ruled out by the policy.
*/

/**
 * The large-document policy's split numbers, restated for the client. Equality with
 * `LARGE_DOCUMENT_POLICY` is asserted by `split-plan.test.ts`.
 */
export const SPLIT_POLICY = {
  splitSourceMaxBytes: 2 * 1024 * 1024 * 1024,
  splitSourceMaxPages: 10_000,
  splitPartMaxBytes: PROCESSING_CEILING.maxSourceBytes,
  splitPartMaxPages: PROCESSING_CEILING.maxSourcePages,
  splitPartLimit: 256,
} as const;

const PDF = "application/pdf";
const SHA256_HEX = /^[a-f0-9]{64}$/;
const ARCHIVE_NAME = /\.(zip|7z|rar|tar|gz)$/i;
const SOURCE_ID_MAX = 512;

/** One selected file, as the caller knows it. Nothing here requires reading the file's bytes. */
export type IntakeFileInput = {
  /** Stable key for this file within the selection (its relative path is fine). Used in lineage ids when no digest is given. */
  id: string;
  /** Shown back to the customer in refusal sentences. */
  name: string;
  /** The declared MIME. Null or unknown is refused, never inferred from the name here. */
  mime: string | null;
  bytes: number;
  /**
   * The page count, when one was counted. Only a PDF's count is acted on: a declared DOCX or PPTX
   * count can exceed what the file renders to, and refusing on it would be refusing on a guess
   * (`refusablePageCount` in page-count.ts makes the same call for the same reason).
   */
  pages?: number | null;
  /** SHA-256 of the original bytes, lowercase hex. Optional at planning time; the splitter needs it before it cuts. */
  sha256?: string | null;
  encrypted?: boolean;
  /** `archive` when this file was found inside a ZIP, so an archive among them is nested. */
  origin?: "direct" | "archive";
};

export type PlanRefusalCode =
  | "SOURCE_ID_INVALID"
  | "DUPLICATE_SOURCE_ID"
  | "FILE_SIZE_INVALID"
  | "FILE_EMPTY"
  | "NESTED_ARCHIVE_NOT_ALLOWED"
  | "ARCHIVE_NOT_EXPANDED"
  | "MIME_UNKNOWN"
  | "UNQUALIFIED_MIME"
  | "ENCRYPTED_SOURCE"
  | "PAGE_COUNT_INVALID"
  | "EMPTY_DOCUMENT"
  | "PAGE_COUNT_UNKNOWN"
  | "SOURCE_TOO_LARGE"
  | "SOURCE_TOO_MANY_PAGES"
  | "NON_PDF_SPLIT_UNSUPPORTED"
  | "SPLIT_NOT_AVAILABLE"
  | "PAGE_EXCEEDS_PART_BYTE_LIMIT"
  | "SPLIT_PART_LIMIT_EXCEEDED";

export type SplitPart = {
  /** `<logicalSourceId>#part-0001`, and the object suffix is the one the server's admission names. */
  partId: string;
  objectSuffix: string;
  ordinal: number;
  partCount: number;
  /** Original-file pages, 1-based and inclusive. */
  firstPage: number;
  lastPage: number;
  pageCount: number;
  /** Add to a part-local page (1-based) to get the original page. */
  pageOffset: number;
  /** An estimate from the average page weight, not a measurement. */
  bytesEstimate: number;
  bytesBasis: "average_page_estimate";
  maxBytes: number;
  requiresByteVerification: true;
  partOf: string;
};

export type PartOfRelation = { kind: "part_of"; from: string; to: string; firstPage: number; lastPage: number };

export type FitsVerdict = {
  kind: "fits";
  id: string;
  name: string;
  logicalSourceId: string;
  bytes: number;
  pages: number | null;
  /** `counted` for a PDF's page tree; `at_processing` when the ceiling on pages can only be met or missed when the file is read. */
  pageCheck: "counted" | "at_processing";
};

export type SplitVerdict = {
  kind: "split";
  id: string;
  name: string;
  logicalSourceId: string;
  /** Null until the caller has hashed the original; the splitter must not cut without one. */
  sourceSha256: string | null;
  bytes: number;
  pages: number;
  pagesPerPart: number;
  parts: SplitPart[];
  relations: PartOfRelation[];
};

export type RefusedVerdict = {
  kind: "too_large" | "unsupported";
  id: string;
  name: string;
  code: PlanRefusalCode;
  /** One sentence a customer can act on. */
  message: string;
};

export type FileVerdict = FitsVerdict | SplitVerdict | RefusedVerdict;

export type IntakePlan = {
  files: FileVerdict[];
  totals: {
    files: number;
    fits: number;
    split: number;
    tooLarge: number;
    unsupported: number;
    /** Sources that will exist after planning: fits plus split, one each however many parts a split has. */
    logicalSources: number;
    /** What is uploaded: every fitting file once, every part of a split once. This is the count that meets the rate and file limits. */
    uploads: number;
    /** Pages of the PDFs that were counted, fits and splits together. Files with no count are not in it. */
    pagesCounted: number;
  };
  /** True when anything is refused, so a caller can hold the Compile button without re-deriving it. */
  blocked: boolean;
};

const refuse = (
  kind: RefusedVerdict["kind"],
  input: Pick<IntakeFileInput, "id" | "name">,
  code: PlanRefusalCode,
  message: string,
): RefusedVerdict => ({ kind, id: input.id, name: input.name, code, message });

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** The id every part of one source shares. A digest, when there is one, so the same bytes are the same source wherever they were picked from. */
export function logicalSourceIdFor(input: Pick<IntakeFileInput, "id" | "sha256">): string {
  const digest = typeof input.sha256 === "string" ? input.sha256.toLowerCase() : "";
  return `lsrc:${SHA256_HEX.test(digest) ? digest : input.id}`;
}

function planOne(input: IntakeFileInput, allowSplit: boolean): FileVerdict {
  const { bytes } = input;
  const size = (n: number) => `${(n / (1024 * 1024)).toFixed(1)} MB`;

  if (!Number.isSafeInteger(bytes) || bytes < 0) {
    return refuse("unsupported", input, "FILE_SIZE_INVALID", `${input.name} reports a size we cannot use, so it was not planned.`);
  }
  if (bytes === 0) return refuse("unsupported", input, "FILE_EMPTY", `${input.name} is empty.`);
  if (ARCHIVE_NAME.test(input.name)) {
    return input.origin === "archive"
      ? refuse("unsupported", input, "NESTED_ARCHIVE_NOT_ALLOWED", `${input.name} is an archive inside an archive. Extract it and add its files directly.`)
      : refuse("unsupported", input, "ARCHIVE_NOT_EXPANDED", `${input.name} is an archive and has to be opened before its files can be planned.`);
  }
  if (input.mime === null || input.mime.trim() === "") {
    return refuse("unsupported", input, "MIME_UNKNOWN", `${input.name} has no file type, so we cannot say what would happen to it.`);
  }
  const mime = normalizeDocumentMimeType(input.mime);
  if (!Object.hasOwn(qualifiedDocumentInputs, mime) && !(NATIVE_TEXT_INPUTS_LIVE && nativeTextExtension(mime) !== null)) {
    return refuse("unsupported", input, "UNQUALIFIED_MIME", `${input.name} is a format we do not read.`);
  }
  if (input.encrypted === true) {
    return refuse("unsupported", input, "ENCRYPTED_SOURCE", `${input.name} is password-protected. Remove the password and add it again.`);
  }
  if (exceedsNativeTextCeiling(mime, bytes)) {
    return refuse("too_large", input, "SOURCE_TOO_LARGE", `${input.name} is ${size(bytes)}. ${NATIVE_TEXT_CEILING_REFUSAL.limit}`);
  }
  if (bytes > SPLIT_POLICY.splitSourceMaxBytes) {
    return refuse("too_large", input, "SOURCE_TOO_LARGE", `${input.name} is ${size(bytes)}; the largest file we can split is ${size(SPLIT_POLICY.splitSourceMaxBytes)}.`);
  }

  const isPdf = mime === PDF;
  const logicalSourceId = logicalSourceIdFor(input);
  const ceiling = PROCESSING_CEILING;
  const declared = input.pages ?? null;

  if (declared !== null && !isCount(declared)) {
    return declared === 0
      ? refuse("unsupported", input, "EMPTY_DOCUMENT", `${input.name} has no pages.`)
      : refuse("unsupported", input, "PAGE_COUNT_INVALID", `${input.name} reports a page count we cannot use, so it was not planned.`);
  }

  if (!isPdf) {
    if (bytes > ceiling.maxSourceBytes) {
      return refuse("too_large", input, "NON_PDF_SPLIT_UNSUPPORTED",
        `${input.name} is ${size(bytes)}; only a PDF can be split, and other formats are limited to ${size(ceiling.maxSourceBytes)}.`);
    }
    return { kind: "fits", id: input.id, name: input.name, logicalSourceId, bytes, pages: declared, pageCheck: "at_processing" };
  }

  // A PDF is planned on its page tree, so a PDF whose tree could not be read is not planned at all.
  if (declared === null) {
    return refuse("unsupported", input, "PAGE_COUNT_UNKNOWN", `${input.name} could not be opened to count its pages, so we cannot tell whether it fits or how to split it.`);
  }
  const pages = declared;
  if (pages > SPLIT_POLICY.splitSourceMaxPages) {
    return refuse("too_large", input, "SOURCE_TOO_MANY_PAGES", `${input.name} has ${pages} pages; the most we can split is ${SPLIT_POLICY.splitSourceMaxPages}.`);
  }
  if (bytes <= ceiling.maxSourceBytes && pages <= ceiling.maxSourcePages) {
    return { kind: "fits", id: input.id, name: input.name, logicalSourceId, bytes, pages, pageCheck: "counted" };
  }

  // Until a splitter ships, a file past the ceiling is refused with the ceiling it missed, never promised a split.
  if (!allowSplit) {
    return refuse("too_large", input, "SPLIT_NOT_AVAILABLE",
      `${input.name} is ${size(bytes)} and ${pages} pages; a file can be at most ${size(ceiling.maxSourceBytes)} and ${ceiling.maxSourcePages} pages. Split it into shorter files and add those.`);
  }

  // Parts are never larger than the policy's part, and never larger than what the processors read.
  const partMaxBytes = Math.min(SPLIT_POLICY.splitPartMaxBytes, ceiling.maxSourceBytes);
  const partMaxPages = Math.min(SPLIT_POLICY.splitPartMaxPages, ceiling.maxSourcePages);
  const averagePageBytes = Math.ceil(bytes / pages);
  // An average above the part limit means at least one page is above it, and one page cannot be divided further.
  if (averagePageBytes > partMaxBytes) {
    return refuse("too_large", input, "PAGE_EXCEEDS_PART_BYTE_LIMIT",
      `${input.name} averages ${size(averagePageBytes)} a page; a part can carry at most ${size(partMaxBytes)}, and a single page cannot be divided.`);
  }
  const pagesPerPart = Math.min(partMaxPages, Math.max(1, Math.floor(partMaxBytes / averagePageBytes)));
  const partCount = Math.ceil(pages / pagesPerPart);
  if (partCount > SPLIT_POLICY.splitPartLimit) {
    return refuse("too_large", input, "SPLIT_PART_LIMIT_EXCEEDED",
      `${input.name} would need ${partCount} parts; the most one file can be split into is ${SPLIT_POLICY.splitPartLimit}.`);
  }

  const parts: SplitPart[] = Array.from({ length: partCount }, (_, index) => {
    const ordinal = index + 1;
    const label = String(ordinal).padStart(4, "0");
    const firstPage = index * pagesPerPart + 1;
    const lastPage = Math.min(pages, firstPage + pagesPerPart - 1);
    const pageCount = lastPage - firstPage + 1;
    return {
      partId: `${logicalSourceId}#part-${label}`,
      objectSuffix: `parts/${label}.pdf`,
      ordinal,
      partCount,
      firstPage,
      lastPage,
      pageCount,
      pageOffset: firstPage - 1,
      bytesEstimate: Math.round((bytes * pageCount) / pages),
      bytesBasis: "average_page_estimate",
      maxBytes: partMaxBytes,
      requiresByteVerification: true,
      partOf: logicalSourceId,
    };
  });
  const sha = typeof input.sha256 === "string" ? input.sha256.toLowerCase() : "";
  return {
    kind: "split",
    id: input.id,
    name: input.name,
    logicalSourceId,
    sourceSha256: SHA256_HEX.test(sha) ? sha : null,
    bytes,
    pages,
    pagesPerPart,
    parts,
    relations: parts.map((part) => ({ kind: "part_of", from: part.partId, to: logicalSourceId, firstPage: part.firstPage, lastPage: part.lastPage })),
  };
}

/**
 * Plan a whole selection. Order in, order out; no clock, no randomness, so the same selection
 * always yields the same part ids and the same page ranges, which is what makes a retry land on
 * the objects the first attempt wrote.
 */
export function planIntake(files: readonly IntakeFileInput[], options: { splitting?: boolean } = {}): IntakePlan {
  // Defaults to true because that is what this module plans. A screen that has not shipped a splitter passes false.
  const allowSplit = options.splitting !== false;
  const seen = new Set<string>();
  const verdicts = files.map((input): FileVerdict => {
    if (typeof input.id !== "string" || input.id === "" || input.id.length > SOURCE_ID_MAX) {
      return refuse("unsupported", { id: String(input.id), name: input.name }, "SOURCE_ID_INVALID", `${input.name} could not be given a stable identity, so it was not planned.`);
    }
    if (seen.has(input.id)) {
      return refuse("unsupported", input, "DUPLICATE_SOURCE_ID", `${input.name} was selected twice under the same identity; only the first is planned.`);
    }
    seen.add(input.id);
    return planOne(input, allowSplit);
  });

  const count = (kind: FileVerdict["kind"]) => verdicts.filter((verdict) => verdict.kind === kind).length;
  let uploads = 0;
  let pagesCounted = 0;
  for (const verdict of verdicts) {
    if (verdict.kind === "fits") {
      uploads += 1;
      if (verdict.pageCheck === "counted" && verdict.pages !== null) pagesCounted += verdict.pages;
    } else if (verdict.kind === "split") {
      uploads += verdict.parts.length;
      pagesCounted += verdict.pages;
    }
  }
  const fits = count("fits");
  const split = count("split");
  const tooLarge = count("too_large");
  const unsupported = count("unsupported");
  return {
    files: verdicts,
    totals: { files: verdicts.length, fits, split, tooLarge, unsupported, logicalSources: fits + split, uploads, pagesCounted },
    blocked: tooLarge + unsupported > 0,
  };
}

/**
 * The page in the original file for a page counted inside one part, or null when the part has no
 * such page. Never clamped: a citation that points past its part is a bug upstream, and
 * returning a plausible number would hide it.
 */
export function originalPageNumber(part: Pick<SplitPart, "pageCount" | "pageOffset">, localPage: number): number | null {
  return Number.isSafeInteger(localPage) && localPage >= 1 && localPage <= part.pageCount ? localPage + part.pageOffset : null;
}

/** The part that holds an original-file page, with the page counted inside it; null when no part does. */
export function partContainingPage(split: Pick<SplitVerdict, "parts">, originalPage: number): { part: SplitPart; localPage: number } | null {
  if (!Number.isSafeInteger(originalPage) || originalPage < 1) return null;
  const part = split.parts.find((candidate) => originalPage >= candidate.firstPage && originalPage <= candidate.lastPage);
  return part ? { part, localPage: originalPage - part.pageOffset } : null;
}
