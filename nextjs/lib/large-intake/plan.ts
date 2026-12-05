import { PROCESSING_CEILING } from "../../../shared/intakeCeiling";
import { normalizeDocumentMimeType } from "../../../shared/qualifiedDocumentInputs";
import { SPLIT_POLICY, planIntake, type FileVerdict } from "../intake/split-plan";
import type { PageEstimateBasis } from "../usage-pricing";
import { digestOf } from "./digest";
import type { PdfProbe, UnknownReason } from "./pdf-probe";

/*
  WO-LI-1: the server's plan for sources that are already in object storage.

  Pure. It takes what the server learned (a byte size from the object, a probe result for a PDF, and
  the customer's claim) and decides, per source, one of three dispositions:

    ready           fits the processing ceiling as it is. Quoted at the counted pages, or at the
                    ceiling when the count is unknown.
    needs_splitter  larger than one processor request can read, within the split policy, and a
                    splitter exists to cut it. Only reachable when `splitterAvailable` is true; the
                    caller passes `splitterAvailable()` from flags.ts, which is false until WO-LI-2.
    refused         with a code and one sentence. With no splitter this is every source above the
                    ceiling, and the sentence says which ceiling it missed.

  The page count has a basis and the basis is never upgraded: `server_counted` only when the probe
  walked the tree and it agreed with itself; `claimed` is a non-PDF's own declaration (a Word file's
  stored page count), never verified; `unknown` carries the bounds and the reason; `not_counted`
  is a non-PDF with nothing declared. A client's claim about a PDF is compared with the server's
  count and reported, never used in its place.

  Nothing here is derived from a file's size: an unknown PDF within the ceiling is quoted at the
  ceiling's page limit (what the processors enforce), and one above it is refused rather than
  quoted on a guess (DESIGN section 3.1: "a 2 GiB source of unknown pages is never reserved").
*/

export type ProbeResult = Exclude<PdfProbe, { status: "read_failed" }>;

export type PlanSource = {
  id: string;
  /** A neutral name (`file-001.pdf`), never the customer's own: the plan is stored (CN-00 PlanItemName.quoteName). */
  name: string;
  /** sha256 over the workspace, the document id and the real name: it can confirm a name the customer presents, and reveals none. */
  nameHash?: string | null;
  mime: string | null;
  bytes: number;
  /** What the customer's browser said. Compared, never believed. */
  claimedPages: number | null;
  sha256?: string | null;
  /** The PDF probe, or null for anything that is not a PDF. */
  probe: ProbeResult | null;
};

export type PageFact =
  | { basis: "server_counted"; pages: number }
  | { basis: "claimed"; pages: number; upperBound: number }
  | { basis: "not_counted"; upperBound: number }
  | { basis: "unknown"; reason: UnknownReason; lowerBound: number; upperBound: number };

export type Disposition = "ready" | "needs_splitter" | "refused";

export type PlannedFile = {
  id: string;
  name: string;
  nameHash: string | null;
  mime: string | null;
  bytes: number;
  disposition: Disposition;
  /** Null when the source was refused before any page fact existed (not a PDF, encrypted, unsupported type). */
  pages: PageFact | null;
  /** For a PDF the customer gave a count for: whether the server's count agrees. Null when either side has none. */
  claimMatchesServer: boolean | null;
  /** What the quote prices the source with. */
  quoteClaim: { claimedPages: number | null; claimedBasis: PageEstimateBasis | null };
  /** Which verdict the shared planner reached (fits, split, too_large, unsupported); null when the probe decided first. */
  verdictKind: FileVerdict["kind"] | null;
  refusal: { code: string; message: string } | null;
  /**
   * Counts only, never the parts (a 256-part list per source would not fit a stored run). `available` is
   * whether a splitter can do it now; with none, this is what the policy would do, so the customer sees the way forward.
   */
  split: { parts: number; pagesPerPart: number; available: boolean } | null;
};

export type LargeIntakePlan = {
  schema: "tavonel.large_intake.plan.v1";
  splitterAvailable: boolean;
  files: PlannedFile[];
  totals: { files: number; ready: number; needsSplitter: number; refused: number; pagesServerCounted: number; unknownPageFiles: number };
  /** True when anything is refused, so a caller can hold the approve button without re-deriving it. */
  blocked: boolean;
  digest: string;
};

