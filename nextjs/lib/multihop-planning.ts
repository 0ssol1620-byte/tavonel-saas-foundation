import { continuesSentence } from "./claim-sentences";
import { BM25_STOP_WORDS, tokens } from "./lexical-tokens";
import type { RankedList } from "./rank-fusion";
import type { StructureCandidate } from "./structure-search";

/*
  SOTA3 multi-hop preparation slice (MultiHop-RAG / HotpotQA). Pure, deterministic, no model call, no
  I/O, no new dependency. NOT wired into the live pipeline: nothing imports this module yet.

  Four pieces, each a plain function over plain data:
    a. decomposeQuestion      -- split a comparison / conjunction question into <= 4 sub-questions
    b. planSecondHop          -- IRCoT-style: bridge terms from FIRST-HOP EVIDENCE become the hop-2 query
    c. promoteByGraphDepth    -- BFS over the unit claim/entity graph to depth 2, RankedList out
    d. createIrcotState/recordRound -- the loop's round cap, per-round budget, dedup, termination reason

  Composition points in runRetrievalPipeline (retrieval-pipeline.ts), for the wiring slice:
    1. decomposeQuestion(question) runs right after question normalisation and BEFORE the lexical/dense
       sources. For a non-"single" result, lexical + dense run once per sub-question AND once for the
       original question (the original is always searched: a trailing predicate lives only there), and
       every list enters ONE pooled RRF as an extra named list (lexical#0, lexical#1, dense#0 ...). A
       "single" result leaves the pipeline exactly as it is today.
    2. After the first fusion (and rerank), planSecondHop(question, firstHopUnits, state) yields the
       hop-2 query. It runs lexical + dense again and joins the SAME pooled RRF; recordRound dedups its
       unit ids and the loop ends on the first non-null `stop` / `state.terminated`.
    3. promoteByGraphDepth(candidates, seeds) is one more RRF source (`structure2`) beside the existing
       depth-1 `structure` list, built from the candidates loadStructureCandidates already returns, so
       it adds no store read. Its seeds are the lexical/dense hits, as for `structure` today.
    4. The reranker then sees the POOLED candidate set (hop 1 + hop 2 + depth-2, capped by
       candidateLimit) against the ORIGINAL question.
    5. World Gate is unchanged and still the last word; the ContextPacket and the citation contract
       (verifyGroundedCitations) are unchanged. Nothing here produces text a generator could cite:
       every output is a query term or a unit id that came from the question or from retrieved units.

  Why it is not wired yet: commit 3707f53f (branch fix/locomo-retrieval-20261213, not in main) edits
  retrieval-pipeline.ts, ask-evidence-window.ts, rank-fusion.ts and repair-scope.mjs and adds
  query-expansion.ts and context-selection.ts. Wiring here would conflict on exactly the lines the
  composition points above touch, so the wiring slice lands AFTER 3707f53f merges and composes with its
  expansion (sub-question terms go through the same expansion) and its reserved-slot selection.

  Strict grounding: no function here invents an entity or a fact. A sub-question is built only from the
  question's own words; a bridge term is accepted only if it appears in a retrieved unit's text and not
  in the question.
*/

export const MAX_SUB_QUESTIONS = 4;
export const MAX_BRIDGE_TERMS = 3;
/*
  Two extra retrieval rounds beyond the first. HotpotQA/MultiHop-RAG questions are 2-hop (occasionally
  3); round 1 finds hop 1, one more reaches the bridge's document, the second is slack for a 3-hop
  chain. Each round is another lexical + dense (+ embed) pass, so the cap is a latency bound first and
  a recall bound second. It is a parameter for the measurement run, not a property of the world.
*/
export const DEFAULT_MAX_EXTRA_ROUNDS = 2;
export const DEFAULT_PER_ROUND_UNIT_BUDGET = 50;
export const MAX_DEPTH = 2;
const DEPTH_DECAY = 0.5;

function termSet(text: string): string[] {
  return [...new Set(tokens(text))];
}

// ---- a. decomposition --------------------------------------------------------------------

