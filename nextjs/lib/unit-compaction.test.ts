import { describe, expect, it } from "vitest";
import { anchorPackingTokenCost } from "./anchor-packing";
import { COMPACTION_ELISION, compactUnitForBudget } from "./unit-compaction";
import { expandedTokens } from "./lexical-tokens";
import { expandFinancialConcepts } from "./financial-concept-expansion";

/*
  Regression fixtures for query-focused unit compaction (Wave 2 R5 40Q audit, finding F1).

  Each fixture is a retrieval unit modeled on the evidence page of one 40Q question (the same row and field
  labels, in the order and layout the reader sees: markdown tables for statements, plain lines for a patent
  front page and a specification), the question, and the lines a correct answer needs. Figures are
  illustrative where the source page was not legible; the tests assert on labels, never on a figure's value.
*/

type CompactionFixture = {
  id: string;
  question: string;
  /** Extra terms the pipeline adds from sub-questions and matched concepts (compactionTerms in retrieval-pipeline.ts). */
  extraTerms?: readonly string[];
  unit: string;
  /** Substrings of the lines that must survive compaction when the unit has to be shortened. */
  gold: readonly string[];
};

const table = (header: string, rows: readonly string[]): string =>
  [header, `| --- | ${header.split("|").slice(2, -1).map(() => "---").join(" | ")} |`, ...rows].join("\n");

