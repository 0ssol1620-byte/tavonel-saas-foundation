// Phrase-triggered financial concept expansion (query-side only, deterministic).
//
// A question names a metric the way an analyst speaks ("gross margin"), while the filing
// states the same idea as a statement line item ("Cost of products sold"). Single-token
// synonym groups cannot bridge that gap: splitting the phrase would put "gross" and
// "margin" against every "gross sales" / "gross profit" / "margin" in the corpus, and
// expanding the compiled index symmetrically would change search_tokens on recompile.
// This module therefore recognizes a small curated set of multi-word concept phrases and,
// only when one appears as a contiguous run of question tokens, derives:
//   - disclosure alias phrases (for the dense/reranker retrieval query suffix), and
//   - the alias lexical tokens (for an isolated, bounded lexical list and additive SOTA
//     BM25/Chunk/Claim query tokens).
// The original question is never replaced: a question with no matched phrase returns
// `retrievalQuery === question` byte for byte, so the pipeline is unchanged for it.
//
// No I/O, clock, model or network. The concept table is deliberately tiny: add an entry
// only when a real failing question and the filing's own wording have been verified.

export type FinancialConceptMatch = {
  conceptId: string;
  /** The concept phrase that matched in the question (dictionary surface form). */
  trigger: string;
  /** Disclosure alias phrases for this concept, in dictionary order. */
  aliases: readonly string[];
};

export type FinancialConceptExpansion = {
  matches: readonly FinancialConceptMatch[];
  /** Lexical tokens derived from the alias phrases, deduped and capped. Empty when nothing matched. */
  lexicalTokens: readonly string[];
  /** Sentence appended to the dense/reranker query only. Empty when nothing matched. */
  querySuffix: string;
  /** Byte-identical to the input question when nothing matched; otherwise `${question} ${querySuffix}`. */
  retrievalQuery: string;
  /**
   * Heading tokens of the financial statements the question names ("cash flow statement") or a matched
   * concept is built from (inventory turnover -> balance sheet). For the SOTA in-memory BM25 channel only:
   * never part of the alias-only lexical list or the dense query, so those stay unchanged. Empty when none.
   */
  statementTokens: readonly string[];
};

/** Each alias-only lexical search asks for this many ids (same bounded shape as a facet). */
export const FINANCIAL_CONCEPT_CANDIDATE_LIMIT = 25;
/** The alias-only lexical list enters RRF at this weight against 1 for lexical/dense/structure. */
export const FINANCIAL_CONCEPT_FUSION_WEIGHT = 0.5;
export const MAX_CONCEPT_ALIAS_TOKENS = 24;
export const MAX_CONCEPTS_PER_QUESTION = 3;

type FinancialConcept = {
  conceptId: string;
  /** Trigger phrases, matched as contiguous normalized token runs. */
  triggers: readonly string[];
  /** Statement line-item aliases the filing actually uses. */
  aliases: readonly string[];
};

