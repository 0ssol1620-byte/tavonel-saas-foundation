/**
 * Page metering for native text sources: 3,000 Unicode code points of the normalized artifact are
 * one standard page, rounded up, at least one. The artifact is `parseTextSource`'s canonical text
 * (BOM removed, LF newlines), so line endings and encoding marks are never billed.
 *
 * The CDR worker meters a native text read with this (sanitize.ts) only when TAVONEL_CDR_NATIVE_TEXT
 * is "1". No reservation calls it: intake holds the processing ceiling for an uncounted format.
 */
export const TEXT_CODE_POINTS_PER_PAGE = 3_000;

/** Code points, not UTF-16 units: a surrogate pair is one. */
export function countCodePoints(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) index += 1;
    }
    count += 1;
  }
  return count;
}

export function textBillingPages(canonicalText: string): number {
  return Math.max(1, Math.ceil(countCodePoints(canonicalText) / TEXT_CODE_POINTS_PER_PAGE));
}