const COMPACTION_FIXTURES: readonly CompactionFixture[] = [
  {
    id: "q-c01",
    question:
      "What is the FY2018 capital expenditure amount (in USD millions) for 3M? Give a response to the question by relying on the details shown in the cash flow statement.",
    unit: [
      "3M Company and Subsidiaries Consolidated Statement of Cash Flows",
      table("| (Millions) | 2018 | 2017 | 2016 |", [
        "| Net income including noncontrolling interest | 5,363 | 4,869 | 5,058 |",
        "| Depreciation and amortization | 1,488 | 1,544 | 1,474 |",
        "| Company pension and postretirement contributions | (370) | (967) | (383) |",
        "| Company pension and postretirement expense | 410 | 334 | 250 |",
        "| Stock-based compensation expense | 302 | 324 | 298 |",
        "| Deferred income taxes | (57) | 107 | 7 |",
        "| Accounts receivable | (305) | (245) | (313) |",
        "| Inventories | (509) | (387) | 57 |",
        "| Accounts payable | 408 | 24 | 134 |",
        "| Net cash provided by (used in) operating activities | 6,439 | 6,240 | 5,607 |",
        "| Purchases of property, plant and equipment (PP&E) | (1,577) | (1,373) | (1,420) |",
        "| Proceeds from sale of PP&E and other assets | 262 | 49 | 58 |",
        "| Acquisitions, net of cash acquired | 13 | (2,023) | (16) |",
        "| Purchases of marketable securities and investments | (1,828) | (2,152) | (1,410) |",
        "| Net cash provided by (used in) investing activities | (222) | (962) | (1,403) |",
        "| Change in short-term debt, net | (284) | 734 | (992) |",
        "| Repayment of debt (maturities greater than 90 days) | (1,034) | (2,803) | (2,832) |",
        "| Dividends paid to shareholders | (3,193) | (2,678) | (2,678) |",
        "| Net cash provided by (used in) financing activities | (4,870) | (2,655) | (3,753) |",
      ]),
    ].join("\n"),
    gold: ["Purchases of property, plant and equipment (PP&E) | (1,577)"],
  },
  {
    id: "q-c04",
    question:
      "What is the FY2017 - FY2019 3 year average of capex as a % of revenue for Activision Blizzard? Answer in units of percents and round to one decimal place.",
    unit: [
      "ACTIVISION BLIZZARD, INC. AND SUBSIDIARIES CONSOLIDATED STATEMENTS OF CASH FLOWS (Amounts in millions)",
      table("|  | 2019 | 2018 | 2017 |", [
        "| Net income | 1,503 | 1,848 | 273 |",
        "| Deferred income taxes | (352) | (35) | (181) |",
        "| Depreciation and amortization | 64 | 0 | 888 |",
        "| Share-based compensation expense | 328 | 509 | 176 |",
        "| Accounts receivable, net | 225 | 489 | 40 |",
        "| Inventories | 166 | 209 | (97) |",
        "| Software development and intellectual property licenses | (38) | 0 | 220 |",
        "| Deferred revenues | 51 | 7 | 2,213 |",
        "| Accounts payable | 182 | (114) | 80 |",
        "| Net cash provided by operating activities | 2,291 | 1,827 | 1,832 |",
        "| Proceeds from maturities of available-for-sale investments | 164 | (51) | 3 |",
        "| Purchases of available-for-sale investments | (275) | (372) | (155) |",
        "| Capital expenditures | (116) | (131) | (116) |",
        "| Other investing activities | 31 | (65) | 178 |",
        "| Net cash used in investing activities | (77) | (554) | (56) |",
        "| Proceeds from issuance of common stock to employees | 153 | 116 | 226 |",
        "| Dividends paid | (116) | (131) | (150) |",
        "| Repayment of long-term debt | (6) | (6) | (624) |",
        "| Net cash used in financing activities | (1,831) | (1,790) | (1,458) |",
      ]),
    ].join("\n"),
    gold: ["Capital expenditures | (116)"],
  },
  {
    id: "q-c05",
    question:
      "What is Adobe's year-over-year change in unadjusted operating income from FY2015 to FY2016 (in units of percents and round to one decimal place)? Give a solution to the question by using the income statement.",
    unit: [
      "ADOBE SYSTEMS INCORPORATED CONSOLIDATED STATEMENTS OF INCOME (In thousands, except per share data)",
      table("|  | 2016 | 2015 | 2014 |", [
        "| Subscription | 4,584,833 | 3,223,904 | 2,076,584 |",
        "| Product | 800,498 | 1,125,146 | 1,627,803 |",
        "| Services and support | 469,099 | 446,461 | 442,678 |",
        "| Total revenue | 5,854,430 | 4,795,511 | 4,147,065 |",
        "| Cost of revenue: Subscription | 461,860 | 409,194 | 335,432 |",
        "| Cost of revenue: Product | 68,917 | 90,035 | 97,099 |",
        "| Total cost of revenue | 819,908 | 744,317 | 622,080 |",
        "| Gross profit | 5,034,522 | 4,051,194 | 3,524,985 |",
        "| Research and development | 975,987 | 862,730 | 844,353 |",
        "| Sales and marketing | 1,910,197 | 1,683,242 | 1,652,308 |",
        "| General and administrative | 577,710 | 531,919 | 543,332 |",
        "| Amortization of purchased intangibles | 78,534 | 68,649 | 52,424 |",
        "| Total operating expenses | 3,540,920 | 3,148,099 | 3,112,300 |",
        "| Operating income | 1,493,602 | 903,095 | 412,685 |",
        "| Interest expense | (70,442) | (64,184) | (59,732) |",
        "| Income before income taxes | 1,435,138 | 873,781 | 361,376 |",
        "| Provision for income taxes | 266,356 | 244,230 | 92,981 |",
        "| Net income | 1,168,782 | 629,551 | 268,395 |",
      ]),
    ].join("\n"),
    gold: ["Operating income | 1,493,602"],
  },
  {
    id: "q-c06",
    question:
      "Does Adobe have an improving operating margin profile as of FY2022? If operating margin is not a useful metric for a company like this, then state that and explain why.",
    unit: [
      "ADOBE INC. CONSOLIDATED STATEMENTS OF INCOME (In millions, except per share data)",
      table("|  | 2022 | 2021 | 2020 |", [
        "| Subscription | 16,388 | 14,573 | 11,626 |",
        "| Product | 532 | 555 | 507 |",
        "| Services and other | 686 | 657 | 735 |",
        "| Total revenue | 17,606 | 15,785 | 12,868 |",
        "| Cost of revenue: Subscription | 1,646 | 1,374 | 1,108 |",
        "| Cost of revenue: Product | 35 | 41 | 36 |",
        "| Total cost of revenue | 2,165 | 1,865 | 1,722 |",
        "| Gross profit | 15,441 | 13,920 | 11,146 |",
        "| Research and development | 2,987 | 2,540 | 2,188 |",
        "| Sales and marketing | 4,968 | 4,321 | 3,591 |",
        "| General and administrative | 1,219 | 1,085 | 968 |",
        "| Total operating expenses | 9,343 | 8,118 | 6,909 |",
        "| Operating income | 6,098 | 5,802 | 4,237 |",
        "| Interest expense | (112) | (113) | (116) |",
        "| Income before income taxes | 6,008 | 5,705 | 4,176 |",
        "| Net income | 4,756 | 4,822 | 5,260 |",
      ]),
    ].join("\n"),
    // "Total revenue" is the margin's denominator but shares no term with this question; only the financial-concept
    // table (operating margin -> revenue, audit F2) can pull it in, so it is not asserted here.
    gold: ["Operating income | 6,098"],
  },
  {
    id: "q-c07",
    question: "Does Adobe have an improving Free cashflow conversion as of FY2022?",
    // The pipeline adds the aspect tokens of the free-cash-flow formula (operating cash flow, capital expenditure, net income).
    extraTerms: ["net", "cash", "provided", "operating", "activities", "purchases", "property", "equipment", "income"],
    unit: [
      "ADOBE INC. CONSOLIDATED STATEMENTS OF CASH FLOWS (In millions)",
      table("|  | 2022 | 2021 | 2020 |", [
        "| Net income | 4,756 | 4,822 | 5,260 |",
        "| Depreciation, amortization and accretion | 856 | 788 | 757 |",
        "| Stock-based compensation | 1,440 | 1,069 | 909 |",
        "| Deferred income taxes | 328 | 183 | (11) |",
        "| Trade receivables, net | (198) | (430) | 106 |",
        "| Prepaid expenses and other assets | (94) | (475) | (288) |",
        "| Trade payables | 66 | (20) | 7 |",
        "| Deferred revenue | 19 | 2 | (72) |",
        "| Net cash provided by operating activities | 7,838 | 7,230 | 5,727 |",
        "| Purchases of short-term investments | (909) | (1,533) | (1,071) |",
        "| Purchases of property and equipment | (442) | (348) | (419) |",
        "| Purchases of long-term investments, intangibles and other assets | (46) | (348) | (15) |",
        "| Net cash used for investing activities | (570) | (2,682) | (414) |",
        "| Repurchases of common stock | (6,550) | (3,950) | (3,050) |",
        "| Net cash used for financing activities | (6,825) | (4,301) | (3,488) |",
      ]),
    ].join("\n"),
    gold: ["Net cash provided by operating activities | 7,838", "Purchases of property and equipment | (442)"],
  },
  {
    id: "q-c08",
    question:
      "What is Amazon's year-over-year change in revenue from FY2016 to FY2017 (in units of percents and round to one decimal place)? Calculate what was asked by utilizing the line items clearly shown in the statement of income.",
    // revenue and net sales are the same line item for this company; the concept aliases carry that into the compaction terms.
    extraTerms: ["net", "sales"],
    unit: [
      "AMAZON.COM, INC. CONSOLIDATED STATEMENTS OF OPERATIONS (in millions, except per share data)",
      table("|  | 2015 | 2016 | 2017 |", [
        "| Net product sales | 79,268 | 94,665 | 118,573 |",
        "| Net service sales | 27,738 | 41,322 | 59,293 |",
        "| Total net sales | 107,006 | 135,987 | 177,866 |",
        "| Cost of sales | 71,651 | 88,265 | 111,934 |",
        "| Fulfillment | 13,410 | 17,619 | 25,249 |",
        "| Marketing | 5,254 | 7,233 | 10,069 |",
        "| Technology and content | 12,540 | 16,085 | 22,620 |",
        "| General and administrative | 1,747 | 2,432 | 3,674 |",
        "| Other operating expense, net | 171 | 167 | 214 |",
        "| Total operating expenses | 104,773 | 131,801 | 173,760 |",
        "| Operating income | 2,233 | 4,186 | 4,106 |",
        "| Interest income | 50 | 100 | 202 |",
        "| Interest expense | (459) | (484) | (848) |",
        "| Provision for income taxes | (950) | (1,425) | (769) |",
        "| Net income | 596 | 2,371 | 3,033 |",
      ]),
    ].join("\n"),
    gold: ["Total net sales | 107,006"],
  },
  {
    id: "q-d03",
    question:
      "Roughly how many times has JnJ sold its inventory in FY2022? Calculate inventory turnover ratio for FY2022; if conventional inventory management is not meaningful for the company then state that and explain why.",
    unit: [
      "JOHNSON & JOHNSON AND SUBSIDIARIES CONSOLIDATED BALANCE SHEETS At January 1, 2023 and January 2, 2022 (Dollars in Millions Except Share and Per Share Amounts)",
      table("| Assets | 2022 | 2021 |", [
        "| Cash and cash equivalents (Notes 1 and 2) | 14,127 | 14,487 |",
        "| Marketable securities (Notes 1 and 2) | 9,392 | 17,121 |",
        "| Accounts receivable trade, less allowances for doubtful accounts | 14,873 | 13,576 |",
        "| Inventories (Notes 1 and 3) | 12,483 | 10,387 |",
        "| Prepaid expenses and other receivables | 3,132 | 3,701 |",
        "| Total current assets | 55,294 | 60,979 |",
        "| Property, plant and equipment, net (Notes 1 and 4) | 19,803 | 18,962 |",
        "| Intangible assets, net (Notes 1 and 5) | 32,731 | 34,181 |",
        "| Goodwill (Notes 1 and 5) | 36,074 | 35,246 |",
        "| Deferred taxes on income (Note 8) | 7,265 | 7,236 |",
        "| Other assets | 5,438 | 5,306 |",
        "| Total assets | 187,378 | 182,018 |",
        "| Loans and notes payable (Note 7) | 3,766 | 4,306 |",
        "| Accounts payable | 11,703 | 11,055 |",
        "| Total current liabilities | 48,325 | 46,392 |",
      ]),
    ].join("\n"),
    gold: ["Inventories (Notes 1 and 3) | 12,483"],
  },
  {
    id: "q-b01",
    question: "Who is the assignee of the banding tool patent, and in which city and state is the assignee located?",
    unit: [
      "US005123456A",
      "United States Patent",
      "[19]",
      "Patent Number:",
      "5,123,456",
      "[11]",
      "Jansen",
      "[45]",
      "Date of Patent:",
      "Jun. 23, 1992",
      "[54]",
      "BANDING TOOL WITH INCLUDING",
      "CLAMPING PLUNGER",
      "[75]",
      "Inventor:",
      "George A. Jansen, Denver, Colo.",
      "[73]",
      "Assignee:",
      "Band-It-Idex, Inc., Denver, Colo.",
      "[21]",
      "Appl. No.: 593,124",
      "[22]",
      "Filed:",
      "Oct. 5, 1990",
      "[51]",
      "Int. CI.3",
      "B21F 9/02",
      "[57]",
      "ABSTRACT",
      "A banding tool (10) is provided to tension and lock a",
      "band (12) and a buckle (14) around an object (16). The",
      "tool (10) has a housing (18) and a pull-up/cut-off handle",
      "(20) for cooperatingly tensioning the band (12). Upon",
      "25 Claims, 11 Drawing Sheets",
    ].join("\n"),
    gold: ["Band-It-Idex, Inc., Denver, Colo."],
  },
  {
    id: "q-b06",
    question: "In the summary of the invention, the chemical species with which the gas reacts is one of which three options?",
    unit: [
      "5,234,567",
      "SUMMARY OF THE INVENTION",
      "In accordance with the present invention, an electro-",
      "chemical gas sensor for sensing an alkaline gas com-",
      "prises at least sensing and counter electrodes provided",
      "in a cell containing an aqueous electrolyte, the cell",
      "further including a diffusion barrier to restrict the ac-",
      "cess of gas to the cell, and a chemical species with",
      "which the gas reacts in use to form a product which is",
      "more electrochemically active than the gas, wherein the",
      "chemical species is one of:",
      "a) iodine;",
      "b) Nesslers reagent; and",
      "C) a solution of manganous and silver nitrates.",
      "The invention is particularly suitable for the detec-",
      "tion of ammonia and the preferred chemical reagent is",
      "iodine. Ammonia dissolves readily in water to produce",
      "alkali in accordance with reaction (2) above and iodine",
      "reacts in the alkaline conditions formed producing io-",
      "dide and iodate ions according to the equation:",
      "The iodide ion readily undergoes electrochemical",
      "oxidation at the sensing electrode to provide a current",
    ].join("\n"),
    gold: ["a) iodine;", "b) Nesslers reagent; and", "C) a solution of manganous and silver nitrates."],
  },
];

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
    const text = [
      "Statements of operations",
      "| Item | 2019 |",
      "| --- | --- |",
      "| Cost of sales | 1 |",
      "| Total net revenues | 6,489 |",
      "| Other | 2 |",
      "| Corporate expenses and other items | 3 |",
      "| Interest paid | 4 |",
    ].join("\n");
    const result = compactUnitForBudget(text, ["revenue"], fitsTokens(50));
    expect(result).toContain("Total net revenues | 6,489");
    expect(result).not.toContain("Corporate expenses");
    expect(anchorPackingTokenCost(result!)).toBeLessThanOrEqual(50);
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

