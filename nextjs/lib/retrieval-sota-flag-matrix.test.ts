import { afterEach, describe, expect, it, vi } from "vitest";

// These suites are about other gates; derived customer-data admission is pinned in derived-data-admission.test.ts.
vi.mock("@/lib/derived-data-admission", () => ({
  admitsDerivedCustomerData: async () => true, derivedCustomerDataRefusal: async () => null,
  DERIVED_DATA_REFUSED: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE",
}));

import { runRetrievalPipeline } from "./retrieval-pipeline";
import type { RerankerAdapter } from "./reranker-adapter";
import { sotaActive, sotaNeedsPool, type SotaWiringConfig } from "./sota-wiring";
import {
  baseInput, createHarness, unit, type StoredUnit,
} from "./__fixtures__/sota-wiring/pipeline-harness";

// The 5-flag interactions the SOTA wiring audit (2026-12-20) found untested: ALL ON, the
// complete all-off arm, implicit auto-MMR, packing composed with the other channels and with
// valid-time metadata, individual Chunk/Claim/Entity pipeline paths, and the channelLimit-only
// no-op. Same honesty line as retrieval-sota-wiring.test.ts: the real pipeline runs end to end
// with only the network boundary stubbed.

const harness = createHarness();
afterEach(() => harness.undo());

const ids = (result: Awaited<ReturnType<typeof runRetrievalPipeline>>) =>
  (result.ok ? result.packet.items.map((item) => item.unitId) : []);
const lexicalOnly = () => ({ ...baseInput(), embedder: null, reranker: null });
const embeddingReads = () => harness.state.requests.filter((r) => r.url.includes("/foundation_retrieval_embeddings"));

function world(units: StoredUnit[], lexicalIds: string[], denseIds: string[] = []) {
  harness.reset(units);
  harness.state.scenario.lexicalIds = lexicalIds;
  harness.state.scenario.denseIds = denseIds;
}

function fixedScoreReranker(scores: Record<string, number>): RerankerAdapter {
  return {
    identity: () => ({ provider: "fixture", model: "fixed-score", revision: "fixture" }),
    rerank: async (_query, candidates) => ({
      status: "ok" as const,
      ranked: candidates.map((candidate) => ({ id: candidate.id, score: scores[candidate.id] ?? 0 })),
      receipt: {
        provider: "fixture", model: "fixed-score", revision: "fixture", candidateCount: candidates.length,
        inputDigest: "sha256:x", outputDigest: "sha256:y", durationMs: 1, timedOut: false,
      },
    }),
  };
}

const ALL_BOOLEAN_SWITCHES_FALSE = {
  bm25: false,
  exact: false,
  chunk: false,
  claim: false,
  entity: false,
  mmr: false,
  packing: false,
  ppr: false,
  linkExpansion: false,
  multihop: { decompose: false, bridgeHop: false, graphDepth2: false },
} satisfies SotaWiringConfig;

const ALL_ON: SotaWiringConfig = {
  bm25: true,
  exact: true,
  dates: { anchorDate: "2023-05-19" },
  chunk: true,
  claim: true,
  entity: true,
  mmr: true,
  packing: true,
  multihop: true,
  ppr: true,
  linkExpansion: true,
  channelLimit: 25,
};

const ALL_ON_UNITS = (): StoredUnit[] => [
  unit({
    unit_id: "retrieval-unit-seed", document_id: "doc-1", unit_type: "section",
    text: "Caroline Smith met 3 vendors on 2023-05-17 about widget supply contracts with Acme Corp.",
    claim_ids: ["claim-1"], entity_ids: ["entity-e1"],
    valid_from: "2023-05-17", valid_to: null,
  }),
  unit({
    unit_id: "retrieval-unit-middle", document_id: "doc-2", unit_type: "section",
    text: "Acme Corp partnered with Jane Roe on 2023-05-18 for widget logistics.",
    claim_ids: ["claim-1"], entity_ids: ["entity-e1", "entity-e2"],
    valid_from: "2023-05-18", valid_to: null,
  }),
  unit({
    unit_id: "retrieval-unit-target", document_id: "doc-3", unit_type: "section",
    text: "Jane Roe lives in Oslo and signed 3 supplier agreements on 2023-05-16.",
    claim_ids: ["claim-2"], entity_ids: ["entity-e2"],
    valid_from: "2023-05-16", valid_to: null,
  }),
  unit({
    unit_id: "retrieval-unit-claim", document_id: "doc-4", unit_type: "claim",
    text: "Claim: Caroline Smith approved 3 supplier contracts with Acme Corp.",
    claim_ids: ["claim-1"], entity_ids: ["entity-e1"],
  }),
  unit({
    unit_id: "retrieval-unit-entity", document_id: "doc-5", unit_type: "entity",
    text: "Entity profile: Caroline Smith leads European procurement at Acme Corp.",
    claim_ids: ["claim-1"], entity_ids: ["entity-e1"],
  }),
  unit({
    unit_id: "retrieval-unit-table", document_id: "doc-6", unit_type: "table",
    text: "Table: Caroline Smith | 3 contracts | Zurich | widget",
    claim_ids: ["claim-1"], entity_ids: ["entity-e1"],
  }),
  unit({
    unit_id: "retrieval-unit-other", document_id: "doc-7", unit_type: "section",
    text: "Appendix notes about weather and lunch menus.",
    claim_ids: [], entity_ids: ["entity-e9"],
  }),
];

