import { normalizeBm25Tokens, tokens } from "./lexical-tokens";
import { reciprocalRankFusion, toRankedList, type RankedList } from "./rank-fusion";

/*
  Session-level retrieval channels, opt-in via `sota.sessionChannels` (sota-wiring.ts, default OFF, no env
  variable, no route wiring). Four independent tiers from the offline LongMemEval-S dense/rerank replay
  (s55_lme_dense_rerank_research_done.md, R2..R5). Nothing here knows a benchmark, a question id or a corpus: every
  rule is a deterministic function of the question text, the pool units' text and their `documentId` (the
  conversation SESSION a unit belongs to). A unit without a `documentId` is its own one-unit session, so a corpus of
  plain documents degrades to the unit-level behaviour instead of failing.

  aggregate (R2)  Session aggregation channel. A session is scored as ONE document (its units' text joined, BM25)
                  and by an aggregate of its units' own scores (0.5*best + 0.25*second + 0.25*third); the two session
                  rankings are RRF-fused and the top sessions are represented by their best unit in an RRF list.
                  It pools weak evidence scattered over several units of one session.
  hop (R3)        Session-graph hop, an ADDITIVE SCORE BOOST (not an RRF list). The top `hopSeeds` sessions of the
                  fused ranking spread score to similar sessions: max(0, cos(session tf-idf vectors) - 0.3), plus the
                  idf-weighted overlap of rare terms. The boost is added to the fused score of the units of a
                  non-seed session and is capped so it can never lift a non-seed unit above the best unit of any seed
                  session: a seed session is never demoted. It pulls up the sibling sessions of an "event series"
                  (several weddings, several model kits) among the units that rank below the seeds. (The first version
                  put the hop in an RRF list that excluded the seed sessions; pool-local that pushed non-seed sessions
                  above the seeds and cost 84 of 500 LongMemEval-S questions.)
  evidence (R4)   Within a selected session, the unit shown to the reader is the one whose USER turns cover the most
                  idf-weighted question terms (whole text when the question asks what the assistant said).
  depth (R5)      Reader window: the best unit of each of the first `windowSessions` sessions first, then each
                  session's 2nd, 3rd ... unit (R4 order), then the plain ranked remainder. Session set unchanged.

  HONEST LIMITS. The replay scored dense LSA vectors over the whole haystack. This module is POOL-LOCAL: it only sees
  the units already in the first-pass pool (a few hundred at most), uses lexical tf-idf vectors where the replay
  used dense ones, and never fetches a sibling unit that was not retrieved. The dense-replay numbers (All@5 83.4 ->
  93.3%) are therefore NOT claimed for this code. Pool-local lexical replay on LongMemEval-S 500Q (FTS emulation, no
  dense): #542+#543 80.2% -> + this module (R2+R3+R4) 83.8%; R3 alone +4 questions, never below its base on seeds.
*/

export type SessionChannelsTiers = {
  /** R2: session aggregation RRF channel. */
  aggregate: boolean;
  /** R3: session-graph hop channel. */
  hop: boolean;
  /** R4: per-session evidence-unit re-selection (user-turn idf coverage). */
  evidence: boolean;
  /** R5: reader window = best unit per session first, then depth. Implies the R4 order. */
  depth: boolean;
  /** Sessions represented in a channel list (1..100). */
  sessionLimit: number;
  /** Top sessions of the fused ranking that seed the hop (1..10). */
  hopSeeds: number;
  /** R3 boost scale: boost = hopBoost * topFusedScore * mean seed similarity (0..1). */
  hopBoost: number;
  /** Sessions that get the first pass of the R5 window (1..20). */
  windowSessions: number;
};

/** `true` = R2 + R3 + R4. R5 changes the composition of the reader window, so it is asked for by name. */
export const SESSION_CHANNELS_DEFAULT: SessionChannelsTiers = Object.freeze({
  aggregate: true,
  hop: true,
  evidence: true,
  depth: false,
  sessionLimit: 25,
  hopSeeds: 3,
  hopBoost: 0.25,
  windowSessions: 5,
});

/** RRF weight of the R2 session channel (replay: 0.5). R3 is not an RRF list: it is the additive boost `hopBoost`. */
export const SESSION_CHANNEL_WEIGHTS = Object.freeze({ session: 0.5 });

