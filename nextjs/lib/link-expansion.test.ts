import { describe, expect, it } from "vitest";
import {
  buildExpansionLinks,
  buildLinkExpansionCteSql,
  expandLinksOneCte,
  linkExpansionFactsFromUnits,
  SOTA_LINK_EXPANSION_CAUSAL_WEIGHT,
  SOTA_LINK_EXPANSION_COOCCURRENCE_CAP,
  SOTA_LINK_EXPANSION_DEFAULT_HOPS,
  SOTA_LINK_EXPANSION_HOP_DECAY,
  SOTA_LINK_EXPANSION_MAX_LINKS_PER_NODE,
  SOTA_LINK_EXPANSION_SEMANTIC_TOP_K,
  SOTA_LINK_EXPANSION_SEMANTIC_THRESHOLD,
  SOTA_LINK_EXPANSION_TEMPORAL_SIGMA_HOURS,
  type ExpansionLink,
  type LinkFact,
} from "./link-expansion";

describe("link-expansion constants (Hindsight 1-CTE)", () => {
  it("pins the four link kinds' bounds: cooccurrence 50/entity, semantic cos>=0.7 top5, temporal 7d sigma, causal 1.0", () => {
    expect(SOTA_LINK_EXPANSION_COOCCURRENCE_CAP).toBe(50);
    expect(SOTA_LINK_EXPANSION_SEMANTIC_THRESHOLD).toBe(0.7);
    expect(SOTA_LINK_EXPANSION_SEMANTIC_TOP_K).toBe(5);
    expect(SOTA_LINK_EXPANSION_TEMPORAL_SIGMA_HOURS).toBe(168);
    expect(SOTA_LINK_EXPANSION_CAUSAL_WEIGHT).toBe(1);
    expect(SOTA_LINK_EXPANSION_DEFAULT_HOPS).toBe(2);
    expect(SOTA_LINK_EXPANSION_HOP_DECAY).toBe(0.5);
    expect(SOTA_LINK_EXPANSION_MAX_LINKS_PER_NODE).toBe(50);
  });
});

