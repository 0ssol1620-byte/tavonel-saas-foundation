import { expandedTokens, tokens } from "./lexical-tokens";

/*
  Deterministic multi-query expansion for the retrieval pipeline. The motivating
  failure class: the gold passage is in the corpus and a plain term search finds it, but
  the full-question ranking buries it. (Measured figures live in the internal evaluation
  record, not in code comments.)

  There is no model here and none is smuggled in: ask is retriever-only and choosing a
  generator is a Model Arena decision. What a keyword rewrite of a question does is mostly
  mechanical, and that part is reproducible without a model:

    - split a "both X and Y" / shared question into one facet per named entity, so each
      side's evidence is retrieved on its own instead of competing inside one ranking;
    - add the concrete words a speaker would use for the question's abstract words
      (mother -> mom, married -> husband/wife, roadtrips -> road trip, broken -> broke);
    - drop the question scaffolding (what/which/both/likely...) that dilutes ts_rank_cd.

  Each facet is one extra lexical search (the cheap source; dense and structure are not
  repeated), fused into the same RRF at half weight and used again at context selection
  (context-selection.ts) to reserve a bounded number of slots. The context limit itself
  never grows: widening K costs precision on every question the reader already got right.

  Query-side only. The synonym/morphology variants below are added to the query, never to
  the compiled index, so no recompile is needed and a variant that exists in the corpus
  text matches as its own indexed token. Known ceiling: a paraphrase with no shared
  vocabulary and no entry in the table below (a nickname, a metaphor) is still missed --
  that is the part only a model rewrite would reach.
*/

export type QueryShape = {
  /** The answer is a list of items, so completeness and coverage matter more than one hit. */
  listLike: boolean;
  /** The answer joins two named parties (both/shared/in common). */
  bothLike: boolean;
  /** The answer is a count, so every instance has to be present to be counted. */
  countLike: boolean;
};

export type QueryFacet = {
  kind: "entity" | "expanded";
  tokens: string[];
};

export type QueryExpansion = {
  /** Lowercased named-entity tokens named in the question, in order, deduplicated. */
  namedEntities: string[];
  contentTokens: string[];
  shape: QueryShape;
  /** At most MAX_FACETS facet searches, in priority order. */
  facets: QueryFacet[];
};

export const MAX_FACETS = 3;
/** Each facet search asks for this many ids. */
export const FACET_CANDIDATE_LIMIT = 25;
/** A facet list enters RRF at this weight against 1 for lexical/dense/structure. */
export const FACET_FUSION_WEIGHT = 0.5;

export const FACET_EXPANSION_ENV = "TAVONEL_ASK_FACET_RETRIEVAL";

/**
 * Whether Ask runs the facet-expansion retrieval path for this collection. Fail closed: unset,
 * empty or any unrecognised value is OFF, which is the retrieval path that existed before this
 * module. Exactly two enabling forms, matched case-sensitively:
 *   `all`                          every Ask on the deployment (a GLOBAL switch, not a scoped one);
 *   `collections:<id>,<id>,...`    only Ask calls whose collection id is listed (exact match).
 * Read per request, so a changed value takes effect on the next deployment that carries it.
 */
export function facetExpansionEnabled(
  env: Readonly<Record<string, string | undefined>>,
  collectionId: string,
): boolean {
  const raw = (env[FACET_EXPANSION_ENV] ?? "").trim();
  if (raw === "all") return true;
  if (!raw.startsWith("collections:")) return false;
  return raw.slice("collections:".length).split(",").map((id) => id.trim()).filter(Boolean).includes(collectionId);
}

const FUNCTION_WORDS = new Set([
  "what", "which", "who", "whom", "whose", "when", "where", "why", "how",
  "many", "much", "often", "does", "did", "do", "done", "is", "are", "was",
  "were", "be", "been", "have", "has", "had", "both", "shared", "share",
  "shares", "common", "likely", "would", "could", "should", "will", "can",
  "about", "regarding", "regards", "based", "given", "according", "please",
  "tell", "name", "list", "describe", "explain", "the", "and", "for",
  "with", "from", "that", "this", "than", "then", "into", "onto", "over",
  "under", "between", "among", "each", "other", "others", "same", "more",
  "most", "any", "some", "all", "one", "two", "first", "second", "third",
]);

