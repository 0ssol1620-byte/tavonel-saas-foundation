import { describe, expect, it } from "vitest";
import { namedStatementKinds, statementTitleKind } from "./statement-title";

describe("namedStatementKinds", () => {
  it("maps statementTokens to the statements they name", () => {
    expect(namedStatementKinds([])).toEqual([]);
    expect(namedStatementKinds(["balance", "sheets", "financial", "position"])).toEqual(["balance_sheet"]);
    expect(namedStatementKinds(["statements", "income", "earnings", "operations"])).toEqual(["income"]);
    expect(namedStatementKinds(["statements", "cash", "flows"])).toEqual(["cash_flow"]);
  });
});

describe("statementTitleKind", () => {
  it.each([
    ["CONSOLIDATED BALANCE SHEETS", "balance_sheet"],
    ["Acme Corp\nConsolidated Balance Shee t\n(In millions)", "balance_sheet"],
    ["Consolidated Statements of Financial Position", "balance_sheet"],
    ["CONDENSED CONSOLIDATED STATEMENTS OF OPERATIONS", "income"],
    ["Consolidated Statements of Earnings", "income"],
    ["Consolidated Statements of Cash Flows", "cash_flow"],
    // A running "Table of Contents" header is printed on real statement pages and must not exclude them.
    ["Table of Contents\nConsolidated Balance Sheets", "balance_sheet"],
  ])("%j -> %s", (text, expected) => {
    expect(statementTitleKind(text)).toBe(expected);
  });

  it.each([
    ["a contents list of several statements", "Consolidated Balance Sheets\nConsolidated Statements of Operations\nConsolidated Statements of Cash Flows"],
    ["a contents entry with a dot leader", "Consolidated Balance Sheets .......... F-4"],
    ["a contents entry with a column break", "Consolidated Balance Sheets | 62"],
    ["an index line", "Index to Consolidated Balance Sheets"],
    ["a notes heading", "Notes to Consolidated Balance Sheets"],
    ["an auditor report line", "Report on the Consolidated Balance Sheets"],
    ["a long prose line", "We have reclassified certain prior period amounts presented in the consolidated balance sheets to conform to the current presentation."],
    ["a title below the head lines", `${"row\n".repeat(8)}Consolidated Balance Sheets`],
    ["a different statement", "Consolidated Statements of Comprehensive Income"],
    ["empty text", ""],
  ])("rejects %s", (_name, text) => {
    expect(statementTitleKind(text)).toBeNull();
  });
});
