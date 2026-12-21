import { describe, expect, it } from "vitest";
import { anchorPackingTokenCost } from "./anchor-packing";
import { COMPACTION_ELISION, compactUnitForBudget } from "./unit-compaction";
import { expandedTokens } from "./lexical-tokens";
import { expandFinancialConcepts } from "./financial-concept-expansion";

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

// Activision Blizzard 2019 10-K, page 69 as the OCR path stores it (Wave 2 R5 q-c03: the PP&E input of the ratio).
const ATVI_BALANCE_SHEET = [
  "Table of Contents",
  "",
  "# **ACTIVISION BLIZZARD, INC. AND SUBSIDIARIES**  ",
  " **CONSOLIDATED BALANCE SHEETS**  ",
  " **(Amounts in millions, except share data)**",
  "",
  "|   | At December 31, 2019 | At December 31, 2018  |",
  "| --- | --- | --- |",
  "|  **Assets**  |   |   |",
  "|  Current assets:  |   |   |",
  "|  Cash and cash equivalents | $ 5,794 | $ 4,225  |",
  "|  Accounts receivable, net of allowances of $132 and $190, at December 31, 2019 and December 31, 2018, respectively | 848 | 1,035  |",
  "|  Inventories, net | 32 | 43  |",
  "|  Software development | 322 | 264  |",
  "|  Other current assets | 296 | 539  |",
  "|  Total current assets | 7,292 | 6,106  |",
  "|  Software development | 54 | 65  |",
  "|  Property and equipment, net | 253 | 282  |",
  "|  Deferred income taxes, net | 1,293 | 458  |",
  "|  Other assets | 658 | 482  |",
  "|  Intangible assets, net | 531 | 735  |",
  "|  Goodwill | 9,764 | 9,762  |",
  "|  Total assets | $ 19,845 | $ 17,890  |",
  "|  Accounts payable | $ 292 | $ 253  |",
  "|  Deferred revenues | 1,375 | 1,493  |",
  "|  Total liabilities | 7,040 | 6,498  |",
  "|  Retained earnings | 7,813 | 6,593  |",
  "|  Total shareholders\u2019 equity | 12,805 | 11,392  |",
  "|  Total liabilities and shareholders\u2019 equity | $ 19,845 | $ 17,890  |",
  "",
  "The accompanying notes are an integral part of these Consolidated Financial Statements.",
  "",
  "F-4",
].join("\n");

describe("compactUnitForBudget scoring (Wave 2 R5 q-c03 PP&E row)", () => {
  const question = "What is the FY2019 fixed asset turnover ratio for Activision Blizzard? Fixed asset turnover ratio is defined as: FY2019 revenue / (average PP&E between FY2018 and FY2019). Round your answer to two decimal places. Base your judgments on the information provided primarily in the statement of income and the statement of financial position.";
  // The pipeline's compaction terms: the question, each aspect, and the matched concept's aliases.
  const terms = [...new Set([
    ...expandedTokens(question),
    ...expandedTokens("average PP&E between FY2018 and FY2019 Activision Blizzard"),
    ...expandFinancialConcepts(question).lexicalTokens,
  ])];

  it.each([260, 150, 110, 90])("keeps the PP&E row at a room of %i tokens, not rows that only share question scaffolding", (room) => {
    const result = compactUnitForBudget(ATVI_BALANCE_SHEET, terms, fitsTokens(room));
    expect(result).not.toBeNull();
    expect(result).toContain("Property and equipment, net | 253 | 282");
    expect(anchorPackingTokenCost(result!)).toBeLessThanOrEqual(room);
  });

  it("does not prefer a closing sentence that only repeats the title words over the row the question names", () => {
    const result = compactUnitForBudget(ATVI_BALANCE_SHEET, terms, fitsTokens(110))!;
    expect(result).not.toContain("The accompanying notes");
  });
});
