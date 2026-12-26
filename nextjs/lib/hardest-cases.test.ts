import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { HardestCases } from "@/components/benchmarks/hardest-cases";
import { FINANCE_CASE, MEMORY_CASE, PATENT_CASE, financeCheck } from "./hardest-cases";
import { routeDesign } from "./v34/route-design";

const html = renderToStaticMarkup(createElement(HardestCases));
const card = (slug: string) => html.split("<article").find((part) => part.includes(`data-case="${slug}"`))!;

describe("/benchmarks/cases", () => {
  it("is a declared deep-ground route", () => {
    expect(routeDesign("/benchmarks/cases")?.ground).toBe("deep");
  });

  it("checks the balance-sheet arithmetic from the printed lines", () => {
    expect(financeCheck()).toEqual({
      computed: FINANCE_CASE.net,
      billions: "8.738",
      oneDecimal: "8.7",
      twoDecimals: "8.74",
      gapMillions: 38,
      gapPercent: "0.4",
    });
  });

  it("shows the grader split, with rounding and judgment apart", () => {
    const finance = card("finance");
    expect(finance.match(/data-verdict="correct"/g)).toHaveLength(1);
    expect(finance.match(/data-verdict="incorrect"/g)).toHaveLength(3);
    expect(finance).toContain("Arithmetic and rounding");
    expect(finance).toContain("Grader judgment");
  });

  it("keeps the drawing case open and its OCR output free of the numerals", () => {
    for (const numeral of PATENT_CASE.numerals) {
      expect(PATENT_CASE.ocrOutput.split(/\D+/)).not.toContain(numeral);
    }
    expect(card("patent")).toContain(PATENT_CASE.status);
    expect(card("patent")).toContain("[image placeholder: no text read from it]");
    expect(html).not.toContain("![");
    expect(card("patent")).not.toMatch(/verified/i);
    expect(PATENT_CASE.status).toContain("not yet answered through search and routing");
    expect(PATENT_CASE.vision).toContain("not a Tavonel product run");
    expect(PATENT_CASE.routing).toContain("not shown");
  });

  it("shows the update and the abstention together", () => {
    const memory = card("memory");
    expect(memory).toContain(MEMORY_CASE.turns[1].date);
    expect(memory).toContain(MEMORY_CASE.turns[2].date);
    expect(memory).toContain("insufficient evidence");
  });

  it("leads with the graded-correct case and ends with the unanswered one", () => {
    expect([...html.matchAll(/data-case="(\w+)"/g)].map((match) => match[1])).toEqual(["memory", "finance", "patent"]);
  });

  it("keeps case IDs out of everything but the closed ID disclosure", () => {
    const outside = html.replace(/<details[\s\S]*?<\/details>/g, "");
    for (const id of [PATENT_CASE.id, FINANCE_CASE.id, MEMORY_CASE.id, MEMORY_CASE.abstention.id]) {
      expect(html).toContain(id);
      expect(outside).not.toContain(id);
    }
    expect(html).not.toMatch(/<details[^>]*\sopen/);
  });

  it("labels no case as a hosted-product trace", () => {
    expect(html).not.toMatch(/verified trace|C-1/i);
    expect(html.match(/What was run\./g)).toHaveLength(3);
  });
});