const ALL_ON_EMBEDDINGS: Record<string, number[]> = {
  "retrieval-unit-seed": [1, 0, 0, 0, 0],
  "retrieval-unit-middle": [0, 1, 0, 0, 0],
  "retrieval-unit-target": [0, 0, 1, 0, 0],
  "retrieval-unit-claim": [0.7, 0.7, 0, 0, 0],
  "retrieval-unit-entity": [0, 0.7, 0.7, 0, 0],
  "retrieval-unit-table": [0, 0, 0.7, 0.7, 0],
  "retrieval-unit-other": [0, 0, 0, 0, 1],
};

const ALL_ON_SCORES: Record<string, number> = {
  "retrieval-unit-seed": 0.95,
  "retrieval-unit-middle": 0.9,
  "retrieval-unit-target": 0.85,
  "retrieval-unit-claim": 0.8,
  "retrieval-unit-entity": 0.75,
  "retrieval-unit-table": 0.7,
  "retrieval-unit-other": 0.1,
};

function allOnWorld() {
  const units = ALL_ON_UNITS();
  world(units, units.map((entry) => entry.unit_id), units.map((entry) => entry.unit_id));
  harness.state.scenario.embeddings = ALL_ON_EMBEDDINGS;
  harness.state.scenario.lexicalRules = [
    { token: "acme", ids: ["retrieval-unit-middle", "retrieval-unit-target"] },
    { token: "melanie", ids: ["retrieval-unit-other"] },
  ];
}

