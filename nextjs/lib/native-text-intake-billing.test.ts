import { describe, expect, it } from "vitest";
import { TEXT_INPUTS_LIVE } from "../../shared/capabilityManifest";
import { NATIVE_TEXT_INPUTS_LIVE, textSourceInputs } from "../../shared/nativeTextInputs";
import { validateQualifiedDocumentInput } from "../../shared/qualifiedDocumentInputs";
import { countCodePoints, TEXT_CODE_POINTS_PER_PAGE, textBillingPages } from "../../shared/textBilling";
import { parseTextSource } from "../../shared/textSourceIntake";

describe("textBillingPages", () => {
  it.each([
    [0, 1], [1, 1], [2_999, 1], [3_000, 1], [3_001, 2], [6_000, 2], [6_001, 3],
  ])("bills %i code points as %i page(s)", (length, pages) => {
    expect(textBillingPages("a".repeat(length))).toBe(pages);
  });

  it("counts code points, not UTF-16 units or UTF-8 bytes", () => {
    expect(TEXT_CODE_POINTS_PER_PAGE).toBe(3_000);
    expect(countCodePoints("a한😀e\u0301")).toBe(5);
    expect(textBillingPages("😀".repeat(3_000))).toBe(1);
    expect(textBillingPages("한".repeat(3_001))).toBe(2);
  });

  it("bills the normalized artifact: a BOM and the CR of CRLF are not charged", async () => {
    const source = new TextEncoder().encode(`\ufeff${"ab\r\n".repeat(1_000)}`);
    const parsed = await parseTextSource(source, "txt");
    if (!parsed.ok) throw new Error(parsed.code);
    expect(countCodePoints(parsed.text)).toBe(3_000);
    expect(textBillingPages(parsed.text)).toBe(1);
  });
});

const accepted = (["md", "txt", "csv", "json"] as const).flatMap((format) =>
  textSourceInputs[format].mimeTypes.map((mime) => [`a${textSourceInputs[format].extension}`, mime] as const));

describe("native text intake gate", () => {
  it("ships off, and never beside the LibreOffice text gate", () => {
    expect(NATIVE_TEXT_INPUTS_LIVE).toBe(false);
    expect(TEXT_INPUTS_LIVE && NATIVE_TEXT_INPUTS_LIVE).toBe(false);
  });

  it.each(accepted)("refuses %s (%s) by default", (originalFilename, declaredMimeType) => {
    expect(validateQualifiedDocumentInput({ originalFilename, declaredMimeType }))
      .toEqual({ valid: false, code: "UNQUALIFIED_MIME" });
  });

  it.each(accepted)("accepts %s (%s) when the gate is on", (originalFilename, declaredMimeType) => {
    expect(validateQualifiedDocumentInput({ originalFilename, declaredMimeType }, { nativeTextLive: true }))
      .toEqual({ valid: true, normalizedMimeType: declaredMimeType, originalFilename });
  });

  it("keeps .jsonl out and keeps the extension and filename rules with the gate on", () => {
    const check = (originalFilename: string, declaredMimeType: string) =>
      validateQualifiedDocumentInput({ originalFilename, declaredMimeType }, { nativeTextLive: true });
    for (const mime of textSourceInputs.jsonl.mimeTypes) {
      expect(check("a.jsonl", mime)).toEqual({ valid: false, code: "UNQUALIFIED_MIME" });
    }
    expect(check("a.txt", "text/markdown")).toEqual({ valid: false, code: "FILENAME_MIME_MISMATCH" });
    expect(check("run.exe.md", "text/markdown")).toEqual({ valid: false, code: "INVALID_FILENAME" });
    expect(check("../a.md", "text/markdown")).toEqual({ valid: false, code: "INVALID_FILENAME" });
    expect(check("a.md", "constructor")).toEqual({ valid: false, code: "UNQUALIFIED_MIME" });
    expect(check("a.pdf", "application/pdf")).toMatchObject({ valid: true });
  });
});