const BM25_K1 = 1.2;
const BM25_B = 0.75;
const SESSION_RRF_K = 60;
/** Replay: hop similarity = max(0, cosine - 0.3). */
const HOP_COSINE_FLOOR = 0.3;
/** A term is "rare" for the entity overlap when at most this share of the sessions contain it (and >= 2 do). */
const RARE_TERM_SESSION_SHARE = 0.05;

export type SessionUnit = { id: string; text: string; documentId?: string };

// "you said", "your previous answer", "did you recommend", "remind me what you ...", "our last conversation".
const ASSISTANT_CUE = /\b(you (?:said|told|mentioned|recommended|suggested|provided|gave|wrote|explained|listed|named|described|shared|suggest|recommend|previously|earlier)|your (?:previous|last|earlier|prior) (?:response|answer|message|reply|suggestion|recommendation)|(?:did|do|can|could|would) you (?:remind|recall|tell|recommend|suggest|mention|remember)|remind me what you|our (?:previous|last|earlier|prior) (?:conversation|chat|discussion))\b/i;

/** True when the question asks what the assistant said, recommended or listed (the user-turn rule must not apply). */
export function questionAsksAboutAssistant(question: string): boolean {
  return ASSISTANT_CUE.test(question);
}

const ROLE_LINE = /^(user|assistant):[ \t]?/i;

/**
 * The text of a conversation unit's USER turns ("user: ..." lines plus their continuation lines). A unit with no
 * role label at all is returned whole: it is not a conversation, so there is no user side to isolate. A labelled unit
 * with no user turn yields "".
 */
export function userTurnText(text: string): string {
  const user: string[] = [];
  let labelled = false;
  let open: "user" | "assistant" | null = null;
  for (const line of text.split(/\r?\n/)) {
    const label = ROLE_LINE.exec(line);
    if (label) {
      labelled = true;
      open = label[1]!.toLowerCase() === "user" ? "user" : "assistant";
      if (open === "user") user.push(line.slice(label[0].length));
    } else if (open === "user") {
      user.push(line);
    }
  }
  return labelled ? user.join("\n") : text;
}

function evidenceTokens(text: string, userOnly: boolean): string[] {
  return normalizeBm25Tokens(tokens(userOnly ? userTurnText(text) : text));
}

function queryTerms(queryTokens: readonly string[]): string[] {
  const normalized = normalizeBm25Tokens(queryTokens);
  return [...new Set(normalized.length > 0 ? normalized : queryTokens)];
}

function countTerms(list: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of list) counts.set(token, (counts.get(token) ?? 0) + 1);
  return counts;
}

export const sessionKeyOf = (unit: SessionUnit): string => unit.documentId !== undefined && unit.documentId !== "" ? `doc:${unit.documentId}` : `unit:${unit.id}`;

export type Session = { key: string; unitIds: string[] };

/** Sessions in order of the first appearance of one of their units in `units`. */
export function groupSessions(units: readonly SessionUnit[]): Session[] {
  const byKey = new Map<string, Session>();
  for (const unit of units) {
    const key = sessionKeyOf(unit);
    const session = byKey.get(key) ?? { key, unitIds: [] };
    session.unitIds.push(unit.id);
    byKey.set(key, session);
  }
  return [...byKey.values()];
}

type Bm25Doc = { counts: Map<string, number>; length: number };

function bm25Scores(terms: readonly string[], docs: readonly Bm25Doc[]): number[] {
  if (terms.length === 0 || docs.length === 0) return docs.map(() => 0);
  const averageLength = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1;
  const idf = new Map(terms.map((term) => {
    const n = docs.filter((doc) => doc.counts.has(term)).length;
    return [term, Math.log(1 + (docs.length - n + 0.5) / (n + 0.5))] as const;
  }));
  return docs.map((doc) => {
    let score = 0;
    for (const term of terms) {
      const frequency = doc.counts.get(term) ?? 0;
      if (frequency === 0) continue;
      score += idf.get(term)! * ((frequency * (BM25_K1 + 1)) / (frequency + BM25_K1 * (1 - BM25_B + BM25_B * (doc.length / averageLength))));
    }
    return score;
  });
}

