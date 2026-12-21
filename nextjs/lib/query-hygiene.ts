import { BM25_STOP_WORDS, expandedTokens, tokens } from "./lexical-tokens";
import { morphologyVariants } from "./query-expansion";

/*
  Opt-in query hygiene for the Postgres FTS lexical source (retrieval-pipeline.ts, Source 1).

  Why it exists. Source 1 runs `ts_rank_cd(search_vector, to_tsquery('simple', t1 | t2 | ...))`
  with the tokens of `expandedTokens(question)`. That function only removes ~15 English stop words, so
  "is", "did", "my", "have", "many", "first", "days", ... stay in the OR query. ts_rank_cd has no IDF:
  a frame word that appears in most units adds rank to almost every unit and dilutes the one or two
  content terms that identify the gold unit. Worse, `expandedTokens` runs the synonym groups on the
  frame word itself ("days" -> period/term/기간/일, "study" -> research, ...), so "how many days" adds
  unrelated terms to the query.

  What it does (query side only -- the compiled index is untouched, so no recompile):
    1. tokenise like the index does (`tokens`), then drop the expanded BM25 stop list and generic
       question-frame words BEFORE synonym expansion;
    2. synonym-expand the survivors exactly as `expandedTokens` does;
    3. add morphology variants (visited -> visit, trips -> trip, ...), because the index stores the
       word as written and the stemmer is not applied at index time.
  It never invents a term from outside the question, never uses a per-question string, and returns
  an empty array when nothing survives so the caller can fall back to `expandedTokens(question)`.

  Wiring: runRetrievalPipeline reads `input.sota.queryHygiene` (sota-wiring.ts, default OFF, no env
  variable, no route wiring) and swaps the tokens of Source 1 and of the sub-question lexical searches.
  Everything else (facets, SOTA bm25 pool channel, diagnostics) keeps the baseline tokens.
*/

/** Function words missing from BM25_STOP_WORDS that questions use as scaffolding. */
const STOP_EXTRA = ["all", "both", "each", "off", "over", "during"] as const;

/** Scaffolding of a question ("how many", "how long", "in what order"): carries no topic. */
const FRAME_CORE = [
  "many", "much", "often", "ever", "long", "total", "number", "mentioned", "passed",
  "first", "last", "order", "earliest", "latest", "ago", "recently", "earlier", "later",
  "between", "most", "more", "today", "time",
] as const;

/** Calendar units and relations. Real content in some corpora ("30 days"), so a separate tier. */
const FRAME_TEMPORAL = [
  "week", "weeks", "month", "months", "day", "days", "year", "years", "past", "before", "after", "since",
] as const;

/** Spelled-out small numbers. Content in "three kids", so a separate tier. */
const FRAME_NUMBERS = ["two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"] as const;

/** Verbs that are scaffolding in "when did I start ..." but topic words elsewhere. Riskiest tier. */
const FRAME_RISKY = ["start", "starting"] as const;

export type QueryHygieneTiers = {
  /** Drop BM25_STOP_WORDS plus STOP_EXTRA before synonym expansion. */
  stop: boolean;
  frame: boolean;
  temporal: boolean;
  numbers: boolean;
  risky: boolean;
  /** Add morphologyVariants of each surviving token. */
  variants: boolean;
};

export const QUERY_HYGIENE_ALL: QueryHygieneTiers = {
  stop: true, frame: true, temporal: true, numbers: true, risky: true, variants: true,
};

/** Conservative default: scaffolding only; calendar, number and verb tiers are opt-in per corpus. */
export const QUERY_HYGIENE_DEFAULT: QueryHygieneTiers = {
  stop: true, frame: true, temporal: false, numbers: false, risky: false, variants: true,
};

function droppedWords(tiers: QueryHygieneTiers): Set<string> {
  const dropped = new Set<string>();
  if (tiers.stop) {
    for (const word of BM25_STOP_WORDS) dropped.add(word);
    for (const word of STOP_EXTRA) dropped.add(word);
  }
  if (tiers.frame) for (const word of FRAME_CORE) dropped.add(word);
  if (tiers.temporal) for (const word of FRAME_TEMPORAL) dropped.add(word);
  if (tiers.numbers) for (const word of FRAME_NUMBERS) dropped.add(word);
  if (tiers.risky) for (const word of FRAME_RISKY) dropped.add(word);
  return dropped;
}

/**
 * Query tokens for the FTS lexical source after hygiene. Empty when every token was scaffolding;
 * callers should then use `expandedTokens(question)` so the request still runs a lexical search.
 */
export function hygieneQueryTokens(
  question: string,
  tiers: QueryHygieneTiers = QUERY_HYGIENE_DEFAULT,
): string[] {
  const dropped = droppedWords(tiers);
  const kept = tokens(question).filter((token) => !dropped.has(token));
  const out = new Set<string>();
  for (const token of kept) {
    for (const expanded of expandedTokens(token)) out.add(expanded);
    if (tiers.variants) for (const variant of morphologyVariants(token)) out.add(variant);
  }
  return [...out];
}

/** The tokens Source 1 should use: hygiene result, or the unchanged baseline when it is empty. */
export function lexicalQueryTokens(
  question: string,
  tiers: QueryHygieneTiers = QUERY_HYGIENE_DEFAULT,
): string[] {
  const cleaned = hygieneQueryTokens(question, tiers);
  return cleaned.length > 0 ? cleaned : expandedTokens(question);
}
