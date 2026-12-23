import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { LME_CHART, LME_OURS, LME_REPORTED } from "./lme-competitor-chart";
import { LmeCompetitorChart } from "../app/benchmarks/lme-chart";

const html = renderToStaticMarkup(createElement(LmeCompetitorChart));
const text = html.replace(/<[^>]*>/g, " ").replace(/&[a-z]+;|&#x?[0-9a-f]+;/gi, " ").replace(/\s+/g, " ");
const css = readFileSync(path.join(import.meta.dirname, "../app/benchmarks/lme-chart.module.css"), "utf8");

describe("LongMemEval-S figures", () => {
  const tables = html.match(/<table[\s\S]*?<\/table>/g) ?? [];

  it("publishes the official 470 figure and the 500 figure, each derived from its count", () => {
    expect(LME_OURS.map((r) => [r.passed, r.questions, r.value])).toEqual([[440, 470, 93.6], [465, 500, 93.0]]);
    for (const row of LME_OURS) expect(Number(((row.passed / row.questions) * 100).toFixed(1))).toBe(row.value);
  });

  it("never puts our retrieval figures and a vendor's figure in the same table", () => {
    expect(tables).toHaveLength(2);
    const [ours, theirs] = tables as [string, string];
    expect(ours).toContain("retrieval All@5");
    for (const row of LME_REPORTED) {
      expect(ours).not.toContain(row.name);
      expect(theirs).toContain(row.name);
    }
    expect(theirs).not.toContain("Tavonel");
  });

  it("names a unit and a source on every vendor row, in an order that ranks nothing", () => {
    for (const row of LME_REPORTED) {
      expect(text).toContain(row.unit);
      expect(row.source).toMatch(/^https:\/\//);
      expect(html).toContain(`href="${row.source}"`);
    }
    const names = LME_REPORTED.map((r) => r.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b)));
    expect(text).toContain(`read from the linked pages on ${LME_CHART.checkedOn}`);
  });

  it("states the stage, the missing reader and judge, the date and both hashes", () => {
    expect(text).toContain("Retrieval stage only");
    expect(text).toContain("no reader model, no judge");
    expect(text).toContain(`measured ${LME_CHART.measuredOn}`);
    expect(text).toContain(`SHA-256 ${LME_CHART.datasetSha256Prefix}`);
    expect(text).toContain(`SHA-256 ${LME_CHART.resultFileSha256Prefix}`);
  });

  it("makes no ranking, superiority or accuracy claim", () => {
    const lower = html.toLowerCase();
    for (const word of ["accuracy", "beats", "outperform", "best", "leaderboard", "state-of-the-art", "sota", "#1", "wins"]) {
      expect(lower, word).not.toContain(word);
    }
    expect(lower).toContain("not a ranking");
  });

  it("uses real tables with row headers", () => {
    expect(html).toContain('scope="row"');
  });

  it("is built from existing tokens: no hex colour, no side stripe", () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
    expect(css).not.toMatch(/border-(left|inline-start)/);
    expect(css).toContain("var(--verified)");
  });
});
