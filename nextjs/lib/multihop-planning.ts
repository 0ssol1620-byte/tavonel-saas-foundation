import { tokens } from "./lexical-tokens";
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
  kind: "single" | "comparison" | "conjunction";
  /** At least one; exactly [question] when kind is "single". */
  subQuestions: string[];
  /** More conjuncts than MAX_SUB_QUESTIONS: the rest are covered only by the original question. */
  truncated: boolean;
};

const COMPARISON = /\b(?:compare[sd]?|versus|vs\.?|differ(?:ence|s)?\s+between|both|(?:older|younger|larger|smaller|taller|earlier|later|higher|lower|more|less)\s+than)\b|비교|차이/iu;
// The text between two named runs that makes them coordinated: "and", "or", "vs", a comma, optionally ", and".
const COORDINATOR = /^(?:\s*[,;/&]\s*(?:(?:and|or)\s+)?|\s+(?:and|or|vs\.?|versus)\s+)$/iu;

type Run = { start: number; end: number };

/*
  Named runs: maximal sequences of capitalised / numeric words separated by whitespace only. The very
  first word of the text is skipped (a capital there says nothing). ponytail: the "named" test is a
  proper-noun proxy. It keeps "terms and conditions" whole and leaves uncased scripts (Korean) and
  lower-case names undecomposed; an entity recognizer is the upgrade, behind the same signature.
*/
function namedRuns(text: string): Run[] {
  const runs: Run[] = [];
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    if (match.index === 0 || !/^[\p{Lu}\p{N}]/u.test(match[0])) continue;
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
export function decomposeQuestion(question: string): Decomposition {
  const single: Decomposition = { kind: "single", subQuestions: [question], truncated: false };
  const text = question.normalize("NFKC").replace(/\s+/g, " ").trim().replace(/[?？.!]+$/u, "");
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
  if (unique.length < 2) return single;
  const prefix = text.slice(0, chain[0]!.start);
  const suffix = text.slice(chain[chain.length - 1]!.end);
  return {
    kind: COMPARISON.test(text) ? "comparison" : "conjunction",
    subQuestions: unique.slice(0, MAX_SUB_QUESTIONS).map((run) => `${prefix}${text.slice(run.start, run.end)}${suffix}`.replace(/\s+/g, " ").trim()),
    truncated: unique.length > MAX_SUB_QUESTIONS,
  };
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

/** Words of `text` that read as names: capitalised mid-sentence (cased scripts), or any word (uncased). */
function namedTerms(text: string): string[] {
  const normal = text.normalize("NFKC");
  const found: string[] = [];
  for (const match of normal.matchAll(/[\p{L}\p{N}]{2,}/gu)) {
    const word = match[0];
    const cased = word.toLowerCase() !== word.toUpperCase();
    if (cased && !/^\p{Lu}/u.test(word)) continue;
    // A capital that only starts a sentence says nothing about the word being a name.
    if (cased && /^\p{Lu}\p{Ll}*$/u.test(word) && /(?:^|[.!?。]\s*)$/u.test(normal.slice(0, match.index))) continue;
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
    for (const term of new Set(namedTerms(unit.text))) {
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