// v1: gross margin only. "gross profit" is deliberately NOT a trigger: it is a separate
// income-statement line item, and whether the answer is cost drivers or a profit amount
// depends on which one the question asked. Aliases stay in the cost-of-... line-item family.
//
// fixed_asset_turnover (Wave 2 R4 q-c03): the question defines the ratio as revenue / average
// PP&E and points at the "statement of income" and "statement of financial position"; the
// Activision Blizzard 2019 10-K heads them "CONSOLIDATED STATEMENTS OF OPERATIONS" (line item
// "Total net revenues") and "CONSOLIDATED BALANCE SHEETS" (line item "Property and equipment,
// net"). The aliases are those verified statement line items, not a company-specific string:
// any filing's fixed-asset-turnover question needs the revenue and PP&E rows.
const FINANCIAL_CONCEPTS: readonly FinancialConcept[] = [
  {
    conceptId: "gross_margin",
    triggers: ["gross margin", "gross margins", "gross profit margin"],
    aliases: [
      "cost of products sold",
      "cost of sales",
      "cost of goods sold",
      "cost of revenue",
      "cost of revenues",
    ],
  },
  {
    conceptId: "fixed_asset_turnover",
    triggers: [
      "fixed asset turnover ratio", "fixed asset turnover ratios", "fixed asset turnover",
      "fixed assets turnover ratio", "fixed assets turnover",
    ],
    aliases: [
      "total net revenues",
      "property and equipment net",
      "consolidated statements of operations",
      "consolidated balance sheets",
      "net revenues",
    ],
  },
  // Wave 2 R5 40Q audit (q-c01, q-c02, q-c04, q-c06, q-c07, q-d03): each question names a metric the
  // way an analyst abbreviates it and the filing states the line items it is built from. The aliases
  // are the verified statement wording (3M, Amazon, Activision Blizzard 10-K pages), not a company string.
  {
    conceptId: "capex",
    triggers: ["capex", "capital expenditure", "capital expenditures"],
    aliases: [
      "capital expenditures",
      "purchases of property plant and equipment",
    ],
  },
  {
    conceptId: "net_ppe",
    triggers: ["ppne", "net ppe", "ppe net"],
    aliases: [
      "property plant and equipment net",
    ],
  },
  {
    conceptId: "operating_margin",
    triggers: ["operating margin", "operating margins", "operating profit margin", "operating income margin"],
    aliases: [
      "operating income",
      "total revenue",
      "net sales",
    ],
  },
  {
    conceptId: "free_cash_flow",
    // "cashflow" is the one-word spelling analysts use (40Q q-c07: "Free cashflow conversion").
    // Triggers match contiguous *word tokens*, so "free cash flow" never matches it.
    triggers: ["free cash flow", "free cash flows", "free cashflow", "free cashflows", "cashflow", "fcf"],
    aliases: [
      "net cash provided by operating activities",
      "purchases of property plant and equipment",
      "capital expenditures",
    ],
  },
  {
    conceptId: "inventory_turnover",
    triggers: ["inventory turnover", "inventory turnover ratio", "inventory turns", "inventories turnover"],
    aliases: [
      "cost of products sold",
      "cost of sales",
      "cost of goods sold",
      "inventories",
    ],
  },
];

// Statement-title vocabulary. Filers head the same three statements differently ("Consolidated Statements of
// Operations" / "of Earnings" / "of Income"; "Balance Sheets" / "Statements of Financial Position"), and a
// question names the statement in its own words ("cash flow statement", "income statement"). The heading is
// where the line items live, so its tokens are added beside the question's. This is GAAP naming, not a
// per-filing string: no company, year or line-item wording appears here.
type StatementTitle = { statementId: string; triggers: readonly string[]; tokens: readonly string[] };
const STATEMENT_TITLES: readonly StatementTitle[] = [
  {
    statementId: "income",
    triggers: [
      "income statement", "income statements", "statement of income", "statements of income",
      "statement of earnings", "statements of earnings", "statement of operations", "statements of operations",
    ],
    tokens: ["statements", "income", "earnings", "operations"],
  },
  {
    statementId: "cash_flow",
    triggers: [
      "cash flow statement", "cash flow statements", "statement of cash flows", "statements of cash flows",
      "statement of cash flow", "cashflow statement",
    ],
    tokens: ["statements", "cash", "flows"],
  },
  {
    statementId: "balance_sheet",
    triggers: [
      "balance sheet", "balance sheets", "statement of financial position", "statements of financial position",
    ],
    tokens: ["balance", "sheets", "financial", "position"],
  },
];
// Statements whose line items a matched concept is computed from. Only concepts whose failure was measured are
// listed (inventory turnover: Inventories sits on the balance sheet, cost of sales on the income statement).
const CONCEPT_STATEMENTS: Readonly<Record<string, readonly string[]>> = {
  inventory_turnover: ["balance_sheet", "income"],
};

