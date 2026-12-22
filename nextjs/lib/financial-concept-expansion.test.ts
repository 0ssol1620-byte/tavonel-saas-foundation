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

describe("statementTokens (statement headings for the SOTA BM25 channel)", () => {
  it("is empty when the question names no statement and matches no statement-bound concept", () => {
    expect(expandFinancialConcepts("What drove the change in churn?").statementTokens).toEqual([]);
    expect(expandFinancialConcepts(QD02).statementTokens).toEqual([]);
  });

  it.each([
    ["Extract it from the cash flow statement.", ["statements", "cash", "flows"]],
    ["Use the statement of cash flows.", ["statements", "cash", "flows"]],
    ["Give the answer using the income statement.", ["statements", "income", "earnings", "operations"]],
    ["Based on the balance sheet, what is total equity?", ["balance", "sheets", "financial", "position"]],
    ["Per the statement of financial position, what is total equity?", ["balance", "sheets", "financial", "position"]],
  ])("names a statement: %s", (question, expected) => {
    expect(expandFinancialConcepts(question).statementTokens).toEqual(expected);
  });

  it("adds each statement once, in table order, when several are named", () => {
    const result = expandFinancialConcepts("Use the cash flow statement and the income statement.");
    expect(result.statementTokens).toEqual(["statements", "income", "earnings", "operations", "cash", "flows"]);
  });

  it("inventory turnover pulls in the balance sheet and income statement headings even if the question names neither", () => {
    const result = expandFinancialConcepts("Calculate the inventory turnover ratio for FY2022.");
    expect(result.matches.map((match) => match.conceptId)).toEqual(["inventory_turnover"]);
    expect(result.statementTokens).toEqual(expect.arrayContaining(["balance", "sheets", "income", "operations"]));
  });

  it("does not change the alias-only lexical tokens or the dense query suffix", () => {
    const plain = expandFinancialConcepts("Calculate the inventory turnover ratio for FY2022.");
    const withStatement = expandFinancialConcepts("Calculate the inventory turnover ratio for FY2022 from the balance sheet.");
    expect(withStatement.lexicalTokens).toEqual(plain.lexicalTokens);
    expect(withStatement.querySuffix).toBe(plain.querySuffix);
  });

  it("a question with no match still returns the question byte for byte", () => {
    const question = "Use the cash flow statement.";
    const result = expandFinancialConcepts(question);
    expect(result.retrievalQuery).toBe(question);
    expect(result.lexicalTokens).toEqual([]);
  });
});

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
    ["operating leverage", "operating leverage changed"],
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

  it("q-c03: fixed asset turnover expands to the verified statement line-item aliases", () => {
    const QC03 =
      "What is the FY2019 fixed asset turnover ratio for Activision Blizzard? Fixed asset turnover ratio is defined as: FY2019 revenue / (average PP&E between FY2018 and FY2019). Round your answer to two decimal places. Base your judgments on the information provided primarily in the statement of income and the statement of financial position.";
    const result = expandFinancialConcepts(QC03);
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]!.conceptId).toBe("fixed_asset_turnover");
    expect(result.matches[0]!.trigger).toBe("fixed asset turnover ratio");
    expect(result.matches[0]!.aliases).toEqual([
      "total net revenues",
      "property and equipment net",
      "consolidated statements of operations",
      "consolidated balance sheets",
      "net revenues",
    ]);
    expect(result.lexicalTokens).toEqual([
      "total", "net", "revenues", "property", "equipment", "consolidated", "statements", "operations", "balance", "sheets",
    ]);
    expect(result.querySuffix).toBe(
      "Related terms: total net revenues; property and equipment net; consolidated statements of operations; consolidated balance sheets",
    );
    expect(result.retrievalQuery).toBe(`${QC03} ${result.querySuffix}`);
  });

  it.each([
    "fixed assets turnover ratio",
    "Compute the Fixed-Asset Turnover for FY2019.",
    "fixed asset turnover",
  ])("matches the fixed asset turnover variant %j", (question) => {
    const result = expandFinancialConcepts(question);
    expect(result.matches.map((match) => match.conceptId)).toEqual(["fixed_asset_turnover"]);
    expect(result.lexicalTokens).toContain("revenues");
    expect(result.lexicalTokens).toContain("equipment");
  });

  it.each([
    "asset turnover ratio",
    "fixed income turnover ratio",
    "turnover of fixed assets in 2019",
    "total asset turnover",
  ])("does not trigger fixed_asset_turnover on %j", (question) => {
    const result = expandFinancialConcepts(question);
    expect(result.matches).toEqual([]);
    expect(result.retrievalQuery).toBe(question);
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


describe("analyst metrics named by abbreviation (40Q audit F2)", () => {
  it.each([
    ["How much did 3M spend on capex in FY2018?", "capex", ["capital", "expenditures", "purchases", "property", "equipment"]],
    ["What was the capital expenditure of Amazon in FY2017?", "capex", ["capital", "expenditures"]],
    ["What is the FY2018 net PPNE for 3M in USD billions?", "net_ppe", ["property", "plant", "equipment", "net"]],
    ["Which year had the highest operating margin for Amazon?", "operating_margin", ["operating", "income", "revenue", "sales"]],
    ["What is the FCF conversion for FY2021?", "free_cash_flow", ["operating", "activities", "purchases", "capital"]],
    ["What was the free cash flow of Amazon in FY2019?", "free_cash_flow", ["operating", "activities", "capital"]],
    ["What is the FY2019 inventory turnover ratio for 3M?", "inventory_turnover", ["cost", "products", "sold", "inventories"]],
  ])("expands %j to %s", (question, conceptId, expectedTokens) => {
    const result = expandFinancialConcepts(question);
    expect(result.matches.map((match) => match.conceptId)).toEqual([conceptId]);
    expect(result.lexicalTokens).toEqual(expect.arrayContaining([...expectedTokens]));
    expect(result.retrievalQuery.startsWith(`${question} Related terms: `)).toBe(true);
  });

  it.each([
    "What is the market share of the company?",
    "Which hospital stockpiled PPE in 2020?",
    "What was the operating income of 3M?",
    "How is the margin of safety computed for the free trade zone?",
    "What was the inventory of the company?",
  ])("does not trigger a metric concept on %j", (question) => {
    const result = expandFinancialConcepts(question);
    expect(result.matches).toEqual([]);
    expect(result.retrievalQuery).toBe(question);
  });

  // 40Q q-c07: "cashflow" is one word-token, so the three-token trigger "free cash flow" never matched it.
  it.each([
    ["Does Adobe have an improving Free cashflow conversion as of FY2022?", "free cashflow"],
    ["Did Free-Cashflow improve at Adobe in FY2022?", "free cashflow"],
    ["What were the free cashflows of Adobe in FY2022?", "free cashflows"],
    ["Is Adobe's cashflow conversion improving?", "cashflow"],
  ])("expands the one-word spelling in %j", (question, trigger) => {
    const result = expandFinancialConcepts(question);
    expect(result.matches.map((match) => match.conceptId)).toEqual(["free_cash_flow"]);
    expect(result.matches[0].trigger).toBe(trigger);
    expect(result.lexicalTokens).toEqual(
      expect.arrayContaining(["net", "cash", "provided", "operating", "activities", "purchases", "property", "equipment"]),
    );
    expect(result.retrievalQuery.startsWith(`${question} Related terms: `)).toBe(true);
  });

  it("expands 'Free cashflow' exactly like 'Free cash flow' (same aliases, tokens and suffix)", () => {
    const spaced = expandFinancialConcepts("Does Adobe have an improving Free cash flow conversion as of FY2022?");
    const joined = expandFinancialConcepts("Does Adobe have an improving Free cashflow conversion as of FY2022?");
    expect(joined.matches.map((match) => match.conceptId)).toEqual(spaced.matches.map((match) => match.conceptId));
    expect(joined.matches[0].aliases).toEqual(spaced.matches[0].aliases);
    expect(joined.lexicalTokens).toEqual(spaced.lexicalTokens);
    expect(joined.querySuffix).toBe(spaced.querySuffix);
  });

  it("reports 'free cashflow' (earlier start) rather than the bare 'cashflow' trigger", () => {
    const result = expandFinancialConcepts("free cashflow");
    expect(result.matches).toHaveLength(1);
    expect(result.matches[0].trigger).toBe("free cashflow");
  });

  it.each([
    "What was the net cash provided by operating activities of Adobe?",
    "Which cash flow statement line lists capital expenditures?",
    "What was the cash flow from financing activities?",
    "Is the cash-flow hedge reserve disclosed?",
  ])("does not trigger free_cash_flow on a separated 'cash flow' mention: %j", (question) => {
    const result = expandFinancialConcepts(question);
    expect(result.matches.map((match) => match.conceptId)).not.toContain("free_cash_flow");
  });

  it("keeps several metrics in one question within the concept and token caps", () => {
    const result = expandFinancialConcepts("Compare capex, operating margin and inventory turnover, plus free cash flow, for 3M.");
    expect(result.matches.length).toBeLessThanOrEqual(MAX_CONCEPTS_PER_QUESTION);
    expect(result.lexicalTokens.length).toBeLessThanOrEqual(MAX_CONCEPT_ALIAS_TOKENS);
  });
});
