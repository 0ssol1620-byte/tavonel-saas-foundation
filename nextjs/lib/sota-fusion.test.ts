import { describe, expect, it } from "vitest";
import {
  chunkChannel,
  claimChannel,
  entityChannel,
  expandMultiSignalCandidates,
  fuseMultiSignalChannels,
  selectDiverseMmr,
  SOTA_CHANNEL_CANDIDATE_LIMIT,
  SOTA_RRF_K,
  tokenJaccard,
  type SotaPoolUnit,
} from "./sota-fusion";

const makeIds = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}-${String(index + 1).padStart(2, "0")}`);

describe("expandMultiSignalCandidates (top-25 per channel)", () => {
  it("defaults to top-25 per channel and preserves every channel's top-25 via rank-stratified union", () => {
    const lexical = makeIds("lex", 40);
    const dense = makeIds("den", 40);
    const structure = makeIds("str", 30);

    const expanded = expandMultiSignalCandidates({ lexical, dense, structure });
    expect(SOTA_CHANNEL_CANDIDATE_LIMIT).toBe(25);
    expect(expanded).toHaveLength(75);
    // Every channel's rank 1..25 is present; ranks 26+ are excluded when baseOrder is empty.
    for (let i = 1; i <= 25; i += 1) {
      const suffix = String(i).padStart(2, "0");
      expect(expanded).toContain(`lex-${suffix}`);
      expect(expanded).toContain(`den-${suffix}`);
      expect(expanded).toContain(`str-${suffix}`);
    }
    expect(expanded).not.toContain("lex-26");
    expect(expanded).not.toContain("den-26");
    expect(expanded).not.toContain("str-26");
    // Rank 1 from every channel precedes rank 2 from any channel.
    expect(expanded.slice(0, 3)).toEqual(["lex-01", "den-01", "str-01"]);
  });

  it("deduplicates shared candidates across channels and appends unseen baseOrder ids", () => {
    const expanded = expandMultiSignalCandidates(
      { lexical: ["u1", "u2"], dense: ["u2", "u3"] },
      25,
      ["u3", "u4", "u1"],
    );
    expect(expanded).toEqual(["u1", "u2", "u3", "u4"]);
  });

  it("respects maxPoolSize and rejects non-positive perChannelLimit", () => {
    expect(expandMultiSignalCandidates({ a: makeIds("a", 10), b: makeIds("b", 10) }, 25, [], 5)).toEqual([
      "a-01", "b-01", "a-02", "b-02", "a-03",
    ]);
    expect(() => expandMultiSignalCandidates({ a: ["u1"] }, 0)).toThrow(/perChannelLimit/);
  });
});

describe("fuseMultiSignalChannels (RRF k=60)", () => {
  it("computes exact RRF k=60 scores and caps each channel at perChannelLimit", () => {
    expect(SOTA_RRF_K).toBe(60);
    const chA = makeIds("u", 30).map((id, i) => ({ id, rank: i + 1 }));
    const chB = [{ id: "u-25", rank: 1 }, { id: "u-26", rank: 2 }];

    const fused = fuseMultiSignalChannels({ chA, chB }, { k: 60, perChannelLimit: 25 });
    const u25 = fused.find((entry) => entry.id === "u-25")!;
    const u26 = fused.find((entry) => entry.id === "u-26")!;
    // u-25 appears in chA (rank 25) AND chB (rank 1); u-26 was truncated from chA (>25) so only chB (rank 2).
    expect(u25.fusedScore).toBeCloseTo(1 / 85 + 1 / 61, 10);
    expect(u26.fusedScore).toBeCloseTo(1 / 62, 10);
    expect(u25.fusedRank).toBeLessThan(u26.fusedRank);
  });

  it("returns empty array when all channel lists are empty", () => {
    expect(fuseMultiSignalChannels({ a: [], b: [] })).toEqual([]);
  });
});

describe("unit-type signal channels (Chunk / Claim / Entity)", () => {
  const units: SotaPoolUnit[] = [
    { id: "u-sec-1", unitType: "section", text: "Quarterly revenue guidance for Acme Robotics rose 18%." },
    { id: "u-tbl-1", unitType: "table", text: "Revenue table: Acme Robotics Q4 revenue 420M." },
    { id: "u-claim-1", unitType: "claim", text: "Acme Robotics revenue grew 18% year-over-year.", claimIds: ["claim-rev-1"] },
    { id: "u-claim-2", unitType: "claim", text: "Unrelated compliance note.", claimIds: ["claim-other"] },
    { id: "u-entity-1", unitType: "entity", text: "Acme Robotics is headquartered in Austin.", entityIds: ["ent-acme"] },
    { id: "u-sec-overlap", unitType: "section", text: "Background context.", claimIds: ["claim-rev-1"], entityIds: ["ent-acme"] },
  ];

  it("chunkChannel ranks section/table chunks by BM25 and excludes claim/entity units", () => {
    const list = chunkChannel(["revenue", "acme"], units);
    const ids = list.map((entry) => entry.id);
    expect(ids).toEqual(expect.arrayContaining(["u-sec-1", "u-tbl-1"]));
    expect(ids).not.toContain("u-claim-1");
    expect(ids).not.toContain("u-entity-1");
  });

  it("claimChannel surfaces claim units and seed-claim overlapping units", () => {
    const list = claimChannel(["revenue", "acme"], units, ["claim-rev-1"]);
    const ids = list.map((entry) => entry.id);
    expect(ids[0]).toBe("u-claim-1");
    expect(ids).toContain("u-sec-overlap");
    expect(ids).not.toContain("u-claim-2");
  });

  it("entityChannel surfaces entity units, seed-entity overlap, and named-entity phrase matches", () => {
    const list = entityChannel("Where is Acme Robotics headquartered?", units, ["ent-acme"]);
    const ids = list.map((entry) => entry.id);
    expect(ids[0]).toBe("u-entity-1");
    expect(ids).toContain("u-sec-overlap");
    expect(ids).not.toContain("u-claim-2");
  });

  it("chunkChannel and claimChannel normalize English verb inflections symmetrically, keeping plural nouns distinct", () => {
    const inflectedUnits: SotaPoolUnit[] = [
      { id: "sec-drive", unitType: "section", text: "Margin expansion was driven by factory automation." },
      { id: "sec-judge", unitType: "section", text: "Management judgment on revenue recognition remained conservative." },
      { id: "sec-research", unitType: "section", text: "Caroline: Researching adoption agencies has been a dream." },
      { id: "claim-drive", unitType: "claim", text: "Growth was driven by recurring enterprise subscriptions." },
      { id: "claim-judge", unitType: "claim", text: "Audit judgment confirmed compliance." },
    ];
    expect(chunkChannel(["drove"], inflectedUnits).map((e) => e.id)).toEqual(["sec-drive"]);
    expect(chunkChannel(["judgment"], inflectedUnits).map((e) => e.id)).toEqual(["sec-judge"]);
    expect(chunkChannel(["judgments"], inflectedUnits)).toEqual([]);
    expect(chunkChannel(["did", "caroline", "research"], inflectedUnits)[0]?.id).toBe("sec-research");
    expect(claimChannel(["drove"], inflectedUnits, []).map((e) => e.id)).toEqual(["claim-drive"]);
    expect(claimChannel(["judgment"], inflectedUnits, []).map((e) => e.id)).toEqual(["claim-judge"]);
    expect(claimChannel(["judgments"], inflectedUnits, [])).toEqual([]);
  });
});

describe("selectDiverseMmr (diversity / MMR deduplication)", () => {
  it("defers near-duplicate chunks so distinct multi-signal evidence enters top-K", () => {
    const candidates = [
      { id: "dup-1", text: "Acme Robotics reported quarterly revenue of 420 million dollars in Q4.", relevanceScore: 0.95, documentId: "doc-1" },
      { id: "dup-2", text: "Acme Robotics reported quarterly revenue of 420 million dollars in Q4!", relevanceScore: 0.94, documentId: "doc-1" },
      { id: "dup-3", text: "Acme Robotics reported quarterly revenue of 420 million dollars in Q4.", relevanceScore: 0.93, documentId: "doc-1" },
      { id: "distinct-claim", text: "Operating margin expanded to 24% after factory automation.", relevanceScore: 0.80, documentId: "doc-2" },
      { id: "distinct-entity", text: "Chief Financial Officer Maria Chen confirmed the Austin expansion.", relevanceScore: 0.78, documentId: "doc-3" },
    ];

    const result = selectDiverseMmr(candidates, { limit: 3 });
    expect(result.selectedIds).toEqual(["dup-1", "distinct-claim", "distinct-entity"]);
    expect(result.deferredDuplicateIds).toEqual(["dup-2", "dup-3"]);
  });

  it("backfills deferred near-duplicates when fewer than limit distinct candidates exist", () => {
    const candidates = [
      { id: "a1", text: "identical clause text about notice period thirty days", relevanceScore: 0.9 },
      { id: "a2", text: "identical clause text about notice period thirty days", relevanceScore: 0.85 },
      { id: "b1", text: "completely separate termination fee schedule", relevanceScore: 0.7 },
    ];
    const result = selectDiverseMmr(candidates, { limit: 3 });
    expect(result.selectedIds).toEqual(["a1", "b1", "a2"]);
    expect(result.deferredDuplicateIds).toEqual([]);
  });

  it("keeps pinnedIds first and in order, ignoring unknown ids", () => {
    const candidates = [
      { id: "top", text: "Acme Robotics reported quarterly revenue of 420 million dollars.", relevanceScore: 0.95 },
      { id: "mid", text: "Operating margin expanded to 24% after factory automation.", relevanceScore: 0.8 },
      { id: "pin-a", text: "Caroline researched adoption agencies last week.", relevanceScore: 0.2 },
      { id: "pin-b", text: "Chief Financial Officer Maria Chen confirmed the Austin expansion.", relevanceScore: 0.1 },
    ];
    const result = selectDiverseMmr(candidates, { limit: 3, pinnedIds: ["pin-a", "missing", "pin-b"] });
    expect(result.selectedIds.slice(0, 2)).toEqual(["pin-a", "pin-b"]);
    expect(result.selectedIds).toHaveLength(3);
    expect(result.selectedIds[2]).toBe("top");
  });

  it("collapses near-duplicate pins to the first one", () => {
    const candidates = [
      { id: "d1", text: "Caroline: Researching adoption agencies, it is a dream of mine", relevanceScore: 0.3 },
      { id: "d2", text: "Caroline: Researching adoption agencies, it is a dream of mine", relevanceScore: 0.29 },
      { id: "other", text: "Completely separate termination fee schedule for vendors", relevanceScore: 0.9 },
    ];
    const result = selectDiverseMmr(candidates, { limit: 2, pinnedIds: ["d1", "d2"] });
    expect(result.selectedIds).toEqual(["d1", "other"]);
    expect(result.deferredDuplicateIds).toEqual(["d2"]);
  });

  it("validates lambda and nearDuplicateThreshold bounds", () => {
    expect(() => selectDiverseMmr([{ id: "a", text: "hello", relevanceScore: 1 }], { limit: 1, lambda: 1.5 })).toThrow(/lambda/);
    expect(() => selectDiverseMmr([{ id: "a", text: "hello", relevanceScore: 1 }], { limit: 1, nearDuplicateThreshold: 0 })).toThrow(/nearDuplicateThreshold/);
  });

  it("tokenJaccard handles empty and overlapping sets accurately", () => {
    expect(tokenJaccard(new Set(), new Set(["a"]))).toBe(0);
    expect(tokenJaccard(new Set(["a", "b"]), new Set(["b", "c"]))).toBeCloseTo(1 / 3, 10);
  });
});
