import { describe, expect, it } from "vitest";
import { DRAWING_SHEET_NUMERAL_RATIO, FIGURE_SHEET_BONUS_FRACTION, figureReferenceTokens, isNumeralDense } from "./figure-reference";

describe("figureReferenceTokens", () => {
  it.each([
    ["In FIG. 1, what numerals label the brake pedal?", ["fig1"]],
    ["FIG.1 shows", ["fig1"]],
    ["see Figure 6a for the buckle", ["fig6a"]],
    ["FIGS. 8a, 8b, 8c and 8d show", ["fig8a", "fig8b", "fig8c", "fig8d"]],
    ["In FIG. 6A, what labels", ["fig6a"]],
    ["FIG. 2 and FIG. 3", ["fig2", "fig3"]],
    ["FIG. 1 FIG. 1", ["fig1"]],
  ])("%s", (text, expected) => {
    expect(figureReferenceTokens(text)).toEqual(expected);
  });

  it("finds nothing in text without a figure label, including look-alike words", () => {
    expect(figureReferenceTokens("The configuration figure is stable at 12 units")).toEqual([]);
    expect(figureReferenceTokens("")).toEqual([]);
    expect(figureReferenceTokens("fig leaf 3 times")).toEqual([]);
  });
});

describe("isNumeralDense", () => {
  it("is true for a numeral-heavy drawing sheet and false for prose or empty input", () => {
    expect(isNumeralDense(["fig", "12", "14", "16", "18", "20"])).toBe(true);
    expect(isNumeralDense(["the", "brake", "pedal", "12"])).toBe(false);
    expect(isNumeralDense([])).toBe(false);
  });
  it("exposes the neutral constants", () => {
    expect(DRAWING_SHEET_NUMERAL_RATIO).toBe(0.5);
    expect(FIGURE_SHEET_BONUS_FRACTION).toBe(1);
  });
});