describe("compactUnitForBudget keeps what answers the question (Wave 2 R5 40Q audit F1)", () => {
  const termsOf = (fixture: (typeof COMPACTION_FIXTURES)[number]) => [...new Set([...expandedTokens(fixture.question), ...(fixture.extraTerms ?? [])])];
  const fixtureById = (id: string) => COMPACTION_FIXTURES.find((fixture) => fixture.id === id)!;

  /*
    Smallest budget (tokens, packing cost) from which every gold line must survive, per fixture. Below it the
    unit's heading plus the gold rows do not fit alongside the lines the question selected first, and the
    compactor may decline or drop one. q-c01 and q-c04 are bounded by vocabulary rather than by this change:
    "capital expenditure"/"capex" shares no term with "Purchases of property, plant and equipment"/"Capital
    expenditures", so those rows are reached only by the budget fill, nearest to the selected rows first.
  */
  const GUARANTEED_FROM: Record<string, number> = {
    "q-c01": 230,
    "q-c04": 260,
    "q-c05": 100,
    "q-c06": 100,
    "q-c07": 100,
    "q-c08": 100,
    "q-d03": 100,
    "q-b01": 100,
    "q-b06": 100,
  };

  it("has a fixture for every audited question", () => {
    expect(COMPACTION_FIXTURES.map((fixture) => fixture.id).sort()).toEqual(Object.keys(GUARANTEED_FROM).sort());
  });

  for (const fixture of COMPACTION_FIXTURES) {
    it(`${fixture.id}: every answer line survives at every budget the unit has to be shortened for`, () => {
      const terms = termsOf(fixture);
      const unitCost = anchorPackingTokenCost(fixture.unit);
      const from = GUARANTEED_FROM[fixture.id]!;
      expect(unitCost).toBeGreaterThan(from + 10); // the sweep is not empty
      for (let budget = from; budget < unitCost; budget += 10) {
        const result = compactUnitForBudget(fixture.unit, terms, fitsTokens(budget));
        expect(result, `${fixture.id} @${budget} declined`).not.toBeNull();
        expect(anchorPackingTokenCost(result!)).toBeLessThanOrEqual(budget);
        for (const line of fixture.gold) expect(result, `${fixture.id} @${budget} lost "${line}"`).toContain(line);
      }
    });
  }

  it("spends the room it is given: a 300-token budget over a 359-token statement ends up mostly used", () => {
    const fixture = fixtureById("q-c01");
    const result = compactUnitForBudget(fixture.unit, termsOf(fixture), fitsTokens(300))!;
    expect(anchorPackingTokenCost(result) / 300).toBeGreaterThan(0.9);
  });

  it("still shortens toward the question: lines with no figure, no shared term and no selected neighbour are never added", () => {
    const fixture = fixtureById("q-b06");
    const result = compactUnitForBudget(fixture.unit, termsOf(fixture), fitsTokens(120))!;
    expect(result).not.toContain("The iodide ion readily undergoes");
    expect(result).not.toContain("oxidation at the sensing electrode");
  });

  describe("label and value, lead-in and list are kept together", () => {
    const patent = fixtureById("q-b01");
    const patentTerms = termsOf(patent);

    it("keeps the value line under a matching label, and drops both when the pair does not fit", () => {
      const roomy = compactUnitForBudget(patent.unit, patentTerms, fitsTokens(100))!;
      expect(roomy).toContain("Assignee:\nBand-It-Idex, Inc., Denver, Colo.");
      // Never a bare label: with room for the label alone, the pair is skipped whole.
      const labelOnly = (candidate: string) => !candidate.includes("Assignee:") || candidate.includes("Band-It-Idex");
      const tight = compactUnitForBudget(patent.unit, patentTerms, (candidate) => labelOnly(candidate) && anchorPackingTokenCost(candidate) <= 60);
      if (tight !== null) expect(tight).not.toMatch(/Assignee:\n(?!Band-It-Idex)/u);
    });

    it("does not bind a label to a table row, a blank line or another label", () => {
      const text = ["Report", "", "Assignee:", "", "Band-It-Idex, Inc.", "Filed:", "Inventor:", "George A. Jansen", "Notes", "More text here to fill space and cost tokens"].join("\n");
      const result = compactUnitForBudget(text, ["assignee"], fitsTokens(12));
      expect(result === null || !result.includes("Band-It-Idex")).toBe(true);
    });

    it("keeps a lead-in with its list, and a leading run of the list when the whole list does not fit", () => {
      const spec = fixtureById("q-b06");
      const whole = compactUnitForBudget(spec.unit, termsOf(spec), fitsTokens(120))!;
      expect(whole).toContain("chemical species is one of:\na) iodine;\nb) Nesslers reagent; and\nC) a solution of manganous and silver nitrates.");

      const list = ["Overview", "The sensor reacts with one of:", "a) iodine;", "b) Nesslers reagent; and", "c) a solution of manganous and silver nitrates.", "Unrelated trailing text about the housing and the cable gland."].join("\n");
      const room = (items: number) => (candidate: string) => candidate.split("\n").filter((line) => /^[a-c]\) /u.test(line)).length <= items && anchorPackingTokenCost(candidate) <= 60;
      const partial = compactUnitForBudget(list, ["sensor", "reacts"], room(2))!;
      expect(partial).toContain("The sensor reacts with one of:\na) iodine;\nb) Nesslers reagent; and");
      expect(partial).not.toContain("c) a solution");
    });
  });

  it("matches 'inventory' to an 'Inventories' row (q-d03 declined before)", () => {
    const fixture = fixtureById("q-d03");
    const result = compactUnitForBudget(fixture.unit, termsOf(fixture), fitsTokens(100));
    expect(result).not.toBeNull();
    expect(result).toContain("Inventories (Notes 1 and 3) | 12,483");
  });

  it("is deterministic and only ever emits original lines plus the elision marker", () => {
    for (const fixture of COMPACTION_FIXTURES) {
      const terms = termsOf(fixture);
      const first = compactUnitForBudget(fixture.unit, terms, fitsTokens(200));
      expect(first).toEqual(compactUnitForBudget(fixture.unit, terms, fitsTokens(200)));
      if (first === null) continue;
      const original = new Set(fixture.unit.split("\n"));
      for (const line of first.split("\n")) expect(line === COMPACTION_ELISION || original.has(line), line).toBe(true);
    }
  });

  it("still fails closed: no shared term is still null, however much room there is", () => {
    const fixture = fixtureById("q-c01");
    expect(compactUnitForBudget(fixture.unit, ["zebra", "giraffe"], fitsTokens(250))).toBeNull();
  });
});
