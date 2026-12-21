import { describe, expect, it } from "vitest";
import {
  claimsFromSentences,
  MAX_CLAIM_CHARS,
  MIN_CLAIM_CHARS,
  splitOverlongClaim,
} from "./claim-length";
import { splitClaimSentences } from "./claim-sentences";

// A US-patent-shaped claim: one sentence, well over 500 characters, clauses joined by commas/semicolons.
const LONG_CLAIM = [
  "A braking system for a vehicle having first and second wheels, comprising: a master cylinder coupled to a brake pedal;",
  "a first hydraulic circuit connecting the master cylinder to a first wheel cylinder of the first wheel through a first valve;",
  "a second hydraulic circuit connecting the master cylinder to a second wheel cylinder of the second wheel through a second valve;",
  "a controller configured to close the first valve when the first wheel is slipping, wherein the controller reopens the first valve after a predetermined delay,",
  "and wherein the second valve remains open during the predetermined delay.",
].join(" ");

describe("claimsFromSentences (40Q audit F5)", () => {
  it("keeps an over-500-character sentence as ordered pieces instead of dropping it", () => {
    expect(LONG_CLAIM.length).toBeGreaterThan(MAX_CLAIM_CHARS);
    const claims = claimsFromSentences(splitClaimSentences(LONG_CLAIM));
    expect(claims.length).toBeGreaterThanOrEqual(2);
    for (const claim of claims) {
      expect(claim.length).toBeLessThanOrEqual(MAX_CLAIM_CHARS);
      expect(claim.length).toBeGreaterThanOrEqual(MIN_CLAIM_CHARS);
    }
    // Lossless and in order: the pieces re-read as the sentence.
    expect(claims.join(" ").replace(/\s+/g, " ")).toBe(LONG_CLAIM.replace(/\s+/g, " "));
  });

  it("cuts at a clause boundary rather than mid-phrase when one exists", () => {
    const pieces = splitOverlongClaim(LONG_CLAIM);
    for (const piece of pieces.slice(0, -1)) expect(piece).toMatch(/[;:,]$/u);
  });

  it("keeps the answer-bearing tail of a long claim (the part a 500-char cut-off used to lose)", () => {
    const claims = claimsFromSentences([LONG_CLAIM]);
    expect(claims.some((claim) => claim.includes("remains open during the predetermined delay"))).toBe(true);
  });

  it("does not cut between 'FIG.' and its number, even with no better boundary", () => {
    const filler = "the apparatus recirculates the working fluid through the heat exchanger and back to the reservoir";
    const text = `${filler} ${filler} ${filler} ${filler} ${filler} as shown in FIG. 2 and then ${filler} ${filler}`;
    for (const piece of splitOverlongClaim(text)) expect(piece).not.toMatch(/FIG\.$/u);
  });

  it("hard-cuts a sentence with no whitespace at all, still losslessly", () => {
    const blob = "x".repeat(1300);
    const pieces = splitOverlongClaim(blob);
    expect(pieces.every((piece) => piece.length <= MAX_CLAIM_CHARS)).toBe(true);
    expect(pieces.join("")).toBe(blob);
  });

  it("keeps a short complete statement that the old 20-character floor dropped", () => {
    expect(claimsFromSentences(["The fee is 10%.", "Valve 14 is closed."])).toEqual(["The fee is 10%.", "Valve 14 is closed."]);
  });

  it("still refuses labels and fragments that are not statements", () => {
    expect(claimsFromSentences(["FIG. 1", "OI", "See below", "1234567890", "   ", "PART I Item 1.", "Table of Contents", "I, Timothy D.", "Page Part I Item 1."])).toEqual([]);
  });

  it("never emits a dangling stub (Wave 2 R5 q-a10 shape)", () => {
    expect(claimsFromSentences([
      "This condition is shown in FIG.",
      "As exemplified by U.S.",
      "No, 294,690, filed on Aug.",
      "The condition is shown in FIG. 2.",
    ])).toEqual(["The condition is shown in FIG. 2."]);
  });

  it("deduplicates and keeps first-seen order", () => {
    expect(claimsFromSentences(["The fee is 10%.", "Valve 14 is closed.", "The fee is 10%."]))
      .toEqual(["The fee is 10%.", "Valve 14 is closed."]);
  });

  it("is idempotent on its own output", () => {
    const once = claimsFromSentences(splitClaimSentences(LONG_CLAIM));
    expect(claimsFromSentences(once)).toEqual(once);
  });
});
