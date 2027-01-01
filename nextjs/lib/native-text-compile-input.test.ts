import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { buildNativeTextCoreDocument, prepareNativeTextCompileInput, type NativeTextCoreRegion } from "./native-text-compile-input";

const FIVE_MIB = 5 * 1024 * 1024;
const encode = (text: string) => new TextEncoder().encode(text);
const source = (bytes: Uint8Array, format: unknown) => ({
  documentId: "doc-a", versionKey: createHash("sha256").update(bytes).digest("hex"), format, bytes,
});
const prepare = (bytes: Uint8Array, format: unknown) => prepareNativeTextCompileInput(source(bytes, format), { nativeTextLive: true });

describe("native text compile input", () => {
  it.each([
    ["md", "# Title\n\nbody\n", 3, null],
    ["txt", "first\nsecond\n", 2, null],
    ["csv", "name,qty\npump,2\n", 2, 2],
    ["json", '{\n  "qty": 2\n}\n', 3, null],
  ])("prepares .%s with its own text, digest and counts", async (format, text, lineCount, recordCount) => {
    const bytes = encode(text);
    const { versionKey } = source(bytes, format);
    expect(await prepare(bytes, format)).toEqual({ ok: true, input: {
      documentId: "doc-a", versionKey, format, text, inputSha256: `sha256:${versionKey}`, lineCount, recordCount, pageCount: 1,
    } });
  });

  it("counts pages in code points, not bytes or UTF-16 units", async () => {
    expect(await prepare(encode("😀".repeat(3_000)), "txt")).toMatchObject({ ok: true, input: { pageCount: 1 } });
    expect(await prepare(encode("한".repeat(3_001)), "txt")).toMatchObject({ ok: true, input: { pageCount: 2 } });
  });

  it.each(["jsonl", "html", undefined])("refuses the format %s", async (format) => {
    expect(await prepare(encode('{"a":1}\n'), format)).toEqual({ ok: false, code: "FORMAT_UNQUALIFIED" });
  });

  it("accepts exactly 5 MiB and refuses one byte more", async () => {
    expect(await prepare(new Uint8Array(FIVE_MIB).fill(0x61), "txt")).toMatchObject({ ok: true });
    expect(await prepare(new Uint8Array(FIVE_MIB + 1).fill(0x61), "txt")).toEqual({ ok: false, code: "SOURCE_TOO_LARGE" });
  });

  it.each([
    ["CP949 bytes", new Uint8Array([0xc7, 0xd1, 0xb1, 0xdb]), "txt", "ENCODING_UNSUPPORTED"],
    ["a NUL", encode("a\u0000b"), "txt", "CONTROL_CHARACTER"],
    ["broken JSON", encode("{"), "json", "JSON_INVALID"],
    ["an unclosed quote", encode('a,"b\n'), "csv", "CSV_INVALID"],
    ["a BOM left in the artifact", encode("\ufefftext\n"), "txt", "TEXT_NOT_CANONICAL"],
    ["CRLF left in the artifact", encode("a\r\nb\r\n"), "md", "TEXT_NOT_CANONICAL"],
  ])("refuses %s", async (_name, bytes, format, code) => {
    expect(await prepare(bytes, format)).toEqual({ ok: false, code });
  });

  it("prepares nothing with the gate off, and prepares with the gate as shipped", async () => {
    expect(await prepareNativeTextCompileInput(source(encode("text\n"), "txt"), { nativeTextLive: false }))
      .toEqual({ ok: false, code: "NATIVE_TEXT_INPUTS_DISABLED" });
    expect(await prepareNativeTextCompileInput(source(encode("text\n"), "txt"))).toMatchObject({ ok: true });
  });
});