describe("buildExpansionLinks", () => {
  it("emits one canonical undirected entity-cooccurrence link per shared entity", () => {
    const links = buildExpansionLinks([
      { id: "f1", entityIds: ["e1", "e2"] },
      { id: "f2", entityIds: ["e1"] },
      { id: "f3", entityIds: ["e2"] },
      { id: "f4", entityIds: ["e9"] },
    ]);
    expect(links).toEqual([
      { from: "f1", to: "f2", kind: "entity_cooccurrence", weight: 1 },
      { from: "f1", to: "f3", kind: "entity_cooccurrence", weight: 1 },
    ]);
  });

  it("caps entity co-occurrence links per entity at the configured limit (default 50)", () => {
    const facts: LinkFact[] = Array.from({ length: 11 }, (_, index) => ({
      id: `f${String(index).padStart(2, "0")}`,
      entityIds: ["e-shared"],
    }));
    const defaultLinks = buildExpansionLinks(facts);
    expect(defaultLinks).toHaveLength(50);
    expect(defaultLinks.every((link) => link.kind === "entity_cooccurrence")).toBe(true);

    const capped = buildExpansionLinks(facts.slice(0, 4), { cooccurrenceCap: 2 });
    expect(capped).toHaveLength(2);
  });

  it("caps semantic kNN links at top-5 above cosine 0.7", () => {
    const identical: LinkFact[] = Array.from({ length: 7 }, (_, index) => ({
      id: `f${index + 1}`,
      embedding: [1, 0],
    }));
    const links = buildExpansionLinks(identical);
    expect(links).toHaveLength(20);
    expect(links.some((link) => link.from === "f6" && link.to === "f7")).toBe(false);

    const thresholded = buildExpansionLinks([
      { id: "a", embedding: [1, 0] },
      { id: "b", embedding: [0.8, 0.6] },
      { id: "c", embedding: [0, 1] },
    ], { semanticTopK: 5 });
    expect(thresholded).toEqual([
      { from: "a", to: "b", kind: "semantic_knn", weight: 0.8 },
    ]);
  });

  it("emits temporal proximity links with exp(-dt / sigma) weights and top-k nearest neighbours", () => {
    const hour = 60 * 60 * 1000;
    const facts: LinkFact[] = [
      { id: "a", timestampMs: 0 },
      { id: "b", timestampMs: hour },
      { id: "c", timestampMs: 10 * hour },
      { id: "undated", entityIds: [] },
    ];
    const top1 = buildExpansionLinks(facts, { temporalTopK: 1, temporalSigmaMs: hour });
    expect(top1).toHaveLength(2);
    const ab = top1.find((link) => link.from === "a" && link.to === "b");
    const bc = top1.find((link) => link.from === "b" && link.to === "c");
    expect(ab?.kind).toBe("temporal_proximity");
    expect(ab?.weight).toBeCloseTo(Math.exp(-1), 12);
    expect(bc?.weight).toBeCloseTo(Math.exp(-9), 12);
    expect(top1.some((link) => link.from === "a" && link.to === "c")).toBe(false);
    expect(top1.some((link) => link.from === "undated" || link.to === "undated")).toBe(false);

    const top2 = buildExpansionLinks(facts, { temporalTopK: 2, temporalSigmaMs: hour });
    const ac = top2.find((link) => link.from === "a" && link.to === "c");
    expect(ac?.weight).toBeCloseTo(Math.exp(-10), 12);
  });

  it("emits causal links at weight 1.0, ignores unknown targets and rejects unknown relations", () => {
    const links = buildExpansionLinks([
      { id: "a", causalLinks: [{ targetId: "b", relation: "causes" }, { targetId: "missing", relation: "enables" }] },
      { id: "b", causalLinks: [{ targetId: "a", relation: "caused_by" }] },
    ]);
    expect(links).toEqual([{ from: "a", to: "b", kind: "causal", weight: 1 }]);
    expect(() => buildExpansionLinks([
      { id: "a", causalLinks: [{ targetId: "b", relation: "correlates" as never }] },
      { id: "b" },
    ])).toThrow(/causal relation/);
  });

  it("enforces the strongest-first per-node cap over the union of link kinds", () => {
    const facts: LinkFact[] = [
      { id: "f1", entityIds: ["shared"] },
      { id: "f2", entityIds: ["shared"] },
      { id: "f3", entityIds: ["shared"] },
    ];
    const capped = buildExpansionLinks(facts, { maxLinksPerNode: 1 });
    expect(capped).toHaveLength(1);
    expect(capped[0]).toMatchObject({ from: "f1", to: "f2", kind: "entity_cooccurrence" });

    const causalWins = buildExpansionLinks([
      { id: "f1", entityIds: ["shared"], causalLinks: [{ targetId: "f3", relation: "causes" }] },
      { id: "f2", entityIds: ["shared"] },
      { id: "f3", entityIds: ["shared"] },
    ], { maxLinksPerNode: 1 });
    expect(causalWins).toEqual([{ from: "f1", to: "f3", kind: "causal", weight: 1 }]);
  });

  it("rejects invalid options", () => {
    expect(() => buildExpansionLinks([], { cooccurrenceCap: 0 })).toThrow();
    expect(() => buildExpansionLinks([], { semanticThreshold: 1.2 })).toThrow();
    expect(() => buildExpansionLinks([], { temporalSigmaMs: 0 })).toThrow();
    expect(() => buildExpansionLinks([], { maxLinksPerNode: 0 })).toThrow();
  });
});

