import { describe, expect, it } from "vitest";
import {
  buildLocalPprChannel,
  buildLocalPprGraph,
  pprClaimKey,
  pprEntityKey,
  pprTermKey,
  runC1LocalPpr,
  SOTA_PPR_COOCCURRENCE_CAP,
  SOTA_PPR_DAMPING,
  SOTA_PPR_MAX_ENTITY_SEEDS,
  SOTA_PPR_PASSAGE_WEIGHT,
  SOTA_PPR_SYNONYMY_COSINE,
  SOTA_PPR_TOP_K,
  type LocalPprUnit,
} from "./local-ppr";

describe("local PPR defaults (HippoRAG 2)", () => {
  it("pins the HippoRAG 2 parameters: damping 0.5, passage weight 0.05, top-5 seeds, synonymy 0.80, cap 50", () => {
    expect(SOTA_PPR_DAMPING).toBe(0.5);
    expect(SOTA_PPR_PASSAGE_WEIGHT).toBe(0.05);
    expect(SOTA_PPR_MAX_ENTITY_SEEDS).toBe(5);
    expect(SOTA_PPR_SYNONYMY_COSINE).toBe(0.80);
    expect(SOTA_PPR_COOCCURRENCE_CAP).toBe(50);
    expect(SOTA_PPR_TOP_K).toBe(50);
  });

  it("builds prefixed entity/claim/term keys without collisions", () => {
    expect(pprEntityKey("x")).toBe("e:x");
    expect(pprClaimKey("x")).toBe("c:x");
    expect(pprTermKey("x")).toBe("t:x");
  });
});

describe("buildLocalPprGraph", () => {
  it("caps mention edges at 50 per entity, deterministically by passage id, with no duplicates", () => {
    const units: LocalPprUnit[] = Array.from({ length: 60 }, (_, index) => ({
      id: `u${String(index).padStart(2, "0")}`,
      entityIds: ["e-hub", "e-hub"],
    }));
    const graph = buildLocalPprGraph(units, { includeTextTerms: false });
    const hubEdges = graph.edges.filter((edge) => edge.kind === "mention" && edge.to === "e:e-hub");
    expect(hubEdges).toHaveLength(50);
    expect(hubEdges[0]).toEqual({ from: "u00", to: "e:e-hub", weight: 1, kind: "mention" });
    expect(hubEdges[49]?.from).toBe("u49");
    expect(graph.edges).toHaveLength(50);
  });

  it("extracts text named terms as t: entity nodes when includeTextTerms is on", () => {
    const graph = buildLocalPprGraph([
      { id: "p1", text: "Acme Corporation built the Widget." },
      { id: "p2", text: "Jane Roe founded Acme Corporation." },
    ]);
    expect(graph.passageIds).toEqual(["p1", "p2"]);
    expect(graph.entityKeys).toEqual(expect.arrayContaining([pprTermKey("acme"), pprTermKey("jane")]));
    expect(graph.edges.some((edge) => edge.from === "p1" && edge.to === pprTermKey("acme"))).toBe(true);
    expect(graph.edges.some((edge) => edge.from === "p2" && edge.to === pprTermKey("acme"))).toBe(true);
  });

  it("adds synonymy edges only for entity vectors at cosine >= 0.80", () => {
    const units: LocalPprUnit[] = [
      { id: "p1", entityIds: ["a"] },
      { id: "p2", entityIds: ["b"] },
      { id: "p3", entityIds: ["c"] },
    ];
    const graph = buildLocalPprGraph(units, {
      includeTextTerms: false,
      entityVectors: {
        "e:a": [1, 0],
        "e:b": [0.99, 0.05],
        "e:c": [0, 1],
      },
    });
    const synonymy = graph.edges.filter((edge) => edge.kind === "synonymy");
    expect(synonymy).toHaveLength(1);
    expect(synonymy[0]).toMatchObject({ from: "e:a", to: "e:b", kind: "synonymy" });
    expect(synonymy[0]!.weight).toBeGreaterThan(0.8);
    expect(synonymy.some((edge) => edge.from === "e:c" || edge.to === "e:c")).toBe(false);
  });

  it("rejects invalid graph options", () => {
    expect(() => buildLocalPprGraph([], { cooccurrenceCap: 0 })).toThrow();
    expect(() => buildLocalPprGraph([], { synonymyThreshold: 1.5 })).toThrow();
    expect(() => buildLocalPprGraph([], { synonymyTopK: 0 })).toThrow();
  });
});

