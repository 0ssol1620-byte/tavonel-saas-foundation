/**
 * The native text table and its intake gate (docs/adr/ADR-native-text-source-anchors.md §1).
 * No imports: `qualifiedDocumentInputs.ts` and `textSourceIntake.ts` both read it.
 */
export const textSourceInputs = {
  md: { extension: ".md", mimeTypes: ["text/markdown", "text/x-markdown"] },
  txt: { extension: ".txt", mimeTypes: ["text/plain"] },
  csv: { extension: ".csv", mimeTypes: ["text/csv"] },
  json: { extension: ".json", mimeTypes: ["application/json"] },
  jsonl: { extension: ".jsonl", mimeTypes: ["application/jsonl", "application/x-ndjson", "application/x-jsonlines"] },
} as const;

/**
 * On: intake takes these formats. The CDR worker sends them to `/v1/sanitize-text` only with
 * TAVONEL_CDR_NATIVE_TEXT="1", so a site deployed before that rollout accepts files nothing reads
 * (docs/NATIVE_TEXT_ENABLE_CHECKLIST.md). The public copy that names the two read paths assumes
 * this is on: roll back by reverting the switch commit, not by flipping this alone.
 */
export const NATIVE_TEXT_INPUTS_LIVE = true;

/** How the two read paths are told apart wherever the site says how a file is read. */
export const OCR_READ_SENTENCE =
  "PDF, Office, OpenDocument and image files are sanitized to PDF and read by OCR, so a passage keeps its page and region.";
export const NATIVE_TEXT_READ_SENTENCE =
  "MD, TXT, CSV and JSON files are read from their own text without OCR, and are cited by line, row or JSON path.";

/** The native text ceiling: intake, the CDR sanitizer and the site's reader all stop here. */
export const MAX_NATIVE_TEXT_SOURCE_BYTES = 5 * 1024 * 1024;

/** `.jsonl` is parsed by the sanitizer but is not part of intake yet. */
export const nativeTextIntakeFormats = ["md", "txt", "csv", "json"] as const;

export type NativeTextMime = (typeof textSourceInputs)[(typeof nativeTextIntakeFormats)[number]]["mimeTypes"][number];

/** Like `ShippedEntries` in the manifest: turning the gate on widens the types with it. */
export type ShippedNativeTextMime = typeof NATIVE_TEXT_INPUTS_LIVE extends true ? NativeTextMime : never;

/** The extension an intake MIME binds, or null when the MIME is not a native text intake type. */
export function nativeTextExtension(mimeType: string): string | null {
  for (let index = 0; index < nativeTextIntakeFormats.length; index += 1) {
    const { extension, mimeTypes } = textSourceInputs[nativeTextIntakeFormats[index]!];
    if ((mimeTypes as readonly string[]).indexOf(mimeType) >= 0) return extension;
  }
  return null;
}
