import { CAPABILITY_MANIFEST, deriveUploadWhitelist } from "./capabilityManifest";
import { MAX_NATIVE_TEXT_SOURCE_BYTES, NATIVE_TEXT_INPUTS_LIVE, nativeTextExtension, nativeTextIntakeFormats, textSourceInputs, type ShippedNativeTextMime } from "./nativeTextInputs";
import type { CapabilityStatusAcceptedAtUpload } from "./uskcEnums";

/*
  The intake whitelist is a projection of the Capability Manifest now, not a list.

  The eleven entries and their extensions are unchanged -- `server/foundation/capabilityManifest.test.ts`
  asserts this record deep-equals the literal that used to be written here, so the upload path
  sees exactly what it saw before. What changed is where a twelfth format gets added: in the
  manifest, beside its support tier, what it preserves and what it does not -- the one place
  that also updates the website, the file picker and the rejection copy.

  The mime union stays literal. It is derived at the type level from the manifest entries whose
  status is one of the four accepted at upload, so `QualifiedDocumentMime` narrows exactly as it
  did when this object was written out by hand.
*/
type AcceptedEntry = Extract<
  (typeof CAPABILITY_MANIFEST)["entries"][number],
  { status: CapabilityStatusAcceptedAtUpload }
>;

export type QualifiedDocumentMime = AcceptedEntry["mime"];

// The value type is `readonly` because the hand-written literal was `as const`: pushing an
// extension onto the intake whitelist at runtime was a type error before and stays one.
export const qualifiedDocumentInputs: Record<QualifiedDocumentMime, readonly string[]> =
  deriveUploadWhitelist(CAPABILITY_MANIFEST) as Record<QualifiedDocumentMime, string[]>;

export type QualifiedInputDecision =
  | { valid: true; normalizedMimeType: QualifiedDocumentMime | ShippedNativeTextMime; originalFilename: string }
  | { valid: false; code: "INVALID_FILENAME" | "UNQUALIFIED_MIME" | "FILENAME_MIME_MISMATCH" };

export function normalizeDocumentMimeType(value: string) {
  return value.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

/*
  Filename normalization (blueprint 2026-09-08 section 36, S-67).

  Traversal, control characters and the bare `.`/`..` were already refused. What was not:

    LENGTH        -- an unbounded name is a value this deployment stores and later renders. 255
                     is what every filesystem and every archive format agrees on.

    FORMAT CHARS  -- Unicode Cf: the right-to-left override, the zero-width joiners, the bidi
                     isolates. A name carrying U+202E renders to a reader as though its
                     extension were something else, which is the double-extension attack
                     without a double extension. Nothing legible puts one in a filename, and
                     they are refused rather than stripped: silently rewriting a customer's
                     filename would hide exactly the thing worth seeing.

    SECOND EXT    -- `report.exe.pdf` passes an extension check and is still a file somebody
                     will double-click after downloading it. The trailing extension must still
                     match the declared MIME; this refuses an executable one hiding behind it.

  NFC is applied rather than asserted. macOS hands the browser decomposed filenames, so
  refusing a name that is not already composed would refuse ordinary Korean and Japanese
  filenames from half the laptops this product is sold to. The composed form is what is
  validated and what is returned, so the same file uploaded twice is the same name twice.
*/
const MAX_FILENAME_LENGTH = 255;
/*
  The format characters that make a displayed filename lie: the soft hyphen, the Arabic letter
  mark, the Mongolian vowel separator, the zero-width and bidi range, the invisible-operator and
  bidi-isolate range, the BOM, the interlinear annotation marks, and the lead surrogate of the
  plane-14 tag block, where an entire invisible ASCII alphabet lives.

  Code-unit ranges rather than a Unicode property escape, because the root package's tsconfig
  declares no `target` and so type-checks at the ES5 default, where `\p{Cf}` is a compile error.
  This file is imported by both packages, and a guard that only compiles in one of them is not a
  guard. (That missing `target` is real config debt and is recorded in the lane report; silently
  raising it here would change class-field emit semantics for the Vite client, which is not this
  lane's call to make.)

  The list is the display-affecting subset of Cf rather than all of it. An Arabic number sign is
  a format character and spoofs nothing, and refusing it would refuse ordinary filenames.
*/
const FORMAT_CHARACTER_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x00ad, 0x00ad], [0x061c, 0x061c], [0x180e, 0x180e], [0x200b, 0x200f], [0x202a, 0x202e],
  [0x2060, 0x2064], [0x2066, 0x206f], [0xfeff, 0xfeff], [0xfff9, 0xfffb], [0xdb40, 0xdb40],
];

