import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";

import fixtures from "../../shared/textSourceFixtures.json";
import {
  classifyTextSource,
  MAX_TEXT_SOURCE_JSON_DEPTH,
  parseTextSource,
  type TextSourceFormat,
} from "../../shared/textSourceIntake";

// The same file is run by quarantine-sidecar/cdr-cloudrun/tests/test_text_source.py.
const bytesOf = (entry: { text?: string; base64?: string }) =>
  new Uint8Array(entry.base64 === undefined ? Buffer.from(entry.text!, "utf8") : Buffer.from(entry.base64, "base64"));
const digest = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

describe("shared text source fixtures", () => {
  it.each(fixtures.accepted)("accepts: $name", async (entry) => {
    const source = bytesOf(entry);
    const result = await parseTextSource(source, entry.format as TextSourceFormat);
    const canonical = new Uint8Array(Buffer.from(entry.canonical, "utf8"));
    expect(result.ok && result.text).toBe(entry.canonical);
    expect(result.ok && result.manifest).toEqual({
      schema: "tavonel.sanitized_text.v1",
      format: entry.format,
      sourceSha256: digest(source),
      sourceByteLength: source.byteLength,
      sha256: digest(canonical),
      byteLength: canonical.byteLength,
      lineCount: entry.lineCount,
      recordCount: entry.recordCount,
      bomRemoved: entry.bomRemoved,
      newlinesNormalized: entry.newlinesNormalized,
    });
  });

  it.each(fixtures.refused)("refuses: $name", async (entry) => {
    expect(await parseTextSource(bytesOf(entry), entry.format as TextSourceFormat))
      .toEqual({ ok: false, code: entry.code, line: entry.line });
  });

  it.each(fixtures.classified)("classifies $filename as $mime", ({ filename, mime, format }) => {
    const result = classifyTextSource({ originalFilename: filename, declaredMimeType: mime });
    expect(result.valid ? result.format : null).toBe(format);
  });

  it("bounds JSON nesting, ignoring brackets inside strings", async () => {
    const nested = (depth: number) => new TextEncoder().encode(`${"[".repeat(depth)}"[[{"${"]".repeat(depth)}`);
    expect((await parseTextSource(nested(MAX_TEXT_SOURCE_JSON_DEPTH), "json")).ok).toBe(true);
    expect(await parseTextSource(nested(MAX_TEXT_SOURCE_JSON_DEPTH + 1), "json"))
      .toEqual({ ok: false, code: "JSON_TOO_DEEP", line: null });
  });
});