const PDF = "application/pdf";
const CLAIM_BASIS: ReadonlyArray<readonly [(mime: string) => boolean, PageEstimateBasis]> = [
  [(mime) => mime.startsWith("image/"), "image"],
  [(mime) => mime === "application/vnd.openxmlformats-officedocument.presentationml.presentation", "pptx_slides"],
  [(mime) => mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx_declared"],
];

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** The most pages a source of this size may be quoted at when nothing could be counted. Never derived from bytes. */
export function probeUpperBound(bytes: number): number {
  return bytes <= PROCESSING_CEILING.maxSourceBytes ? PROCESSING_CEILING.maxSourcePages : SPLIT_POLICY.splitSourceMaxPages;
}

const PROBE_REFUSALS: Record<Extract<ProbeResult, { status: "refused" }>["code"], string> = {
  EMPTY_SOURCE: "is empty.",
  NOT_A_PDF: "is not a PDF, although it was added as one.",
  ENCRYPTED_SOURCE: "is password-protected. Remove the password and add it again.",
  PAGES_EXCEED_BOUND: "has more pages than we can read in one file or split.",
};

const UNKNOWN_TEXT: Record<UnknownReason, string> = {
  SCAN_BUDGET_EXHAUSTED: "is too large to count before it is read",
  TIME_BUDGET_EXHAUSTED: "took too long to count",
  TRUNCATED_FILE: "looks cut short",
  XREF_MISSING: "has no cross-reference pointer",
  XREF_OFFSET_INVALID: "has a cross-reference pointer that points nowhere",
  ROOT_NOT_VERIFIED: "does not name its page-tree root where a PDF reader would look",
  OBJECTS_INSIDE_STREAM: "carries what looks like another document inside it, so its own pages cannot be told apart",
  STREAM_LENGTH_INVALID: "has a data block whose stated length does not match the file",
  PAGE_TREE_NOT_FOUND: "has no page tree we could find",
  PAGE_TREE_INCOMPLETE: "has a page tree we could not read completely",
  PAGE_TREE_CYCLIC: "has a page tree that refers back to itself",
  PAGE_TREE_TOO_DEEP: "has a page tree nested deeper than we read",
  COUNT_MISMATCH: "states a page count that its pages do not support",
  OBJECT_STREAM_UNSUPPORTED: "keeps its page tree where we could not read it",
  TOO_MANY_OBJECTS: "has more page objects than we read",
  WORK_BUDGET_EXHAUSTED: "took more reading than we allow for one file",
  AMBIGUOUS_STRUCTURE: "has a structure that different PDF readers could read as different page counts",
};

function refused(source: PlanSource, code: string, message: string, extra: Partial<PlannedFile> = {}): PlannedFile {
  return {
    id: source.id, name: source.name, nameHash: source.nameHash ?? null, mime: source.mime, bytes: source.bytes, disposition: "refused", pages: null,
    claimMatchesServer: null, quoteClaim: { claimedPages: null, claimedBasis: null }, verdictKind: null,
    refusal: { code, message }, split: null, ...extra,
  };
}

/** A verdict that is not `fits` and was asked for without splitting is a refusal; `split` cannot occur there and is refused rather than assumed away. */
function refusedBy(source: PlanSource, verdict: FileVerdict, extra: Partial<PlannedFile>): PlannedFile {
  return verdict.kind === "too_large" || verdict.kind === "unsupported"
    ? refused(source, verdict.code, verdict.message, { ...extra, verdictKind: verdict.kind })
    : refused(source, "SPLIT_NOT_AVAILABLE", `${source.name} cannot be planned without a splitter.`, { ...extra, verdictKind: verdict.kind });
}

function planSource(source: PlanSource, splitterAvailable: boolean): PlannedFile {
  const mime = source.mime === null ? "" : normalizeDocumentMimeType(source.mime);
  const base = { id: source.id, name: source.name, nameHash: source.nameHash ?? null, mime: source.mime, bytes: source.bytes };
  const claimed = isCount(source.claimedPages) ? source.claimedPages : null;
  const input = { id: source.id, name: source.name, mime: source.mime, bytes: source.bytes, sha256: source.sha256 ?? null };

  if (mime !== PDF) {
    const verdict = planIntake([{ ...input, pages: null }], { splitting: false }).files[0]!;
    if (verdict.kind !== "fits") return refusedBy(source, verdict, {});
    const basis = CLAIM_BASIS.find(([fits]) => fits(mime))?.[1] ?? null;
    return {
      ...base, disposition: "ready", verdictKind: verdict.kind, refusal: null, split: null, claimMatchesServer: null,
      pages: claimed !== null && basis ? { basis: "claimed", pages: claimed, upperBound: PROCESSING_CEILING.maxSourcePages }
        : { basis: "not_counted", upperBound: PROCESSING_CEILING.maxSourcePages },
      quoteClaim: { claimedPages: basis ? claimed : null, claimedBasis: basis },
    };
  }

  const probe = source.probe;
  if (!probe) return refused(source, "PAGE_COUNT_UNKNOWN", `${source.name} was not opened, so it cannot be planned.`);
  if (probe.status === "refused") return refused(source, probe.code, `${source.name} ${PROBE_REFUSALS[probe.code]}`);

  if (probe.status === "unknown") {
    const pages: PageFact = { basis: "unknown", reason: probe.reason, lowerBound: probe.lowerBound, upperBound: probe.upperBound };
    if (source.bytes > PROCESSING_CEILING.maxSourceBytes) {
      // A source we cannot count and cannot read whole is neither quoted nor split on a guess.
      return refused(source, "PAGE_COUNT_UNKNOWN",
        `${source.name} ${UNKNOWN_TEXT[probe.reason]}, and it is larger than we read in one piece, so we cannot say how many pages it would use. `
        + `It can have at most ${probe.upperBound.toLocaleString("en-US")}. Nothing is reserved on a guess.`, { pages });
    }
    // Within the byte ceiling the processors enforce the page ceiling themselves; ask the planner as if it were full.
    const checked = planIntake([{ ...input, pages: PROCESSING_CEILING.maxSourcePages }], { splitting: false }).files[0]!;
    if (checked.kind !== "fits") return refusedBy(source, checked, { pages });
    return {
      ...base, disposition: "ready", pages, verdictKind: checked.kind, refusal: null, split: null,
      claimMatchesServer: null, quoteClaim: { claimedPages: null, claimedBasis: null },
    };
  }

  // Counted: the planner decides with the server's number, never the client's.
  const counted = probe.pages;
  const verdict = planIntake([{ ...input, pages: counted }], { splitting: splitterAvailable }).files[0]!;
  const pages: PageFact = { basis: "server_counted", pages: counted };
  const claimMatchesServer = claimed === null ? null : claimed === counted;
  const quoteClaim = { claimedPages: counted, claimedBasis: "pdf_page_tree" as const };
  if (verdict.kind === "fits") return { ...base, disposition: "ready", pages, verdictKind: "fits", refusal: null, split: null, claimMatchesServer, quoteClaim };
  if (verdict.kind === "split") {
    return { ...base, disposition: "needs_splitter", pages, verdictKind: "split", refusal: null, claimMatchesServer, quoteClaim,
      split: { parts: verdict.parts.length, pagesPerPart: verdict.pagesPerPart, available: true } };
  }
  const preview = splitterAvailable ? null : planIntake([{ ...input, pages: counted }], { splitting: true }).files[0]!;
  const split = preview?.kind === "split" ? { parts: preview.parts.length, pagesPerPart: preview.pagesPerPart, available: false } : null;
  return refused(source, verdict.code, verdict.message, { pages, verdictKind: verdict.kind, claimMatchesServer, split });
}

export function planLargeIntake(sources: readonly PlanSource[], options: { splitterAvailable: boolean }): LargeIntakePlan {
  const seen = new Set<string>();
  const files = sources.map((source) => {
    if (seen.has(source.id)) {
      return refused(source, "DUPLICATE_SOURCE_ID", `${source.name} was selected twice under the same identity; only the first is planned.`);
    }
    seen.add(source.id);
    return planSource(source, options.splitterAvailable);
  });
  const count = (disposition: Disposition) => files.filter((file) => file.disposition === disposition).length;
  const plan = {
    schema: "tavonel.large_intake.plan.v1" as const,
    splitterAvailable: options.splitterAvailable,
    files,
    totals: {
      files: files.length,
      ready: count("ready"),
      needsSplitter: count("needs_splitter"),
      refused: count("refused"),
      pagesServerCounted: files.reduce((sum, file) => sum + (file.disposition !== "refused" && file.pages?.basis === "server_counted" ? file.pages.pages : 0), 0),
      unknownPageFiles: files.filter((file) => file.pages?.basis === "unknown").length,
    },
    blocked: count("refused") > 0,
  };
  return { ...plan, digest: digestOf(plan) };
}