// Capitalized words that are not names. Months and weekdays are time words; the rest is
// question scaffolding that happens to start a sentence.
const NOT_A_NAME = new Set([
  ...FUNCTION_WORDS,
  "january", "february", "march", "april", "may", "june", "july", "august",
  "september", "october", "november", "december", "monday", "tuesday",
  "wednesday", "thursday", "friday", "saturday", "sunday",
]);

/*
  Conversational synonym groups, query-side only (see the header). Deliberately small and
  concrete: each group is a word a question asks with and the words a transcript or a
  document answers with. This is not a thesaurus; a group that fires on the wrong sense
  costs one half-weight facet list, which is why the facet never replaces the main query.
*/
const SYNONYM_GROUPS: readonly (readonly string[])[] = [
  ["mother", "mom", "mum"],
  ["father", "dad"],
  ["married", "marriage", "husband", "wife", "spouse", "wedding"],
  ["children", "kids", "child", "kid"],
  ["broken", "broke", "break", "breaks"],
  ["visited", "visit", "visiting", "went", "trip"],
  ["moved", "move", "moving", "relocated"],
  ["allergic", "allergy", "allergies"],
  ["hobbies", "hobby", "interests", "pastime"],
  ["collect", "collects", "collection", "collecting"],
  ["volunteering", "volunteer", "volunteered"],
  ["promote", "promoted", "promotion", "promoting", "advertise"],
  ["rejected", "rejection", "declined", "refused"],
  ["recommended", "recommend", "suggested", "suggestion"],
  ["frustration", "frustrated", "annoyed", "complaint"],
  ["peace", "calm", "relax", "relaxing", "comfort"],
  ["goals", "goal", "dream", "dreams", "plan", "plans"],
  ["career", "job", "work", "profession"],
  ["education", "school", "study", "studies", "degree"],
  ["health", "healthy", "illness", "sick", "disease"],
  ["buy", "bought", "purchase", "purchased"],
  ["live", "lives", "living", "reside", "home"],
  ["meet", "met", "meeting", "introduced"],
  ["help", "helped", "helping", "support"],
  ["start", "started", "begin", "began", "launch", "launched"],
  ["lost", "lose", "losing"],
  ["decided", "decide", "decision", "chose", "choose"],
];

const SYNONYMS = new Map<string, readonly string[]>();
for (const group of SYNONYM_GROUPS)
  for (const token of group) SYNONYMS.set(token, group);

/*
  Light English morphology variants: the indexed token is the word as written, so a
  question's "roadtrips" never matches a transcript's "road trip" and "emotions" never
  matches "emotion". Variants are added, the original is always kept, and nothing here
  stems aggressively enough to conflate different words (no Porter stemmer).
*/
export function morphologyVariants(token: string): string[] {
  if (!/^[a-z]{3,}$/.test(token)) return [];
  const variants = new Set<string>();
  const add = (value: string) => { if (value.length >= 3 && value !== token) variants.add(value); };
  if (token.endsWith("ies")) add(`${token.slice(0, -3)}y`);
  if (token.endsWith("es")) add(token.slice(0, -2));
  if (token.endsWith("s") && !token.endsWith("ss")) add(token.slice(0, -1));
  if (token.endsWith("ing")) {
    const stem = token.slice(0, -3);
    add(stem); add(`${stem}e`);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) add(stem.slice(0, -1));
  }
  if (token.endsWith("ed")) {
    const stem = token.slice(0, -2);
    add(stem); add(`${stem}e`);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) add(stem.slice(0, -1));
  }
  if (token.endsWith("ly")) add(token.slice(0, -2));
  // Compound split for the closed compounds questions use and transcripts spell open.
  for (const compound of ["roadtrip", "roadtrips", "bookshelf", "childcare", "workplace", "hometown"]) {
    if (token !== compound) continue;
    const split = compound.replace(/s$/, "");
    add(split);
    if (split === "roadtrip") { add("road"); add("trip"); }
    if (split === "bookshelf") { add("book"); add("shelf"); }
    if (split === "childcare") { add("child"); add("care"); }
    if (split === "workplace") { add("work"); add("place"); }
    if (split === "hometown") { add("home"); add("town"); }
  }
  return [...variants];
}

function expandToken(token: string): string[] {
  return [token, ...(SYNONYMS.get(token) ?? []), ...morphologyVariants(token)];
}