/** Ranks `scores` (higher first) into a 1-based list of the ids with a score above 0; ties keep input order. */
function rankPositive(ids: readonly string[], scores: readonly number[]): RankedList {
  return toRankedList(
    ids.map((id, index) => ({ id, score: scores[index]!, index }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.index - b.index)
      .map((entry) => entry.id),
  );
}

export type SessionAggregateResult = {
  /** Representative unit of each top session, best session first. Empty when no session matches a term. */
  list: RankedList;
  /** Sessions with a positive score in either session ranking. */
  matchedSessionCount: number;
};

/**
 * R2. `units` is the first-pass pool. Pure and total: an empty query or pool yields an empty list.
 * `userOnly` scores the user turns of labelled units (default for every question that does not ask about the assistant).
 */
export function sessionAggregateList(
  queryTokens: readonly string[],
  units: readonly SessionUnit[],
  options: { userOnly: boolean; sessionLimit: number },
): SessionAggregateResult {
  const terms = queryTerms(queryTokens);
  if (terms.length === 0 || units.length === 0) return { list: [], matchedSessionCount: 0 };
  const unitDocs: Bm25Doc[] = units.map((unit) => {
    const list = evidenceTokens(unit.text, options.userOnly);
    return { counts: countTerms(list), length: list.length };
  });
  const unitScores = bm25Scores(terms, unitDocs);
  const unitScoreById = new Map(units.map((unit, index) => [unit.id, unitScores[index]!]));
  const sessions = groupSessions(units);
  const indexById = new Map(units.map((unit, index) => [unit.id, index]));

  const sessionDocs: Bm25Doc[] = sessions.map((session) => {
    const counts = new Map<string, number>();
    let length = 0;
    for (const id of session.unitIds) {
      const doc = unitDocs[indexById.get(id)!]!;
      length += doc.length;
      for (const [term, n] of doc.counts) counts.set(term, (counts.get(term) ?? 0) + n);
    }
    return { counts, length };
  });
  const docScores = bm25Scores(terms, sessionDocs);
  const aggregateScores = sessions.map((session) => {
    const [first = 0, second = 0, third = 0] = session.unitIds.map((id) => unitScoreById.get(id)!).sort((a, b) => b - a);
    return 0.5 * first + 0.25 * second + 0.25 * third;
  });
  const keys = sessions.map((session) => session.key);
  const docList = rankPositive(keys, docScores);
  const aggregateList = rankPositive(keys, aggregateScores);
  if (docList.length === 0 && aggregateList.length === 0) return { list: [], matchedSessionCount: 0 };
  const order = reciprocalRankFusion({ doc: docList, aggregate: aggregateList }, SESSION_RRF_K).map((entry) => entry.id);
  const sessionByKey = new Map(sessions.map((session) => [session.key, session]));
  const representatives = order.slice(0, options.sessionLimit).map((key) => {
    // Best unit of the session by its own score; ties keep pool order, which is the first-pass fused order.
    let best = sessionByKey.get(key)!.unitIds[0]!;
    for (const id of sessionByKey.get(key)!.unitIds) if (unitScoreById.get(id)! > unitScoreById.get(best)!) best = id;
    return best;
  });
  return { list: toRankedList(representatives), matchedSessionCount: order.length };
}

type SparseVector = Map<string, number>;

function normalizedTfIdf(counts: ReadonlyMap<string, number>, idf: ReadonlyMap<string, number>): SparseVector {
  const vector: SparseVector = new Map();
  let norm = 0;
  for (const [term, n] of counts) {
    const weight = (1 + Math.log(n)) * (idf.get(term) ?? 0);
    if (weight <= 0) continue;
    vector.set(term, weight);
    norm += weight * weight;
  }
  if (norm === 0) return vector;
  const scale = 1 / Math.sqrt(norm);
  for (const [term, weight] of vector) vector.set(term, weight * scale);
  return vector;
}

function cosine(left: SparseVector, right: SparseVector): number {
  const [small, large] = left.size <= right.size ? [left, right] : [right, left];
  let dot = 0;
  for (const [term, weight] of small) dot += weight * (large.get(term) ?? 0);
  return dot;
}

export type SessionHopSeed = { id: string; score: number };

export type SessionHopResult = {
  /**
   * Seed-weighted mean similarity to the seed sessions (> 0) per hopped-to session key. Seed sessions and sessions
   * with no similarity are absent.
   */
  similarity: Map<string, number>;
  /** Session keys of the seeds (the first `hopSeeds` DISTINCT sessions of `seeds`). */
  seedKeys: Set<string>;
  seedSessionCount: number;
};

const noHop = (): SessionHopResult => ({ similarity: new Map(), seedKeys: new Set(), seedSessionCount: 0 });

/**
 * R3, similarity part. `seeds` are the unit ids of the fused ranking, best first, with their fused scores; the first
 * `hopSeeds` DISTINCT sessions seed the hop with weight score/topScore. A session's similarity is the seed-weighted mean
 * over seeds of max(0, cosine - 0.3) + the idf-weighted share of the seed's rare terms that the session also contains.
 */
export function sessionHopSimilarity(
  units: readonly SessionUnit[],
  seeds: readonly SessionHopSeed[],
  options: { userOnly: boolean; hopSeeds: number },
): SessionHopResult {
  if (units.length === 0 || seeds.length === 0) return noHop();
  const sessions = groupSessions(units);
  if (sessions.length < 2) return noHop();
  const unitByIdKey = new Map(units.map((unit) => [unit.id, sessionKeyOf(unit)]));
  const seedWeights = new Map<string, number>();
  const topScore = seeds.find((seed) => seed.score > 0)?.score ?? 0;
  for (const seed of seeds) {
    const key = unitByIdKey.get(seed.id);
    if (key === undefined || seedWeights.has(key)) continue;
    seedWeights.set(key, topScore > 0 ? Math.max(0, seed.score) / topScore : 1);
    if (seedWeights.size >= options.hopSeeds) break;
  }
  if (seedWeights.size === 0) return noHop();
  const seedWeightSum = [...seedWeights.values()].reduce((sum, weight) => sum + weight, 0);

  const unitTokens = new Map(units.map((unit) => [unit.id, evidenceTokens(unit.text, options.userOnly)]));
  const sessionCounts = sessions.map((session) => countTerms(session.unitIds.flatMap((id) => unitTokens.get(id)!)));
  const df = new Map<string, number>();
  for (const counts of sessionCounts) for (const term of counts.keys()) df.set(term, (df.get(term) ?? 0) + 1);
  const idf = new Map([...df].map(([term, n]) => [term, Math.log(1 + sessions.length / n)] as const));
  const vectors = sessionCounts.map((counts) => normalizedTfIdf(counts, idf));
  const rareMax = Math.max(2, Math.ceil(sessions.length * RARE_TERM_SESSION_SHARE));
  const isRare = (term: string): boolean => {
    const n = df.get(term) ?? 0;
    return n >= 2 && n <= rareMax;
  };

  const seedIndexes = sessions.map((session, index) => (seedWeights.has(session.key) ? index : -1)).filter((index) => index >= 0);
  const similarity = new Map<string, number>();
  sessions.forEach((session, index) => {
    if (seedWeights.has(session.key)) return;
    let total = 0;
    for (const seedIndex of seedIndexes) {
      let overlap = 0;
      let seedMass = 0;
      for (const term of sessionCounts[seedIndex]!.keys()) {
        if (!isRare(term)) continue;
        const weight = idf.get(term)!;
        seedMass += weight;
        if (sessionCounts[index]!.has(term)) overlap += weight;
      }
      const pair = Math.max(0, cosine(vectors[seedIndex]!, vectors[index]!) - HOP_COSINE_FLOOR) + (seedMass > 0 ? overlap / seedMass : 0);
      total += seedWeights.get(sessions[seedIndex]!.key)! * pair;
    }
    if (total > 0) similarity.set(session.key, total / seedWeightSum);
  });
  return { similarity, seedKeys: new Set(seedWeights.keys()), seedSessionCount: seedWeights.size };
}

export type HopBoostResult<T extends { id: string; fusedScore: number; fusedRank: number }> = {
  /** `fused` with the boost applied, best first (ties keep the input order). The input array is not modified. */
  fused: T[];
  /** Units whose score was raised. */
  boostedUnitCount: number;
};

/**
 * R3, boost part. Adds `hopBoost * topFusedScore * similarity` to the fused score of every unit of a hopped-to session,
 * and a seed session is NEVER demoted by it:
 *   - units of a seed session get no boost, their scores never change;
 *   - a boosted score is capped at the score of the weakest seed session's best unit, so the boost alone can never lift
 *     a non-seed unit above the best unit of any seed session (a unit already above that bar keeps its own score).
 * `unitSession` maps a unit id to its session key. Pure; an empty hop or `hopBoost <= 0` returns `fused` unchanged.
 * `protectSeeds: false` drops the cap (kept for offline measurement only).
 */
export function applySessionHopBoost<T extends { id: string; fusedScore: number; fusedRank: number }>(
  fused: readonly T[],
  hop: SessionHopResult,
  unitSession: (id: string) => string | undefined,
  options: { hopBoost: number; protectSeeds?: boolean },
): HopBoostResult<T> {
  if (fused.length === 0 || hop.similarity.size === 0 || !(options.hopBoost > 0)) return { fused: [...fused], boostedUnitCount: 0 };
  const topScore = Math.max(...fused.map((item) => item.fusedScore));
  const bestOfSeed = new Map<string, number>();
  for (const item of fused) {
    const key = unitSession(item.id);
    if (key !== undefined && hop.seedKeys.has(key)) bestOfSeed.set(key, Math.max(bestOfSeed.get(key) ?? -Infinity, item.fusedScore));
  }
  // A seed session whose units all fell out of `fused` constrains nothing.
  const ceiling = options.protectSeeds !== false && bestOfSeed.size > 0 ? Math.min(...bestOfSeed.values()) : Infinity;
  let boosted = 0;
  const scored = fused.map((item, index) => {
    const key = unitSession(item.id);
    const similarity = key === undefined ? 0 : hop.similarity.get(key) ?? 0;
    let score = item.fusedScore;
    if (similarity > 0) {
      const raised = Math.min(item.fusedScore + options.hopBoost * topScore * similarity, ceiling);
      if (raised > score) { score = raised; boosted += 1; }
    }
    return { item, index, score };
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return { fused: scored.map((entry, position) => ({ ...entry.item, fusedScore: entry.score, fusedRank: position + 1 })), boostedUnitCount: boosted };
}

export type QueryIdf = { terms: readonly string[]; idf: ReadonlyMap<string, number> };

/** Pool-local idf of the query terms over `units` (BM25 form, +1 smoothed so it is never negative). */
export function unitIdf(units: readonly SessionUnit[], terms: readonly string[], userOnly: boolean): QueryIdf {
  const present = units.map((unit) => new Set(evidenceTokens(unit.text, userOnly)));
  const idf = new Map(terms.map((term) => {
    const n = present.filter((set) => set.has(term)).length;
    return [term, Math.log(1 + (units.length - n + 0.5) / (n + 0.5))] as const;
  }));
  return { terms, idf };
}

export type EvidencePick = { id: string; coverage: number };

function coverageOf(unit: SessionUnit, query: QueryIdf, userOnly: boolean): number {
  if (query.terms.length === 0) return 0;
  const present = new Set(evidenceTokens(unit.text, userOnly));
  let covered = 0;
  let total = 0;
  for (const term of query.terms) {
    const weight = query.idf.get(term) ?? 0;
    total += weight;
    if (present.has(term)) covered += weight;
  }
  return total > 0 ? covered / total : 0;
}

/**
 * R4. The unit of one session whose evidence text (user turns, or whole text for an assistant-directed question)
 * covers the largest idf-weighted share of the question terms. Ties keep the order of `sessionUnits` (the ranked
 * order), so a session where nothing covers any term keeps its first-ranked unit.
 */
export function pickEvidenceUnit(sessionUnits: readonly SessionUnit[], query: QueryIdf, userOnly: boolean): EvidencePick {
  let best: EvidencePick = { id: sessionUnits[0]!.id, coverage: -1 };
  for (const unit of sessionUnits) {
    const coverage = coverageOf(unit, query, userOnly);
    if (coverage > best.coverage) best = { id: unit.id, coverage };
  }
  return { id: best.id, coverage: Math.max(0, best.coverage) };
}

export type EvidenceRepickResult = { ids: string[]; swapped: number };

/**
 * R4 over a selection. `candidates` is the ranked eligible list (siblings of the picked units included). For every
 * session in `pickedIds`, the FIRST picked unit of that session is swapped for the session's evidence unit when that
 * unit covers strictly more of the question and is not already picked. Positions are kept, so the session order of
 * the window is unchanged; a session's further picked units stay as they are.
 */
export function repickEvidenceUnits(
  question: string,
  queryTokens: readonly string[],
  pickedIds: readonly string[],
  candidates: readonly SessionUnit[],
): EvidenceRepickResult {
  const userOnly = !questionAsksAboutAssistant(question);
  const query = unitIdf(candidates, queryTerms(queryTokens), userOnly);
  const byId = new Map(candidates.map((unit) => [unit.id, unit]));
  const sessionUnits = new Map<string, SessionUnit[]>();
  for (const unit of candidates) {
    const key = sessionKeyOf(unit);
    sessionUnits.set(key, [...(sessionUnits.get(key) ?? []), unit]);
  }
  const taken = new Set(pickedIds);
  const seen = new Set<string>();
  let swapped = 0;
  const ids = pickedIds.map((id) => {
    const unit = byId.get(id);
    if (!unit) return id;
    const key = sessionKeyOf(unit);
    if (seen.has(key)) return id;
    seen.add(key);
    const best = pickEvidenceUnit(sessionUnits.get(key)!, query, userOnly);
    if (best.id === id || taken.has(best.id) || best.coverage <= coverageOf(unit, query, userOnly)) return id;
    taken.delete(id);
    taken.add(best.id);
    swapped += 1;
    return best.id;
  });
  return { ids, swapped };
}

export type SessionWindowResult = { ids: string[]; sessionCount: number };

/**
 * R5. Session-first reader window of at most `limit` ids. Sessions are taken in the order they first appear in
 * `sessionOrderIds` (the ranked selection), the first `windowSessions` of them. Pass 1 emits each session's evidence
 * unit (R4), pass 2 each session's second best unit, and so on until `limit`; the remaining room is filled from
 * `sessionOrderIds` then `candidates` in ranked order. The window never exceeds `limit` and never repeats an id.
 */
export function composeSessionFirstWindow(
  question: string,
  queryTokens: readonly string[],
  sessionOrderIds: readonly string[],
  candidates: readonly SessionUnit[],
  options: { limit: number; windowSessions: number },
): SessionWindowResult {
  const userOnly = !questionAsksAboutAssistant(question);
  const query = unitIdf(candidates, queryTerms(queryTokens), userOnly);
  const byId = new Map(candidates.map((unit) => [unit.id, unit]));
  const rankOf = new Map(candidates.map((unit, index) => [unit.id, index]));
  const sessionKeys: string[] = [];
  for (const id of sessionOrderIds) {
    const unit = byId.get(id);
    if (!unit) continue;
    const key = sessionKeyOf(unit);
    if (!sessionKeys.includes(key)) sessionKeys.push(key);
    if (sessionKeys.length >= options.windowSessions) break;
  }
  const perSession = sessionKeys.map((key) => candidates
    .filter((unit) => sessionKeyOf(unit) === key)
    .map((unit) => ({ id: unit.id, coverage: coverageOf(unit, query, userOnly) }))
    .sort((a, b) => b.coverage - a.coverage || rankOf.get(a.id)! - rankOf.get(b.id)!)
    .map((entry) => entry.id));
  const window: string[] = [];
  const have = new Set<string>();
  const push = (id: string): void => {
    if (window.length < options.limit && !have.has(id)) { have.add(id); window.push(id); }
  };
  for (let depth = 0; window.length < options.limit && perSession.some((list) => depth < list.length); depth += 1) {
    for (const list of perSession) if (depth < list.length) push(list[depth]!);
  }
  for (const id of sessionOrderIds) if (byId.has(id)) push(id);
  for (const unit of candidates) push(unit.id);
  return { ids: window, sessionCount: sessionKeys.length };
}