function hasFormatCharacter(value: string) {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (FORMAT_CHARACTER_RANGES.some(([low, high]) => code >= low && code <= high)) return true;
  }
  return false;
}

/** Extensions that make a downloaded file executable by double-clicking it. */
const EXECUTABLE_EXTENSIONS = new Set([
  "exe", "dll", "scr", "bat", "cmd", "com", "pif", "msi", "msp", "cpl", "jar", "app",
  "ps1", "psm1", "sh", "bash", "zsh", "vbs", "vbe", "js", "mjs", "cjs", "jse", "wsf",
  "wsh", "hta", "lnk", "reg", "scf", "iso", "img",
]);

function executableSecondExtension(filename: string) {
  const parts = filename.toLowerCase().split(".");
  // parts.at(-1) is the extension the MIME check binds; parts.at(-2) is the one nothing looks
  // at, which is precisely why it is where an executable hides.
  return parts.length >= 3 && EXECUTABLE_EXTENSIONS.has(parts.at(-2) ?? "");
}

/** Validates client-declared metadata only; CDR must still independently inspect the bytes. */
export function validateQualifiedDocumentInput({
  originalFilename,
  declaredMimeType,
}: {
  originalFilename: string;
  declaredMimeType: string;
}, { nativeTextLive = NATIVE_TEXT_INPUTS_LIVE }: { nativeTextLive?: boolean } = {}): QualifiedInputDecision {
  const composed = originalFilename.normalize("NFC");
  const filename = composed.trim();
  if (!filename || filename !== composed || /[\u0000-\u001f\u007f\\/]/.test(filename) || filename === "." || filename === "..") {
    return { valid: false, code: "INVALID_FILENAME" };
  }
  if (filename.length > MAX_FILENAME_LENGTH
    || hasFormatCharacter(filename)
    || executableSecondExtension(filename)) {
    return { valid: false, code: "INVALID_FILENAME" };
  }
  const normalizedMimeType = normalizeDocumentMimeType(declaredMimeType);
  // `Object.hasOwn`, not `in`: `in` walks the prototype, so a declared MIME of "constructor" or
  // "__proto__" passed this guard and then threw on `.some`, turning a refusal into a 500.
  const nativeExtension = nativeTextLive ? nativeTextExtension(normalizedMimeType) : null;
  const extensions: readonly string[] | null = nativeExtension !== null ? [nativeExtension]
    : Object.hasOwn(qualifiedDocumentInputs, normalizedMimeType)
      ? qualifiedDocumentInputs[normalizedMimeType as QualifiedDocumentMime]
      : null;
  if (!extensions) {
    return { valid: false, code: "UNQUALIFIED_MIME" };
  }
  const qualifiedMimeType = normalizedMimeType as QualifiedDocumentMime | ShippedNativeTextMime;
  const lowerFilename = filename.toLowerCase();
  if (!extensions.some((extension) => lowerFilename.endsWith(extension))) {
    return { valid: false, code: "FILENAME_MIME_MISMATCH" };
  }
  // The composed name, not the one that arrived: what is stored must be what was validated.
  return { valid: true, normalizedMimeType: qualifiedMimeType, originalFilename: filename };
}

/** True when the native text path is on and a native text source is above its own ceiling. */
export function exceedsNativeTextCeiling(
  mimeType: string,
  byteLength: number,
  { nativeTextLive = NATIVE_TEXT_INPUTS_LIVE }: { nativeTextLive?: boolean } = {},
): boolean {
  return nativeTextLive
    && nativeTextExtension(normalizeDocumentMimeType(mimeType)) !== null
    && byteLength > MAX_NATIVE_TEXT_SOURCE_BYTES;
}

/** The body every intake route answers with for that refusal. */
export const NATIVE_TEXT_CEILING_REFUSAL = {
  maxBytes: MAX_NATIVE_TEXT_SOURCE_BYTES,
  limit: "Text sources (.md, .txt, .csv, .json) can be at most 5 MiB each.",
} as const;

/** One MIME per native text format, for typing a file from its name. Empty while the gate is off. */
export function nativeTextUploadMimes(
  { nativeTextLive = NATIVE_TEXT_INPUTS_LIVE }: { nativeTextLive?: boolean } = {},
): string[] {
  return nativeTextLive ? nativeTextIntakeFormats.map((format) => textSourceInputs[format].mimeTypes[0]) : [];
}
