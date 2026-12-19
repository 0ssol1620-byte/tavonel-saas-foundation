import { extractNamedTerms } from "./multihop-planning";

/*
  Patch 3b: Hindsight-style 1-CTE Link Expansion for SOTAWIRE.

  Hindsight precomputes four link kinds at write time so query-time multi-hop expansion does not
  pay O(hops) database round trips:
    1. entity_cooccurrence -- two facts mentioning the same entity (at most 50 links per entity);
    2. semantic_knn        -- cosine >= 0.7, top 5 neighbours per fact;
    3. temporal_proximity  -- w_ij = exp(-|dt_ij| / sigma_t), top 5 nearest in time per fact;
    4. causal              -- causes / caused_by / enables / prevents, weight 1.0.

  This module is pure and deterministic: it builds the bounded link set in memory, expands it
  with the same bounded relaxation a single recursive CTE performs (max hops, hop decay, cycle
  avoidance), and emits the static one-statement recursive CTE SQL for a future DB-backed link
  table (`foundation_retrieval_links`). No table or migration is created here and nothing is wired
  into a live route: the SQL builder is covered by unit tests only and the pipeline uses the
  in-memory path behind SotaWiringConfig.linkExpansion (default OFF).

  Hindsight's 2026 audit measured ~27x edge inflation (100 facts -> 2,695 links). Every link kind
  here is therefore bounded: 50 links per entity for co-occurrence, top 5 for semantic and
  temporal, and a final strongest-first per-node cap (default 50) over the union.
*/

export const SOTA_LINK_EXPANSION_COOCCURRENCE_CAP = 50;
export const SOTA_LINK_EXPANSION_SEMANTIC_THRESHOLD = 0.7;
export const SOTA_LINK_EXPANSION_SEMANTIC_TOP_K = 5;
export const SOTA_LINK_EXPANSION_TEMPORAL_TOP_K = 5;
export const SOTA_LINK_EXPANSION_TEMPORAL_SIGMA_HOURS = 24 * 7;
export const SOTA_LINK_EXPANSION_TEMPORAL_SIGMA_MS = SOTA_LINK_EXPANSION_TEMPORAL_SIGMA_HOURS * 60 * 60 * 1000;
export const SOTA_LINK_EXPANSION_CAUSAL_WEIGHT = 1.0;
export const SOTA_LINK_EXPANSION_DEFAULT_HOPS = 2;
export const SOTA_LINK_EXPANSION_HOP_DECAY = 0.5;
export const SOTA_LINK_EXPANSION_MAX_LINKS_PER_NODE = 50;
export const SOTA_LINK_EXPANSION_MAX_HOPS = 4;
export const SOTA_LINK_EXPANSION_MAX_LIMIT = 200;

export const SOTA_CAUSAL_RELATIONS = [
  "causes",
  "caused_by",
  "enables",
  "prevents",
] as const;

export type CausalRelation = (typeof SOTA_CAUSAL_RELATIONS)[number];
export type LinkKind = "entity_cooccurrence" | "semantic_knn" | "temporal_proximity" | "causal";

export type ExpansionLink = {
  from: string;
  to: string;
  kind: LinkKind;
  weight: number;
};

export type LinkFact = {
  id: string;
  /** Entity identifiers (claim ids/entity ids/term keys) the fact mentions. */
  entityIds?: readonly string[];
  /** Optional embedding used for semantic kNN links. */
  embedding?: readonly number[];
  /** Optional fact timestamp in epoch milliseconds for temporal proximity links. */
  timestampMs?: number | null;
  /** Explicit causal links to other facts. */
  causalLinks?: ReadonlyArray<{ targetId: string; relation: CausalRelation }>;
};

export type BuildLinkOptions = {
  /** Maximum co-occurrence links emitted per entity. Default: 50. */
  cooccurrenceCap?: number;
  /** Minimum cosine for a semantic kNN link. Default: 0.7. */
  semanticThreshold?: number;
  /** Nearest semantic neighbours per fact. Default: 5. */
  semanticTopK?: number;
  /** Nearest temporal neighbours per fact. Default: 5. */
  temporalTopK?: number;
  /** Decay constant for exp(-|dt| / sigma). Default: 7 days in ms. */
  temporalSigmaMs?: number;
  /** Final strongest-first cap on links incident to any one node. Default: 50. */
  maxLinksPerNode?: number;
};

const KIND_PRIORITY: Record<LinkKind, number> = {
  causal: 0,
  entity_cooccurrence: 1,
  semantic_knn: 2,
  temporal_proximity: 3,
};

function assertIntegerRange(value: unknown, name: string, min: number, max: number): asserts value is number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
}

