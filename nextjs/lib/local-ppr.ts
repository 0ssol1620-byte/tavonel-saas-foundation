import { tokens } from "./lexical-tokens";
import { extractNamedTerms } from "./multihop-planning";
import type { RankedList } from "./rank-fusion";

/*
  HippoRAG 2-style local Personalized PageRank for SOTAWIRE channel 4 (Patch 3a).

  Pure, deterministic, zero LLM calls, no I/O, no new dependency. OFF unless SotaWiringConfig.ppr
  (or multihop.ppr) is set; the Ask/Search routes never set it.

  The four ingredients of HippoRAG 2's graph search that this module preserves:
    1. Bipartite passage <-> entity/phrase graph. Passage nodes are retrieval units; entity nodes
       are the compiled claim/entity ids (plus text-extracted named terms when ids are absent).
       Mention edges carry weight 1; synonymy edges connect entities whose cosine >= 0.80.
    2. Query -> entity seeding with IDF node specificity: each matched entity seed's raw match
       score is divided by its document frequency (1 / |P_i|, the number of passages holding it)
       and only the top 5 seeds keep reset mass, so hub entities cannot flood diffusion.
    3. Broad passage seeding scaled by passage_node_weight = 0.05 (dense similarity * 0.05),
       adding smooth reset mass on every passage so hop-1 and hop-2 neighbourhoods both receive
       probability even when entity seeds are thin.
    4. Local PPR with damping = 0.5 over the undirected weighted graph, implemented here as a
       sparse power iteration (the prpack solver's stationary distribution is the same linear
       system). Damping 0.5 returns half the mass to the reset vector every step, concentrating
       score in 1-2 hops instead of spreading globally.
    5. Safe fallback: when no entity seeds match (or no positive reset mass exists), the channel
       falls back to the dense ranking instead of forcing graph diffusion on a simple query.

  Edge inflation is bounded: at most cooccurrenceCap (50) mention edges per entity and
  synonymyTopK (5) synonymy neighbours per entity.
*/

export const SOTA_PPR_DAMPING = 0.5;
export const SOTA_PPR_PASSAGE_WEIGHT = 0.05;
export const SOTA_PPR_TOP_K = 50;
export const SOTA_PPR_MAX_ENTITY_SEEDS = 5;
export const SOTA_PPR_SYNONYMY_COSINE = 0.80;
export const SOTA_PPR_SYNONYMY_TOP_K = 5;
export const SOTA_PPR_COOCCURRENCE_CAP = 50;
export const SOTA_PPR_MAX_ITERATIONS = 100;
export const SOTA_PPR_TOLERANCE = 1e-12;

export type LocalPprEdge = {
  from: string;
  to: string;
  weight: number;
  kind: "mention" | "synonymy";
};

export type LocalPprGraph = {
  /** Passage/region node ids (retrieval unit ids). */
  passageIds: string[];
  /** Entity/phrase node keys (`e:<entityId>`, `c:<claimId>`, `t:<term>`). */
  entityKeys: string[];
  /** Undirected weighted edges (each stored once; traversal treats the graph as undirected). */
  edges: LocalPprEdge[];
};

export type MatchedEntity = readonly [entityKey: string, rawScore: number];
export type EntToRegions = Readonly<Record<string, readonly string[]>>;

export type LocalPprUnit = {
  id: string;
  text?: string;
  claimIds?: readonly string[];
  entityIds?: readonly string[];
};

export type LocalPprGraphOptions = {
  /** Per-entity cap on mention edges. Default: SOTA_PPR_COOCCURRENCE_CAP (50). */
  cooccurrenceCap?: number;
  /** Cosine threshold for entity-entity synonymy edges. Default: SOTA_PPR_SYNONYMY_COSINE (0.80). */
  synonymyThreshold?: number;
  /** Per-entity cap on synonymy edges. Default: SOTA_PPR_SYNONYMY_TOP_K (5). */
  synonymyTopK?: number;
  /** Optional entity vectors keyed by entity node key; absent means mention edges only. */
  entityVectors?: Readonly<Record<string, readonly number[]>>;
  /** Extract extra entity keys from named terms in unit text. Default: true. */
  includeTextTerms?: boolean;
};

export function pprEntityKey(entityId: string): string {
  return `e:${entityId}`;
}

export function pprClaimKey(claimId: string): string {
  return `c:${claimId}`;
}

export function pprTermKey(term: string): string {
  return `t:${term}`;
}

