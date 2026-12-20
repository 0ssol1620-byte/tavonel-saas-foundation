import { describe, expect, it } from "vitest";
import { stripMetricFallback } from "./query-conditional-clause";

describe("stripMetricFallback", () => {
  const gross = "What drove gross margin change as of FY2022 for JnJ?";
  const instruction = " If gross margin is not a useful metric for a company like this, then please state that and explain why.";

  it.each([
    [gross, instruction],
    ["Does Adobe have an improving operating margin profile as of FY2022?", " If operating margin is not a useful metric for Adobe, please state that."],
    ["Roughly how many times has JnJ sold its inventory in FY2022? Calculate inventory turnover ratio for FY2022", "; if conventional inventory management is not meaningful for this company, explain why."],
    [gross, "\nIF gross margin IS  NOT a useful metric, EXPLAIN WHY?  "],
  ])("preserves the search core of %s", (core, tail) => {
    expect(stripMetricFallback(core + tail)).toBe(core);
    expect(stripMetricFallback(core)).toBe(core);
  });

  it.each([
    "What happens if left longer?",
    "How does growth change if we exclude the impact of FX?",
    "Assume that you are an analyst. What is fixed asset turnover? Round your answer.",
    "When did Deborah's parents give her first console?",
    "Why?" + instruction,
    "Calculate the change in annual gross margin." + instruction,
    gross + instruction + " Include FY2021.",
    gross + " If gross margin is not useful, calculate revenue instead.",
    gross + " If revenue declined, explain why.",
    "  " + gross + "  ",
  ])("leaves %s byte-identical", (question) => {
    expect(stripMetricFallback(question)).toBe(question);
  });
});