describe("native text Core document", () => {
  const inputFor = async (text: string, format: string) => {
    const result = await prepare(encode(text), format);
    if (!result.ok) throw new Error(result.code);
    return result.input;
  };
  const keyFor = (versionKey: string) => `immutable/ws/ws/doc-a/${versionKey}/sanitized.utf8`;
  const region = (anchor: NativeTextCoreRegion["anchor"], over: Partial<NativeTextCoreRegion> = {}): NativeTextCoreRegion => ({
    regionId: "reg-1", order: 0, blockType: "paragraph", text: "pump,2", authority: "informal", anchor, ...over,
  });
  const rows = (rowEnd: number) => region({ kind: "table_rows", sheetOrFile: "doc-a.csv", rowStart: 2, rowEnd });
  const lines = (lineEnd: number) => region({ kind: "text_lines", lineStart: 1, lineEnd });
  const csv = () => inputFor("name,qty\npump,2\n", "csv");
  const md = () => inputFor("# Title\n\nbody\n", "md");

  it("sends the manifest key and counts, and no OCR object, page or box", async () => {
    const input = await csv();
    const key = keyFor(input.versionKey);
    expect(buildNativeTextCoreDocument(input, { textObjectKey: key }, [rows(2)])).toStrictEqual({ ok: true, document: {
      nativeId: "doc-a", connectorType: "foundation-r2", immutableObjectKey: key,
      textManifestObjectKey: key.replace("sanitized.utf8", "text-manifest.json"),
      contentSha256: input.inputSha256, title: "Document doc-a", sourceFilename: "doc-a.csv",
      lineCount: 2, recordCount: 2, regions: [rows(2)],
    } });
  });

  it("omits recordCount where the manifest has none", async () => {
    const input = await md();
    const built = buildNativeTextCoreDocument(input, { textObjectKey: keyFor(input.versionKey), logicalSourceId: "src-1" },
      [{ ...lines(3), text: "# Title\n\nbody" }]);
    expect(built).toMatchObject({ ok: true, document: { nativeId: "src-1", lineCount: 3 } });
    expect(built.ok && "recordCount" in built.document).toBe(false);
  });

  it.each([
    ["a line past the end", md, lines(4)],
    ["a record past the end", csv, rows(3)],
    ["table rows where there are no records", md, rows(2)],
    ["a pointer line past the end", md, region({ kind: "json_pointer", pointer: "", lineStart: 1, lineEnd: 4 })],
  ])("refuses %s", async (_name, make, bad) => {
    const input = await make();
    expect(buildNativeTextCoreDocument(input, { textObjectKey: keyFor(input.versionKey) }, [bad]))
      .toEqual({ ok: false, code: "ANCHOR_OUT_OF_RANGE" });
  });

  it.each([
    ["no region", []],
    ["a repeated region id", [lines(1), { ...lines(1), order: 1 }]],
    ["a repeated order", [lines(1), { ...lines(1), regionId: "reg-2" }]],
    ["blank text", [{ ...lines(1), text: " \n" }]],
    ["an id Core refuses", [{ ...lines(1), regionId: "-r1" }]],
    ["an id shorter than Core's three characters", [{ ...lines(1), regionId: "r1" }]],
  ])("refuses %s", async (_name, regions) => {
    const input = await md();
    expect(buildNativeTextCoreDocument(input, { textObjectKey: keyFor(input.versionKey) }, regions))
      .toEqual({ ok: false, code: "REGIONS_INVALID" });
  });

  it("refuses a page anchor and a malformed one", async () => {
    const input = await md();
    for (const anchor of [{ kind: "pdf_region", pageIndex0: 0, pageNumber1: 1, bbox1000: null }, { kind: "text_lines", lineStart: 2, lineEnd: 1 }]) {
      expect(buildNativeTextCoreDocument(input, { textObjectKey: keyFor(input.versionKey) }, [region(anchor as never)]))
        .toEqual({ ok: false, code: "ANCHOR_INVALID" });
    }
  });

  it("refuses a region that does not quote its anchor", async () => {
    const input = await md();
    expect(buildNativeTextCoreDocument(input, { textObjectKey: keyFor(input.versionKey) }, [lines(1)]))
      .toEqual({ ok: false, code: "REGION_TEXT_MISMATCH" });
  });

  it("refuses the key of another version", async () => {
    const input = await md();
    expect(buildNativeTextCoreDocument(input, { textObjectKey: keyFor("f".repeat(64)) }, [lines(1)]))
      .toEqual({ ok: false, code: "TEXT_KEY_INVALID" });
  });
});