describe("SOTA flag matrix: complete all-off, all-on, and helper gates", () => {
  it("every boolean switch explicitly false equals sota absent (no diagnostics, same result and request sequence)", async () => {
    const units = [
      unit({ unit_id: "retrieval-unit-a", text: "budget notes for the planning meeting." }),
      unit({ unit_id: "retrieval-unit-b", text: "budget budget approved." }),
    ];
    world(units, ["retrieval-unit-a", "retrieval-unit-b"]);
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question: "budget notes" });
    const offRequests = harness.state.requests.map((request) => request.url);

    world(units, ["retrieval-unit-a", "retrieval-unit-b"]);
    const explicitOff = await runRetrievalPipeline({
      ...lexicalOnly(),
      question: "budget notes",
      sota: ALL_BOOLEAN_SWITCHES_FALSE,
    });
    expect(explicitOff).toEqual(off);
    expect(explicitOff.ok && explicitOff.diagnostics.sota).toBeUndefined();
    expect(harness.state.requests.map((request) => request.url)).toEqual(offRequests);
  });

  it("channelLimit alone is a silent no-op: sotaActive is false, no diagnostics, identical to off", async () => {
    const units = [unit({ unit_id: "retrieval-unit-a", text: "budget notes for the planning meeting." })];
    world(units, ["retrieval-unit-a"]);
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question: "budget notes" });
    const channelOnly = await runRetrievalPipeline({ ...lexicalOnly(), question: "budget notes", sota: { channelLimit: 5 } });
    expect(sotaActive({ channelLimit: 5 })).toBe(false);
    expect(channelOnly).toEqual(off);
    expect(channelOnly.ok && channelOnly.diagnostics.sota).toBeUndefined();
  });

  it("sotaNeedsPool covers exact and dates as well as the other text-reading switches, and ignores channelLimit", () => {
    expect(sotaNeedsPool({ exact: true })).toBe(true);
    expect(sotaNeedsPool({ dates: { anchorDate: "2023-05-18" } })).toBe(true);
    expect(sotaNeedsPool({ channelLimit: 5 })).toBe(false);
    expect(sotaNeedsPool(ALL_BOOLEAN_SWITCHES_FALSE)).toBe(false);
  });

  it("ALL ON: every switch enabled at once completes with all channel diagnostics, no degradation, packing applied, and temporal packing", async () => {
    allOnWorld();
    const result = await runRetrievalPipeline({
      ...baseInput(),
      question: "Compare Caroline Smith and Melanie Jones meeting notes yesterday in 3 sessions",
      reranker: fixedScoreReranker(ALL_ON_SCORES),
      contextLimit: 5,
      now: new Date("2023-05-19T00:00:00Z"),
      sota: ALL_ON,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.degradations).toEqual([]);
    expect(ids(result).length).toBeGreaterThan(0);
    expect(result.diagnostics.sota).toMatchObject({
      packingApplied: true,
      packingSelectedCount: expect.any(Number),
      packingAnchorsSelected: expect.any(Number),
    });
    const sota = result.diagnostics.sota!;
    expect(sota.bm25Count).toBeGreaterThan(0);
    expect(sota.exactCount).toBeGreaterThan(0);
    expect(sota.dateCount).toBeGreaterThan(0);
    expect(sota.chunkCount).toBeGreaterThan(0);
    expect(sota.claimCount).toBeGreaterThan(0);
    expect(sota.entityCount).toBeGreaterThan(0);
    expect(sota.pprCount).toBeGreaterThan(0);
    expect(sota.linkExpansionCount).toBeGreaterThan(0);
    expect(sota.subQuestionCount).toBeGreaterThan(0);
    expect(sota.structure2Count).toBeGreaterThan(0);
    expect(sota.bridgeRounds).toBeGreaterThanOrEqual(1);
    expect(result.diagnostics.temporal).toMatchObject({
      temporalMetadataUnitCount: expect.any(Number),
      boostApplied: true,
      chronologicalPackingApplied: true,
    });
    expect(result.diagnostics.temporal!.temporalMetadataUnitCount).toBeGreaterThan(0);
  });

  it("ALL ON fails closed on a blocked source and never leaks a hidden document from a projected viewer", async () => {
    allOnWorld();
    harness.state.scenario.sourceBlocked = true;
    const blocked = await runRetrievalPipeline({
      ...baseInput(),
      question: "Compare Caroline Smith and Melanie Jones meeting notes yesterday in 3 sessions",
      reranker: fixedScoreReranker(ALL_ON_SCORES),
      sota: ALL_ON,
    });
    expect(blocked.ok).toBe(false);

    const hidden = ALL_ON_UNITS().map((entry) =>
      entry.unit_id === "retrieval-unit-target" || entry.unit_id === "retrieval-unit-middle"
        ? { ...entry, document_id: "doc-hidden" }
        : entry);
    world(hidden, hidden.map((entry) => entry.unit_id), hidden.map((entry) => entry.unit_id));
    harness.state.scenario.embeddings = ALL_ON_EMBEDDINGS;
    const projection = { kind: "partial" as const, key: "7:sha256:x", allowedDocumentIds: new Set(["doc-1"]), sourceCount: 2, admittedSourceCount: 1 };
    const projected = await runRetrievalPipeline({
      ...baseInput(),
      question: "Compare Caroline Smith and Melanie Jones meeting notes yesterday in 3 sessions",
      reranker: fixedScoreReranker(ALL_ON_SCORES),
      projection,
      sota: ALL_ON,
    });
    expect(projected.ok).toBe(true);
    expect(ids(projected)).not.toContain("retrieval-unit-target");
    expect(ids(projected)).not.toContain("retrieval-unit-middle");
  });
});

