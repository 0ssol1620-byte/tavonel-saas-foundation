import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FIT, isNotShownTable, NOT_SHOWN, scoreBars, scoreShare, showsFlow } from "@/components/v34/answer/answer-page-visuals";
import AnswerPage from "@/components/v34/answer/answer-page";
import { ANSWER_PAGES, MEMORY_COMPARISON, type AnswerPageContent } from "./answer-pages";

const render = (content: AnswerPageContent) => renderToStaticMarkup(createElement(AnswerPage, { content }));
const count = (html: string, visual: string) => html.split(`data-answer-visual="${visual}"`).length - 1;

describe("answer page visuals", () => {
  it("reads percentages and counts as scores, and nothing else", () => {
    expect(scoreShare("97.4% (487 of 500)")).toBeCloseTo(0.974);
    expect(scoreShare("144 / 150")).toBeCloseTo(0.96);
    expect(scoreShare("181 of 200")).toBeCloseTo(0.905);
    for (const value of ["$3.75", "Not stated", "30 MB per file", "600 of 500", "128%"]) expect(scoreShare(value), value).toBeNull();
  });

  it("charts every table with a Score column, keeping rows, order and printed figures", () => {
    for (const page of ANSWER_PAGES) {
      const tables = [page.table, ...(page.moreTables ?? [])];
      const charted = tables.filter((table) => scoreBars(table).length);
      expect(charted, page.path).toEqual(tables.filter((table) => table.columns.includes("Score")));
      for (const table of charted) expect(scoreBars(table).map((bar) => bar.system)).toEqual(table.rows.map((row) => row[0]));
      expect(count(render(page), "score-chart"), page.path).toBe(charted.length);
    }
  });

  it("marks what was not run by us and which judge differs", () => {
    const tags = Object.fromEntries(scoreBars(MEMORY_COMPARISON.table).map((bar) => [bar.system, bar.tags]));
    expect(tags).toEqual({
      Mem0: ["Not run on our side", "Judge not stated"],
      Supermemory: ["Not run on our side"],
      Zep: ["Not run on our side", "Different judge"],
      "Tavonel C-1, gpt-4o judge": ["Our research run"],
    });
  });

  it("draws the flow on compare and guide pages only, and limits on every page", () => {
    for (const page of ANSWER_PAGES) {
      const html = render(page);
      expect(count(html, "flow"), page.path).toBe(showsFlow(page.path) ? 1 : 0);
      expect(count(html, "not-shown"), page.path).toBe(1);
      expect(count(html, "fit-cards"), page.path).toBe(FIT[page.path] ? 1 : 0);
      // Exactly one source of limits: the page's own table, its notShown list, or a NOT_SHOWN entry (which either of those would hide).
      expect(Boolean(NOT_SHOWN[page.path]), page.path).toBe(!page.notShown && !page.moreTables?.some(isNotShownTable));
    }
  });

  it("draws a page's own limits table as the callout, once and not as a table", () => {
    const html = render({
      ...MEMORY_COMPARISON,
      moreTables: [{ title: "What we have not shown", columns: ["Not shown", "What that means for you"], rows: [["A held-out run", "Treat it as research."]], notes: ["Checked."] }],
    });
    expect(count(html, "not-shown")).toBe(1);
    expect(html.match(/<table\b/g)).toHaveLength(1);
    expect(html).toContain("A held-out run");
    expect(html).toContain("Treat it as research.");
    expect(html).toContain("Checked.");
  });
});
