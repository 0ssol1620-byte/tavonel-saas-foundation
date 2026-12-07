import { INTAKE_CEILING_STAGES, type IntakeCeilingStage } from "../../../shared/intakeCeiling";
import { SPLIT_POLICY } from "../intake/split-plan";
import type { PdfProbe, UnknownReason } from "./pdf-probe";

/*
  WO-LI-2 phase A. The part rule of `receipts/WO-LARGE-INTAKE/DESIGN.md` 2.3 (d), as a pure module the
  splitter service (quarantine-sidecar/split-cloudrun) and the admission code (phase B) can share:

    - parts are consecutive page ranges, in page order, none of them empty;
    - each part is at most the stage in force's bytes AND pages (F-1: the part limit is the stage's, not a
      second copy of it), so every part is an ordinary document for the unchanged per-part pipeline;
    - a part's bytes are the MEASURED bytes the service reports after writing, never an estimate;
    - a part the service reports as oversize is divided again; a single page that is too heavy is a named
      refusal carrying its page number;
    - the part count and the page count never exceed the policy, and nothing here raises a ceiling.

  Nothing in this file calls the service: `cutSource` takes the call as a function, so the loop is tested
  without a network and phase B decides what the function does (and what it costs).

  Not wired: no route, no store, no flag reads this module, and `SPLITTER_IMPLEMENTED` in flags.ts stays false.
*/

/** The vocabulary of the splitter. `split_limits.py` REFUSAL_CODES lists the same strings; parts-cross-tree.test.ts compares them. */
export const SPLIT_REFUSAL_CODES = [
  "SOURCE_EMPTY",
  "SOURCE_NOT_A_PDF",
  "SOURCE_TOO_LARGE",
  "SOURCE_SHA256_MISMATCH",
  "SOURCE_ENCRYPTED",
  "SOURCE_MALFORMED",
  "SOURCE_PAGE_COUNT_EXCEEDED",
  "SOURCE_PAGE_COUNT_UNVERIFIED",
  "RANGE_INVALID",
  "PART_OVERSIZE",
  "PART_PAGE_TOO_HEAVY",
  "SPLIT_TIMEOUT",
  "SPLIT_CHILD_FAILED",
  "SPLIT_PART_LIMIT_EXCEEDED",
  "SPLIT_PAGE_COUNT_DISAGREE",
  "SPLIT_PARTS_NOT_CONTIGUOUS",
  "SPLIT_STAGE_UNKNOWN",
  "REQUEST_URL_NOT_ALLOWED",
  "TRANSFER_FAILED",
  "SPLIT_UNAVAILABLE",
] as const;
export type SplitRefusalCode = (typeof SPLIT_REFUSAL_CODES)[number];

/** Pod or transfer trouble, not a verdict on the document: the only codes a caller may retry. Mirrors `OPERATIONAL_CODES`. */
export const SPLIT_OPERATIONAL_CODES: readonly SplitRefusalCode[] = ["TRANSFER_FAILED", "SPLIT_UNAVAILABLE"];
export const isOperationalSplitCode = (code: SplitRefusalCode): boolean => SPLIT_OPERATIONAL_CODES.includes(code);

export type PartLimits = { maxBytes: number; maxPages: number };
export type Refusal = { ok: false; code: SplitRefusalCode; detail?: Record<string, number> };

export function partLimitsFor(stage: IntakeCeilingStage): PartLimits {
  const ceiling = INTAKE_CEILING_STAGES[stage];
  return { maxBytes: ceiling.maxSourceBytes, maxPages: ceiling.maxSourcePages };
}

const isStage = (stage: string): stage is `${IntakeCeilingStage}` => Object.hasOwn(INTAKE_CEILING_STAGES, stage);
export function partLimitsForName(stage: string): PartLimits | Refusal {
  return isStage(stage) ? partLimitsFor(stage as unknown as IntakeCeilingStage) : { ok: false, code: "SPLIT_STAGE_UNKNOWN" };
}

