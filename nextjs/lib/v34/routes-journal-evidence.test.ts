import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ARTICLE as FINANCEBENCH, Body as FinancebenchBody, SELF, STRICT } from "@/components/v34/routes/journal-financebench/financebench-article";
import { Body as MissesBody, MISS_NOTES, MISSES_FILE } from "@/components/v34/routes/journal-lme-misses/lme-misses-article";
import { Body as OcrBody, RULE } from "@/components/v34/routes/journal-ocr-skip/ocr-skip-article";
import { CompanyBody } from "@/components/v34/routes/company/company";
import misses from "@/public/benchmark-data/longmemeval-s-500q-misses.json";
import sitemap from "@/app/sitemap";
import { ENTITY_DISAMBIGUATION } from "@/lib/entity-disambiguation";
import { h1Text } from "./route-test-support";
import { v34Route } from "./routes";

const root = join(import.meta.dirname, "../..");
const DATES = { published: "2026-12-26", modified: "2026-12-26" };
const text = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">");
const render = (Body: typeof MissesBody) => renderToStaticMarkup(createElement(Body, DATES));

const PATHS = [
  ["journal-lme-misses", "/journal/longmemeval-13-misses", MissesBody],
  ["journal-financebench", "/journal/financebench-self-vs-strict-judge", FinancebenchBody],
  ["journal-ocr-skip", "/journal/ocr-skip-router", OcrBody],
] as const;

describe("measurement articles", () => {
  it.each(PATHS)("%s is live at %s, listed in the sitemap, with its registry title as the h1", (key, path, Body) => {
    expect(v34Route(key).path).toBe(path);
    expect(v34Route(key).release).toBe("live");
    expect(sitemap().map((entry) => entry.url)).toContain(`https://tavonel.com${path}`);
    expect(h1Text(render(Body))).toBe(v34Route(key).heading);
  });

  it("prints every miss in the public file and links the file", () => {
    const html = text(render(MissesBody));
    expect(misses.misses).toHaveLength(misses.questions - misses.correct);
    expect(Object.keys(MISS_NOTES).sort()).toEqual(misses.misses.map((miss) => miss.id).sort());
    for (const miss of misses.misses) {
      expect(html).toContain(miss.question);
      expect(html).toContain(miss.gold);
    }
    expect(html).toContain(`href="https://tavonel.com${MISSES_FILE}"`);
  });

  it("takes both FinanceBench scores from the result board", () => {
    expect([SELF.passed, SELF.value, STRICT.passed, STRICT.value]).toEqual([144, 96, 133, 88.67]);
    expect(FINANCEBENCH.blocks.length).toBeGreaterThan(0);
    expect(render(FinancebenchBody)).toContain("88.67%");
  });

  it("states the router thresholds the worker ships", () => {
    const worker = readFileSync(join(root, "../quarantine-sidecar/foundation-cdr-worker/src/jev-ocr-skip.ts"), "utf8");
    expect(worker).toContain(
      `minNativeChars: ${RULE.minNativeChars}, imageCoverage: ${RULE.imageCoveragePercent / 100}, garbledRatio: ${RULE.garbledPercent / 100} }`,
    );
    expect(render(OcrBody)).toContain("$0.292");
  });

  it("prints the name disambiguation on /company", () => {
    expect(text(renderToStaticMarkup(createElement(CompanyBody)))).toContain(ENTITY_DISAMBIGUATION);
  });
});