/**
 * Named entities as a lexical proxy: capitalized words that are not question scaffolding
 * or calendar words, plus all-caps acronyms. Possessives lose the "'s". This is the same
 * class of signal ask-evidence-window.ts already relies on (no entity recognizer runs in
 * this path); a false positive costs a facet, never a wrong answer by itself.
 */
export function namedEntities(question: string): string[] {
  const found: string[] = [];
  for (const match of question.matchAll(/[\p{L}][\p{L}\p{N}'’-]*/gu)) {
    const word = match[0].replace(/['’]s$/u, "").replace(/['’]$/u, "");
    const lower = word.toLocaleLowerCase("und");
    if (lower.length < 2 || NOT_A_NAME.has(lower)) continue;
    const capitalized = /^\p{Lu}/u.test(word);
    const acronym = word.length >= 2 && word === word.toLocaleUpperCase("und") && /\p{L}/u.test(word);
    if (!capitalized && !acronym) continue;
    // A sentence-initial capital is weak evidence on its own; it still counts when the
    // word is possessive ("Deborah's mother...") or an acronym, and otherwise only when
    // a later word in the question is also capitalized mid-sentence. The simple rule
    // below keeps the first word only in those two cases.
    const atStart = match.index === 0;
    if (atStart && !acronym && !/['’]s$/u.test(match[0])) {
      const rest = question.slice(match[0].length);
      if (!/\s\p{Lu}[\p{Ll}]/u.test(rest)) continue;
    }
    if (!found.includes(lower)) found.push(lower);
  }
  return found;
}

export function queryShape(question: string): QueryShape {
  const lower = question.toLocaleLowerCase("und");
  const countLike = /\bhow (?:many|often)\b|\bnumber of\b/.test(lower);
  const bothLike = /\bboth\b|\bshared\b|\bin common\b|\bshare[sd]?\b/.test(lower);
  const pluralAsked = /\b(?:what|which)\s+(?:\w+\s+)?([a-z]{4,}s)\b/.exec(lower);
  const listLike = countLike || bothLike
    || /\b(?:what|which)\s+(?:\w+\s+)?(?:kinds|types|places|events|items|activities|hobbies|interests|goals|books|people|fields|emotions|things|ways|reasons|names|fields)\b/.test(lower)
    || (pluralAsked !== null && !/(?:ss|us|is)$/.test(pluralAsked[1]!));
  return { listLike, bothLike, countLike };
}

/**
 * The facet searches for one question. Empty when expansion would add nothing the main
 * query does not already say (a short single-fact question in a language the synonym
 * table does not cover, for example), so those requests run exactly the pipeline they
 * ran before this module existed.
 */
export function expandQuery(question: string): QueryExpansion {
  const entities = namedEntities(question);
  const contentTokens = [...new Set(tokens(question))].filter((token) => !FUNCTION_WORDS.has(token));
  const shape = queryShape(question);
  const mainTokens = new Set(expandedTokens(question));
  const facets: QueryFacet[] = [];
  const seen = new Set<string>();

  const push = (kind: QueryFacet["kind"], facetTokens: string[]) => {
    const unique = [...new Set(facetTokens)].slice(0, 16);
    if (unique.length < 2 || facets.length >= MAX_FACETS) return;
    const key = [...unique].sort().join(" ");
    if (seen.has(key)) return;
    // A facet that only restates the main query ranks the same units the same way.
    if (unique.every((token) => mainTokens.has(token)) && unique.length >= mainTokens.size) return;
    seen.add(key);
    facets.push({ kind, tokens: unique });
  };

  // One facet per named party first: for a both/shared question each side's evidence
  // must be retrievable without the other side's name diluting the match, and for a
  // two-party question generally the per-party lists are the coverage guarantee that
  // context selection later spends its reserved slots on.
  if (entities.length >= 2) {
    const rest = contentTokens.filter((token) => !entities.includes(token));
    for (const entity of entities.slice(0, 2)) {
      push("entity", [entity, ...rest.flatMap(expandToken)]);
    }
  }

  // The expanded facet: content words only, with the concrete variants a speaker or a
  // document would use. It is only worth a search when expansion actually adds a token
  // the main query does not carry; otherwise it is the main lexical search again.
  const expanded = contentTokens.flatMap(expandToken);
  if (expanded.some((token) => !mainTokens.has(token))) {
    push("expanded", expanded);
  }

  return { namedEntities: entities, contentTokens, shape, facets };
}