export type Decomposition = {
  kind: "single" | "comparison" | "conjunction" | "multi_aspect" | "formula";
  /**
   * At least one; exactly [question] when kind is "single". For "comparison"/"conjunction" these
   * are the conjunct sub-questions the pipeline searches beside the original question. For
   * "multi_aspect" they are the secondary aspect clauses only (the primary question is already
   * searched after conditional-fallback stripping), anchored with the primary question's named
   * terms so each aspect keeps its entity/time context. For "formula" they are the operand phrases of
   * a stated definition ("X is defined as A / B"), each anchored the same way, so a ratio whose inputs
   * live in different statements searches for each input instead of only for the ratio's name.
   */
  subQuestions: string[];
  /** More conjuncts/aspects than MAX_SUB_QUESTIONS: the rest are covered only by the original question. */
  truncated: boolean;
};

const COMPARISON = /\b(?:compare[sd]?|versus|vs\.?|differ(?:ence|s)?\s+between|both|(?:older|younger|larger|smaller|taller|earlier|later|higher|lower|more|less)\s+than)\b|비교|차이/iu;
// The text between two named runs that makes them coordinated: optional possessive "'s", then "and", "or", "vs", a comma, optionally ", and".
// "&" is deliberately absent: it joins the parts of one name ("PP&E", "Johnson & Johnson", "AT&T", "S&P 500"), and an
// unspaced "/" joins the parts of one compound identifier ("LiCl/NaCl/I2", "TCP/IP"). namedRuns fuses both into a
// single run, so splitting on them produced sub-questions with the name cut in half (R5 q-c03 "average PP" / "average E",
// q-b08 "the LiCl sensor" / "the NaCl sensor" / "the I2 sensor"). A spaced " / " still coordinates ("Apple / Microsoft").
const COORDINATOR = /^(?:(?:'s|’s)?(?:\s*[,;]\s*(?:(?:and|or)\s+)?|\s+\/\s+|\s+(?:and|or|vs\.?|versus)\s+))$/iu;
// Common sentence-starting interrogatives, auxiliaries, imperatives and determiners that are capitalised
// only because they start a question, not because they are named entities.
const SENTENCE_STARTERS = new Set([
  "what", "who", "whom", "whose", "which", "when", "where", "why", "how",
  "were", "was", "are", "is", "do", "does", "did", "can", "could", "will", "would", "should", "may", "might",
  "have", "has", "had", "compare", "compared", "compares", "list", "find", "tell", "explain", "describe",
  "show", "give", "name", "identify", "state", "determine", "check", "verify",
  "the", "a", "an", "in", "on", "at", "for", "from", "by", "between", "both", "either", "neither", "according", "based",
]);

type Run = { start: number; end: number };

/*
  Named runs: maximal sequences of capitalised / numeric words separated by whitespace only. A
  sentence-initial word is kept only if it is NOT a common question/clause starter (so "Apple and
  Microsoft revenue" decomposes, while "Compare Paris and London" keeps "Compare" in the lead).
*/
// A word, extended over name-internal connectors: "PP&E", "AT&T", "Johnson & Johnson" (spaced ampersand between
// words) and compound identifiers joined by an unspaced slash ("LiCl/NaCl/I2").
//
// A comma-grouped number ("U.S. Pat. No. 5,004,302", "1,577") is one word. Without that, the commas inside it read as
// list separators (COORDINATOR) and a single patent number became three sub-questions ("No. 5", "No. 004", "No. 302").
// `tokens()` already treats such a number as one token; this keeps the planner consistent with it. A group is one to
// three digits, then one or more ",ddd" groups, so "10, 200" (a list) and "5,00" are not grouped.
const NAME_WORD = /(?:\d{1,3}(?:,\d{3})+(?!\d)|[\p{L}\p{N}]+)(?:(?:\s*&\s*|\/)[\p{L}\p{N}]+)*/gu;

function namedRuns(text: string): Run[] {
  const runs: Run[] = [];
  for (const match of text.matchAll(NAME_WORD)) {
    if (!/^[\p{Lu}\p{N}]/u.test(match[0])) continue;
    if (match.index === 0 && SENTENCE_STARTERS.has(match[0].toLowerCase())) continue;
    const end = match.index + match[0].length;
    const last = runs[runs.length - 1];
    if (last && /^\s+$/u.test(text.slice(last.end, match.index))) last.end = end;
    else runs.push({ start: match.index, end });
  }
  return runs;
}

/**
 * Split a comparison/conjunction question on its own coordination into at most MAX_SUB_QUESTIONS.
 * The conjuncts are the named runs joined by "and"/"or"/"vs"/commas ("Apple, Microsoft, and Google");
 * sub-question i is the question with every OTHER conjunct (and its connector) cut out, so the lead,
 * the shared frame and any trailing predicate stay on each one and no word is added. No chain of two
 * conjuncts, or a question that is empty, returns the question unchanged.
 */
/*
  Multi-sentence questions with a secondary clause (FinanceBench's "What drove ...? If X is not
  a useful metric, then please state that and explain why."). The primary question stays the
  main search; each later sentence that carries an information request becomes an additional
  aspect sub-question. Only words from the question are reused: a conditional proposition keeps
  its own wording, an imperative tail ("then please state that and explain why") is dropped, and
  the primary question's named terms (entity/year, e.g. "FY2022 JnJ") are appended as context.
*/
function splitSentences(text: string): string[] {
  const sentences: string[] = [];
  let start = 0;
  // Keep the punctuation so secondaryAspectQuery can recognize questions.
  for (const boundary of text.matchAll(/[?\uFF1F!\uFF01]\s+|\.\s+(?=\p{Lu})/gu)) {
    const piece = text.slice(start, boundary.index + 1);
    // "U.S. Pat. No. 5,004,302" and "Ser. No. 294,690, filed Aug. 1, 1988" hold capitalised words after a full stop
    // that is not a sentence end. Without this the citation became a fake secondary aspect ("No. 5,004,302 ... U").
    if (piece.endsWith(".") && continuesSentence(piece, text.slice(boundary.index + boundary[0].length, boundary.index + boundary[0].length + 64))) continue;
    sentences.push(piece);
    start = boundary.index + boundary[0].length;
  }
  if (start < text.length) sentences.push(text.slice(start));
  return sentences;
}

const IMPERATIVE_TAIL = /^(?:please\s+)?(?:state|explain|say|answer|tell|describe|clarify)\b/i;

/*
  Words that make a conditional clause a judgement about the primary question's own topic ("If gross margin is not a
  useful metric for a company like this ...") rather than a second thing to look up.
*/
const EVALUATIVE_WORDS: ReadonlySet<string> = new Set([
  "useful", "useless", "meaningful", "relevant", "irrelevant", "appropriate", "applicable", "suitable", "valid",
  "helpful", "informative", "reliable", "significant", "important", "material",
  "metric", "metrics", "measure", "measures", "indicator", "indicators", "ratio", "ratios",
  "company", "companies", "business", "businesses", "firm", "firms", "like", "type", "kind", "sort",
]);

/**
 * True when the clause names nothing the primary question does not already name: every content word is shared with
 * the primary question, a function word, or an evaluative word. Such a clause (Wave 2 R5 q-d02) is an instruction
 * for the reader ("say so if this metric does not apply"), not an information need, and searching it only adds
 * "useful metric company" noise that the primary query's own fallback stripping (query-conditional-clause) removed.
 * Under aspect-reserved packing that noise would also be handed a reserved slot.
 */
function addsNoInformationNeed(clause: string, primary: string): boolean {
  const known = new Set(termSet(primary));
  return termSet(clause).every((term) => known.has(term) || BM25_STOP_WORDS.has(term) || EVALUATIVE_WORDS.has(term));
}

function secondaryAspectQuery(sentence: string, primary: string): string | null {
  let clause = sentence.trim();
  const interrogative = /[?？]$/.test(clause);
  clause = clause.replace(/[?？!！.。]+$/u, "").trim();
  if (!interrogative) {
    // "If <proposition>, then please state that and explain why" -> keep the proposition only.
    const conditional = /^(?:if|when)\s+(.+?)(?:,\s*(?:then\b)?\s*(?:please\s+)?(?:state|explain|say|answer|tell|describe|clarify)\b[\s\S]*)$/i.exec(clause);
    if (conditional) {
      clause = conditional[1]!.trim();
      if (addsNoInformationNeed(clause, primary)) return null;
    } else if (IMPERATIVE_TAIL.test(clause)) return null;
  }
  clause = clause.replace(/^(?:and|but|so|then)\s+/i, "").trim();
  if (clause.length === 0) return null;
  const lowerClause = clause.toLowerCase();
  const anchors = namedRuns(primary)
    .map((run) => primary.slice(run.start, run.end).trim())
    .filter((run) => run.length > 0 && !lowerClause.includes(run.toLowerCase()));
  const aspect = [clause, ...anchors].join(" ").replace(/\s+/g, " ").trim();
  return termSet(aspect).length >= 3 ? aspect : null;
}

/*
  Stated definitions ("Fixed asset turnover ratio is defined as: FY2019 revenue / (average PP&E between FY2018
  and FY2019)"). A ratio question names the ratio, but the evidence is its inputs, which usually sit in different
  statements (income statement vs balance sheet): searching only for the ratio's name finds neither. The operands of
  the stated formula become aspect sub-questions, anchored with the primary question's named terms. Only words of
  the question are reused; nothing is invented.
*/
const FORMULA_INTRO = /\b(?:defined|calculated|computed|measured|expressed|determined)\s+(?:as|by)\s*:?\s+/iu;
// Operators that separate operands at parenthesis depth 0. Symbols need surrounding whitespace so that "A/R",
// "FY2019-2020" or "$5-10" are never split.
const FORMULA_OPERATOR = /^(?:\s+[/÷*×+\-]\s+|\s+(?:divided\s+by|over|times|multiplied\s+by|plus|minus)\s+)/iu;

function formulaOperands(formula: string): string[] {
  const operands: string[] = [];
  let depth = 0;
  let start = 0;
  let index = 0;
  while (index < formula.length) {
    const char = formula[index]!;
    if (char === "(" || char === "[") depth += 1;
    else if (char === ")" || char === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0 && /\s/u.test(char)) {
      const operator = FORMULA_OPERATOR.exec(formula.slice(index));
      if (operator) {
        operands.push(formula.slice(start, index));
        index += operator[0].length;
        start = index;
        continue;
      }
    }
    index += 1;
  }
  operands.push(formula.slice(start));
  return operands
    .map((operand) => operand.trim().replace(/^\((.*)\)$/u, "$1").trim())
    // A constant ("100", "x 100") or an operand with no word is not an information request.
    .filter((operand) => /\p{L}{2,}/u.test(operand));
}

function formulaAspects(normalized: string): { aspects: string[]; truncated: boolean } | null {
  const intro = FORMULA_INTRO.exec(normalized);
  if (!intro) return null;
  const afterIntro = normalized.slice(intro.index + intro[0].length);
  const sentenceEnd = /[?？!！]\s|[.。](?=\s+\p{Lu})|[.。]$/u.exec(afterIntro);
  const formula = (sentenceEnd ? afterIntro.slice(0, sentenceEnd.index) : afterIntro).trim();
  const operands = formulaOperands(formula);
  if (operands.length < 2) return null;
  // Named terms of the primary question (the sentence before the definition) give each operand its entity/period.
  const primarySentence = splitSentences(normalized.slice(0, intro.index))[0] ?? "";
  const primary = primarySentence.replace(/[?？!！.。]+$/u, "").trim();
  const anchorRuns = namedRuns(primary).map((run) => primary.slice(run.start, run.end).trim()).filter((run) => run.length > 0);
  const aspects = [...new Set(operands.map((operand) => {
    const lower = operand.toLowerCase();
    const anchors = anchorRuns.filter((run) => !lower.includes(run.toLowerCase()));
    return [operand, ...anchors].join(" ").replace(/\s+/g, " ").trim();
  }))].filter((aspect) => termSet(aspect).length >= 3);
  if (aspects.length < 2) return null;
  return { aspects: aspects.slice(0, MAX_SUB_QUESTIONS), truncated: aspects.length > MAX_SUB_QUESTIONS };
}

export function decomposeQuestion(question: string): Decomposition {
  const single: Decomposition = { kind: "single", subQuestions: [question], truncated: false };
  const normalized = question.normalize("NFKC").replace(/\s+/g, " ").trim();
  const formula = formulaAspects(normalized);
  if (formula) return { kind: "formula", subQuestions: formula.aspects, truncated: formula.truncated };
  const text = normalized.replace(/[?？.!]+$/u, "");
  const runs = namedRuns(text);
  let chain: Run[] = [];
  for (let index = 0; index < runs.length && chain.length < 2; index += 1) {
    chain = [runs[index]!];
    while (index + 1 < runs.length && COORDINATOR.test(text.slice(runs[index]!.end, runs[index + 1]!.start))) {
      chain.push(runs[index + 1]!);
      index += 1;
    }
  }
  const unique = chain.filter((run, i) => chain.findIndex((other) => text.slice(other.start, other.end) === text.slice(run.start, run.end)) === i);
  if (unique.length >= 2) {
    const prefix = text.slice(0, chain[0]!.start);
    const suffix = text.slice(chain[chain.length - 1]!.end);
    return {
      kind: COMPARISON.test(text) ? "comparison" : "conjunction",
      subQuestions: unique.slice(0, MAX_SUB_QUESTIONS).map((run) => `${prefix}${text.slice(run.start, run.end)}${suffix}`.replace(/\s+/g, " ").trim()),
      truncated: unique.length > MAX_SUB_QUESTIONS,
    };
  }
  const sentences = splitSentences(normalized);
  if (sentences.length >= 2) {
    const primary = sentences[0]!.replace(/[?？!！.。]+$/u, "").trim();
    if (termSet(primary).length >= 2) {
      const aspects = sentences
        .slice(1)
        .map((sentence) => secondaryAspectQuery(sentence, primary))
        .filter((aspect): aspect is string => aspect !== null);
      if (aspects.length > 0) {
        return {
          kind: "multi_aspect",
          subQuestions: aspects.slice(0, MAX_SUB_QUESTIONS),
          truncated: aspects.length > MAX_SUB_QUESTIONS,
        };
      }
    }
  }
  return single;
}

// ---- b. bridge-entity second hop (IRCoT) -------------------------------------------------

export type FirstHopUnit = {
  unitId: string;
  /** 1-based rank after the first fusion/rerank. */
  rank: number;
  text: string;
};

export type BridgeCandidate = { term: string; frequency: number; bestRank: number; unitIds: string[] };

export type TerminationReason =
  | "no_bridge"
  | "budget_exhausted"
  | "coverage_sufficient"
  | "duplicate_query"
  | "no_new_units";

export type SecondHopPlan =
  | { stop: TerminationReason; bridges: BridgeCandidate[]; query: null }
  | { stop: null; bridges: BridgeCandidate[]; query: string };

/** Words of `text` that read as names: capitalised mid-sentence (or sentence-initial multi-word proper noun), or any word (uncased). */
export function extractNamedTerms(text: string): string[] {
  const normal = text.normalize("NFKC");
  const found: string[] = [];
  for (const match of normal.matchAll(/[\p{L}\p{N}]{2,}/gu)) {
    const word = match[0];
    const cased = word.toLowerCase() !== word.toUpperCase();
    if (cased && !/^\p{Lu}/u.test(word)) continue;
    // A capital that only starts a sentence says nothing about the word being a name,
    // UNLESS it is immediately followed by another capitalised word (e.g. "Jonas Brandt", "Acme Corp").
    const sentenceStart = cased && /^\p{Lu}\p{Ll}*$/u.test(word) && /(?:^|[.!?。]\s*)$/u.test(normal.slice(0, match.index));
    if (sentenceStart) {
      const after = normal.slice(match.index + word.length);
      if (!/^\s+\p{Lu}/u.test(after)) continue;
    }
    found.push(...tokens(word));
  }
  return found;
}

/**
 * Bridge candidates: name-like terms in first-hop evidence that are NOT in the question and not
 * numbers. Ranked by how many first-hop units hold the term (desc), then the best (lowest) rank of a
 * unit holding it, then the term (asc), so the order is total. Terms come only from `units[].text`.
 * ponytail: multi-word names arrive as separate terms; phrase grouping needs an entity recognizer.
 */
export function extractBridgeCandidates(question: string, units: readonly FirstHopUnit[], limit = MAX_BRIDGE_TERMS): BridgeCandidate[] {
  const asked = new Set(termSet(question));
  const found = new Map<string, BridgeCandidate>();
  for (const unit of units) {
    for (const term of new Set(extractNamedTerms(unit.text))) {
      if (asked.has(term) || /^\p{N}+$/u.test(term)) continue;
      const entry = found.get(term) ?? { term, frequency: 0, bestRank: Infinity, unitIds: [] };
      entry.frequency += 1;
      entry.bestRank = Math.min(entry.bestRank, unit.rank);
      entry.unitIds.push(unit.unitId);
      found.set(term, entry);
    }
  }
  return [...found.values()]
    .sort((a, b) => b.frequency - a.frequency || a.bestRank - b.bestRank || a.term.localeCompare(b.term))
    .slice(0, Math.max(0, limit));
}

/**
 * The hop-2 query: the ORIGINAL question's terms plus the top bridge terms. The question's terms stay
 * so round 2 cannot drift off the question; bridge terms come only from retrieved evidence. Stop checks
 * run in a fixed order: earlier loop verdict, budget, caller-judged coverage, no bridge, duplicate query.
 */
export function planSecondHop(
  question: string,
  firstHop: readonly FirstHopUnit[],
  state: IrcotState,
  options: { coverageSufficient?: boolean; limit?: number } = {},
): SecondHopPlan {
  const bridges = extractBridgeCandidates(question, firstHop, options.limit);
  if (state.terminated) return { stop: state.terminated, bridges, query: null };
  if (state.extraRounds >= state.maxExtraRounds) return { stop: "budget_exhausted", bridges, query: null };
  if (options.coverageSufficient) return { stop: "coverage_sufficient", bridges, query: null };
  if (bridges.length === 0) return { stop: "no_bridge", bridges, query: null };
  const query = [...termSet(question), ...bridges.map((bridge) => bridge.term)].join(" ");
  if (state.seenQueries.has(normalizeQuery(query))) return { stop: "duplicate_query", bridges, query: null };
  return { stop: null, bridges, query };
}

// ---- c. graph depth-2 promotion ----------------------------------------------------------

export type DepthPromotionParams = {
  /** Depth-0 units: already retrieved by lexical/dense. Never promoted. */
  seedUnitIds: readonly string[];
  seedClaimIds: readonly string[];
  seedEntityIds: readonly string[];
  maxDepth?: number;
};

/**
 * Units reached through the claim/entity graph, nearest first. Depth 1 = shares a seed claim/entity
 * (what rankByStructuralOverlap finds); depth 2 = shares a claim/entity with a depth-1 unit. A unit
 * scores at the NEAREST depth that reaches it: (shared ids) * DEPTH_DECAY^(depth-1), so a depth-2 hit
 * is worth half a depth-1 hit. Seed units are excluded; a unit with no relation is absent (RRF reads
 * absent as "this source found nothing here"). Ties break on unit id. Output joins RRF as its own list
 * beside `structure`; it does not replace it.
 */
export function promoteByGraphDepth(candidates: readonly StructureCandidate[], params: DepthPromotionParams): RankedList {
  const maxDepth = Math.min(params.maxDepth ?? MAX_DEPTH, MAX_DEPTH);
  const seeds = new Set(params.seedUnitIds);
  // Namespaced by kind so a claim id and an entity id can never collide in the frontier.
  const keysOf = (candidate: StructureCandidate) => [
    ...candidate.claimIds.map((id) => `c:${id}`),
    ...candidate.entityIds.map((id) => `e:${id}`),
  ];
  let frontier = new Set([...params.seedClaimIds.map((id) => `c:${id}`), ...params.seedEntityIds.map((id) => `e:${id}`)]);
  const visited = new Set(frontier);
  const score = new Map<string, number>();

  for (let depth = 1; depth <= maxDepth && frontier.size > 0; depth += 1) {
    const weight = DEPTH_DECAY ** (depth - 1);
    const next = new Set<string>();
    for (const candidate of candidates) {
      if (seeds.has(candidate.unitId)) continue;
      const keys = keysOf(candidate);
      const hits = keys.filter((key) => frontier.has(key)).length;
      if (hits === 0) continue;
      if (!score.has(candidate.unitId)) score.set(candidate.unitId, hits * weight);
      for (const key of keys) if (!visited.has(key)) next.add(key);
    }
    for (const key of next) visited.add(key);
    frontier = next;
  }

  return [...score.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([id], index) => ({ id, rank: index + 1 }));
}

// ---- c2. 2-hop bipartite entity/claim-to-passage PPR propagation -------------------------

export const DEFAULT_PPR_MAX_PRIMARY_SEEDS = 5;

export type PprCandidate = StructureCandidate & {
  /** Optional text-extracted bridge terms used when canonical claim/entity ids are absent. */
  bridgeTerms?: readonly string[];
};

export type PprPropagationParams = {
  /** Best-first initial retrieval hits. Only the top primary seeds are excluded from output. */
  seedUnitIds: readonly string[];
  /** Explicit fallback seed claim/entity/term keys when primary seeds are absent from `candidates`. */
  seedClaimIds?: readonly string[];
  seedEntityIds?: readonly string[];
  seedTerms?: readonly string[];
  /** Hop-2 damping factor in (0, 1]. Default: DEPTH_DECAY (0.5). */
  damping?: number;
  /** Cap on depth-0 excluded primary seeds so lower-ranked pool units can still be promoted. Default: 5. */
  maxPrimarySeeds?: number;
  /** Maximum bipartite propagation hops (1 or 2). Default: MAX_DEPTH (2). */
  maxHops?: number;
};

/**
 * 2-hop bipartite Personalized PageRank (PPR)-style propagation over (passages <-> claims/entities/terms).
 *
 * Unlike unweighted BFS over all 50 initial hits (which excludes the entire pool when a collection is
 * small or dense search returns every unit), this seeds mass on the top-ranked primary seeds (with
 * reciprocal-rank personalization), normalizes transitions by node degree (hub entities/claims are
 * automatically damped relative to rare bridge entities), and propagates 2 hops:
 *   hop 1: primary seed passages -> seed claims/entities -> depth-1 neighbor passages
 *   hop 2: depth-1 passages -> NEW bridge claims/entities -> depth-2 passages
 *
 * Deterministic, pure, zero I/O. Ties break on unit id.
 */
export function propagateEntityPassagePpr(
  candidates: readonly PprCandidate[],
  params: PprPropagationParams,
): RankedList {
  if (candidates.length === 0) return [];
  const maxHops = Math.max(1, Math.min(params.maxHops ?? MAX_DEPTH, MAX_DEPTH));
  const damping = params.damping ?? DEPTH_DECAY;

  const unitFeatures = new Map<string, string[]>();
  const featureUnits = new Map<string, string[]>();
  for (const candidate of candidates) {
    const keys = [...new Set([
      ...candidate.claimIds.map((id) => `c:${id}`),
      ...candidate.entityIds.map((id) => `e:${id}`),
      ...(candidate.bridgeTerms ?? []).map((term) => `t:${term}`),
    ])];
    unitFeatures.set(candidate.unitId, keys);
    for (const key of keys) {
      const list = featureUnits.get(key);
      if (list) list.push(candidate.unitId);
      else featureUnits.set(key, [candidate.unitId]);
    }
  }

  // Select primary seeds from the front of seedUnitIds, capping below candidates.length when > 1
  // so that even when dense/lexical returned the whole collection, non-primary units can be promoted.
  const requestedCap = Math.max(1, Math.trunc(params.maxPrimarySeeds ?? DEFAULT_PPR_MAX_PRIMARY_SEEDS));
  const uniqueSeeds = [...new Set(params.seedUnitIds)];
  const maxAllowed = candidates.length > 1
    ? Math.max(1, Math.min(requestedCap, uniqueSeeds.length >= candidates.length ? Math.floor(candidates.length / 2) : candidates.length - 1))
    : uniqueSeeds.length;
  const seedsWithFeatures = uniqueSeeds.filter((id) => (unitFeatures.get(id)?.length ?? 0) > 0);
  const primarySeedList = (seedsWithFeatures.length > 0 ? seedsWithFeatures : uniqueSeeds).slice(0, maxAllowed);
  const primarySeeds = new Set(primarySeedList);

  // Step 1: Personalization mass on primary seeds -> seed feature mass (degree-normalized per passage).
  const seedFeatureMass = new Map<string, number>();
  let totalPersonalization = 0;
  const weightedSeeds = primarySeedList.map((id, index) => {
    const weight = 1 / (index + 1);
    totalPersonalization += weight;
    return { id, weight };
  });
  for (const { id, weight } of weightedSeeds) {
    const features = unitFeatures.get(id);
    if (!features || features.length === 0) continue;
    const share = (weight / totalPersonalization) / features.length;
    for (const feature of features) {
      seedFeatureMass.set(feature, (seedFeatureMass.get(feature) ?? 0) + share);
    }
  }

  // Fallback to explicit seed ids/terms if primary seeds were not in `candidates` or carried no features.
  if (seedFeatureMass.size === 0) {
    const explicit = [...new Set([
      ...(params.seedClaimIds ?? []).map((id) => `c:${id}`),
      ...(params.seedEntityIds ?? []).map((id) => `e:${id}`),
      ...(params.seedTerms ?? []).map((term) => `t:${term}`),
    ])];
    if (explicit.length === 0) return [];
    const share = 1 / explicit.length;
    for (const feature of explicit) seedFeatureMass.set(feature, share);
  }

  // Step 2 (Hop 1): seed features -> depth-1 passages (degree-normalized per feature for hub damping).
  const hop1Mass = new Map<string, number>();
  const totalScore = new Map<string, number>();
  for (const [feature, mass] of seedFeatureMass) {
    const units = featureUnits.get(feature);
    if (!units || units.length === 0) continue;
    const share = mass / units.length;
    for (const unitId of units) {
      if (primarySeeds.has(unitId)) continue;
      hop1Mass.set(unitId, (hop1Mass.get(unitId) ?? 0) + share);
      totalScore.set(unitId, (totalScore.get(unitId) ?? 0) + share);
    }
  }

  // Step 3 (Hop 2): depth-1 passages -> NEW bridge features -> depth-2 passages.
  if (maxHops >= 2 && hop1Mass.size > 0) {
    const bridgeFeatureMass = new Map<string, number>();
    for (const [unitId, mass] of hop1Mass) {
      const features = unitFeatures.get(unitId);
      if (!features || features.length === 0) continue;
      const share = (damping * mass) / features.length;
      for (const feature of features) {
        if (seedFeatureMass.has(feature)) continue;
        bridgeFeatureMass.set(feature, (bridgeFeatureMass.get(feature) ?? 0) + share);
      }
    }
    for (const [feature, mass] of bridgeFeatureMass) {
      const units = featureUnits.get(feature);
      if (!units || units.length === 0) continue;
      const share = mass / units.length;
      for (const unitId of units) {
        if (primarySeeds.has(unitId)) continue;
        totalScore.set(unitId, (totalScore.get(unitId) ?? 0) + share);
      }
    }
  }

  return [...totalScore.entries()]
    .filter(([, score]) => score > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([id], index) => ({ id, rank: index + 1 }));
}

// ---- d. IRCoT loop state -----------------------------------------------------------------

export type IrcotState = {
  maxExtraRounds: number;
  /** Max NEW units one round may add to the pool; the rest are dropped, not carried over. */
  perRoundUnitBudget: number;
  /** Rounds recorded after the first. */
  extraRounds: number;
  seenQueries: ReadonlySet<string>;
  seenUnitIds: ReadonlySet<string>;
  terminated: TerminationReason | null;
};

/** Order- and case-insensitive query identity, over the shared tokenizer. */
export function normalizeQuery(query: string): string {
  return termSet(query).sort().join(" ");
}

export function createIrcotState(
  firstQuery: string,
  options: { maxExtraRounds?: number; perRoundUnitBudget?: number } = {},
): IrcotState {
  return {
    maxExtraRounds: Math.max(0, Math.min(Math.trunc(options.maxExtraRounds ?? DEFAULT_MAX_EXTRA_ROUNDS), 4)),
    perRoundUnitBudget: Math.max(1, Math.trunc(options.perRoundUnitBudget ?? DEFAULT_PER_ROUND_UNIT_BUDGET)),
    extraRounds: 0,
    seenQueries: new Set([normalizeQuery(firstQuery)]),
    seenUnitIds: new Set(),
    terminated: null,
  };
}

/**
 * Record a finished retrieval round and return the unit ids that are new to the pool, capped at the
 * per-round budget (input order wins, so the caller passes best-first). The first round is recorded
 * with isFirst and does not count against maxExtraRounds. A later round that adds nothing terminates
 * the loop with "no_new_units": the pool cannot grow, so another round would only spend latency.
 * Returns a fresh state; the input is untouched.
 */
export function recordRound(
  state: IrcotState,
  round: { query: string; unitIds: readonly string[]; isFirst?: boolean },
): { state: IrcotState; newUnitIds: string[] } {
  const newUnitIds = [...new Set(round.unitIds)].filter((id) => !state.seenUnitIds.has(id)).slice(0, state.perRoundUnitBudget);
  return {
    newUnitIds,
    state: {
      ...state,
      extraRounds: round.isFirst ? state.extraRounds : state.extraRounds + 1,
      seenQueries: new Set([...state.seenQueries, normalizeQuery(round.query)]),
      seenUnitIds: new Set([...state.seenUnitIds, ...newUnitIds]),
      terminated: state.terminated ?? (!round.isFirst && newUnitIds.length === 0 ? "no_new_units" : null),
    },
  };
}
