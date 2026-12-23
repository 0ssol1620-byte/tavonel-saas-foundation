// Financial statement titles ("CONSOLIDATED BALANCE SHEETS", "Consolidated Statements of Operations"). A statement
// page is split into a short title unit and numeric row units; the title unit is where a question that names the
// statement should land, but it is too short to outscore long note prose that repeats the same words. This module
// recognises the title so that unit can be boosted.
//
// Pure, deterministic, no I/O. Used by the SOTA in-memory BM25 channel (sota-wiring.ts) only, and only for the
// statements the question names (`statementTokens` from financial-concept-expansion.ts).

export type StatementKind = "balance_sheet" | "income" | "cash_flow";

// Matched against the letters of a line only, so text extraction that splits words ("Balance Shee t") still matches.
const TITLES: Record<StatementKind, RegExp> = {
  balance_sheet: /consolidated(balancesheets?|statements?offinancialposition)/u,
  income: /consolidatedstatements?of(income|operations|earnings)/u,
  cash_flow: /consolidatedstatements?ofcashflows?/u,
};
/** The statementTokens word that only this statement contributes. */
const KIND_TOKEN: Record<StatementKind, string> = { balance_sheet: "balance", income: "income", cash_flow: "cash" };
const KINDS = Object.keys(TITLES) as StatementKind[];

/** A title sits at the top of its unit, on a short line. */
export const STATEMENT_TITLE_HEAD_LINES = 8;
const TITLE_LINE_MAX_LETTERS = 70;
// Lines that mention a statement without heading it: notes, auditor reports and indexes.
const NOT_A_TITLE = /notes|report|index/u;
// A contents entry ends in a page number after a dot leader or a column break ("Balance Sheets ..... F-4").
const CONTENTS_ENTRY = /(?:\.{3,}|…|\|)\s*(?:f-)?\d{1,3}\s*$/iu;

/** The statements the question names, read from its statementTokens. Empty = no boost. */
export function namedStatementKinds(statementTokens: readonly string[]): StatementKind[] {
  return KINDS.filter((kind) => statementTokens.includes(KIND_TOKEN[kind]));
}

/**
 * The statement this unit is headed by, or null. A unit whose head lines title two or more different statements is a
 * table of contents or an index, not a statement, and returns null.
 */
export function statementTitleKind(text: string): StatementKind | null {
  const found = new Set<StatementKind>();
  for (const line of text.normalize("NFKC").split("\n").slice(0, STATEMENT_TITLE_HEAD_LINES)) {
    const letters = line.toLowerCase().replace(/[^a-z]/gu, "");
    if (letters.length > TITLE_LINE_MAX_LETTERS || NOT_A_TITLE.test(letters) || CONTENTS_ENTRY.test(line)) continue;
    for (const kind of KINDS) if (TITLES[kind].test(letters)) found.add(kind);
  }
  return found.size === 1 ? [...found][0]! : null;
}

/**
 * Bonus for a unit headed by a statement the question names, as a multiple of the best BM25 score in the pool: such a
 * unit ranks at least level with the best textual match. Offline replay of bm25List at 1200-char units: 40Q top-10
 * 34 -> 39, 44-question holdout 18 -> 21; no question lost at top-10 or top-30, one holdout question moved 2 -> 6.
 * Small sample, and the 40Q set was used to design the rule.
 */
export const STATEMENT_TITLE_BONUS_FRACTION = 1;