describe("SOTA auto-MMR and individual Chunk/Claim/Entity channels", () => {
  it("implicit auto-MMR activates on a large eligible pool when mmr is omitted, and mmr:false turns it off", async () => {
    const duplicateText = "budget planning summary contract vendor alpha beta gamma delta";
    const duplicates = Array.from({ length: 10 }, (_, i) =>
      unit({ unit_id: `retrieval-unit-dup-${String(i + 1).padStart(2, "0")}`, text: duplicateText }));
    const distinct = Array.from({ length: 4 }, (_, i) =>
      unit({ unit_id: `retrieval-unit-distinct-${i + 1}`, text: `zebra ${i} mountain river valley forest` }));
    const units = [...duplicates, ...distinct];
    const allIds = units.map((entry) => entry.unit_id);
    world(units, allIds);
    const run = (sota: SotaWiringConfig) => runRetrievalPipeline({
      ...lexicalOnly(),
      question: "budget planning",
      contextLimit: 5,
      sota,
    });

    const auto = await run({ bm25: true });
    const explicitOff = await run({ bm25: true, mmr: false });
    expect(auto.ok && explicitOff.ok).toBe(true);
    if (!auto.ok || !explicitOff.ok) return;
    expect(auto.diagnostics.sota!.bm25Count).toBeGreaterThan(0);
    expect(auto.diagnostics.sota!.mmrDeferredCount).toBeGreaterThan(0);
    expect(explicitOff.diagnostics.sota!.mmrDeferredCount).toBe(0);
  });

  it("titleLink: OFF by default and with bm25 only; ON promotes the unit an anchor names, with no new channel or diagnostics key", async () => {
    const units = [
      unit({ unit_id: "retrieval-unit-film", text: "# Alpha Film\nquery query query. Directed by Bruno Marsh." }),
      unit({ unit_id: "retrieval-unit-m1", text: "query one" }),
      unit({ unit_id: "retrieval-unit-m2", text: "query two" }),
      unit({ unit_id: "retrieval-unit-m3", text: "query three" }),
      unit({ unit_id: "retrieval-unit-director", text: `# Bruno Marsh\nquery once ${"filler ".repeat(60)}` }),
    ];
    const lexical = units.map((u) => u.unit_id);
    const run = async (sota?: SotaWiringConfig) => {
      world(units, lexical);
      return runRetrievalPipeline({ ...lexicalOnly(), question: "query alpha film", contextLimit: 5, sota });
    };
    const bm25Only = await run({ bm25: true });
    const flagFalse = await run({ bm25: true, titleLink: false });
    const flagOn = await run({ bm25: true, titleLink: true });
    expect(flagFalse).toEqual(bm25Only);
    const director = "retrieval-unit-director";
    expect(ids(bm25Only).indexOf(director)).toBeGreaterThan(0);
    expect(ids(flagOn).indexOf(director)).toBeGreaterThanOrEqual(0);
    expect(ids(flagOn).indexOf(director)).toBeLessThan(ids(bm25Only).indexOf(director));
    expect([...ids(flagOn)].sort()).toEqual([...ids(bm25Only)].sort());
    expect(flagOn.ok && flagOn.diagnostics.sota).toMatchObject({ bm25Count: 5 });
    expect(Object.keys((flagOn.ok && flagOn.diagnostics.sota) || {}).sort()).toEqual(Object.keys((bm25Only.ok && bm25Only.diagnostics.sota) || {}).sort());
    // Without bm25 the flag is a silent no-op, like titleMention: no channel runs and nothing changes.
    const noBm25 = await run({ titleLink: true });
    const off = await run();
    expect(sotaActive({ titleLink: true })).toBe(false);
    expect(noBm25).toEqual(off);
  });

  it("chunk alone: a chunk-typed table unit beats a higher lexical-ranked non-chunk unit via the chunk channel", async () => {
    const units = [
      unit({ unit_id: "retrieval-unit-seed", unit_type: "claim", text: "Vendor contract overview and procurement details for review." }),
      unit({ unit_id: "retrieval-unit-table", unit_type: "table", text: "Vendor contract terms table." }),
    ];
    world(units, ["retrieval-unit-seed", "retrieval-unit-table"]);
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question: "vendor contract terms", contextLimit: 1 });
    expect(ids(off)).toEqual(["retrieval-unit-seed"]);
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: "vendor contract terms", contextLimit: 1, sota: { chunk: true } });
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(ids(on)).toEqual(["retrieval-unit-table"]);
    expect(on.diagnostics.sota).toMatchObject({ chunkCount: 1, bm25Count: 0, claimCount: 0, entityCount: 0 });
  });

  it("claim alone: a claim-typed unit matching the question overtakes the higher lexical-ranked seed", async () => {
    const units = [
      unit({ unit_id: "retrieval-unit-a-seed", unit_type: "section", text: "notice period summary for supplier review.", claim_ids: [] }),
      unit({ unit_id: "retrieval-unit-z-claim", unit_type: "claim", text: "Claim: notice period is 30 days.", claim_ids: [] }),
    ];
    world(units, ["retrieval-unit-a-seed", "retrieval-unit-z-claim"]);
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question: "notice period supplier", contextLimit: 1 });
    expect(ids(off)).toEqual(["retrieval-unit-a-seed"]);
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: "notice period supplier", contextLimit: 1, sota: { claim: true } });
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(ids(on)).toEqual(["retrieval-unit-z-claim"]);
    expect(on.diagnostics.sota).toMatchObject({ claimCount: 1, chunkCount: 0, entityCount: 0 });
  });

  it("entity alone: an entity-typed unit matching the question overtakes the higher lexical-ranked seed", async () => {
    const units = [
      unit({ unit_id: "retrieval-unit-a-seed", unit_type: "section", text: "General meeting summary with other notes.", entity_ids: [] }),
      unit({ unit_id: "retrieval-unit-z-entity", unit_type: "entity", text: "Entity profile: Caroline Smith leads procurement.", entity_ids: [] }),
    ];
    world(units, ["retrieval-unit-a-seed", "retrieval-unit-z-entity"]);
    const off = await runRetrievalPipeline({ ...lexicalOnly(), question: "What does the lead profile say?", contextLimit: 1 });
    expect(ids(off)).toEqual(["retrieval-unit-a-seed"]);
    const on = await runRetrievalPipeline({ ...lexicalOnly(), question: "What does the lead profile say?", contextLimit: 1, sota: { entity: true } });
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(ids(on)).toEqual(["retrieval-unit-z-entity"]);
    expect(on.diagnostics.sota).toMatchObject({ entityCount: 1, chunkCount: 0, claimCount: 0 });
  });
});

