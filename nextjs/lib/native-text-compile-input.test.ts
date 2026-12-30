import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { prepareNativeTextCompileInput } from "./native-text-compile-input";

const FIVE_MIB = 5 * 1024 * 1024;
const encode = (text: string) => new TextEncoder().encode(text);
const source = (bytes: Uint8Array, format: unknown) => ({
  documentId: "doc-a", versionKey: createHash("sha256").update(bytes).digest("hex"), format, bytes,
});
const prepare = (bytes: Uint8Array, format: unknown) => prepareNativeTextCompileInput(source(bytes, format), { nativeTextLive: true });

describe("native text compile input", () => {
  it.each([
    ["md", "# Title\n\nbody\n", 3],
    ["txt", "first\nsecond\n", 2],
    ["csv", "name,qty\npump,2\n", 2],
    ["json", '{\n  "qty": 2\n}\n', 3],
  ])("prepares .%s with its own text, digest and line count", async (format, text, lineCount) => {
    const bytes = encode(text);
    const { versionKey } = source(bytes, format);
    expect(await prepare(bytes, format)).toEqual({ ok: true, input: {
      documentId: "doc-a", versionKey, format, text, inputSha256: `sha256:${versionKey}`, lineCount, pageCount: 1,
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

  it("prepares nothing with the gate as shipped", async () => {
    expect(await prepareNativeTextCompileInput(source(encode("text\n"), "txt")))
      .toEqual({ ok: false, code: "NATIVE_TEXT_INPUTS_DISABLED" });
  });
});