/** Zero-based, half-open page range of the ORIGINAL file, the shape `/v1/split-part` takes. */
export type PartRange = { first0: number; end0: number };

const SHA256_HEX = /^[a-f0-9]{64}$/;
const positive = (value: number) => Number.isSafeInteger(value) && value > 0;

export type SourceFacts = { pages: number; bytes: number; stage: IntakeCeilingStage };

/** The pages-per-part to start from: the policy's average-page estimate, capped by the stage. A starting guess only: measurement divides again. */
export function estimatedPagesPerPart({ pages, bytes, stage }: SourceFacts): number {
  const limits = partLimitsFor(stage);
  if (!positive(pages) || !positive(bytes)) return 1;
  const averagePageBytes = Math.ceil(bytes / pages);
  return Math.min(limits.maxPages, Math.max(1, Math.floor(limits.maxBytes / averagePageBytes)));
}

/** Consecutive ranges of `pagesPerPart` pages (the last may be shorter). Refuses what the policy does not allow, before any call. */
export function initialRanges(facts: SourceFacts, pagesPerPart = estimatedPagesPerPart(facts)): PartRange[] | Refusal {
  const { pages, bytes } = facts;
  if (!positive(pages) || !positive(bytes) || !positive(pagesPerPart)) return { ok: false, code: "RANGE_INVALID" };
  if (bytes > SPLIT_POLICY.splitSourceMaxBytes) return { ok: false, code: "SOURCE_TOO_LARGE", detail: { bytes } };
  if (pages > SPLIT_POLICY.splitSourceMaxPages) return { ok: false, code: "SOURCE_PAGE_COUNT_EXCEEDED", detail: { pages } };
  const size = Math.min(pagesPerPart, partLimitsFor(facts.stage).maxPages);
  const count = Math.ceil(pages / size);
  if (count > SPLIT_POLICY.splitPartLimit) return { ok: false, code: "SPLIT_PART_LIMIT_EXCEEDED", detail: { parts: count } };
  return Array.from({ length: count }, (_, index) => ({ first0: index * size, end0: Math.min(pages, (index + 1) * size) }));
}

/** Two halves of a range, or null for a single page (which cannot be divided: the caller refuses it by name). */
export function divideRange(range: PartRange): [PartRange, PartRange] | null {
  const length = range.end0 - range.first0;
  if (length < 2) return null;
  const middle = range.first0 + Math.ceil(length / 2);
  return [{ first0: range.first0, end0: middle }, { first0: middle, end0: range.end0 }];
}

export type CutAnswer =
  | { ok: true; first0: number; end0: number; pages: number; bytes: number; sha256: string }
  | { ok: false; code: SplitRefusalCode; bytes?: number };

export type MeasuredPart = { first0: number; end0: number; pages: number; bytes: number; sha256: string };

/**
 * Cuts a source into parts through `cut`, dividing again where the service says a part came out oversize.
 * Fails closed on the first refusal that is not "this range is too heavy" and on any answer that does not
 * describe the range it was asked for: a service that returns a different range, a count that is not the
 * range's length, or more bytes than the stage allows is never believed.
 */