describe("distinctSourceAnchors (opt-in anchor nomination across distinct sources)", () => {
  const row = (id: string, documentId: string, text: string) => unit({ unit_id: id, document_id: documentId, text });
  const UNITS = (): StoredUnit[] => [
    row("retrieval-unit-a1", "doc-a", "Caroline Smith reviewed the supplier contract renewal terms in detail."),
    row("retrieval-unit-a2", "doc-a", "Caroline Smith also negotiated the supplier contract payment schedule."),
    row("retrieval-unit-a3", "doc-a", "Caroline Smith summarized the supplier contract notice periods again."),
    row("retrieval-unit-b1", "doc-b", "Acme Corp confirmed the supplier contract delivery milestones last week."),
    row("retrieval-unit-c1", "doc-c", "Jane Roe approved the supplier contract amendment for Acme Corp."),
  ];
  const SCORES: Record<string, number> = {
    "retrieval-unit-a1": 10, "retrieval-unit-a2": 9, "retrieval-unit-a3": 8, "retrieval-unit-b1": 5, "retrieval-unit-c1": 4,
  };
  const EMBEDDINGS: Record<string, number[]> = {
    "retrieval-unit-a1": [1, 0, 0, 0, 0], "retrieval-unit-a2": [0, 1, 0, 0, 0], "retrieval-unit-a3": [0, 0, 1, 0, 0],
    "retrieval-unit-b1": [0, 0, 0, 1, 0], "retrieval-unit-c1": [0, 0, 0, 0, 1],
  };
  const run = async (sota: SotaWiringConfig) => {
    const units = UNITS();
    world(units, units.map((entry) => entry.unit_id), units.map((entry) => entry.unit_id));
    harness.state.scenario.embeddings = EMBEDDINGS;
    return runRetrievalPipeline({
      ...baseInput(),
      question: "Compare Caroline Smith and Acme Corp supplier contract terms",
      reranker: fixedScoreReranker(SCORES),
      contextLimit: 3,
      sota,
    });
  };

  it("is not active on its own: it only changes which units are pinned, never enables a channel", () => {
    expect(sotaActive({ distinctSourceAnchors: true })).toBe(false);
    expect(sotaNeedsPool({ distinctSourceAnchors: true })).toBe(false);
  });

  it("default OFF keeps plain top-K anchors; ON pins one anchor per source while leaving repeats available", async () => {
    const off = await run({ packing: true });
    const on = await run({ packing: true, distinctSourceAnchors: true });
    const explicitOff = await run({ packing: true, distinctSourceAnchors: false });
    expect(off.ok && on.ok && explicitOff.ok).toBe(true);
    if (!off.ok || !on.ok || !explicitOff.ok) return;
    expect(new Set(ids(off))).toEqual(new Set(["retrieval-unit-a1", "retrieval-unit-a2", "retrieval-unit-a3"]));
    expect(ids(explicitOff)).toEqual(ids(off));
    expect(new Set(ids(on))).toEqual(new Set(["retrieval-unit-a1", "retrieval-unit-b1", "retrieval-unit-c1"]));
  });

  it("scanDepth bounds the nomination window and fewer distinct sources yield fewer anchors", async () => {
    const shallow = await run({ packing: true, distinctSourceAnchors: { scanDepth: 3 } });
    expect(shallow.ok).toBe(true);
    if (!shallow.ok) return;
    // Window holds a1..a3 only (one source): a single anchor, MMR/packing backfill the other slots from the full pool.
    expect(shallow.diagnostics.sota).toMatchObject({ packingAnchorsSelected: 1 });
    expect(ids(shallow)).toContain("retrieval-unit-a1");
  });

  it("composes with MMR-only selection (no packing)", async () => {
    const on = await run({ mmr: true, distinctSourceAnchors: true });
    expect(on.ok).toBe(true);
    if (!on.ok) return;
    expect(ids(on)).toEqual(expect.arrayContaining(["retrieval-unit-a1", "retrieval-unit-b1", "retrieval-unit-c1"]));
  });
});

