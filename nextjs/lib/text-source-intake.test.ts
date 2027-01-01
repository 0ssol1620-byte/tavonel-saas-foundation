import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import { validateQualifiedDocumentInput } from "../../shared/qualifiedDocumentInputs";
import {
  classifyTextSource,
  parseTextSource,
  textSourceInputs,
  type TextSourceFormat,
} from "../../shared/textSourceIntake";

const encode = (value: string) => new TextEncoder().encode(value);
const digest = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

async function parsed(value: string | Uint8Array, format: TextSourceFormat) {
  const result = await parseTextSource(typeof value === "string" ? encode(value) : value, format);
  if (!result.ok) throw new Error(`unexpected refusal ${result.code}`);
  return result;
}

async function refusal(value: string | Uint8Array, format: TextSourceFormat) {
  const result = await parseTextSource(typeof value === "string" ? encode(value) : value, format);
  return result.ok ? "OK" : `${result.code}:${result.line}`;
}

describe("classifyTextSource", () => {
  it.each([
    ["notes.md", "text/markdown", "md"],
    ["notes.TXT", "text/plain; charset=utf-8", "txt"],
    ["ledger.csv", "text/csv", "csv"],
    ["a.json", "application/json", "json"],
    ["a.jsonl", "application/x-ndjson", "jsonl"],
  ])("classifies %s as %s", (originalFilename, declaredMimeType, format) => {
    expect(classifyTextSource({ originalFilename, declaredMimeType })).toEqual({ valid: true, format, originalFilename });
  });

  it.each([
    ["../a.md", "text/markdown", "INVALID_FILENAME"],
    ["run.exe.txt", "text/plain", "INVALID_FILENAME"],
    ["a\u202etxt.md", "text/markdown", "INVALID_FILENAME"],
    ["a.md", "constructor", "UNQUALIFIED_MIME"],
    ["a.pdf", "application/pdf", "UNQUALIFIED_MIME"],
    ["a.json", "text/plain", "FILENAME_MIME_MISMATCH"],
  ])("refuses %s as %s", (originalFilename, declaredMimeType, code) => {
    expect(classifyTextSource({ originalFilename, declaredMimeType })).toEqual({ valid: false, code });
  });

  it("opens the upload whitelist for the four intake formats and keeps .jsonl refused", () => {
    for (const [format, { extension, mimeTypes }] of Object.entries(textSourceInputs)) {
      for (const declaredMimeType of mimeTypes) {
        expect(validateQualifiedDocumentInput({ originalFilename: `a${extension}`, declaredMimeType }))
          .toMatchObject(format === "jsonl" ? { valid: false, code: "UNQUALIFIED_MIME" } : { valid: true });
      }
    }
  });
});

describe("parseTextSource", () => {
  it("canonicalizes BOM and newlines and binds both digests", async () => {
    const source = encode("\ufeff# 제목\r\nsecond\rthird\n");
    const result = await parsed(source, "md");
    expect(result.text).toBe("# 제목\nsecond\nthird\n");
    expect(result.manifest).toEqual({
      schema: "tavonel.sanitized_text.v1",
      format: "md",
      sourceSha256: digest(source),
      sourceByteLength: source.byteLength,
      sha256: digest(encode("# 제목\nsecond\nthird\n")),
      byteLength: result.canonicalBytes.byteLength,
      lineCount: 3,
      recordCount: null,
      bomRemoved: true,
      newlinesNormalized: true,
    });
  });

  it("leaves already canonical text byte for byte, without Unicode normalization", async () => {
    const source = encode("e\u0301\ttab\n\nlast");
    const result = await parsed(source, "txt");
    expect(result.canonicalBytes).toEqual(source);
    expect(result.manifest).toMatchObject({ lineCount: 3, bomRemoved: false, newlinesNormalized: false });
  });

  it("refuses size, encoding and control characters", async () => {
    expect(await refusal(new Uint8Array(0), "txt")).toBe("SOURCE_EMPTY:null");
    expect(await refusal(" \n\t\n", "txt")).toBe("SOURCE_EMPTY:null");
    expect(await parseTextSource(encode("abcd"), "txt", { maxBytes: 3 })).toMatchObject({ code: "SOURCE_TOO_LARGE" });
    expect(await refusal(new Uint8Array([0xff, 0xfe, 0x41, 0x00]), "txt")).toBe("ENCODING_UNSUPPORTED:null");
    expect(await refusal(new Uint8Array([0xc7, 0xd1]), "csv")).toBe("ENCODING_UNSUPPORTED:null");
    expect(await refusal("ok\nbad\u0000", "txt")).toBe("CONTROL_CHARACTER:2");
    expect(await refusal("page\fbreak", "txt")).toBe("CONTROL_CHARACTER:1");
    expect(await refusal("\u001b[31m", "md")).toBe("CONTROL_CHARACTER:1");
  });

  it("checks JSON and JSONL structure, naming the bad line", async () => {
    expect((await parsed('{"a":[1,2]}\n', "json")).manifest.lineCount).toBe(1);
    expect(await refusal("{a:1}", "json")).toBe("JSON_INVALID:null");
    expect((await parsed('{"a":1}\n\n{"a":2}\n', "jsonl")).manifest).toMatchObject({ lineCount: 3, recordCount: 2 });
    expect(await refusal('{"a":1}\n{"a":', "jsonl")).toBe("JSONL_INVALID:2");
  });

  it("counts CSV records rather than physical lines", async () => {
    const result = await parsed('id,note\r\n1,"two\r\nlines, ""quoted"""\r\n\r\n3,5" pipe\r\n', "csv");
    expect(result.manifest).toMatchObject({ recordCount: 4, lineCount: 5 });
    expect((await parsed("a,b", "csv")).manifest.recordCount).toBe(1);
  });

  it("refuses CSV whose quoting would shift rows", async () => {
    expect(await refusal('a\n"open\nstill open', "csv")).toBe("CSV_INVALID:2");
    expect(await refusal('"a"b,c', "csv")).toBe("CSV_INVALID:1");
  });
});
