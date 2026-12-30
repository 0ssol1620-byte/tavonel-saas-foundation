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
 * Off: the upload whitelist is the capability manifest alone. The CDR worker sends these formats to
 * `/v1/sanitize-text` only with TAVONEL_CDR_NATIVE_TEXT="1". Do not turn this on until the live
 * rollout checklist in the ADR is done: nothing compiles a `sanitized.utf8` or shows it in the UI yet.
 */
export const NATIVE_TEXT_INPUTS_LIVE = false;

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
