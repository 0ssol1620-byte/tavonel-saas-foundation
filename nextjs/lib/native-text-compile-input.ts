import { NATIVE_TEXT_INPUTS_LIVE, nativeTextIntakeFormats } from "../../shared/nativeTextInputs";
import { textBillingPages } from "../../shared/textBilling";
import { parseTextSource, type TextSourceRefusal } from "../../shared/textSourceIntake";

/*
  What one `sanitized.utf8` gives a compile (ADR-native-text-source-anchors). Nothing dispatches it
  yet: the Core request requires an OCR object and a page per region, and a page is never invented
  for text. `collection-compile-run.ts` prepares it and stops at that boundary.
*/

export type NativeTextFormat = (typeof nativeTextIntakeFormats)[number];

export type NativeTextCompileInput = {
  documentId: string;
  versionKey: string;
  format: NativeTextFormat;
  /** The canonical text, which every source anchor points into. */
  text: string;
  inputSha256: string;
  lineCount: number;
  /** Standard pages by `textBillingPages`, the count the CDR worker metered. */
  pageCount: number;
};

export type NativeTextCompileRefusal =
  | TextSourceRefusal
  | "NATIVE_TEXT_INPUTS_DISABLED"
  | "FORMAT_UNQUALIFIED"
  | "TEXT_NOT_CANONICAL";

export async function prepareNativeTextCompileInput(
  source: { documentId: string; versionKey: string; format: unknown; bytes: Uint8Array },
  { nativeTextLive = NATIVE_TEXT_INPUTS_LIVE }: { nativeTextLive?: boolean } = {},
): Promise<{ ok: true; input: NativeTextCompileInput } | { ok: false; code: NativeTextCompileRefusal }> {
  if (!nativeTextLive) return { ok: false, code: "NATIVE_TEXT_INPUTS_DISABLED" };
  // The intake list, so `.jsonl` is refused although the sanitizer can parse it.
  const format = nativeTextIntakeFormats.find((item) => item === source.format);
  if (!format) return { ok: false, code: "FORMAT_UNQUALIFIED" };
  const parsed = await parseTextSource(source.bytes, format);
  if (!parsed.ok) return { ok: false, code: parsed.code };
  // The stored object is named by its own digest. A parse that changed a byte means it was not canonical.
  const inputSha256 = `sha256:${source.versionKey}`;
  if (parsed.manifest.sha256 !== inputSha256) return { ok: false, code: "TEXT_NOT_CANONICAL" };
  return {
    ok: true,
    input: {
      documentId: source.documentId,
      versionKey: source.versionKey,
      format,
      text: parsed.text,
      inputSha256,
      lineCount: parsed.manifest.lineCount,
      pageCount: textBillingPages(parsed.text),
    },
  };
}
