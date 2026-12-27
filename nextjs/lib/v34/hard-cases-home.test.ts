import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HardCases } from "@/components/v34/hard-cases/hard-cases";
import { PatentSheet } from "@/components/v34/proof-stage/proof-stage";
import { HomeBody } from "@/components/v34/routes/home/home";
import { FINANCE_CASE, MEMORY_CASE, PATENT_CASE } from "@/lib/hardest-cases";

/* The home page's three hard cases, as served (no JavaScript). */

const root = fileURLToPath(new URL("../../", import.meta.url));
const html = renderToStaticMarkup(createElement(HardCases, { patentSheet: createElement(PatentSheet) }));
const panel = (id: string) => html.split("<section").find((part) => part.includes(`data-case-panel="${id}"`))!;

describe("home hard cases", () => {
  it("sits on the home page between the evidence bridge and the numbers", () => {
    const home = renderToStaticMarkup(createElement(HomeBody));
    const at = home.indexOf('data-hard-cases=""');
    expect(at).toBeGreaterThan(home.indexOf('data-proof-trace=""'));
    expect(at).toBeLessThan(home.indexOf('data-proof-strip=""'));
  });

  it("serves every case and both of its states, with nothing hidden and no dead control", () => {
    for (const id of ["patent", "finance", "memory"]) expect(panel(id), id).toBeDefined();
    for (const view of ["one", "two", "asked", "absent"]) expect(html).toContain(`data-view="${view}"`);
    expect(html).not.toMatch(/\shidden=|<button|role="tab/);
    expect(html).toContain(PATENT_CASE.question);
    expect(html).toContain(FINANCE_CASE.gold);
    expect(html).toContain(MEMORY_CASE.turns[2].date);
  });

  it("keeps the drawing case open and labels its answer as the key", () => {
    expect(panel("patent")).toContain(PATENT_CASE.status);
    expect(panel("patent")).toContain(PATENT_CASE.homeKeyNote);
    expect(panel("patent").replace(/<[^>]*>/g, " ")).not.toMatch(/verified/i);
    expect(PATENT_CASE.status).toContain("not yet answered through search and routing");
    expect(PATENT_CASE.homeVision).toContain("outside Tavonel");
    expect(PATENT_CASE.homeRouting).toContain("still open");
  });

  it("shows the drawing and says why text OCR misses the numbers, with no placeholder boxes", () => {
    const patent = panel("patent");
    expect(patent).toContain("/proof-stage/us5456789-sheet1.webp");
    expect(patent).toContain(PATENT_CASE.homeOcr);
    expect(patent).toContain(PATENT_CASE.homeRotation);
    for (const numeral of PATENT_CASE.numerals) expect(patent).toContain(`aria-label="${numeral}"`);
    expect(patent).not.toMatch(/placeholder|!\[|>\?</);
  });

  it("shows the grader split and both readings", () => {
    const finance = panel("finance");
    expect(finance.match(/data-verdict="correct"/g)).toHaveLength(1);
    expect(finance.match(/data-verdict="incorrect"/g)).toHaveLength(3);
    expect(finance).toContain('data-result="pass"');
    expect(finance).toContain('data-result="fail"');
  });

  it("says what was run for each case and claims no product trace", () => {
    expect(html.match(/What was run\./g)).toHaveLength(3);
    expect(html).not.toMatch(/verified trace|C-1/i);
  });

  it("paints only --v34 tokens and animates nothing", () => {
    const css = readFileSync(join(root, "components/v34/hard-cases/hard-cases.module.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|color-mix)\(|\b(?:animation|transition|@keyframes)\b/);
    for (const [, name] of css.matchAll(/var\(\s*(--[\w-]+)/g)) expect(name).toMatch(/^--v34-/);
  });
});