describe("runC1LocalPpr", () => {
  it("falls back to the dense ranking when no entity seeds match", () => {
    const graph = buildLocalPprGraph([
      { id: "p1", entityIds: ["e1"] },
      { id: "p2", entityIds: ["e2"] },
      { id: "p3", entityIds: ["e3"] },
    ], { includeTextTerms: false });
    const ranked = runC1LocalPpr({
      denseRegionScores: { p1: 0.2, p2: 0.9, p3: 0.5, p4: 0.7, pzero: 0 },
      matchedEntities: [],
      graph,
      entToRegionIds: { "e:e1": ["p1"], "e:e2": ["p2"], "e:e3": ["p3"] },
      topK: 2,
    });
    expect(ranked).toEqual([
      { id: "p2", rank: 1 },
      { id: "p4", rank: 2 },
    ]);
  });

  it("damps high-df hub entities by 1/|P_i| so a rare bridge entity outranks the hub", () => {
    const units: LocalPprUnit[] = [
      { id: "p-rare", entityIds: ["e-rare"] },
      { id: "h1", entityIds: ["e-hub"] },
      { id: "h2", entityIds: ["e-hub"] },
      { id: "h3", entityIds: ["e-hub"] },
      { id: "h4", entityIds: ["e-hub"] },
    ];
    const graph = buildLocalPprGraph(units, { includeTextTerms: false });
    const entToRegionIds: Record<string, string[]> = {
      "e:e-rare": ["p-rare"],
      "e:e-hub": ["h1", "h2", "h3", "h4"],
    };
    const ranked = runC1LocalPpr({
      denseRegionScores: { "p-rare": 0.001, h1: 0.001, h2: 0.001, h3: 0.001, h4: 0.001 },
      matchedEntities: [["e:e-rare", 1], ["e:e-hub", 1]],
      graph,
      entToRegionIds,
      passageNodeWeight: 0.05,
    });
    expect(ranked[0]?.id).toBe("p-rare");
    // Equal raw scores without IDF would split the hub's 4 passages above the rare single passage in total.
    expect(ranked.map((entry) => entry.id)).toContain("h1");
  });

  it("keeps only the top-5 entity seeds after IDF damping", () => {
    const units: LocalPprUnit[] = Array.from({ length: 6 }, (_, index) => ({
      id: `p${index + 1}`,
      entityIds: [`e${index + 1}`],
    }));
    const graph = buildLocalPprGraph(units, { includeTextTerms: false });
    const entToRegionIds = Object.fromEntries(units.map((unit, index) => [`e:e${index + 1}`, [unit.id]]));
    const matchedEntities: Array<readonly [string, number]> = units.map((_, index) => [`e:e${index + 1}`, 1] as const);
    const denseRegionScores = Object.fromEntries(units.map((unit) => [unit.id, 0]));

    const ranked = runC1LocalPpr({ denseRegionScores, matchedEntities, graph, entToRegionIds });
    expect(ranked.map((entry) => entry.id)).toEqual(["p1", "p2", "p3", "p4", "p5"]);
    expect(ranked.map((entry) => entry.id)).not.toContain("p6");

    const allSeeds = runC1LocalPpr({ denseRegionScores, matchedEntities, graph, entToRegionIds, maxEntitySeeds: 6 });
    expect(allSeeds.map((entry) => entry.id)).toContain("p6");
  });

  it("seeds every dense passage at dense * passageNodeWeight (0.05): weight 0 excludes an unseeded component", () => {
    const units: LocalPprUnit[] = [
      { id: "p-seed", entityIds: ["e-seed"] },
      { id: "p-dense", entityIds: [] },
    ];
    const graph = buildLocalPprGraph(units, { includeTextTerms: false });
    const base = {
      denseRegionScores: { "p-seed": 0, "p-dense": 1 },
      matchedEntities: [["e:e-seed", 1]] as Array<readonly [string, number]>,
      graph,
      entToRegionIds: { "e:e-seed": ["p-seed"] },
    };
    const withoutPassageSeeding = runC1LocalPpr({ ...base, passageNodeWeight: 0 });
    expect(withoutPassageSeeding.map((entry) => entry.id)).toEqual(["p-seed"]);

    const withPassageSeeding = runC1LocalPpr(base);
    expect(withPassageSeeding.map((entry) => entry.id)).toEqual(["p-seed", "p-dense"]);
  });

  it("damping 0.5 localizes mass in 1-2 hops along a multi-hop chain (p1 > p2 > p3 > p4)", () => {
    const units: LocalPprUnit[] = [
      { id: "p1", entityIds: ["e1", "e2"] },
      { id: "p2", entityIds: ["e2", "e3"] },
      { id: "p3", entityIds: ["e3", "e4"] },
      { id: "p4", entityIds: ["e4"] },
    ];
    const graph = buildLocalPprGraph(units, { includeTextTerms: false });
    const entToRegionIds = {
      "e:e1": ["p1"],
      "e:e2": ["p1", "p2"],
      "e:e3": ["p2", "p3"],
      "e:e4": ["p3", "p4"],
    };
    const denseRegionScores = { p1: 0, p2: 0, p3: 0, p4: 0 };
    const ranked = runC1LocalPpr({
      denseRegionScores,
      matchedEntities: [["e:e1", 1]],
      graph,
      entToRegionIds,
    });
    expect(ranked.map((entry) => entry.id)).toEqual(["p1", "p2", "p3", "p4"]);
    expect(ranked.map((entry) => entry.rank)).toEqual([1, 2, 3, 4]);
  });

  it("propagates across synonymy edges when the query matches only one synonym", () => {
    const units: LocalPprUnit[] = [
      { id: "p1", entityIds: ["a"] },
      { id: "p2", entityIds: ["b"] },
    ];
    const graph = buildLocalPprGraph(units, {
      includeTextTerms: false,
      entityVectors: { "e:a": [1, 0], "e:b": [1, 0.01] },
    });
    const ranked = runC1LocalPpr({
      denseRegionScores: { p1: 0, p2: 0 },
      matchedEntities: [["e:a", 1]],
      graph,
      entToRegionIds: { "e:a": ["p1"], "e:b": ["p2"] },
    });
    expect(ranked.map((entry) => entry.id)).toEqual(["p1", "p2"]);
  });

  it("is deterministic on ties (id order), returns 1-based consecutive ranks, and validates parameters", () => {
    const units: LocalPprUnit[] = [
      { id: "b", entityIds: ["e-b"] },
      { id: "a", entityIds: ["e-a"] },
    ];
    const graph = buildLocalPprGraph(units, { includeTextTerms: false });
    const input = {
      denseRegionScores: { b: 0, a: 0 },
      matchedEntities: [["e:e-a", 1], ["e:e-b", 1]] as Array<readonly [string, number]>,
      graph,
      entToRegionIds: { "e:e-a": ["a"], "e:e-b": ["b"] },
    };
    const ranked = runC1LocalPpr(input);
    expect(ranked.map((entry) => entry.rank)).toEqual([1, 2]);
    expect(ranked.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(runC1LocalPpr(input)).toEqual(ranked);

    expect(() => runC1LocalPpr({ ...input, damping: 1 })).toThrow();
    expect(() => runC1LocalPpr({ ...input, damping: -0.1 })).toThrow();
    expect(() => runC1LocalPpr({ ...input, passageNodeWeight: -1 })).toThrow();
    expect(() => runC1LocalPpr({ ...input, topK: 0 })).toThrow();
  });
});

describe("buildLocalPprChannel", () => {
  it("maps dense ranks to 1/rank scores, builds entity adjacency, and matches question terms/seeds", () => {
    const channel = buildLocalPprChannel({
      units: [
        { id: "u1", text: "Acme Corporation built the Widget.", entityIds: ["entity-acme"], claimIds: [] },
        { id: "u2", text: "Acme Corporation was founded in 1950.", entityIds: ["entity-acme"], claimIds: ["claim-founded"] },
      ],
      question: "Who founded Acme Corporation?",
      denseRankedIds: ["u2", "u1"],
      seedClaimIds: ["claim-founded"],
      seedEntityIds: ["entity-acme"],
    });
    expect(channel.denseRegionScores).toEqual({ u1: 0.5, u2: 1 });
    expect(channel.graph.passageIds).toEqual(["u1", "u2"]);
    expect(channel.entToRegionIds["e:entity-acme"]).toEqual(["u1", "u2"]);
    expect(channel.entToRegionIds["c:claim-founded"]).toEqual(["u2"]);
    expect(channel.matchedEntities.some(([key]) => key === "e:entity-acme")).toBe(true);
    expect(channel.matchedEntities.some(([key]) => key === "c:claim-founded")).toBe(true);
    expect(channel.matchedEntities.some(([key]) => key.startsWith("t:") && channel.entToRegionIds[key]?.includes("u1"))).toBe(true);
  });

  it("yields no matched entities when the question shares nothing with the graph", () => {
    const channel = buildLocalPprChannel({
      units: [{ id: "u1", text: "Zebra migration patterns.", entityIds: ["entity-zebra"] }],
      question: "quantum lattice thermal noise",
      denseRankedIds: ["u1"],
    });
    expect(channel.matchedEntities).toEqual([]);
    expect(channel.denseRegionScores).toEqual({ u1: 1 });
  });
});