function assertFiniteNumber(value: unknown, name: string): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${name} must be a finite number`);
}

function assertIntegerRange(value: unknown, name: string, min: number, max: number): asserts value is number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
}

function cosineSimilarity(left: readonly number[], right: readonly number[]): number {
  if (left.length !== right.length || left.length === 0) return 0;
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm <= 0 || rightNorm <= 0) return 0;
  return dot / Math.sqrt(leftNorm * rightNorm);
}

function unitEntityKeys(unit: LocalPprUnit, includeTextTerms: boolean): string[] {
  const keys = new Set<string>();
  for (const claimId of unit.claimIds ?? []) keys.add(pprClaimKey(claimId));
  for (const entityId of unit.entityIds ?? []) keys.add(pprEntityKey(entityId));
  if (includeTextTerms && unit.text) {
    for (const term of extractNamedTerms(unit.text)) keys.add(pprTermKey(term));
  }
  return [...keys];
}

/**
 * Build the bipartite passage <-> entity graph from units. Passage node ids are the unit ids;
 * entity keys are `c:` claim ids, `e:` entity ids and (by default) `t:` named terms from text.
 * Mention edges are capped per entity (the entity's passages are sorted by id first, so the cap
 * is independent of input order). Optional entity vectors produce synonymy edges at cosine >=
 * synonymyThreshold, capped at synonymyTopK neighbours per entity.
 */
export function buildLocalPprGraph(units: readonly LocalPprUnit[], options: LocalPprGraphOptions = {}): LocalPprGraph {
  const cooccurrenceCap = options.cooccurrenceCap ?? SOTA_PPR_COOCCURRENCE_CAP;
  const synonymyThreshold = options.synonymyThreshold ?? SOTA_PPR_SYNONYMY_COSINE;
  const synonymyTopK = options.synonymyTopK ?? SOTA_PPR_SYNONYMY_TOP_K;
  const includeTextTerms = options.includeTextTerms ?? true;
  assertIntegerRange(cooccurrenceCap, "cooccurrenceCap", 1, 10_000);
  assertIntegerRange(synonymyTopK, "synonymyTopK", 1, 1_000);
  assertFiniteNumber(synonymyThreshold, "synonymyThreshold");
  if (synonymyThreshold <= 0 || synonymyThreshold > 1) throw new Error("synonymyThreshold must be in (0, 1]");

  const passageIds: string[] = [];
  const seenPassages = new Set<string>();
  const entityPassages = new Map<string, Set<string>>();
  for (const unit of units) {
    if (seenPassages.has(unit.id)) continue;
    seenPassages.add(unit.id);
    passageIds.push(unit.id);
    for (const key of unitEntityKeys(unit, includeTextTerms)) {
      const passages = entityPassages.get(key);
      if (passages) passages.add(unit.id);
      else entityPassages.set(key, new Set([unit.id]));
    }
  }

  const edges: LocalPprEdge[] = [];
  for (const [entityKey, passages] of entityPassages) {
    const ordered = [...passages].sort((left, right) => left.localeCompare(right)).slice(0, cooccurrenceCap);
    for (const passageId of ordered) {
      edges.push({ from: passageId, to: entityKey, weight: 1, kind: "mention" });
    }
  }

  const vectors = options.entityVectors ?? {};
  const vectorKeys = Object.keys(vectors).sort((left, right) => left.localeCompare(right));
  const entityKeys = [...new Set([...entityPassages.keys(), ...vectorKeys])].sort((left, right) => left.localeCompare(right));
  if (vectorKeys.length > 1) {
    const seenSynonymy = new Set<string>();
    for (const leftKey of vectorKeys) {
      const leftVector = vectors[leftKey]!;
      const neighbours: Array<{ key: string; similarity: number }> = [];
      for (const rightKey of vectorKeys) {
        if (rightKey === leftKey) continue;
        const similarity = cosineSimilarity(leftVector, vectors[rightKey]!);
        if (similarity >= synonymyThreshold) neighbours.push({ key: rightKey, similarity });
      }
      neighbours.sort((a, b) => b.similarity - a.similarity || a.key.localeCompare(b.key));
      for (const neighbour of neighbours.slice(0, synonymyTopK)) {
        const [from, to] = leftKey.localeCompare(neighbour.key) <= 0 ? [leftKey, neighbour.key] : [neighbour.key, leftKey];
        const edgeKey = `${from}\u0000${to}`;
        if (seenSynonymy.has(edgeKey)) continue;
        seenSynonymy.add(edgeKey);
        edges.push({ from, to, weight: neighbour.similarity, kind: "synonymy" });
      }
    }
  }

  return { passageIds, entityKeys, edges };
}

export type LocalPprInput = {
  denseRegionScores: Readonly<Record<string, number>>;
  matchedEntities: readonly MatchedEntity[];
  graph: LocalPprGraph;
  entToRegionIds: EntToRegions;
  topK?: number;
  damping?: number;
  passageNodeWeight?: number;
  maxEntitySeeds?: number;
  maxIterations?: number;
  tolerance?: number;
};

function denseFallback(denseRegionScores: Readonly<Record<string, number>>, topK: number): RankedList {
  return Object.entries(denseRegionScores)
    .filter(([, score]) => Number.isFinite(score) && score > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, topK)
    .map(([id], index) => ({ id, rank: index + 1 }));
}

function entityDegree(entToRegionIds: EntToRegions, key: string): number {
  const regions = entToRegionIds[key];
  if (!regions) return 1;
  const count = Array.isArray(regions) ? regions.length : regions instanceof Set ? regions.size : 0;
  return Math.max(1, count);
}

/**
 * Local Personalized PageRank over the bipartite graph.
 *
 * reset = sum over top maxEntitySeeds matched entities of (rawScore / df) at the entity node
 *       + sum over passages with positive dense score of (denseScore * passageNodeWeight)
 * normalized to a probability distribution, then p <- (1 - damping) * reset + damping * P^T p
 * where P is the random-walk transition matrix over the undirected weighted graph (hub nodes
 * split their mass by edge weight, which is the graph-level hub damping in addition to 1/df
 * seed damping). Damping default 0.5 keeps mass within 1-2 hops.
 *
 * Returns denseRegionScores keys ranked by PPR mass (positive mass only), 1-based ranks, topK.
 * With no matched entity seeds (or no positive reset mass) returns the dense fallback ranking.
 */
export type LocalPprRunDiagnostics = {
  /** True when PPR did not run on graph mass and returned the dense ranking instead. */
  denseFallback: boolean;
  /** Entity seeds actually admitting reset mass (after finite/positive filtering and maxEntitySeeds). */
  entitySeedCount: number;
  mentionEdgeCount: number;
  synonymyEdgeCount: number;
};

export type LocalPprRunResult = {
  list: RankedList;
  diagnostics: LocalPprRunDiagnostics;
};

function edgeCounts(graph: LocalPprGraph): { mentionEdgeCount: number; synonymyEdgeCount: number } {
  let mentionEdgeCount = 0;
  let synonymyEdgeCount = 0;
  for (const edge of graph.edges) {
    if (edge.kind === "mention") mentionEdgeCount += 1;
    else if (edge.kind === "synonymy") synonymyEdgeCount += 1;
  }
  return { mentionEdgeCount, synonymyEdgeCount };
}

export function runC1LocalPpr(input: LocalPprInput): RankedList {
  return runC1LocalPprDetailed(input).list;
}

/**
 * Same computation as runC1LocalPpr, also returning integer edge/seed diagnostics. Kept separate
 * so the public ranking function keeps its array return type for existing callers.
 */
export function runC1LocalPprDetailed(input: LocalPprInput): LocalPprRunResult {
  const topK = input.topK ?? SOTA_PPR_TOP_K;
  const damping = input.damping ?? SOTA_PPR_DAMPING;
  const passageNodeWeight = input.passageNodeWeight ?? SOTA_PPR_PASSAGE_WEIGHT;
  const maxEntitySeeds = input.maxEntitySeeds ?? SOTA_PPR_MAX_ENTITY_SEEDS;
  const maxIterations = input.maxIterations ?? SOTA_PPR_MAX_ITERATIONS;
  const tolerance = input.tolerance ?? SOTA_PPR_TOLERANCE;
  assertIntegerRange(topK, "topK", 1, 10_000);
  assertFiniteNumber(damping, "damping");
  if (damping < 0 || damping >= 1) throw new Error("damping must be in [0, 1)");
  assertFiniteNumber(passageNodeWeight, "passageNodeWeight");
  if (passageNodeWeight < 0) throw new Error("passageNodeWeight must be non-negative");
  assertIntegerRange(maxEntitySeeds, "maxEntitySeeds", 1, 1_000);
  assertIntegerRange(maxIterations, "maxIterations", 1, 10_000);
  assertFiniteNumber(tolerance, "tolerance");
  if (tolerance <= 0) throw new Error("tolerance must be positive");

  const counts = edgeCounts(input.graph);
  const fallback = (): LocalPprRunResult => ({
    list: denseFallback(input.denseRegionScores, topK),
    diagnostics: { denseFallback: true, entitySeedCount: 0, ...counts },
  });
  const done = (list: RankedList, entitySeedCount: number): LocalPprRunResult => ({
    list,
    diagnostics: { denseFallback: false, entitySeedCount, ...counts },
  });

  if (input.matchedEntities.length === 0) return fallback();

  const nodeIndex = new Map<string, number>();
  const addNode = (id: string): number => {
    const existing = nodeIndex.get(id);
    if (existing !== undefined) return existing;
    const index = nodeIndex.size;
    nodeIndex.set(id, index);
    return index;
  };
  for (const passageId of input.graph.passageIds) addNode(passageId);
  for (const entityKey of input.graph.entityKeys) addNode(entityKey);
  const nodeCount = nodeIndex.size;
  if (nodeCount === 0) return fallback();

  const reset = new Float64Array(nodeCount);

  // 1) Entity seeds: IDF node specificity (1 / |P_i|) and top-5 truncation.
  const bestRawByKey = new Map<string, number>();
  for (const [key, rawScore] of input.matchedEntities) {
    if (!Number.isFinite(rawScore) || rawScore <= 0) continue;
    bestRawByKey.set(key, Math.max(bestRawByKey.get(key) ?? 0, rawScore));
  }
  const scoredSeeds = [...bestRawByKey.entries()]
    .map(([key, rawScore]) => ({ key, score: rawScore / entityDegree(input.entToRegionIds, key) }))
    .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
  let entitySeedCount = 0;
  for (const seed of scoredSeeds.slice(0, maxEntitySeeds)) {
    const index = nodeIndex.get(seed.key);
    if (index === undefined) continue;
    reset[index] += seed.score;
    entitySeedCount += 1;
  }

  // 2) Broad passage seeding at passageNodeWeight (0.05) for smooth multi-hop diffusion.
  for (const [regionId, denseScore] of Object.entries(input.denseRegionScores)) {
    if (!Number.isFinite(denseScore) || denseScore <= 0 || passageNodeWeight === 0) continue;
    const index = nodeIndex.get(regionId);
    if (index === undefined) continue;
    reset[index] += denseScore * passageNodeWeight;
  }

  if (entitySeedCount === 0) return fallback();

  let resetTotal = 0;
  for (let index = 0; index < nodeCount; index += 1) resetTotal += reset[index]!;
  if (resetTotal <= 0) return fallback();
  for (let index = 0; index < nodeCount; index += 1) reset[index] = reset[index]! / resetTotal;

  // Undirected weighted adjacency, stored once per edge with both endpoint indices.
  const arcFrom: number[] = [];
  const arcTo: number[] = [];
  const arcWeight: number[] = [];
  const degree = new Float64Array(nodeCount);
  for (const edge of input.graph.edges) {
    if (!Number.isFinite(edge.weight) || edge.weight <= 0) continue;
    const from = nodeIndex.get(edge.from);
    const to = nodeIndex.get(edge.to);
    if (from === undefined || to === undefined || from === to) continue;
    arcFrom.push(from);
    arcTo.push(to);
    arcWeight.push(edge.weight);
    degree[from] += edge.weight;
    degree[to] += edge.weight;
  }

  let current = new Float64Array(reset);
  let next = new Float64Array(nodeCount);
  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    next.fill(0);
    for (let index = 0; index < nodeCount; index += 1) next[index] = (1 - damping) * reset[index]!;
    for (let edgeIndex = 0; edgeIndex < arcFrom.length; edgeIndex += 1) {
      const from = arcFrom[edgeIndex]!;
      const to = arcTo[edgeIndex]!;
      const weight = arcWeight[edgeIndex]!;
      if (degree[from]! > 0) next[to] += damping * (weight / degree[from]!) * current[from]!;
      if (degree[to]! > 0) next[from] += damping * (weight / degree[to]!) * current[to]!;
    }
    let delta = 0;
    for (let index = 0; index < nodeCount; index += 1) delta += Math.abs(next[index]! - current[index]!);
    [current, next] = [next, current];
    if (delta <= tolerance) break;
  }

  const ranked = Object.keys(input.denseRegionScores)
    .map((regionId) => {
      const index = nodeIndex.get(regionId);
      return { id: regionId, score: index === undefined ? 0 : current[index]! };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, topK)
    .map((entry, index) => ({ id: entry.id, rank: index + 1 }));
  if (ranked.length === 0) return fallback();
  return done(ranked, entitySeedCount);
}

export type LocalPprChannelUnit = {
  id: string;
  text: string;
  claimIds?: readonly string[];
  entityIds?: readonly string[];
};

export type LocalPprChannelInput = {
  units: readonly LocalPprChannelUnit[];
  question: string;
  /** Dense retrieval ids in best-first order; converted to 1/rank positive dense scores. */
  denseRankedIds?: readonly string[];
  seedClaimIds?: readonly string[];
  seedEntityIds?: readonly string[];
  synonymyThreshold?: number;
  cooccurrenceCap?: number;
  includeTextTerms?: boolean;
};

export type LocalPprChannel = {
  graph: LocalPprGraph;
  denseRegionScores: Record<string, number>;
  matchedEntities: MatchedEntity[];
  entToRegionIds: Record<string, string[]>;
};

function labelTokens(key: string): string[] {
  return key.slice(2).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((token) => token.length >= 2);
}

/**
 * Build runC1LocalPpr inputs from hydrated retrieval units and pipeline signals:
 *   - denseRegionScores covers every unit (1 / dense rank for dense hits, 0 otherwise) so PPR
 *     can surface passages outside the dense list;
 *   - entToRegionIds is the entity -> passage adjacency of the built graph;
 *   - matchedEntities are the question's named terms that hit a text-term entity, plus explicit
 *     seed claim/entity ids from the first-pass seeds, plus entity/claim id labels whose tokens
 *     appear in the question. Seeds not present in the graph are ignored by runC1LocalPpr.
 */
export function buildLocalPprChannel(input: LocalPprChannelInput): LocalPprChannel {
  const graph = buildLocalPprGraph(input.units, {
    ...(input.synonymyThreshold !== undefined ? { synonymyThreshold: input.synonymyThreshold } : {}),
    ...(input.cooccurrenceCap !== undefined ? { cooccurrenceCap: input.cooccurrenceCap } : {}),
    ...(input.includeTextTerms !== undefined ? { includeTextTerms: input.includeTextTerms } : {}),
  });
  const entToRegionIds: Record<string, string[]> = {};
  for (const edge of graph.edges) {
    if (edge.kind !== "mention") continue;
    const list = entToRegionIds[edge.to];
    if (list) list.push(edge.from);
    else entToRegionIds[edge.to] = [edge.from];
  }
  for (const key of Object.keys(entToRegionIds)) entToRegionIds[key]!.sort((a, b) => a.localeCompare(b));

  const denseRegionScores: Record<string, number> = {};
  for (const unit of input.units) denseRegionScores[unit.id] = 0;
  const seenDense = new Set<string>();
  let denseRank = 0;
  for (const id of input.denseRankedIds ?? []) {
    if (seenDense.has(id) || !(id in denseRegionScores)) continue;
    seenDense.add(id);
    denseRank += 1;
    denseRegionScores[id] = 1 / denseRank;
  }

  const questionTokens = new Set(tokens(input.question));
  const namedTerms = new Set(extractNamedTerms(input.question));
  const seedEntities = new Set(input.seedEntityIds ?? []);
  const seedClaims = new Set(input.seedClaimIds ?? []);
  const entityKeys = new Set(graph.entityKeys);
  const matched = new Map<string, number>();
  for (const key of entityKeys) {
    let score = 0;
    if (key.startsWith("t:")) {
      const term = key.slice(2);
      if (namedTerms.has(term) || questionTokens.has(term)) score = 1;
    } else if (key.startsWith("e:") && seedEntities.has(key.slice(2))) {
      score = 1;
    } else if (key.startsWith("c:") && seedClaims.has(key.slice(2))) {
      score = 1;
    } else if (labelTokens(key).some((token) => questionTokens.has(token))) {
      score = 1;
    }
    if (score > 0) matched.set(key, score);
  }

  const matchedEntities: MatchedEntity[] = [...matched.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([key, score]) => [key, score] as const);

  return { graph, denseRegionScores, matchedEntities, entToRegionIds };
}