function assertFiniteNumber(value: unknown, name: string): asserts value is number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${name} must be a finite number`);
}

function canonicalPair(left: string, right: string): [string, string] {
  return left.localeCompare(right) <= 0 ? [left, right] : [right, left];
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

/**
 * Build the bounded four-kind link set over facts. The same undirected pair and kind is stored
 * once (canonical from <= to, strongest weight wins). Entity co-occurrence links are generated
 * deterministically from facts sorted by id and capped per entity; semantic links are top-k above
 * cosine threshold; temporal links are top-k nearest timestamps with exp(-dt / sigma) weight;
 * causal links carry weight 1.0. Finally a strongest-first per-node cap bounds the union.
 */
export function buildExpansionLinks(facts: readonly LinkFact[], options: BuildLinkOptions = {}): ExpansionLink[] {
  const cooccurrenceCap = options.cooccurrenceCap ?? SOTA_LINK_EXPANSION_COOCCURRENCE_CAP;
  const semanticThreshold = options.semanticThreshold ?? SOTA_LINK_EXPANSION_SEMANTIC_THRESHOLD;
  const semanticTopK = options.semanticTopK ?? SOTA_LINK_EXPANSION_SEMANTIC_TOP_K;
  const temporalTopK = options.temporalTopK ?? SOTA_LINK_EXPANSION_TEMPORAL_TOP_K;
  const temporalSigmaMs = options.temporalSigmaMs ?? SOTA_LINK_EXPANSION_TEMPORAL_SIGMA_MS;
  const maxLinksPerNode = options.maxLinksPerNode ?? SOTA_LINK_EXPANSION_MAX_LINKS_PER_NODE;
  assertIntegerRange(cooccurrenceCap, "cooccurrenceCap", 1, 10_000);
  assertFiniteNumber(semanticThreshold, "semanticThreshold");
  if (semanticThreshold < 0 || semanticThreshold > 1) throw new Error("semanticThreshold must be in [0, 1]");
  assertIntegerRange(semanticTopK, "semanticTopK", 1, 1_000);
  assertIntegerRange(temporalTopK, "temporalTopK", 1, 1_000);
  assertFiniteNumber(temporalSigmaMs, "temporalSigmaMs");
  if (temporalSigmaMs <= 0) throw new Error("temporalSigmaMs must be positive");
  assertIntegerRange(maxLinksPerNode, "maxLinksPerNode", 1, 10_000);

  const factIds = new Set<string>();
  const factById = new Map<string, LinkFact>();
  for (const fact of facts) {
    if (!factIds.has(fact.id)) {
      factIds.add(fact.id);
      factById.set(fact.id, fact);
    }
  }
  const orderedFacts = [...factById.values()].sort((a, b) => a.id.localeCompare(b.id));

  const linkWeight = new Map<string, ExpansionLink>();
  const addLink = (left: string, right: string, kind: LinkKind, weight: number): void => {
    if (left === right || !factIds.has(left) || !factIds.has(right)) return;
    if (!Number.isFinite(weight) || weight <= 0) return;
    const [from, to] = canonicalPair(left, right);
    const key = `${kind}\u0000${from}\u0000${to}`;
    const existing = linkWeight.get(key);
    if (!existing || weight > existing.weight) linkWeight.set(key, { from, to, kind, weight });
  };

  // 1. Entity co-occurrence: at most cooccurrenceCap links per entity.
  const entityFacts = new Map<string, string[]>();
  for (const fact of orderedFacts) {
    for (const entityId of new Set(fact.entityIds ?? [])) {
      const list = entityFacts.get(entityId);
      if (list) list.push(fact.id);
      else entityFacts.set(entityId, [fact.id]);
    }
  }
  for (const entityId of [...entityFacts.keys()].sort((a, b) => a.localeCompare(b))) {
    const ids = entityFacts.get(entityId)!;
    let emitted = 0;
    for (let i = 0; i < ids.length && emitted < cooccurrenceCap; i += 1) {
      for (let j = i + 1; j < ids.length && emitted < cooccurrenceCap; j += 1) {
        addLink(ids[i]!, ids[j]!, "entity_cooccurrence", 1);
        emitted += 1;
      }
    }
  }

  // 2. Semantic kNN: cosine >= threshold, top semanticTopK neighbours per fact.
  const embedded = orderedFacts.filter((fact) => Array.isArray(fact.embedding) && fact.embedding.length > 0);
  for (const fact of embedded) {
    const neighbours: Array<{ id: string; similarity: number }> = [];
    for (const other of embedded) {
      if (other.id === fact.id) continue;
      const similarity = cosineSimilarity(fact.embedding!, other.embedding!);
      if (similarity >= semanticThreshold) neighbours.push({ id: other.id, similarity });
    }
    neighbours.sort((a, b) => b.similarity - a.similarity || a.id.localeCompare(b.id));
    for (const neighbour of neighbours.slice(0, semanticTopK)) {
      addLink(fact.id, neighbour.id, "semantic_knn", neighbour.similarity);
    }
  }

  // 3. Temporal proximity: exp(-|dt| / sigma_t), top temporalTopK nearest per fact.
  const timestamped = orderedFacts.filter((fact) => typeof fact.timestampMs === "number" && Number.isFinite(fact.timestampMs));
  for (const fact of timestamped) {
    const neighbours: Array<{ id: string; delta: number }> = [];
    for (const other of timestamped) {
      if (other.id === fact.id) continue;
      neighbours.push({ id: other.id, delta: Math.abs(fact.timestampMs! - other.timestampMs!) });
    }
    neighbours.sort((a, b) => a.delta - b.delta || a.id.localeCompare(b.id));
    for (const neighbour of neighbours.slice(0, temporalTopK)) {
      addLink(fact.id, neighbour.id, "temporal_proximity", Math.exp(-neighbour.delta / temporalSigmaMs));
    }
  }

  // 4. Causal links: explicit relations, weight 1.0.
  const allowedRelations = new Set<string>(SOTA_CAUSAL_RELATIONS);
  for (const fact of orderedFacts) {
    for (const causal of fact.causalLinks ?? []) {
      if (!allowedRelations.has(causal.relation)) {
        throw new Error(`unknown causal relation: ${String(causal.relation)}`);
      }
      addLink(fact.id, causal.targetId, "causal", SOTA_LINK_EXPANSION_CAUSAL_WEIGHT);
    }
  }

  // Final strongest-first per-node cap over the union of all four kinds.
  const weighted = [...linkWeight.values()].sort((a, b) =>
    b.weight - a.weight
    || KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind]
    || a.from.localeCompare(b.from)
    || a.to.localeCompare(b.to));
  const incident = new Map<string, number>();
  const kept: ExpansionLink[] = [];
  for (const link of weighted) {
    if ((incident.get(link.from) ?? 0) >= maxLinksPerNode) continue;
    if ((incident.get(link.to) ?? 0) >= maxLinksPerNode) continue;
    incident.set(link.from, (incident.get(link.from) ?? 0) + 1);
    incident.set(link.to, (incident.get(link.to) ?? 0) + 1);
    kept.push(link);
  }
  return kept.sort((a, b) =>
    a.from.localeCompare(b.from) || a.to.localeCompare(b.to) || KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind]);
}

export type ExpandLinksOptions = {
  /** Maximum expansion hops. 1..4. Default: 2. */
  maxHops?: number;
  /** Score decay per hop, (0, 1]. Default: 0.5. */
  hopDecay?: number;
  /** Maximum expanded nodes returned. 1..200. Default: 50. */
  limit?: number;
};

export type ExpandedLinkNode = {
  id: string;
  rank: number;
  score: number;
  hop: number;
};

/**
 * Expand seed ids over the undirected link graph with bounded relaxation -- the same traversal
 * the recursive CTE below performs: hop h score = parent score * link weight * hopDecay, keeping
 * the strongest path to each node within maxHops. Seeds are excluded from the result (they are
 * already in the base ranking). Deterministic: score desc, id asc, 1-based ranks.
 */
export function expandLinksOneCte(
  seedIds: readonly string[],
  links: readonly ExpansionLink[],
  options: ExpandLinksOptions = {},
): ExpandedLinkNode[] {
  const maxHops = options.maxHops ?? SOTA_LINK_EXPANSION_DEFAULT_HOPS;
  const hopDecay = options.hopDecay ?? SOTA_LINK_EXPANSION_HOP_DECAY;
  const limit = options.limit ?? SOTA_LINK_EXPANSION_MAX_LINKS_PER_NODE;
  assertIntegerRange(maxHops, "maxHops", 1, SOTA_LINK_EXPANSION_MAX_HOPS);
  assertFiniteNumber(hopDecay, "hopDecay");
  if (hopDecay <= 0 || hopDecay > 1) throw new Error("hopDecay must be in (0, 1]");
  assertIntegerRange(limit, "limit", 1, SOTA_LINK_EXPANSION_MAX_LIMIT);

  const seeds = [...new Set(seedIds)];
  if (seeds.length === 0 || links.length === 0) return [];
  const seedSet = new Set(seeds);

  const adjacency = new Map<string, Array<{ to: string; weight: number }>>();
  const addArc = (from: string, to: string, weight: number) => {
    if (!Number.isFinite(weight) || weight <= 0 || from === to) return;
    const list = adjacency.get(from);
    if (list) list.push({ to, weight });
    else adjacency.set(from, [{ to, weight }]);
  };
  for (const link of links) {
    addArc(link.from, link.to, link.weight);
    addArc(link.to, link.from, link.weight);
  }

  const best = new Map<string, { score: number; hop: number }>();
  for (const seed of seeds) best.set(seed, { score: 1, hop: 0 });
  let layer = new Map<string, number>(seeds.map((seed) => [seed, 1]));

  for (let hop = 1; hop <= maxHops && layer.size > 0; hop += 1) {
    const nextLayer = new Map<string, number>();
    for (const from of [...layer.keys()].sort((a, b) => a.localeCompare(b))) {
      const parentScore = layer.get(from)!;
      const arcs = [...(adjacency.get(from) ?? [])].sort((a, b) => a.to.localeCompare(b.to));
      for (const arc of arcs) {
        const candidate = parentScore * arc.weight * hopDecay;
        const existing = best.get(arc.to);
        if (existing && candidate <= existing.score) continue;
        best.set(arc.to, { score: candidate, hop });
        const nextExisting = nextLayer.get(arc.to);
        if (nextExisting === undefined || candidate > nextExisting) nextLayer.set(arc.to, candidate);
      }
    }
    layer = nextLayer;
  }

  return [...best.entries()]
    .filter(([id]) => !seedSet.has(id))
    .map(([id, entry]) => ({ id, score: entry.score, hop: entry.hop }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, limit)
    .map((entry, index) => ({ ...entry, rank: index + 1 }));
}

export type LinkExpansionCteOptions = ExpandLinksOptions;

/**
 * Build the single-statement recursive CTE for a DB-backed link table:
 *   foundation_retrieval_links(from_id text, to_id text, kind text, weight double precision)
 * Seed ids stay a bind parameter (`:seed_ids`), so no user value is interpolated; only validated
 * integers and a validated finite decay constant are embedded. Depth is capped, paths cannot
 * revisit a node, and the result is strongest-first with LIMIT.
 */
export function buildLinkExpansionCteSql(options: LinkExpansionCteOptions = {}): string {
  const maxHops = options.maxHops ?? SOTA_LINK_EXPANSION_DEFAULT_HOPS;
  const hopDecay = options.hopDecay ?? SOTA_LINK_EXPANSION_HOP_DECAY;
  const limit = options.limit ?? SOTA_LINK_EXPANSION_MAX_LINKS_PER_NODE;
  assertIntegerRange(maxHops, "maxHops", 1, SOTA_LINK_EXPANSION_MAX_HOPS);
  assertFiniteNumber(hopDecay, "hopDecay");
  if (hopDecay <= 0 || hopDecay > 1) throw new Error("hopDecay must be in (0, 1]");
  assertIntegerRange(limit, "limit", 1, SOTA_LINK_EXPANSION_MAX_LIMIT);

  return `-- foundation_retrieval_links(from_id text, to_id text, kind text, weight double precision)