describe("expandLinksOneCte", () => {
  const chain: ExpansionLink[] = [
    { from: "a", to: "b", kind: "entity_cooccurrence", weight: 1 },
    { from: "b", to: "c", kind: "entity_cooccurrence", weight: 0.5 },
    { from: "c", to: "d", kind: "entity_cooccurrence", weight: 1 },
  ];

  it("expands bounded hops with hop decay and excludes seeds", () => {
    const twoHops = expandLinksOneCte(["a"], chain, { maxHops: 2, hopDecay: 0.5 });
    expect(twoHops).toEqual([
      { id: "b", rank: 1, score: 0.5, hop: 1 },
      { id: "c", rank: 2, score: 0.125, hop: 2 },
    ]);
    expect(twoHops).not.toContainEqual(expect.objectContaining({ id: "a" }));
    expect(twoHops.map((node) => node.id)).not.toContain("d");

    const threeHops = expandLinksOneCte(["a"], chain, { maxHops: 3, hopDecay: 1 });
    expect(threeHops.map((node) => node.id)).toEqual(["b", "c", "d"]);
    expect(threeHops.find((node) => node.id === "d")?.hop).toBe(3);
  });

  it("keeps the strongest path when a longer path beats a direct weak link, and never inflates cycles", () => {
    const links: ExpansionLink[] = [
      { from: "a", to: "b", kind: "entity_cooccurrence", weight: 1 },
      { from: "b", to: "c", kind: "entity_cooccurrence", weight: 1 },
      { from: "a", to: "c", kind: "temporal_proximity", weight: 0.1 },
    ];
    const ranked = expandLinksOneCte(["a"], links, { maxHops: 2, hopDecay: 0.5 });
    expect(ranked[0]).toEqual({ id: "b", rank: 1, score: 0.5, hop: 1 });
    expect(ranked[1]).toEqual({ id: "c", rank: 2, score: 0.25, hop: 2 });

    const cycle = expandLinksOneCte(["a"], [
      { from: "a", to: "b", kind: "causal", weight: 1 },
      { from: "b", to: "a", kind: "causal", weight: 1 },
    ], { maxHops: 2, hopDecay: 0.5 });
    expect(cycle).toEqual([{ id: "b", rank: 1, score: 0.5, hop: 1 }]);
  });

  it("returns empty for no seeds or no links, honors limit, and validates options", () => {
    expect(expandLinksOneCte([], chain)).toEqual([]);
    expect(expandLinksOneCte(["a"], [])).toEqual([]);
    expect(expandLinksOneCte(["a"], chain, { maxHops: 3, hopDecay: 1, limit: 1 }).map((node) => node.id)).toEqual(["b"]);
    expect(() => expandLinksOneCte(["a"], chain, { maxHops: 0 })).toThrow();
    expect(() => expandLinksOneCte(["a"], chain, { hopDecay: 0 })).toThrow();
    expect(() => expandLinksOneCte(["a"], chain, { limit: 0 })).toThrow();
  });
});

describe("buildLinkExpansionCteSql", () => {
  it("emits one static recursive CTE statement with bind-parameter seeds, depth cap, cycle guard and limit", () => {
    const sql = buildLinkExpansionCteSql();
    expect(sql).toContain("WITH RECURSIVE link_expansion");
    expect(sql).toContain("unnest(:seed_ids::text[])");
    expect(sql).toContain("NOT (nxt.to_id = ANY(le.path))");
    expect(sql).toContain("le.depth < 2");
    expect(sql).toContain("LIMIT 50;");
    expect(sql.split(";")).toHaveLength(2); // exactly one statement terminator
    expect(sql).toContain("foundation_retrieval_links");

    const custom = buildLinkExpansionCteSql({ maxHops: 3, hopDecay: 0.25, limit: 10 });
    expect(custom).toContain("le.depth < 3");
    expect(custom).toContain("0.25");
    expect(custom).toContain("LIMIT 10;");
  });

  it("validates numeric interpolation parameters", () => {
    expect(() => buildLinkExpansionCteSql({ maxHops: 5 })).toThrow();
    expect(() => buildLinkExpansionCteSql({ hopDecay: 0 })).toThrow();
    expect(() => buildLinkExpansionCteSql({ limit: 201 })).toThrow();
  });
});

describe("linkExpansionFactsFromUnits", () => {
  it("maps explicit claim/entity ids and text named terms into fact entity keys", () => {
    const facts = linkExpansionFactsFromUnits([
      { id: "u1", text: "Acme Corporation built the Widget.", claimIds: ["claim-1"], entityIds: ["entity-acme"] },
      { id: "u2", text: "No proper names here.", claimIds: [], entityIds: [] },
    ]);
    expect(facts[0]!.id).toBe("u1");
    expect(facts[0]!.entityIds).toEqual(expect.arrayContaining(["c:claim-1", "e:entity-acme"]));
    expect(facts[0]!.entityIds!.some((key) => key.startsWith("t:"))).toBe(true);
    expect(facts[1]!.entityIds).toEqual([]);
  });
});
