import { describe, expect, it } from "vitest";
import {
  LIST_LEAD_IN_MAX_CHARS,
  MAX_CONTINUATION_CHARS,
  MAX_CONTINUATION_CHUNKS,
  collectListContinuationText,
  isListContinuation,
  isListLeadInFragment,
  type ContinuationChunk,
} from "./section-continuation";

const GOLD_BULLETS = [
  "- One-time COVID-19 vaccine manufacturing exit related costs",
  "- Currency impacts in the Pharmaceutical segment",
  "- Commodity inflation in the MedTech and Consumer Health segments partially offset by",
  "- Supply chain benefits in the Consumer Health segment",
].join("\n");

const chunk = (
  unitId: string,
  text: string,
  bbox1000: readonly number[] | null,
  pageNumber1: number | null = 34,
): ContinuationChunk => ({ unitId, text, pageNumber1, bbox1000 });

describe("isListLeadInFragment", () => {
  it("recognizes the q-d02 list lead-in fragments (colon-terminated prose)", () => {
    expect(isListLeadInFragment("Cost of products sold increased as a percent to sales driven by:")).toBe(true);
    expect(isListLeadInFragment("Currency impacts in Cost of Products Sold partially offset by:")).toBe(true);
    expect(isListLeadInFragment("Earnings before tax were driven by the following:")).toBe(true);
  });

  it("rejects complete sentences, headings, tables, bare labels and empty text", () => {
    for (const text of [
      "",
      "   ",
      "The notice period is 45 days.",
      "# Cost of Products Sold and Selling, Marketing and Administrative Expenses:",
      "| Cost of products sold: | 2022 |\n| --- | --- |",
      "| a:",
      "x".repeat(LIST_LEAD_IN_MAX_CHARS) + " driven by:",
    ]) {
      expect(isListLeadInFragment(text), text).toBe(false);
    }
  });
});

describe("isListContinuation", () => {
  it("accepts bullet/numbered lists and lowercase sentence continuations", () => {
    expect(isListContinuation(GOLD_BULLETS)).toBe(true);
    expect(isListContinuation("• Commodity inflation in MedTech")).toBe(true);
    expect(isListContinuation("1. Supply chain benefits in Consumer Health")).toBe(true);
    expect(isListContinuation("partially offset by lower brand marketing expenses")).toBe(true);
  });

  it("rejects headings, tables, empty text and new uppercase sentences", () => {
    for (const text of [
      "",
      "# Results of Operations",
      "| a | b |",
      "The intangible asset amortization expense was $4.3 billion.",
    ]) {
      expect(isListContinuation(text), text).toBe(false);
    }
  });
});

describe("collectListContinuationText", () => {
  const leadIn = chunk("retrieval-unit-lead", "Cost of products sold increased as a percent to sales driven by:", [100, 500, 900, 520], 34);
  const bullets = chunk("retrieval-unit-bullets", GOLD_BULLETS, [100, 540, 900, 620], 34);
  const after = chunk("retrieval-unit-after", "The intangible asset amortization expense included in cost of products sold was $4.3 billion.", [100, 660, 900, 700], 34);
  const earlier = chunk("retrieval-unit-earlier", "Consolidated earnings before provision for taxes on income was $21.7 billion.", [100, 100, 900, 200], 34);
  const otherPage = chunk("retrieval-unit-p33", "- unrelated bullet on page 33", [100, 100, 900, 200], 33);

  it("stitches the q-d02 gold bullet list onto the lead-in in bbox reading order", () => {
    // Input order is deliberately not reading order; the walk sorts by (top y, left x).
    const result = collectListContinuationText(leadIn, [after, otherPage, earlier, bullets, leadIn], {
      excludeUnitIds: new Set(["retrieval-unit-lead"]),
    });
    expect(result.appendedUnitIds).toEqual(["retrieval-unit-bullets"]);
    expect(result.text).toBe(GOLD_BULLETS);
    expect(result.text).toContain("One-time COVID-19 vaccine manufacturing exit related costs");
    expect(result.text).toContain("Currency impacts in the Pharmaceutical segment");
    expect(result.text).toContain("Commodity inflation in the MedTech and Consumer Health segments");
    expect(result.text).toContain("Supply chain benefits in the Consumer Health segment");
  });

  it("does not stitch a chunk already in the packet, or past a non-continuation chunk", () => {
    const alreadyPacked = collectListContinuationText(leadIn, [leadIn, bullets], {
      excludeUnitIds: new Set(["retrieval-unit-lead", "retrieval-unit-bullets"]),
    });
    expect(alreadyPacked).toEqual({ text: "", appendedUnitIds: [] });

    // A heading between the lead-in and the bullets breaks the list: no stitch.
    const heading = chunk("retrieval-unit-heading", "# Next section", [100, 530, 900, 535], 34);
    expect(collectListContinuationText(leadIn, [leadIn, heading, bullets]).text).toBe("");
  });

  it("fails closed without a usable page or bbox, and bounds chunks and characters", () => {
    expect(collectListContinuationText(chunk("retrieval-unit-x", leadIn.text, null), [leadIn, bullets]).text).toBe("");
    expect(collectListContinuationText(chunk("retrieval-unit-x", leadIn.text, [100, 500, 900, 520], null), [leadIn, bullets]).text).toBe("");
    const second = chunk("retrieval-unit-bullets-2", "- Extra bullet item that continues the same list", [100, 630, 900, 650], 34);
    const capped = collectListContinuationText(leadIn, [leadIn, bullets, second], { maxChunks: 1 });
    expect(capped.appendedUnitIds).toEqual(["retrieval-unit-bullets"]);
    const small = collectListContinuationText(leadIn, [leadIn, bullets], { maxChars: 30 });
    expect(small.text).toBe("");
    // defaults are the exported constants
    expect(MAX_CONTINUATION_CHUNKS).toBe(2);
    expect(MAX_CONTINUATION_CHARS).toBe(800);
  });
});
