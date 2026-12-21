/*
  Section list-continuation stitching (query-time, deterministic, no model/network).

  Wave 2 R4 q-d02 failure shape: the compiled world split a filing's list lead-in from its
  bullet list into separate section chunks. The pipeline packed the lead-in fragment
  ("Cost of products sold increased as a percent to sales driven by:", page 34) and another
  fragment ("Currency impacts in Cost of Products Sold partially offset by:", page 36), but the
  bullet chunks that actually name the drivers were not retrieved or packed. The reader then
  synthesized an answer from the fragments alone and missed the gold items (COVID-19 vaccine
  manufacturing exit costs, Pharmaceutical currency impacts, MedTech/Consumer Health commodity
  inflation, Consumer Health supply chain benefits).

  A list lead-in that ends with a colon is not a self-contained evidence unit. When such a
  selected section chunk is the last content before a bullet/lowercase continuation chunk in the
  same document, in the same compile run, on the same page and directly after it in bbox reading
  order, this module joins that continuation text to the lead-in for packet text. Ranking, stored
  unit text and off-flag behavior are untouched; a missing/unusable bbox fails closed (no stitch),
  and a continuation already present in the packet is not duplicated.

  Functions are pure over plain data so the pipeline test and the unit test share one truth:
    isListLeadInFragment       -- is this selected chunk a colon-terminated list lead-in?
    isListContinuation         -- does this same-page next chunk continue that list?
    collectListContinuationText -- reading-order walk after the lead-in, bounded by chunks/chars
*/

export const MAX_CONTINUATION_CHUNKS = 2;
export const MAX_CONTINUATION_CHARS = 800;
export const LIST_LEAD_IN_MAX_CHARS = 240;

export type ContinuationChunk = {
  unitId: string;
  text: string;
  pageNumber1: number | null;
  bbox1000: readonly number[] | null;
};

export type ListContinuationOptions = {
  /** Unit ids already in the packet: a continuation already present is not appended again. */
  excludeUnitIds?: ReadonlySet<string>;
  maxChunks?: number;
  maxChars?: number;
};

export type ListContinuationResult = {
  /** Joined continuation text, or "" when nothing qualifies. */
  text: string;
  appendedUnitIds: string[];
};

function readingOrderKey(bbox: readonly number[] | null | undefined): [number, number] | null {
  if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every((value) => typeof value === "number" && Number.isFinite(value))) {
    return null;
  }
  return [bbox[1]!, bbox[0]!];
}

/**
 * True for a short, non-heading section chunk whose last line introduces a list or continuation
 * and ends with a colon (e.g. "Cost of products sold increased as a percent to sales driven by:").
 * Markdown headings ("# ...") and table rows are never lead-in fragments.
 */
export function isListLeadInFragment(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > LIST_LEAD_IN_MAX_CHARS) return false;
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return false;
  if (/^#/.test(lines[0]!)) return false;
  const last = lines[lines.length - 1]!;
  if (!last.endsWith(":") || last.startsWith("|")) return false;
  const prose = last.replace(/:$/, "").trim();
  return prose.includes(" ") && /[\p{L}]{3,}/u.test(prose);
}

/**
 * True for the next same-page chunk that continues a list lead-in: a bullet/numbered item or a
 * lowercase sentence continuation. A heading or table row starts something else, so it stops.
 */
export function isListContinuation(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return false;
  const firstLine = trimmed.split(/\r?\n/, 1)[0]!.trim();
  if (/^#{1,6}\s/.test(firstLine) || firstLine.startsWith("|")) return false;
  if (/^(?:[-•*–—]|\d+[.)])\s+\S/.test(firstLine)) return true;
  return /^\p{Ll}/u.test(firstLine) && /[\p{L}]{3,}/u.test(firstLine);
}

/**
 * Collect the continuation chunks directly after `target` in same-page bbox reading order
 * (top y, then left x). Walks only forward, stops at the first chunk that is not a continuation,
 * and skips (by stopping) when the next continuation chunk is already in the packet. Bounded by
 * maxChunks (default 2) and maxChars (default 800). Fails closed when the target has no usable
 * page or bbox.
 */
export function collectListContinuationText(
  target: ContinuationChunk,
  pageChunks: readonly ContinuationChunk[],
  options: ListContinuationOptions = {},
): ListContinuationResult {
  const maxChunks = options.maxChunks ?? MAX_CONTINUATION_CHUNKS;
  const maxChars = options.maxChars ?? MAX_CONTINUATION_CHARS;
  const exclude = options.excludeUnitIds ?? new Set<string>();
  if (maxChunks <= 0 || maxChars <= 0) return { text: "", appendedUnitIds: [] };
  const targetPage = target.pageNumber1;
  const targetKey = readingOrderKey(target.bbox1000);
  if (targetPage === null || !Number.isInteger(targetPage) || targetPage < 1 || targetKey === null) {
    return { text: "", appendedUnitIds: [] };
  }

  const entries = new Map<string, { chunk: ContinuationChunk; key: [number, number] }>();
  for (const chunk of pageChunks) {
    if (chunk.pageNumber1 !== targetPage) continue;
    const key = readingOrderKey(chunk.bbox1000);
    if (key === null) continue;
    if (!entries.has(chunk.unitId)) entries.set(chunk.unitId, { chunk, key });
  }
  if (!entries.has(target.unitId)) entries.set(target.unitId, { chunk: target, key: targetKey });
  const ordered = [...entries.values()].sort((left, right) =>
    left.key[0] - right.key[0] || left.key[1] - right.key[1] || left.chunk.unitId.localeCompare(right.chunk.unitId));
  const targetIndex = ordered.findIndex((entry) => entry.chunk.unitId === target.unitId);
  if (targetIndex < 0) return { text: "", appendedUnitIds: [] };

  const appended: string[] = [];
  const appendedUnitIds: string[] = [];
  let chars = 0;
  for (const entry of ordered.slice(targetIndex + 1)) {
    if (appended.length >= maxChunks) break;
    if (exclude.has(entry.chunk.unitId)) break; // continuation already in the packet: do not duplicate
    if (!isListContinuation(entry.chunk.text)) break;
    const text = entry.chunk.text.trim();
    const separator = appended.length === 0 ? 0 : 1;
    if (chars + separator + text.length > maxChars) break;
    appended.push(text);
    appendedUnitIds.push(entry.chunk.unitId);
    chars += separator + text.length;
  }
  return { text: appended.join("\n"), appendedUnitIds };
}