WITH RECURSIVE link_expansion (node_id, score, depth, path) AS (
  SELECT seed_id, 1.0::double precision, 0, ARRAY[seed_id]
  FROM unnest(:seed_ids::text[]) AS seed(seed_id)
  UNION ALL
  SELECT nxt.to_id, le.score * nxt.weight * ${hopDecay}, le.depth + 1, le.path || nxt.to_id
  FROM link_expansion le
  CROSS JOIN LATERAL (
    SELECT l.to_id, l.weight FROM foundation_retrieval_links l WHERE l.from_id = le.node_id
    UNION ALL
    SELECT l.from_id, l.weight FROM foundation_retrieval_links l WHERE l.to_id = le.node_id
  ) AS nxt
  WHERE le.depth < ${maxHops} AND NOT (nxt.to_id = ANY(le.path))
),
best AS (
  SELECT node_id, MAX(score) AS score, MIN(depth) AS hop
  FROM link_expansion
  WHERE node_id <> ALL(:seed_ids::text[])
  GROUP BY node_id
)
SELECT node_id, score, hop
FROM best
ORDER BY score DESC, node_id ASC
LIMIT ${limit};`;
}

export type LinkExpansionUnit = {
  id: string;
  text: string;
  claimIds?: readonly string[];
  entityIds?: readonly string[];
};

/** Convert retrieval units into LinkFacts: explicit claim/entity ids plus named terms from text. */
export function linkExpansionFactsFromUnits(units: readonly LinkExpansionUnit[]): LinkFact[] {
  return units.map((unit) => {
    const entityIds = new Set<string>();
    for (const claimId of unit.claimIds ?? []) entityIds.add(`c:${claimId}`);
    for (const entityId of unit.entityIds ?? []) entityIds.add(`e:${entityId}`);
    for (const term of extractNamedTerms(unit.text)) entityIds.add(`t:${term}`);
    return { id: unit.id, entityIds: [...entityIds] };
  });
}