const ALIAS_FUNCTION_WORDS: ReadonlySet<string> = new Set([
  "of", "to", "and", "in", "for", "a", "an", "the",
]);
const MAX_SUFFIX_ALIAS_PHRASES = 4;
const QUERY_SUFFIX_PREFIX = "Related terms: ";

/** NFKC, lowercase, word tokens: punctuation and hyphens are boundaries, no stemming. */
function wordTokens(value: string): string[] {
  return value.normalize("NFKC").toLocaleLowerCase("und").match(/[\p{L}\p{N}]+/gu) ?? [];
}

function contiguousIndexOf(haystack: readonly string[], needle: readonly string[]): number {
  if (needle.length === 0 || needle.length > haystack.length) return -1;
  outer: for (let start = 0; start <= haystack.length - needle.length; start += 1) {
    for (let offset = 0; offset < needle.length; offset += 1) {
      if (haystack[start + offset] !== needle[offset]) continue outer;
    }
    return start;
  }
  return -1;
}

function aliasLexicalTokens(aliases: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const alias of aliases) {
    for (const token of wordTokens(alias)) {
      if (token.length < 2 || ALIAS_FUNCTION_WORDS.has(token) || seen.has(token)) continue;
      seen.add(token);
      out.push(token);
      if (out.length >= MAX_CONCEPT_ALIAS_TOKENS) return out;
    }
  }
  return out;
}

function statementTitleTokens(questionTokens: readonly string[], conceptIds: readonly string[]): string[] {
  const wanted = new Set<string>();
  for (const statement of STATEMENT_TITLES) {
    if (statement.triggers.some((trigger) => contiguousIndexOf(questionTokens, wordTokens(trigger)) >= 0)) {
      wanted.add(statement.statementId);
    }
  }
  for (const conceptId of conceptIds) for (const id of CONCEPT_STATEMENTS[conceptId] ?? []) wanted.add(id);
  const out: string[] = [];
  for (const statement of STATEMENT_TITLES) {
    if (!wanted.has(statement.statementId)) continue;
    for (const token of statement.tokens) if (!out.includes(token)) out.push(token);
  }
  return out;
}

export function expandFinancialConcepts(question: string): FinancialConceptExpansion {
  const questionTokens = wordTokens(question);
  const found: Array<{ concept: FinancialConcept; index: number; trigger: string }> = [];
  for (const concept of FINANCIAL_CONCEPTS) {
    let best: { concept: FinancialConcept; index: number; trigger: string } | null = null;
    for (const trigger of concept.triggers) {
      const index = contiguousIndexOf(questionTokens, wordTokens(trigger));
      if (index < 0) continue;
      if (best === null || index < best.index
        || (index === best.index && trigger.length > best.trigger.length)) {
        best = { concept, index, trigger };
      }
    }
    if (best) found.push(best);
  }
  found.sort((left, right) => left.index - right.index || left.concept.conceptId.localeCompare(right.concept.conceptId));
  const matched = found.slice(0, MAX_CONCEPTS_PER_QUESTION);

  const matches: FinancialConceptMatch[] = matched.map(({ concept, trigger }) => ({
    conceptId: concept.conceptId,
    trigger,
    aliases: concept.aliases,
  }));
  const allAliases = [...new Set(matched.flatMap(({ concept }) => concept.aliases))];
  const suffixAliases = allAliases.slice(0, MAX_SUFFIX_ALIAS_PHRASES);
  const lexicalTokens = aliasLexicalTokens(allAliases);
  const statementTokens = statementTitleTokens(questionTokens, matched.map(({ concept }) => concept.conceptId));

  if (matches.length === 0 || lexicalTokens.length === 0) {
    return { matches, lexicalTokens, querySuffix: "", retrievalQuery: question, statementTokens };
  }
  const querySuffix = `${QUERY_SUFFIX_PREFIX}${suffixAliases.join("; ")}`;
  return {
    matches,
    lexicalTokens,
    querySuffix,
    retrievalQuery: `${question} ${querySuffix}`,
    statementTokens,
  };
}
