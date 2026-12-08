import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { V36_TRUTH_STATES } from "@/lib/v36/route-map";
import { TRUTH_COPY, TruthLabel } from "@/components/v36/truth-label";

describe("TruthLabel", () => {
  it("has copy for every state plus unknown, and says unknown is not a pass", () => {
    expect(Object.keys(TRUTH_COPY).sort()).toEqual([...V36_TRUTH_STATES, "UNKNOWN"].sort());
    expect(TRUTH_COPY.UNKNOWN.meaning).toMatch(/not a pass/i);
  });

  it("renders the state as words, not colour alone", () => {
    for (const state of [...V36_TRUTH_STATES, "UNKNOWN"] as const) {
      const html = renderToStaticMarkup(createElement(TruthLabel, { state }));
      expect(html).toContain(TRUTH_COPY[state].label);
      expect(html).toContain(TRUTH_COPY[state].meaning);
    }
  });
});