export async function cutSource(facts: SourceFacts, cut: (range: PartRange) => Promise<CutAnswer>, pagesPerPart?: number):
  Promise<{ ok: true; parts: MeasuredPart[]; calls: number } | Refusal> {
  const planned = initialRanges(facts, pagesPerPart);
  if (!Array.isArray(planned)) return planned;
  const limits = partLimitsFor(facts.stage);
  const pending = [...planned].reverse(); // a stack; the first range is popped first
  const done: MeasuredPart[] = [];
  // The division tree has at most `splitPartLimit` leaves, so the loop makes at most twice that many calls: the part-limit check below is the only bound it needs.
  let calls = 0;
  while (pending.length > 0) {
    if (done.length + pending.length > SPLIT_POLICY.splitPartLimit) return { ok: false, code: "SPLIT_PART_LIMIT_EXCEEDED", detail: { parts: done.length + pending.length } };
    const range = pending.pop()!;
    calls += 1;
    const answer = await cut(range);
    if (answer.ok) {
      const length = range.end0 - range.first0;
      const described = answer.first0 === range.first0 && answer.end0 === range.end0 && answer.pages === length && positive(answer.bytes) && SHA256_HEX.test(answer.sha256);
      if (!described) return { ok: false, code: "SPLIT_CHILD_FAILED" };
      if (answer.bytes > limits.maxBytes) return { ok: false, code: "PART_OVERSIZE", detail: { bytes: answer.bytes, firstPage: range.first0 + 1 } };
      done.push({ first0: answer.first0, end0: answer.end0, pages: answer.pages, bytes: answer.bytes, sha256: answer.sha256 });
      continue;
    }
    // PART_PAGE_TOO_HEAVY is the service saying a single page is over the bytes: the same refusal as a range of one we cannot divide.
    const heavy = (): Refusal => ({ ok: false, code: "PART_PAGE_TOO_HEAVY", detail: { firstPage: range.first0 + 1, ...(answer.bytes === undefined ? {} : { bytes: answer.bytes }) } });
    if (answer.code === "PART_PAGE_TOO_HEAVY") return heavy();
    if (answer.code !== "PART_OVERSIZE") return { ok: false, code: answer.code, ...(answer.bytes === undefined ? {} : { detail: { bytes: answer.bytes } }) };
    const halves = divideRange(range);
    if (halves === null) return heavy();
    pending.push(halves[1], halves[0]);
  }
  return { ok: true, parts: done.sort((a, b) => a.first0 - b.first0), calls };
}

export type PartManifestEntry = {
  ordinal: number;
  /** Original-file pages, 1-based and inclusive. */
  firstPage: number;
  lastPage: number;
  pageCount: number;
  /** Add to a part-local page (1-based) to get the original page. */
  pageOffset: number;
  bytes: number;
  sha256: string;
};
export type PartManifest = {
  sourceSha256: string;
  sourceBytes: number;
  sourcePages: number;
  stage: IntakeCeilingStage;
  parts: PartManifestEntry[];
};

/**
 * The ordered, checked part list a logical document is committed from. Refuses a list that is not exactly
 * the source's pages in order (a gap, an overlap, a short or long total), a part over the stage's bytes or
 * pages, a malformed digest and more parts than the policy. Pure: it reads nothing and trusts nothing.
 */
export function assemblePartManifest(source: { sha256: string; bytes: number; pages: number; stage: IntakeCeilingStage }, parts: readonly MeasuredPart[]):
  { ok: true; manifest: PartManifest } | Refusal {
  if (!SHA256_HEX.test(source.sha256) || !positive(source.bytes) || !positive(source.pages)) return { ok: false, code: "RANGE_INVALID" };
  if (parts.length === 0) return { ok: false, code: "SPLIT_PARTS_NOT_CONTIGUOUS" };
  if (parts.length > SPLIT_POLICY.splitPartLimit) return { ok: false, code: "SPLIT_PART_LIMIT_EXCEEDED", detail: { parts: parts.length } };
  const limits = partLimitsFor(source.stage);
  const ordered = [...parts].sort((a, b) => a.first0 - b.first0);
  let next = 0;
  const entries: PartManifestEntry[] = [];
  for (const [index, part] of ordered.entries()) {
    const length = part.end0 - part.first0;
    if (!Number.isSafeInteger(part.first0) || !Number.isSafeInteger(part.end0) || length < 1 || part.pages !== length) return { ok: false, code: "RANGE_INVALID" };
    if (part.first0 !== next) return { ok: false, code: "SPLIT_PARTS_NOT_CONTIGUOUS", detail: { atPage: next + 1 } };
    if (!positive(part.bytes) || !SHA256_HEX.test(part.sha256)) return { ok: false, code: "SPLIT_CHILD_FAILED" };
    if (length > limits.maxPages || part.bytes > limits.maxBytes) return { ok: false, code: "PART_OVERSIZE", detail: { bytes: part.bytes, firstPage: part.first0 + 1 } };
    entries.push({ ordinal: index + 1, firstPage: part.first0 + 1, lastPage: part.end0, pageCount: length, pageOffset: part.first0, bytes: part.bytes, sha256: part.sha256 });
    next = part.end0;
  }
  if (next !== source.pages) return { ok: false, code: "SPLIT_PARTS_NOT_CONTIGUOUS", detail: { coveredPages: next, sourcePages: source.pages } };
  return { ok: true, manifest: { sourceSha256: source.sha256, sourceBytes: source.bytes, sourcePages: source.pages, stage: source.stage, parts: entries } };
}

