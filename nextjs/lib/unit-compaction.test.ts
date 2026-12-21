import { describe, expect, it } from "vitest";
import { anchorPackingTokenCost } from "./anchor-packing";
import { COMPACTION_ELISION, compactUnitForBudget } from "./unit-compaction";
import { expandedTokens } from "./lexical-tokens";

const fitsTokens = (limit: number) => (text: string) => anchorPackingTokenCost(text) <= limit;

const BALANCE_SHEET = [
  "CONSOLIDATED BALANCE SHEETS (Amounts in millions)",
  "",
  "|   | At December 31, 2019 | At December 31, 2018 |",
  "| --- | --- | --- |",
  "|  Cash and cash equivalents | $ 5,794 | $ 4,225 |",
  "|  Accounts receivable, net | 1,411 | 1,430 |",
  "|  Inventories | 78 | 57 |",
  "|  Software development | 322 | 134 |",
  "|  Property and equipment, net | 282 | 253 |",
  "|  Deferred income taxes, net | 1,225 | 1,076 |",
  "|  Intangible assets, net | 531 | 735 |",
  "|  Goodwill | 9,764 | 9,762 |",
  "|  Total assets | $ 17,835 | $ 17,890 |",
  "|  Accounts payable | 311 | 311 |",
  "|  Total liabilities | 8,118 | 8,547 |",
].join("\n");

describe("compactUnitForBudget", () => {
  const query = expandedTokens("average PP&E between FY2018 and FY2019 Activision Blizzard");

  it("keeps the title and table header and the rows that share terms with the question, in original order", () => {
    const result = compactUnitForBudget(BALANCE_SHEET, query, fitsTokens(120));
    expect(result).not.toBeNull();
    const lines = result!.split("\n");
    expect(lines[0]).toBe("CONSOLIDATED BALANCE SHEETS (Amounts in millions)");
    expect(result).toContain("|   | At December 31, 2019 | At December 31, 2018 |");
    expect(result).toContain("| --- | --- | --- |");
    expect(result).toContain("Property and equipment, net | 282 | 253");
    expect(result).toContain(COMPACTION_ELISION);
    expect(result).not.toContain("Goodwill");
    expect(anchorPackingTokenCost(result!)).toBeLessThanOrEqual(120);
  });

  it("adds nothing but the elision marker", () => {
    const result = compactUnitForBudget(BALANCE_SHEET, query, fitsTokens(120))!;
    const original = new Set(BALANCE_SHEET.split("\n"));
    for (const line of result.split("\n")) expect(line === COMPACTION_ELISION || original.has(line)).toBe(true);
  });

  it("folds plurals so 'revenues' matches a 'revenue' question term", () => {
    const text = ["Statements of operations", "| Item | 2019 |", "| --- | --- |", "| Cost of sales | 1 |", "| Total net revenues | 6,489 |", "| Other | 2 |"].join("\n");
    const result = compactUnitForBudget(text, ["revenue"], fitsTokens(70));
    expect(result).toContain("Total net revenues | 6,489");
    expect(result).not.toContain("Other");
  });

  it("trims a long paragraph at sentence boundaries toward the question terms", () => {
    const filler = "The Company reports in several segments and uses estimates. ".repeat(6);
    const text = `Overview. ${filler}Gross margin fell because of one-time vaccine exit costs and currency impacts. ${filler}`;
    const result = compactUnitForBudget(text, ["gross", "margin", "vaccine"], fitsTokens(70));
    expect(result).toContain("Gross margin fell because of one-time vaccine exit costs");
    expect(result!.length).toBeLessThan(text.length);
  });

  it("fails closed: null when no line is relevant, when the mandatory lines alone do not fit, or when nothing was cut", () => {
    expect(compactUnitForBudget(BALANCE_SHEET, ["zebra"], fitsTokens(120))).toBeNull();
    expect(compactUnitForBudget(BALANCE_SHEET, query, fitsTokens(5))).toBeNull();
    // Every segment relevant and everything kept: the result equals the input, which is reported as "not compacted".
    expect(compactUnitForBudget("Revenue summary\nRevenue grew in 2019.", ["revenue", "grew"], () => true)).toBeNull();
    expect(compactUnitForBudget("", query, fitsTokens(100))).toBeNull();
    expect(compactUnitForBudget(BALANCE_SHEET, [], fitsTokens(100))).toBeNull();
  });

  it("is deterministic", () => {
    expect(compactUnitForBudget(BALANCE_SHEET, query, fitsTokens(120))).toEqual(compactUnitForBudget(BALANCE_SHEET, query, fitsTokens(120)));
  });
});
