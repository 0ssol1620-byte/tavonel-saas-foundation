import { describe, expect, it } from "vitest";
import {
  expandFinancialConcepts,
  FINANCIAL_CONCEPT_CANDIDATE_LIMIT,
  FINANCIAL_CONCEPT_FUSION_WEIGHT,
  MAX_CONCEPTS_PER_QUESTION,
  MAX_CONCEPT_ALIAS_TOKENS,
} from "./financial-concept-expansion";

const QD02 =
  "What drove gross margin change as of FY2022 for JnJ? If gross margin is not a useful metric for a company like this, then please state that and explain why.";

describe("expandFinancialConcepts", () => {
  it("exports the bounded v1 constants", () => {
    expect(FINANCIAL_CONCEPT_CANDIDATE_LIMIT).toBe(25);
    expect(FINANCIAL_CONCEPT_FUSION_WEIGHT).toBe(0.5);
    expect(MAX_CONCEPT_ALIAS_TOKENS).toBe(24);
    expect(MAX_CONCEPTS_PER_QUESTION).toBe(3);
  });

  it("q-d02: gross margin expands to the cost-of-products-sold line item aliases", () => {
    const result = expandFinancialConcepts(QD02);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]!.conceptId).toBe("gross_margin");
    expect(result.matches[0]!.trigger).toBe("gross margin");
    expect(result.matches[0]!.aliases).toEqual([
      "cost of products sold",
      "cost of sales",
      "cost of goods sold",
      "cost of revenue",
      "cost of revenues",
    ]);
    expect(result.lexicalTokens).toEqual([
      "cost", "products", "sold", "sales", "goods", "revenue", "revenues",
    ]);
    expect(result.lexicalTokens).toContain("products");
    expect(result.lexicalTokens).toContain("sold");
    expect(result.lexicalTokens).toContain("sales");
    expect(result.lexicalTokens).toContain("cost");
    expect(result.querySuffix).toBe(
      "Related terms: cost of products sold; cost of sales; cost of goods sold; cost of revenue",
    );
    expect(result.retrievalQuery).toBe(`${QD02} ${result.querySuffix}`);
    expect(result.retrievalQuery.startsWith(QD02)).toBe(true);
  });

  it("matches case, extra whitespace and hyphens as token boundaries", () => {
    for (const question of [
      "Gross-Margin change?",
      "GROSS   MARGIN change?",
      "What drove gross margins?",
      "What drove gross profit margin?",
      "gross\tmargin\nchange",
    ]) {
      const result = expandFinancialConcepts(question);
      expect(result.matches.map((match) => match.conceptId), question).toEqual(["gross_margin"]);
      expect(result.retrievalQuery, question).toBe(`${question} ${result.querySuffix}`);
      expect(result.querySuffix.length).toBeGreaterThan(0);
    }
  });

  it.each([
    ["gross sales", "gross sales grew"],
    ["gross profit", "gross profit increased"],
    ["margin of error", "the margin of error is large"],
    ["gross marginalization", "gross marginalization effect"],
    ["cost of sales alone", "cost of sales increased"],
    ["operating margin", "operating margin changed"],
    ["partial phrase", "gross revenue and margin"],
  ])("does not trigger on %s", (_label, question) => {
    const result = expandFinancialConcepts(question);
    expect(result.matches).toEqual([]);
    expect(result.lexicalTokens).toEqual([]);
    expect(result.querySuffix).toBe("");
    expect(result.retrievalQuery).toBe(question);
  });

  it("deduplicates repeated phrases and repeated tokens", () => {
    const question = "gross margin gross margin and gross profit margin";
    const result = expandFinancialConcepts(question);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]!.trigger).toBe("gross margin");
    expect(new Set(result.lexicalTokens).size).toBe(result.lexicalTokens.length);
    const first = expandFinancialConcepts("gross margin");
    expect(result.lexicalTokens).toEqual(first.lexicalTokens);
  });

  it("respects the concept and alias-token caps on long input deterministically", () => {
    const long = `${"filler words about reporting ".repeat(80)} gross margin `.repeat(3);
    expect(long.length).toBeGreaterThan(2000);
    const first = expandFinancialConcepts(long);
    const second = expandFinancialConcepts(long);
    expect(first).toEqual(second);
    expect(first.matches.length).toBeLessThanOrEqual(MAX_CONCEPTS_PER_QUESTION);
    expect(first.lexicalTokens.length).toBeLessThanOrEqual(MAX_CONCEPT_ALIAS_TOKENS);
    expect(first.retrievalQuery).toBe(`${long} ${first.querySuffix}`);
  });

  it("returns the input question byte-identically when nothing matches (including empty input)", () => {
    for (const question of ["", "   ", "What was revenue?", "Gross  sales report"]) {
      const result = expandFinancialConcepts(question);
      expect(result.retrievalQuery).toBe(question);
      expect(result.querySuffix).toBe("");
      expect(result.lexicalTokens).toEqual([]);
      expect(result.matches).toEqual([]);
    }
  });
});