/** The original page a part-local page (1-based) is, or null when the page is not in the part. Never clamps. */
export function originalPage(entry: PartManifestEntry, localPage: number): number | null {
  return Number.isSafeInteger(localPage) && localPage >= 1 && localPage <= entry.pageCount ? localPage + entry.pageOffset : null;
}

/** An `unknown` for one of these is the probe saying two readers could read the tree differently: refused, not "undecided". */
const CONTRADICTING_REASONS: ReadonlySet<UnknownReason> = new Set<UnknownReason>([
  "PAGE_TREE_CYCLIC", "PAGE_TREE_TOO_DEEP", "COUNT_MISMATCH", "XREF_MISMATCH", "PAGE_TREE_INVALID", "AMBIGUOUS_STRUCTURE", "OBJECTS_INSIDE_STREAM",
]);

export type PageCountReconciliation = { ok: true; basis: "probe_agrees" | "probe_undecided" } | Refusal;

/**
 * The splitter's page count (pdfium, every page proved to load) against the independent TypeScript probe.
 * pdfium recomputes a page count it does not trust, so a cyclic page tree or a claimed ten million pages
 * comes back as the true leaf count; the probe reports those as `unknown` (a reason in CONTRADICTING_REASONS) or
 * a different number. Agreement is `probe_agrees`; a probe that ran out of budget or does not support a
 * construct is `probe_undecided`, labelled and never counted as an agreement; a disagreement refuses, and so
 * does a count outside what the probe bounded.
 */
export function reconcilePageCounts(splitterPages: number, probe: PdfProbe): PageCountReconciliation {
  if (!positive(splitterPages)) return { ok: false, code: "SOURCE_PAGE_COUNT_UNVERIFIED" };
  switch (probe.status) {
    case "counted":
      return probe.pages === splitterPages ? { ok: true, basis: "probe_agrees" } : { ok: false, code: "SPLIT_PAGE_COUNT_DISAGREE", detail: { splitterPages, probePages: probe.pages } };
    case "unknown":
      if (CONTRADICTING_REASONS.has(probe.reason)) return { ok: false, code: "SPLIT_PAGE_COUNT_DISAGREE", detail: { splitterPages, lowerBound: probe.lowerBound, upperBound: probe.upperBound } };
      return splitterPages >= probe.lowerBound && splitterPages <= probe.upperBound
        ? { ok: true, basis: "probe_undecided" }
        : { ok: false, code: "SPLIT_PAGE_COUNT_DISAGREE", detail: { splitterPages, lowerBound: probe.lowerBound, upperBound: probe.upperBound } };
    case "refused": {
      const code = { EMPTY_SOURCE: "SOURCE_EMPTY", NOT_A_PDF: "SOURCE_NOT_A_PDF", ENCRYPTED_SOURCE: "SOURCE_ENCRYPTED", PAGES_EXCEED_BOUND: "SOURCE_PAGE_COUNT_EXCEEDED" } as const;
      return { ok: false, code: code[probe.code] };
    }
    case "read_failed":
      return { ok: false, code: "SOURCE_PAGE_COUNT_UNVERIFIED" };
  }
}
