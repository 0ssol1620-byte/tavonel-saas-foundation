import { validateSourceAnchor, type JsonPointerAnchor, type TableRowsAnchor, type TextLinesAnchor } from "../../shared/sourceAnchor";
import { NATIVE_TEXT_INPUTS_LIVE, nativeTextIntakeFormats } from "../../shared/nativeTextInputs";
import { textBillingPages } from "../../shared/textBilling";
import { parseTextSource, type TextSourceRefusal } from "../../shared/textSourceIntake";
import { indexNativeText } from "./native-text-segmentation";

/*
  What one `sanitized.utf8` gives a compile (ADR-native-text-source-anchors): the checked text, its
  regions (`native-text-segmentation.ts`) and the document Core's `compile_request.v2` takes. A page
  is never invented for text. All of it is behind `NATIVE_TEXT_INPUTS_LIVE`.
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
  /** CSV records, header included. Null for formats that have none. */
  recordCount: number | null;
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
      recordCount: parsed.manifest.recordCount,
      pageCount: textBillingPages(parsed.text),
    },
  };
}

export type NativeTextAnchor = TextLinesAnchor | TableRowsAnchor | JsonPointerAnchor;

export type NativeTextCoreRegion = {
  regionId: string;
  order: number;
  blockType: "paragraph";
  text: string;
  anchor: NativeTextAnchor;
  authority: "unclassified" | "unknown" | "informal" | "official" | "contractual";
};

/** The native route of Core's `ProductCoreDocument`: no OCR object, no `pageCount`, no page or box. */
export type NativeTextCoreDocument = {
  nativeId: string;
  connectorType: "foundation-r2";
  immutableObjectKey: string;
  textManifestObjectKey: string;
  contentSha256: string;
  title: string;
  sourceFilename: string;
  /** Core reads no storage: it bounds anchors by these counts as we send them. */
  lineCount: number;
  recordCount?: number;
  regions: NativeTextCoreRegion[];
};

export type NativeTextCoreDocumentRefusal =
  | "TEXT_KEY_INVALID"
  | "REGIONS_INVALID"
  | "ANCHOR_INVALID"
  | "ANCHOR_OUT_OF_RANGE"
  | "REGION_TEXT_MISMATCH";

/** One native text source as a compile carries it, beside the OCR inputs of the PDF route. */
export type NativeTextCollectionInput = NativeTextCompileInput & {
  sourceKind: "native_text";
  /** The `sanitized.utf8` object key. */
  textKey: string;
  /** Server-resolved logical connector identity, as on `CollectionOcrInput`. */
  logicalSourceId?: string;
  regions: NativeTextCoreRegion[];
};

// A region id becomes `SourceRef.native_object_id`, Core's `StableId`: three characters or more.
const CORE_REGION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{2,255}$/;
const CORE_MAX_REGIONS = 100_000;
const CORE_MAX_REGION_TEXT = 200_000;

/** Core's `_check_anchor_ranges`: an anchor may not point past the end of the artifact it cites. */
function anchorInRange(anchor: NativeTextAnchor, { lineCount, recordCount }: NativeTextCompileInput): boolean {
  if (anchor.kind === "table_rows") return recordCount !== null && anchor.rowEnd <= recordCount;
  return anchor.lineEnd === undefined || anchor.lineEnd <= lineCount;
}

/**
 * Builds one document for `compile_request.v2` and applies Core's own refusals first, because Core
 * refuses the whole request. It also applies the one check Core cannot: every region has to quote
 * what its anchor points at.
 */
export function buildNativeTextCoreDocument(
  input: NativeTextCompileInput,
  source: { textObjectKey: string; logicalSourceId?: string },
  regions: readonly NativeTextCoreRegion[],
): { ok: true; document: NativeTextCoreDocument } | { ok: false; code: NativeTextCoreDocumentRefusal } {
  const suffix = `/${input.documentId}/${input.versionKey}/sanitized.utf8`;
  if (!source.textObjectKey.endsWith(suffix)) return { ok: false, code: "TEXT_KEY_INVALID" };
  if (regions.length < 1 || regions.length > CORE_MAX_REGIONS
    || new Set(regions.map((region) => region.regionId)).size !== regions.length
    || new Set(regions.map((region) => region.order)).size !== regions.length) {
    return { ok: false, code: "REGIONS_INVALID" };
  }
  const built: NativeTextCoreRegion[] = [];
  const index = indexNativeText(input);
  for (const { regionId, order, blockType, text, anchor, authority } of regions) {
    // Core strips the text and then requires one character; its length limit counts code points.
    if (!CORE_REGION_ID.test(regionId) || !Number.isSafeInteger(order) || order < 0
      || !text.trim() || Array.from(text).length > CORE_MAX_REGION_TEXT) {
      return { ok: false, code: "REGIONS_INVALID" };
    }
    const checked = validateSourceAnchor(anchor);
    if (!checked.valid || checked.anchor.kind === "pdf_region") return { ok: false, code: "ANCHOR_INVALID" };
    if (!anchorInRange(checked.anchor, input)) return { ok: false, code: "ANCHOR_OUT_OF_RANGE" };
    if (!index.matches(checked.anchor, text)) return { ok: false, code: "REGION_TEXT_MISMATCH" };
    built.push({ regionId, order, blockType, text, anchor: checked.anchor, authority });
  }
  return {
    ok: true,
    document: {
      nativeId: source.logicalSourceId ?? input.documentId,
      connectorType: "foundation-r2",
      immutableObjectKey: source.textObjectKey,
      textManifestObjectKey: source.textObjectKey.replace(/sanitized\.utf8$/, "text-manifest.json"),
      contentSha256: input.inputSha256,
      title: `Document ${input.documentId.slice(0, 8)}`,
      sourceFilename: `${input.documentId}.${input.format}`,
      lineCount: input.lineCount,
      ...(input.recordCount === null ? {} : { recordCount: input.recordCount }),
      regions: built,
    },
  };
}
