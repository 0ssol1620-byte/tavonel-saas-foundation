import { PROCESSING_CEILING } from "../../shared/intakeCeiling";
import { exceedsNativeTextCeiling } from "../../shared/qualifiedDocumentInputs";
import { buildIntakeInventory, resolveUploadMime, type Inventory, type InventoryFileInput } from "./intake/inventory";
import type { PageCountResult } from "./page-count";

/*
  The pre-payment check: what will happen to a reader's own files, decided in their browser
  before anything is bought.

  Masterplan §0-2 #2. `/pricing` printed "80 pages, 5 MB" three screens below the plan cards,
  and the first place a buyer could learn their own file missed it was after paying, in the
  workspace. The ceilings are properties of the reading chain rather than of a plan, so the one
  honest answer is to let them check the file they actually intend to compile.

  Nothing here is a new rule. The verdicts are `buildIntakeInventory`'s (which is `planIntake`'s
  with `splitting: false`, the same call the workspace preflight makes), the page counts are
  `measurePages`'s (pdf.js over the page tree), and the ceiling is `PROCESSING_CEILING` -- the
  constant the CDR, the worker and the upload route enforce. A file that reads "refused" here is
  refused there, which is the only reason showing it before payment is honest.

  This module is the pure half: it takes what the browser read (name, size, declared MIME, page
  count) and returns rows plus the funnel reading. It sends nothing, opens nothing, and never
  sees a byte of the file.

  Why an event code per refusal rather than the sentence: the funnel must not carry a filename
  or a page count (`FUNNEL_DETAIL_KEYS` refuses both), so what travels is which ceiling the file
  missed -- `size`, `pages`, `format`, or `other` for the rare shape (an empty file, a duplicate
  selection). That is enough to answer "do buyers bring files we cannot take", which is the
  question §0-2 #2 asks the instrumentation to answer.
*/

export type SourceFitRefusal = "size" | "pages" | "format" | "other";

/** One chosen file, as the browser knows it. `measured` is undefined until counting finishes. */
export type SourceFitFile = {
  /** Unique within the selection. The relative path is what the workspace uses; a name is enough here. */
  id: string;
  name: string;
  /** The type the browser declared, or null. `resolveUploadMime` decides what the upload would call it. */
  mime: string | null;
  bytes: number;
  measured?: PageCountResult | null;
};

export type SourceFitEvent =
  /** Every file in the selection fits, and each page count that could be read was read. */
  | { readonly name: "preflight_confirmed"; readonly detail: { readonly sources: string } }
  /** At least one file would be refused; `code` is the first refusal's ceiling. */
  | { readonly name: "preflight_rejected"; readonly detail: { readonly code: SourceFitRefusal; readonly sources: string } };

export type SourceFitReading = {
  inventory: Inventory;
  /** Files that fit as they are. */
  fits: number;
  /** Files that would be refused, and so hold a real upload. */
  refused: number;
  /** Still being counted: no verdict and no event until every file has been read. */
  stillCounting: boolean;
  /**
   * What the funnel should record for this selection, or null while counting is unfinished and
   * for an empty selection. `sources` is the number of files in the group the name describes.
   */
  event: SourceFitEvent | null;
};

/** Why a file would be refused, from the ceiling it missed rather than from its sentence. */
export function refusalOf(file: SourceFitFile): SourceFitRefusal {
  const mime = resolveUploadMime(file.name, file.mime);
  const pages = file.measured && file.measured.pages !== null ? file.measured.pages : null;
  if (file.bytes > PROCESSING_CEILING.maxSourceBytes || (mime !== null && exceedsNativeTextCeiling(mime, file.bytes))) return "size";
  if (mime === null) return "format";
  if (pages !== null && pages > PROCESSING_CEILING.maxSourcePages) return "pages";
  return "other";
}

/**
 * The reading for one selection. `files` in the order they were chosen; page counts ride along
 * on each file so a re-render with the same selection says the same thing.
 */
export function sourceFitReading(files: readonly SourceFitFile[]): SourceFitReading {
  const inputs: InventoryFileInput[] = files.map((file) => ({
    id: file.id,
    name: file.name,
    mime: resolveUploadMime(file.name, file.mime),
    bytes: file.bytes,
    measured: file.measured,
  }));
  const inventory = buildIntakeInventory(inputs);
  const stillCounting = inventory.summary.stillCounting > 0;
  const fits = inventory.summary.processed;
  const refusedRows = inventory.rows.filter((row) => row.holds);
  const refused = refusedRows.length;

  let event: SourceFitEvent | null = null;
  if (files.length > 0 && !stillCounting) {
    if (refused > 0) {
      const first = files.find((file) => refusedRows.some((row) => row.id === file.id)) ?? files[0];
      event = { name: "preflight_rejected", detail: { code: refusalOf(first), sources: String(refused) } };
    } else if (fits > 0) {
      event = { name: "preflight_confirmed", detail: { sources: String(fits) } };
    }
  }

  return { inventory, fits, refused, stillCounting, event };
}

/** The sentence above the list: the ceiling every row is measured against, in the page's words. */
export const SOURCE_FIT_CEILING_SENTENCE =
  `A file can be at most ${PROCESSING_CEILING.maxSourceBytes / (1024 * 1024)} MB and ${PROCESSING_CEILING.maxSourcePages} pages, on every plan.`;