describe("Anchor packing composed with extended channels and temporal validity", () => {
  const PACK_UNITS = (): StoredUnit[] => [
    unit({
      unit_id: "retrieval-unit-anchor-a", document_id: "doc-1", unit_type: "section",
      text: "Caroline Smith anchor sentence about supplier contract terms and notice periods on 2023-05-17.",
      claim_ids: ["claim-1"], entity_ids: ["entity-caroline"],
      valid_from: "2023-05-17", valid_to: null,
    }),
    unit({
      unit_id: "retrieval-unit-anchor-b", document_id: "doc-2", unit_type: "section",
      text: "Acme Corp anchor sentence describing payment schedule on 2023-05-18.",
      claim_ids: ["claim-1"], entity_ids: ["entity-caroline", "entity-acme"],
      valid_from: "2023-05-18", valid_to: null,
    }),
    unit({
      unit_id: "retrieval-unit-anchor-c", document_id: "doc-3", unit_type: "table",
      text: "Jane Roe anchor sentence summarizing delivery milestones on 2023-05-16.",
      claim_ids: ["claim-2"], entity_ids: ["entity-acme"],
      valid_from: "2023-05-16", valid_to: null,
    }),
    unit({
      unit_id: "retrieval-unit-claim-p", document_id: "doc-4", unit_type: "claim",
      text: "Claim: Caroline Smith approved 3 supplier contracts with Acme Corp.",
      claim_ids: ["claim-1"], entity_ids: ["entity-caroline"],
    }),
    unit({
      unit_id: "retrieval-unit-entity-p", document_id: "doc-5", unit_type: "entity",
      text: "Entity profile: Caroline Smith leads European procurement at Acme Corp.",
      claim_ids: ["claim-1"], entity_ids: ["entity-caroline", "entity-acme"],
    }),
  ];
  const PACK_EMBEDDINGS: Record<string, number[]> = {
    "retrieval-unit-anchor-a": [1, 0, 0, 0, 0],
    "retrieval-unit-anchor-b": [0, 1, 0, 0, 0],
    "retrieval-unit-anchor-c": [0, 0, 1, 0, 0],
    "retrieval-unit-claim-p": [0.7, 0.7, 0, 0, 0],
    "retrieval-unit-entity-p": [0, 0.7, 0.7, 0, 0],
  };
  const PACK_SCORES: Record<string, number> = {
    "retrieval-unit-anchor-a": 10,
    "retrieval-unit-anchor-b": 5,
    "retrieval-unit-anchor-c": 1,
    "retrieval-unit-claim-p": 0.5,
    "retrieval-unit-entity-p": 0.4,
  };
  const packingWorld = () => {
    const units = PACK_UNITS();
    world(units, units.map((entry) => entry.unit_id), units.map((entry) => entry.unit_id));
    harness.state.scenario.embeddings = PACK_EMBEDDINGS;
    harness.state.scenario.lexicalRules = [
      { token: "acme", ids: ["retrieval-unit-anchor-b", "retrieval-unit-anchor-c"] },
    ];
  };

  it.each<[string, SotaWiringConfig]>([
    ["bm25", { bm25: true }],
    ["exact", { exact: true }],
    ["dates", { dates: { anchorDate: "2023-05-19" } }],
    ["chunk", { chunk: true }],
    ["claim", { claim: true }],
    ["entity", { entity: true }],
    ["ppr", { ppr: true }],
    ["linkExpansion", { linkExpansion: true }],
    ["multihop", { multihop: true }],
  ])("packing + %s composes with packing applied, one embeddings read, and no degradation", async (_name, extra) => {
    packingWorld();
    const result = await runRetrievalPipeline({
      ...baseInput(),
      question: "Compare Caroline Smith and Acme Corp supplier contract yesterday in 3 terms",
      reranker: fixedScoreReranker(PACK_SCORES),
      contextLimit: 5,
      now: new Date("2023-05-19T00:00:00Z"),
      sota: { packing: true, ...extra },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.degradations).toEqual([]);
    expect(result.diagnostics.sota).toMatchObject({
      packingApplied: true,
      packingSelectedCount: expect.any(Number),
      packingAnchorsSelected: expect.any(Number),
    });
    expect(result.diagnostics.sota!.packingSelectedCount!).toBeGreaterThan(0);
    expect(embeddingReads()).toHaveLength(1);
  });

  it("packing + temporal validity: chronological reader order reorders the anchor order and anchorDate fills the missing questionDate", async () => {
    packingWorld();
    const result = await runRetrievalPipeline({
      ...baseInput(),
      question: "What happened yesterday?",
      reranker: fixedScoreReranker(PACK_SCORES),
      contextLimit: 3,
      now: new Date("2023-05-19T00:00:00Z"),
      sota: { packing: true, dates: { anchorDate: "2023-05-19" } },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Rerank score order is a, b, c; chronological packing puts oldest valid_from first: c, a, b.
    expect(ids(result)).toEqual(["retrieval-unit-anchor-c", "retrieval-unit-anchor-a", "retrieval-unit-anchor-b"]);
    expect(result.diagnostics.sota).toMatchObject({
      packingApplied: true,
      packingSelectedCount: 3,
      packingAnchorsSelected: 3,
    });
    expect(result.diagnostics.temporal).toMatchObject({
      questionTimeRangePresent: true,
      chronologicalPackingApplied: true,
      chronologicalPackingReordered: true,
    });
    expect(result.diagnostics.contextCutoff?.unitId).toBe("retrieval-unit-anchor-c");
  });

  it("packing is silently skipped when facet selection runs, with no degradation and no embeddings read", async () => {
    const units = [
      ...PACK_UNITS(),
      unit({ unit_id: "retrieval-unit-facet-jean", text: "Jean visited Lisbon last spring.", claim_ids: ["claim-jean"] }),
      unit({ unit_id: "retrieval-unit-facet-john", text: "John visited Lisbon in the autumn.", claim_ids: ["claim-john"] }),
    ];
    world(units, units.map((entry) => entry.unit_id), units.map((entry) => entry.unit_id));
    harness.state.scenario.embeddings = PACK_EMBEDDINGS;
    harness.state.scenario.facetLexicalIds = ["retrieval-unit-facet-jean", "retrieval-unit-facet-john"];
    const result = await runRetrievalPipeline({
      ...baseInput(),
      question: "Which city have both Jean and John visited?",
      reranker: fixedScoreReranker(PACK_SCORES),
      facetExpansion: true,
      sota: { packing: true },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.sota).toMatchObject({ packingApplied: false, packingSelectedCount: 0 });
    expect(result.diagnostics.degradations).not.toContain("sota anchor packing skipped: reranker not applied");
    expect(embeddingReads()).toHaveLength(0);
  });

  it("packing degrades and skips when the reranker provider returns an error (not only when reranker is null)", async () => {
    packingWorld();
    const failingReranker: RerankerAdapter = {
      identity: () => ({ provider: "fixture", model: "failing", revision: "fixture" }),
      rerank: async () => ({
        status: "error" as const,
        reason: "provider unavailable",
        receipt: {
          provider: "fixture", model: "failing", revision: "fixture", candidateCount: 0,
          inputDigest: "sha256:x", outputDigest: null, durationMs: 1, timedOut: false,
        },
      }),
    };
    const result = await runRetrievalPipeline({
      ...baseInput(),
      question: "supplier contract terms",
      reranker: failingReranker,
      sota: { packing: true },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.degradations).toContain("reranker not applied: provider unavailable");
    expect(result.diagnostics.degradations).toContain("sota anchor packing skipped: reranker not applied");
    expect(result.diagnostics.sota).toMatchObject({ packingApplied: false, packingSelectedCount: 0 });
    expect(embeddingReads()).toHaveLength(0);
  });
});

describe("PPR / linkExpansion composed with multihop", () => {
  it("ppr + linkExpansion + multihop:true compose with bridge rounds and graph diagnostics, filtering hidden docs under projection", async () => {
    const units = [
      unit({ unit_id: "retrieval-unit-seed", document_id: "doc-1", text: "Widget is made by Acme Corp.", entity_ids: ["entity-e1"], claim_ids: [] }),
      unit({ unit_id: "retrieval-unit-mid", document_id: "doc-2", text: "Acme Corp partnered with Jane Roe.", entity_ids: ["entity-e1", "entity-e2"], claim_ids: [] }),
      unit({ unit_id: "retrieval-unit-end", document_id: "doc-3", text: "Jane Roe lives in Oslo.", entity_ids: ["entity-e2"], claim_ids: [] }),
      unit({ unit_id: "retrieval-unit-hidden", document_id: "doc-hidden", text: "Acme Corp secret Jane Roe file.", entity_ids: ["entity-e1", "entity-e2"], claim_ids: [] }),
    ];
    world(units, ["retrieval-unit-seed"]);
    harness.state.scenario.lexicalRules = [
      { token: "acme", ids: ["retrieval-unit-mid", "retrieval-unit-end"] },
    ];
    const projection = { kind: "partial" as const, key: "7:sha256:x", allowedDocumentIds: new Set(["doc-1", "doc-2", "doc-3"]), sourceCount: 2, admittedSourceCount: 1 };
    const result = await runRetrievalPipeline({
      ...lexicalOnly(),
      question: "Where does Jane Roe live?",
      projection,
      sota: { ppr: true, linkExpansion: true, multihop: true },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(ids(result)).not.toContain("retrieval-unit-hidden");
    expect(result.diagnostics.sota).toMatchObject({
      linkExpansionCount: expect.any(Number),
      pprCount: expect.any(Number),
      structure2Count: expect.any(Number),
    });
    expect(result.diagnostics.sota!.pprCount).toBeGreaterThan(0);
    expect(result.diagnostics.sota!.linkExpansionFactCount).toBeGreaterThan(0);
    expect(result.diagnostics.sota!.linkExpansionLinkCount).toBeGreaterThan(0);
  });

  it("bridgeHop-added units enter the PPR graph and link fact set while link seeds stay the original pool", async () => {
    const units = [
      unit({ unit_id: "retrieval-unit-h1", text: "Widget is made by Acme Corporation in Ohio.", entity_ids: ["entity-widget"], claim_ids: [] }),
      unit({ unit_id: "retrieval-unit-h2", text: "Acme Corporation was founded by Jane Roe.", entity_ids: ["entity-jane"], claim_ids: [] }),
      unit({ unit_id: "retrieval-unit-h3", text: "Jane Roe lives in Oslo.", entity_ids: ["entity-jane"], claim_ids: [] }),
    ];
    world(units, ["retrieval-unit-h1"]);
    harness.state.scenario.lexicalRules = [{ token: "acme", ids: ["retrieval-unit-h2"] }];
    const result = await runRetrievalPipeline({
      ...lexicalOnly(),
      question: "Who founded the company that makes Widget?",
      sota: { ppr: true, linkExpansion: true, multihop: { bridgeHop: true } },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.diagnostics.sota!.bridgeRounds).toBeGreaterThanOrEqual(1);
    // h2 is hydrated after the hop, so graph facts include the h2-h3 entity edge (linkExpansionFactCount >= 3, linkCount >= 1).
    expect(result.diagnostics.sota!.linkExpansionFactCount).toBeGreaterThanOrEqual(3);
    expect(result.diagnostics.sota!.linkExpansionLinkCount).toBeGreaterThan(0);
    expect(result.diagnostics.sota!.pprCount).toBeGreaterThan(0);
    expect(ids(result)).toContain("retrieval-unit-h1");
  });
});
