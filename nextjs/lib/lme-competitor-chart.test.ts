import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LME_CHART, LME_ROWS, lmePosition } from "./lme-competitor-chart";
import { LmeCompetitorChart } from "../app/benchmarks/lme-chart";

const html = renderToStaticMarkup(createElement(LmeCompetitorChart));
const text = html.replace(/<[^>]*>/g, " ").replace(/&[a-z]+;|&#x?[0-9a-f]+;/gi, " ").replace(/\s+/g, " ");
const css = readFileSync(path.join(import.meta.dirname, "../app/benchmarks/lme-chart.module.css"), "utf8");

describe("LongMemEval-S competitor chart", () => {
  it("carries exactly the figures it was given", () => {
    const by = Object.fromEntries(LME_ROWS.map((r) => [r.id, r.value]));
    expect(by).toEqual({
      "tavonel-rrf1": 93.0, "tavonel-sess": 93.4, zep: 90.2, honcho: 92.6,
      supermemory: 94.0, mem0: 94.4, hindsight: 94.6,
    });
  });

  it("derives our two figures from counts out of 500", () => {
    expect((465 / 500) * 100).toBeCloseTo(93.0, 5);
    expect((467 / 500) * 100).toBeCloseTo(93.4, 5);
  });

  it("is ordered by value, ours included", () => {
    const values = LME_ROWS.map((r) => r.value);
    expect(values).toEqual([...values].sort((a, b) => b - a));
  });

  it("labels the vendors' figures as self-reported and the setup as different", () => {
    expect(text).toContain("Self-reported · setup differs");
    expect(LME_ROWS.filter((r) => r.kind === "reported").every((r) => r.note === "self-reported")).toBe(true);
    expect(LME_ROWS.filter((r) => r.kind === "reported")).toHaveLength(5);
  });

  it("states the retrieval stage, the result-file hash and the cut axis", () => {
    expect(text).toContain("retrieval stage");
    expect(text).toContain("No answer was generated or graded");
    expect(text).toContain(`SHA-256 ${LME_CHART.resultFileSha256Prefix}`);
    expect(text).toContain("not from zero");
    expect(LME_CHART.resultFileSha256Prefix).toBe("a2beafbc");
  });

  it("makes no ranking, superiority or accuracy claim", () => {
    const lower = html.toLowerCase();
    for (const word of ["accuracy", "beats", "outperform", "best", "leaderboard", "state-of-the-art", "sota", "#1", "wins"]) {
      expect(lower, word).not.toContain(word);
    }
    expect(lower).toContain("not a ranking");
  });

  it("places dots inside the axis", () => {
    for (const row of LME_ROWS) {
      expect(lmePosition(row.value)).toBeGreaterThan(0);
      expect(lmePosition(row.value)).toBeLessThan(100);
    }
  });

  it("uses a real table, with the plot hidden from assistive tech", () => {
    expect(html).toContain("<table");
    expect(html).toContain('scope="row"');
    expect(html).toContain('aria-hidden="true"');
  });

  it("is built from existing tokens: no hex colour, no side stripe", () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/border-(left|inline-start)/);
    expect(css).toContain("var(--verified)");
  });
});
