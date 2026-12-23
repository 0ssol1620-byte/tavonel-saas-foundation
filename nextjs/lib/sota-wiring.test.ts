import { describe, expect, it } from "vitest";
import { expandedTokens } from "./lexical-tokens";
import {
  assertSotaWiringConfig, bm25List, boostTitleMentions, dateChannel, exactList, extractExactTerms, linkTitleMentions, resolveLinkExpansionConfig, resolveMultihopConfig,
  pickDistinctSourceAnchors, resolveDistinctSourceAnchorsConfig, resolvePackingConfig, resolvePprConfig, resolveQueryHygieneConfig, resolveRerankerFusionConfig, resolveSessionChannelsConfig, resolveSourceOneConfig, SOTA_FUSION_WEIGHTS, sotaActive, sotaNeedsPool,
} from "./sota-wiring";
import { QUERY_HYGIENE_DEFAULT } from "./query-hygiene";
import { SESSION_CHANNELS_DEFAULT } from "./session-channels";

describe("assertSotaWiringConfig fails closed", () => {
  it("accepts an empty object and every documented switch", () => {
    expect(assertSotaWiringConfig({})).toEqual({});
    expect(assertSotaWiringConfig({ multihop: true })).toEqual({ multihop: true });
    expect(assertSotaWiringConfig({ multihop: false })).toEqual({ multihop: false });
    const full = {
      bm25: true,
      exact: false,
      dates: { anchorDate: "2023-05-18" },
      chunk: true,
      claim: true,
      entity: true,
      mmr: { lambda: 0.7, nearDuplicateThreshold: 0.85 },
      packing: { tokenBudget: 1250, tauMin: 0.25, duplicateCosineThreshold: 0.88, anchorCount: 3 },
      channelLimit: 25,
      multihop: { decompose: true, bridgeHop: true, graphDepth2: true, maxExtraRounds: 2, perRoundUnitBudget: 10 },
      ppr: { damping: 0.5, passageWeight: 0.05, topK: 50, maxEntitySeeds: 5, synonymyThreshold: 0.8, cooccurrenceCap: 50 },
      linkExpansion: { maxHops: 2, hopDecay: 0.5, semanticThreshold: 0.7, semanticTopK: 5, temporalSigmaHours: 168, cooccurrenceCap: 50, maxLinksPerNode: 50 },
      queryHygiene: { stop: true, frame: true, temporal: false, numbers: false, risky: false, variants: true },
    };
    expect(assertSotaWiringConfig(full)).toEqual(full);
  });

  it.each([
    ["a non-object", null],
    ["an array", []],
    ["an unknown top-level key (a typo would measure the wrong arm)", { bm25x: true }],
    ["a non-boolean switch", { bm25: "yes" }],
    ["a non-boolean chunk switch", { chunk: 1 }],
    ["a non-boolean claim switch", { claim: "yes" }],
    ["a non-boolean entity switch", { entity: null }],
    ["an out-of-range channelLimit", { channelLimit: 0 }],
    ["a non-integer channelLimit", { channelLimit: 25.5 }],
    ["an invalid mmr type", { mmr: "on" }],
    ["an unknown mmr key", { mmr: { lamda: 0.7 } }],
    ["an out-of-range mmr lambda", { mmr: { lambda: 1.2 } }],
    ["an out-of-range mmr nearDuplicateThreshold", { mmr: { nearDuplicateThreshold: 0 } }],
    ["an invalid packing type", { packing: "on" }],
    ["an unknown packing key", { packing: { tau_min: 0.25 } }],
    ["an out-of-range packing tokenBudget", { packing: { tokenBudget: 100 } }],
    ["a non-integer packing tokenBudget", { packing: { tokenBudget: 1250.5 } }],
    ["an out-of-range packing tauMin", { packing: { tauMin: 0 } }],
    ["an out-of-range packing duplicateCosineThreshold", { packing: { duplicateCosineThreshold: 1.2 } }],
    ["an out-of-range packing anchorCount", { packing: { anchorCount: 0 } }],
    ["an invalid distinctSourceAnchors type", { distinctSourceAnchors: "on" }],
    ["an unknown distinctSourceAnchors key", { distinctSourceAnchors: { depth: 20 } }],
    ["a zero distinctSourceAnchors scanDepth", { distinctSourceAnchors: { scanDepth: 0 } }],
    ["a fractional distinctSourceAnchors scanDepth", { distinctSourceAnchors: { scanDepth: 2.5 } }],
    ["an oversized distinctSourceAnchors scanDepth", { distinctSourceAnchors: { scanDepth: 201 } }],
    ["a non-boolean packing windowToBudget", { packing: { windowToBudget: "yes" } }],
    ["a malformed anchor", { dates: { anchorDate: "2023-5-18" } }],
    ["an impossible calendar day", { dates: { anchorDate: "2023-02-30" } }],
    ["a missing anchor", { dates: {} }],
    ["a non-boolean/non-object multihop", { multihop: "yes" }],
    ["an unknown multihop key", { multihop: { decompse: true } }],
    ["a non-boolean multihop switch", { multihop: { bridgeHop: 1 } }],
    ["a fractional round count", { multihop: { maxExtraRounds: 1.5 } }],
    ["an invalid ppr type", { ppr: "on" }],
    ["an unknown ppr key", { ppr: { dmaping: 0.5 } }],
    ["an out-of-range ppr damping", { ppr: { damping: 1 } }],
    ["a negative ppr passageWeight", { ppr: { passageWeight: -0.01 } }],
    ["an out-of-range ppr topK", { ppr: { topK: 0 } }],
    ["an out-of-range ppr maxEntitySeeds", { ppr: { maxEntitySeeds: 21 } }],
    ["an out-of-range ppr synonymyThreshold", { ppr: { synonymyThreshold: 0 } }],
    ["an out-of-range ppr cooccurrenceCap", { ppr: { cooccurrenceCap: 201 } }],
    ["an invalid linkExpansion type", { linkExpansion: "on" }],
    ["an unknown linkExpansion key", { linkExpansion: { hops: 2 } }],
    ["an invalid queryHygiene type", { queryHygiene: "on" }],
    ["an unknown queryHygiene key", { queryHygiene: { stemming: true } }],
    ["a non-boolean queryHygiene tier", { queryHygiene: { frame: 1 } }],
    ["an out-of-range linkExpansion maxHops", { linkExpansion: { maxHops: 5 } }],
    ["an out-of-range linkExpansion hopDecay", { linkExpansion: { hopDecay: 1.1 } }],
    ["an out-of-range linkExpansion semanticThreshold", { linkExpansion: { semanticThreshold: 1.5 } }],
    ["an out-of-range linkExpansion semanticTopK", { linkExpansion: { semanticTopK: 21 } }],
    ["a non-positive linkExpansion temporalSigmaHours", { linkExpansion: { temporalSigmaHours: 0 } }],
    ["an out-of-range linkExpansion cooccurrenceCap", { linkExpansion: { cooccurrenceCap: 0 } }],
    ["an out-of-range linkExpansion maxLinksPerNode", { linkExpansion: { maxLinksPerNode: 201 } }],
  ])("rejects %s", (_label, config) => {
    expect(() => assertSotaWiringConfig(config)).toThrow();
  });

  it("sotaActive is false for an all-off config and true for any single switch", () => {
    expect(sotaActive({})).toBe(false);
    expect(sotaActive({ multihop: false })).toBe(false);
    expect(sotaActive({ ppr: false, linkExpansion: false })).toBe(false);
    expect(sotaActive({ bm25: false, exact: false, chunk: false, claim: false, entity: false, mmr: false, multihop: { decompose: false } })).toBe(false);
    for (const config of [
      { bm25: true }, { exact: true }, { dates: { anchorDate: "2023-05-18" } },
      { chunk: true }, { claim: true }, { entity: true }, { mmr: true }, { mmr: { lambda: 0.7 } },
      { packing: true }, { packing: { tauMin: 0.25 } },
      { multihop: { decompose: true } }, { multihop: { bridgeHop: true } }, { multihop: { graphDepth2: true } }, { multihop: true },
      { ppr: true }, { ppr: { damping: 0.5 } }, { linkExpansion: true }, { linkExpansion: { maxHops: 1 } },
    ]) {
      expect(sotaActive(config)).toBe(true);
    }
    expect(resolveMultihopConfig(true)).toEqual({ decompose: true, bridgeHop: true, graphDepth2: true });
    expect(resolveMultihopConfig(false)).toBeNull();
  });

  it("resolvePackingConfig expands true to Patch 5 defaults and keeps explicit overrides", () => {
    expect(resolvePackingConfig(undefined)).toBeNull();
    expect(resolvePackingConfig(false)).toBeNull();
    expect(resolvePackingConfig(true)).toEqual({
      tokenBudget: 1250, tauMin: 0.25, duplicateCosineThreshold: 0.88, anchorCount: 3,
    });
    expect(resolvePackingConfig({ tokenBudget: 900 })).toEqual({
      tokenBudget: 900, tauMin: 0.25, duplicateCosineThreshold: 0.88, anchorCount: 3,
    });
  });

  it("resolveDistinctSourceAnchorsConfig is null unless enabled and defaults the scan depth to 20", () => {
    expect(resolveDistinctSourceAnchorsConfig(undefined)).toBeNull();
    expect(resolveDistinctSourceAnchorsConfig(false)).toBeNull();
    expect(resolveDistinctSourceAnchorsConfig(true)).toEqual({ scanDepth: 20 });
    expect(resolveDistinctSourceAnchorsConfig({})).toEqual({ scanDepth: 20 });
    expect(resolveDistinctSourceAnchorsConfig({ scanDepth: 5 })).toEqual({ scanDepth: 5 });
    expect(assertSotaWiringConfig({ distinctSourceAnchors: { scanDepth: 40 } })).toEqual({ distinctSourceAnchors: { scanDepth: 40 } });
  });

  it("pickDistinctSourceAnchors takes the first unit per source inside the window, in rank order", () => {
    const source: Record<string, string | undefined> = { a: "s1", b: "s1", c: "s2", d: "s1", e: "s3", f: undefined, g: undefined };
    const pick = (ids: string[], overrides: Partial<Parameters<typeof pickDistinctSourceAnchors>[1]> = {}) =>
      pickDistinctSourceAnchors(ids, { count: 3, scanDepth: 20, sourceOf: (id) => source[id], eligible: () => true, ...overrides });
    expect(pick(["a", "b", "c", "d", "e"])).toEqual(["a", "c", "e"]);
    expect(pick(["a", "b", "c", "d", "e"], { scanDepth: 2 })).toEqual(["a"]);
    expect(pick(["a", "b", "c", "d", "e"], { count: 2 })).toEqual(["a", "c"]);
    expect(pick(["a", "b"], { count: 3 })).toEqual(["a"]);
    // Unsourced units never collapse into one another.
    expect(pick(["f", "g", "a"])).toEqual(["f", "g", "a"]);
    // The eligibility filter (stub guard) skips a unit without consuming its source.
    expect(pick(["a", "b", "c"], { eligible: (id) => id !== "a" })).toEqual(["b", "c"]);
    expect(pick([])).toEqual([]);
  });

  it("resolvePackingConfig carries windowToBudget only when it was set", () => {
    expect(resolvePackingConfig({ windowToBudget: true })).toEqual({
      tokenBudget: 1250, tauMin: 0.25, duplicateCosineThreshold: 0.88, anchorCount: 3, windowToBudget: true,
    });
    expect(resolvePackingConfig({ windowToBudget: false })).toMatchObject({ windowToBudget: false });
    expect(resolvePackingConfig({})).not.toHaveProperty("windowToBudget");
    expect(resolvePackingConfig(true)).not.toHaveProperty("windowToBudget");
  });

  it("resolves ppr and linkExpansion defaults (d=0.5, w_p=0.05, wp=0.05; maxHops=2, hopDecay=0.5)", () => {
    expect(resolvePprConfig(undefined)).toBeNull();
    expect(resolvePprConfig(false)).toBeNull();
    expect(resolvePprConfig(true)).toEqual({
      damping: 0.5, passageWeight: 0.05, topK: 50, maxEntitySeeds: 5, synonymyThreshold: 0.8, cooccurrenceCap: 50,
    });
    expect(resolvePprConfig({ damping: 0.25 })).toMatchObject({ damping: 0.25, passageWeight: 0.05 });
    expect(resolveLinkExpansionConfig(undefined)).toBeNull();
    expect(resolveLinkExpansionConfig(false)).toBeNull();
    expect(resolveLinkExpansionConfig(true)).toEqual({
      maxHops: 2, hopDecay: 0.5, semanticThreshold: 0.7, semanticTopK: 5, temporalSigmaHours: 168, cooccurrenceCap: 50, maxLinksPerNode: 50,
    });
    expect(resolveLinkExpansionConfig({ maxHops: 1 })).toMatchObject({ maxHops: 1, hopDecay: 0.5 });
  });

  it("sotaNeedsPool is only true for the switches that read unit text", () => {
    expect(sotaNeedsPool({ multihop: { decompose: true, graphDepth2: true } })).toBe(false);
    expect(sotaNeedsPool({ mmr: true })).toBe(false);
    expect(sotaNeedsPool({ packing: true })).toBe(false);
    expect(sotaNeedsPool({ multihop: false })).toBe(false);
    expect(sotaNeedsPool({ multihop: true })).toBe(true);
    expect(sotaNeedsPool({ bm25: true })).toBe(true);
    expect(sotaNeedsPool({ chunk: true })).toBe(true);
    expect(sotaNeedsPool({ claim: true })).toBe(true);
    expect(sotaNeedsPool({ entity: true })).toBe(true);
    expect(sotaNeedsPool({ multihop: { bridgeHop: true } })).toBe(true);
    expect(sotaNeedsPool({ ppr: true })).toBe(true);
    expect(sotaNeedsPool({ ppr: { damping: 0.5 } })).toBe(true);
    expect(sotaNeedsPool({ linkExpansion: true })).toBe(true);
    expect(sotaNeedsPool({ linkExpansion: { maxHops: 1 } })).toBe(true);
  });
});

describe("bm25List figure-label shaping", () => {
  const prose = (id: string, text: string) => ({ id, text });
  const sheet = { id: "sheet", text: "FIG. 1 10 12 14 16 18 20 22 24 26 28 30 32" };
  const body = [
    prose("body1", "The brake pedal acts on the master cylinder through a rod in the brake system of the vehicle"),
    prose("body2", "The brake pedal is depressed by the driver and the master cylinder pressure rises"),
    prose("body3", "The wheels are fitted with brake units described in the specification"),
  ];
  const tokens = ["brake", "pedal", "master", "cylinder"];
  const figureQuestion = "In FIG. 1, what numerals label the brake pedal and master cylinder?";

  it("without figureQuestion the scoring is exactly the legacy scoring (a numeral-only sheet matches nothing)", () => {
    const units = [sheet, ...body];
    expect(bm25List(tokens, units, false, undefined, undefined)).toEqual(bm25List(tokens, units));
    expect(bm25List(tokens, units).find((entry) => entry.id === "sheet")).toBeUndefined();
  });

  it("a figure label in the question makes the numeral-dense drawing sheet that carries it retrievable, ranked first", () => {
    const list = bm25List(tokens, [sheet, ...body], false, undefined, figureQuestion);
    expect(list[0]).toEqual({ id: "sheet", rank: 1 });
    expect(list.map((entry) => entry.id)).toEqual(expect.arrayContaining(["body1", "body2"]));
  });

  it("does not promote a sheet that carries a different figure, nor a prose unit that merely cites the figure", () => {
    const otherSheet = { id: "other", text: "FIG. 2 10 12 14 16 18 20 22 24 26 28 30 32" };
    const citing = prose("citing", "As shown in FIG. 1 the brake pedal and the master cylinder are joined");
    const units = [otherSheet, citing, ...body];
    const list = bm25List(tokens, units, false, undefined, figureQuestion);
    expect(list.find((entry) => entry.id === "other")).toBeUndefined();
    // The citing prose unit gets no sheet bonus: relative to the other prose units it keeps the order it had without figure terms.
    const proseOrder = (ranked: Array<{ id: string }>) => ranked.map((entry) => entry.id).filter((id) => id !== "other");
    expect(proseOrder(list)).toEqual(proseOrder(bm25List(tokens, units)));
  });

  it("a question without a figure label is unaffected by figureQuestion", () => {
    const units = [sheet, ...body];
    expect(bm25List(["brake", "pedal"], units, false, undefined, "What does the brake pedal act on?")).toEqual(bm25List(["brake", "pedal"], units));
  });
});

describe("bm25List", () => {
  const units = [
    { id: "a", text: "alpha beta gamma delta epsilon zeta eta theta" },
    { id: "b", text: "rarity rarity filler" },
    { id: "c", text: "alpha only" },
  ];

  it("ranks the unit with the rare repeated term first and omits units that match nothing", () => {
    expect(bm25List(["rarity", "alpha"], units).map((entry) => entry.id)).toEqual(["b", "c", "a"]);
    expect(bm25List(["zzzmissing"], units)).toEqual([]);
  });

  it("is deterministic on ties (id order) and gives 1-based consecutive ranks", () => {
    const tied = [{ id: "y", text: "same words here" }, { id: "x", text: "same words here" }];
    expect(bm25List(["same"], tied)).toEqual([{ id: "x", rank: 1 }, { id: "y", rank: 2 }]);
  });

  it("returns empty for no terms or no units instead of throwing", () => {
    expect(bm25List([], units)).toEqual([]);
    expect(bm25List(["alpha"], [])).toEqual([]);
  });

  it("prefers the shorter document for the same term frequency (length normalisation)", () => {
    const list = bm25List(["needle"], [{ id: "long", text: `needle ${"pad ".repeat(60)}` }, { id: "short", text: "needle pad" }]);
    expect(list.map((entry) => entry.id)).toEqual(["short", "long"]);
  });

  it("locomo_c00_q003 golden: ranks D2:8 ('Researching') #1 above 'did' distractors", () => {
    const queryTokens = expandedTokens("What did Caroline research?");
    const pool = [
      { id: "D2:8", text: "D2:8 Caroline: Researching adoption agencies — it's been a dream to have a family and give a loving home to kids who need it." },
      { id: "D18:17", text: "D18:17 Melanie: Thanks, Caroline! Yup, we just did it yesterday!" },
      { id: "D18:18", text: "D18:18 Caroline: That sounds awesome, glad you did that!" },
    ];
    const ranked = bm25List(queryTokens, pool);
    expect(ranked[0]?.id).toBe("D2:8");
  });

  it("falls back safely when query consists solely of BM25 stopwords", () => {
    const list = bm25List(["is", "it"], [
      { id: "u1", text: "it is confirmed" },
      { id: "u2", text: "nothing matches" },
    ]);
    expect(list.map((entry) => entry.id)).toEqual(["u1"]);
  });
});

describe("exactList", () => {
  const units = [
    { id: "n1", text: "The committee met 3 times." },
    { id: "n2", text: "The committee met 30 times." },
    { id: "n3", text: "Caroline Smith presented, then Smith Caroline left." },
    { id: "n4", text: "Nothing relevant." },
  ];

  it("matches a 1-digit number that the lexical tokenizer drops, and not a longer number containing it", () => {
    const plan = extractExactTerms("How many times did the committee meet in 3 sessions?");
    expect(plan.terms).toContain("3");
    expect(exactList(plan, units).map((entry) => entry.id)).toEqual(["n1"]);
  });

  it("requires a multi-word name to be adjacent and in order", () => {
    const plan = extractExactTerms("What did Caroline Smith present?");
    expect(plan.phrases).toContain("caroline smith");
    expect(exactList(plan, units).map((entry) => entry.id)).toEqual(["n3"]);
    expect(exactList({ terms: [], phrases: ["smith caroline smith"] }, units)).toEqual([]);
  });

  it("a question with no exact material yields an empty list, never a guess", () => {
    expect(exactList(extractExactTerms("what happened here"), units)).toEqual([]);
  });

  it("emits an FY year as an exact term, so a year-bearing unit outranks phrase-only units", () => {
    const qc03 = extractExactTerms("What is the FY2019 fixed asset turnover ratio for Activision Blizzard?");
    expect(qc03).toEqual({ terms: ["2019"], phrases: ["activision blizzard"] });
    expect(exactList(qc03, [
      { id: "phrase-only", text: "Activision Blizzard, Inc. overview." },
      { id: "with-year", text: "Activision Blizzard, Inc. At December 31, 2019 and 2018" },
    ]).map((entry) => entry.id)).toEqual(["with-year", "phrase-only"]);

    const qd02 = extractExactTerms("What drove gross margin change as of FY2022 for JnJ?");
    expect(qd02).toEqual({ terms: ["2022"], phrases: [] });
    expect(exactList(qd02, [
      { id: "other-year", text: "Cost of products sold in 2021." },
      { id: "gold-page", text: "Cost of products sold increased as a percent to sales driven by: fiscal years 2022 and 2021." },
    ]).map((entry) => entry.id)).toEqual(["gold-page"]);
  });
});

describe("dateChannel", () => {
  const units = [
    { id: "d1", text: "On 2023-05-17 they went hiking." },
    { id: "d2", text: "On 2023-05-10 they stayed home." },
    { id: "d3", text: "On 2023-05-17 they also cooked." },
    { id: "d4", text: "No date at all." },
  ];

  it("resolves 'yesterday' against the anchor and lists units mentioning that day, best lexical rank first", () => {
    const channel = dateChannel("What did they do yesterday?", "2023-05-18", units, new Map([["d3", 1], ["d1", 2]]));
    expect(channel.matchedUnitIds).toEqual(["d3", "d1"]);
    expect(channel.list).toEqual([{ id: "d3", rank: 1 }, { id: "d1", rank: 2 }]);
    expect(channel.ranges.map((range) => range.matchedText)).toEqual(["yesterday"]);
    expect(channel.mode).toBe("range");
    expect(channel.weight).toBe(0.5);
  });

  it("no resolved range and no temporal intent = empty list (today's behaviour)", () => {
    const none1 = dateChannel("What did they do?", "2023-05-18", units, new Map());
    expect(none1.list).toEqual([]);
    expect(none1.mode).toBe("none");
    expect(none1.weight).toBe(0);
    const none2 = dateChannel("What happened in 3 days?", "2023-05-18", units, new Map());
    expect(none2.list).toEqual([]);
    expect(none2.mode).toBe("none");
  });

  it("matches annotated ISO ranges and reference-date-resolved relative expressions in range mode", () => {
    const rangeUnits = [
      { id: "annotated", text: "I bought 2 guitars last week [2023-05-08..2023-05-14]." },
      { id: "inline-ref", text: "## Session 1 - 1:56 pm on 11 May, 2023\nD1:2 Melanie: I went to the clinic yesterday." },
      { id: "explicit-ref", text: "I went running yesterday.", referenceDate: "2023-05-11" },
      { id: "miss", text: "No dates here." },
    ];
    const channel = dateChannel("What happened on 2023-05-10?", "2023-05-18", rangeUnits, new Map([["explicit-ref", 1], ["inline-ref", 2], ["annotated", 3]]));
    expect(channel.mode).toBe("range");
    expect(channel.matchedUnitIds).toEqual(["explicit-ref", "inline-ref", "annotated"]);
  });

  it("temporal-intent question with no explicit date range nudges dated units additively (mode='intent', weight=0.25)", () => {
    const channel = dateChannel(
      "When did they go hiking?",
      "2023-05-18",
      units,
      new Map([["d4", 1], ["d2", 2], ["d1", 3], ["d3", 4]]),
    );
    expect(channel.mode).toBe("intent");
    expect(channel.temporalIntent).toBe(true);
    expect(channel.weight).toBe(0.25);
    expect(channel.ranges).toEqual([]);
    // Only dated units enter the additive intent list, preserving lexical rank order (undated d4 is never filtered out of base lists)
    expect(channel.matchedUnitIds).toEqual(["d2", "d1", "d3"]);
  });

  it("locomo_c07_q000 month-year question enters range mode and matches January 2023 units", () => {
    const question = "What kind of project was Jolene working on in the beginning of January 2023?";
    const locomoUnits = [
      { id: "j-month", text: "Jolene is working on a robotics project in January 2023." },
      { id: "j-day", text: "## Session 1 - 10 January 2023\nJolene: I am designing a new website for the project." },
      { id: "j-relative", text: "Jolene: I started the garden project yesterday.", referenceDate: "2023-01-04" },
      { id: "j-february", text: "On 2023-02-02 Jolene worked on a different project." },
      { id: "j-undated", text: "Jolene likes jazz." },
    ];
    const channel = dateChannel(
      question,
      "2023-02-01",
      locomoUnits,
      new Map([["j-february", 1], ["j-undated", 2], ["j-month", 3], ["j-day", 4], ["j-relative", 5]]),
    );
    expect(channel.mode).toBe("range");
    expect(channel.temporalIntent).toBe(true);
    expect(channel.weight).toBe(0.5);
    expect(channel.ranges).toEqual([
      { start: "2023-01-01", endExclusive: "2023-02-01", granularity: "month", matchedText: "January 2023", kind: "absolute" },
    ]);
    expect(channel.matchedUnitIds).toEqual(["j-month", "j-day", "j-relative"]);
    expect(channel.list).toEqual([
      { id: "j-month", rank: 1 },
      { id: "j-day", rank: 2 },
      { id: "j-relative", rank: 3 },
    ]);
  });

  it("Korean temporal-intent question also triggers additive dated-unit nudge", () => {
    const channel = dateChannel("언제 등산 갔어?", "2023-05-18", units, new Map([["d1", 1]]));
    expect(channel.mode).toBe("intent");
    expect(channel.matchedUnitIds[0]).toBe("d1");
  });

  it("an unranked unit sorts after every ranked one, then by id", () => {
    expect(dateChannel("yesterday", "2023-05-18", units, new Map([["d3", 5]])).matchedUnitIds).toEqual(["d3", "d1"]);
  });

  it("a malformed anchor throws, it never defaults to today", () => {
    expect(() => dateChannel("yesterday", "not-a-date", units, new Map())).toThrow();
  });
});

describe("boostTitleMentions", () => {
  it("promotes once from frozen anchors within the first thirty", () => {
    const units = Array.from({ length: 31 }, (_, i) => ({
      id: String(i),
      text: ["# Alpha\nAlpha DELTA Delta Echo Cat", "Delta", "Neutral",
        "# Delta\nFoxtrot", "# Foxtrot\nbody", "# Cat\nbody",
        "# Echo\nbody\n# Other\nbody"][i] ?? (i === 30 ? "# Echo\nbody" : ""),
    }));
    const ranked = units.map(({ id }, i) => ({ id, score: 40 - i }));
    const result = boostTitleMentions(ranked, units);
    expect(result).toEqual([{ id: "3", score: 55.5 }, ...ranked.filter(x => x.id !== "3")]);
    expect(ranked[3]?.score).toBe(37);
  });

  it("requires explicit opt-in and preserves ID tie order by default", () => {
    const units = [
      { id: "a", text: "# Alpha\nquery Delta" },
      { id: "b", text: "# Delta\nquery other" },
    ];
    expect(bm25List(["query"], units)[0]?.id).toBe("a");
    const config = assertSotaWiringConfig({ bm25: true, titleMention: true });
    expect(bm25List(["query"], units, config.titleMention)[0]?.id).toBe("b");
    expect(() => assertSotaWiringConfig({ titleMention: 1 })).toThrow();
  });
});

describe("sourceOne (Source 1 shaping, default OFF)", () => {
  it("accepts true, false and each documented key, and is inert unless a key is true", () => {
    for (const sourceOne of [true, false, {}, { roleAware: true }, { frameStrip: true }, { roleAware: true, frameStrip: false }]) {
      expect(assertSotaWiringConfig({ sourceOne })).toEqual({ sourceOne });
    }
    expect(resolveSourceOneConfig(undefined)).toBeNull();
    expect(resolveSourceOneConfig(false)).toBeNull();
    expect(resolveSourceOneConfig({})).toBeNull();
    expect(resolveSourceOneConfig({ roleAware: false, frameStrip: false })).toBeNull();
    expect(resolveSourceOneConfig(true)).toEqual({ roleAware: true, frameStrip: true });
    expect(resolveSourceOneConfig({ roleAware: true })).toEqual({ roleAware: true, frameStrip: false });
    expect(resolveSourceOneConfig({ frameStrip: true })).toEqual({ roleAware: false, frameStrip: true });
  });

  it.each([
    ["a string", { sourceOne: "on" }],
    ["null", { sourceOne: null }],
    ["an array", { sourceOne: [] }],
    ["an unknown key (a typo would measure the wrong arm)", { sourceOne: { roleaware: true } }],
    ["a non-boolean roleAware", { sourceOne: { roleAware: 1 } }],
    ["a non-boolean frameStrip", { sourceOne: { frameStrip: "yes" } }],
  ])("rejects %s", (_label, config) => {
    expect(() => assertSotaWiringConfig(config)).toThrow();
  });

  it("sotaActive is true only when a key is on; sotaNeedsPool only for roleAware (it reads unit text)", () => {
    for (const sourceOne of [undefined, false, {}, { roleAware: false, frameStrip: false }]) {
      expect(sotaActive({ sourceOne })).toBe(false);
      expect(sotaNeedsPool({ sourceOne })).toBe(false);
    }
    for (const sourceOne of [true, { roleAware: true }, { frameStrip: true }]) expect(sotaActive({ sourceOne })).toBe(true);
    expect(sotaNeedsPool({ sourceOne: true })).toBe(true);
    expect(sotaNeedsPool({ sourceOne: { roleAware: true } })).toBe(true);
    expect(sotaNeedsPool({ sourceOne: { frameStrip: true } })).toBe(false);
  });
});

describe("queryHygiene switch", () => {
  it("is OFF by default and resolves true to the default tiers, objects as overrides on them", () => {
    expect(resolveQueryHygieneConfig(undefined)).toBeNull();
    expect(resolveQueryHygieneConfig(false)).toBeNull();
    expect(resolveQueryHygieneConfig(true)).toEqual(QUERY_HYGIENE_DEFAULT);
    expect(resolveQueryHygieneConfig({ temporal: true })).toEqual({ ...QUERY_HYGIENE_DEFAULT, temporal: true });
    expect(sotaActive({})).toBe(false);
    expect(sotaActive({ queryHygiene: false })).toBe(false);
    expect(sotaActive({ queryHygiene: true })).toBe(true);
    expect(sotaActive({ queryHygiene: { temporal: true } })).toBe(true);
  });

  it("needs no pool: it only rewrites the lexical query", () => {
    expect(sotaNeedsPool({ queryHygiene: true })).toBe(false);
    expect(assertSotaWiringConfig({ queryHygiene: { stop: true, variants: false } })).toEqual({ queryHygiene: { stop: true, variants: false } });
  });
});

describe("sessionChannels switch", () => {
  it("is OFF by default: absent, false and an object that switches every tier off resolve to null and leave sota inactive", () => {
    expect(resolveSessionChannelsConfig(undefined)).toBeNull();
    expect(resolveSessionChannelsConfig(false)).toBeNull();
    expect(resolveSessionChannelsConfig({ aggregate: false, hop: false, evidence: false })).toBeNull();
    expect(sotaActive({})).toBe(false);
    expect(sotaActive({ sessionChannels: false })).toBe(false);
    expect(sotaActive({ sessionChannels: { aggregate: false, hop: false, evidence: false } })).toBe(false);
  });

  it("true is R2 + R3 + R4 with R5 (depth) off; an object overrides single tiers and limits", () => {
    expect(resolveSessionChannelsConfig(true)).toEqual(SESSION_CHANNELS_DEFAULT);
    expect(SESSION_CHANNELS_DEFAULT).toMatchObject({ aggregate: true, hop: true, evidence: true, depth: false });
    expect(resolveSessionChannelsConfig({ depth: true, hopSeeds: 4 })).toEqual({ ...SESSION_CHANNELS_DEFAULT, depth: true, hopSeeds: 4 });
    expect(resolveSessionChannelsConfig({ aggregate: false, hop: false, evidence: false, depth: true })).toMatchObject({ depth: true });
    expect(sotaActive({ sessionChannels: true })).toBe(true);
    expect(sotaActive({ sessionChannels: { depth: true } })).toBe(true);
  });

  it("only R2 and R3 need the hydrated pool; R4 and R5 work on the units the pipeline hydrates anyway", () => {
    expect(sotaNeedsPool({ sessionChannels: true })).toBe(true);
    expect(sotaNeedsPool({ sessionChannels: { aggregate: true, hop: false, evidence: false } })).toBe(true);
    expect(sotaNeedsPool({ sessionChannels: { hop: true, aggregate: false, evidence: false } })).toBe(true);
    expect(sotaNeedsPool({ sessionChannels: { aggregate: false, hop: false, evidence: true } })).toBe(false);
    expect(sotaNeedsPool({ sessionChannels: { aggregate: false, hop: false, evidence: false, depth: true } })).toBe(false);
  });

  it("accepts documented shapes and fails closed on malformed ones", () => {
    const full = { sessionChannels: { aggregate: true, hop: false, evidence: true, depth: true, sessionLimit: 10, hopSeeds: 2, hopBoost: 0.4, windowSessions: 3 } };
    expect(assertSotaWiringConfig(full)).toEqual(full);
    expect(assertSotaWiringConfig({ sessionChannels: true })).toEqual({ sessionChannels: true });
    for (const bad of [
      { sessionChannels: "on" },
      { sessionChannels: null },
      { sessionChannels: [] },
      { sessionChannels: { rerank: true } },
      { sessionChannels: { hop: 1 } },
      { sessionChannels: { sessionLimit: 0 } },
      { sessionChannels: { sessionLimit: 101 } },
      { sessionChannels: { hopSeeds: 11 } },
      { sessionChannels: { hopSeeds: 1.5 } },
      { sessionChannels: { hopBoost: -0.1 } },
      { sessionChannels: { hopBoost: 1.5 } },
      { sessionChannels: { hopBoost: "0.2" } },
      { sessionChannels: { hopBoost: Number.NaN } },
      { sessionChannels: { windowSessions: 21 } },
      { sessionChannels: { windowSessions: "5" } },
    ]) expect(() => assertSotaWiringConfig(bad)).toThrow();
  });

  it("registers the R2 RRF weight at 0.5; R3 (hop) is an additive boost, not an RRF list, so it has no fusion weight", () => {
    expect(SOTA_FUSION_WEIGHTS.session).toBe(0.5);
    expect("sessionHop" in SOTA_FUSION_WEIGHTS).toBe(false);
    expect(resolveSessionChannelsConfig({ hopBoost: 0.4 })?.hopBoost).toBe(0.4);
    expect(resolveSessionChannelsConfig(true)?.hopBoost).toBe(SESSION_CHANNELS_DEFAULT.hopBoost);
  });
});

describe("linkTitleMentions (opt-in titleLink)", () => {
  const rank = (ids: string[], top = 10) => ids.map((id, i) => ({ id, score: top - i }));
  const order = (list: readonly { id: string }[]) => list.map((entry) => entry.id);

  it("promotes a low-ranked unit whose title an anchor names, additively (0.75 x best anchor score)", () => {
    const units = [
      { id: "a", text: "# Alpha Film\nDirected by Bruno Marsh in 1950." },
      { id: "n1", text: "filler one" }, { id: "n2", text: "filler two" }, { id: "n3", text: "filler three" },
      { id: "b", text: "# Bruno Marsh\nA director." },
    ];
    const ranked = rank(["a", "n1", "n2", "n3", "b"]);
    const result = linkTitleMentions(ranked, units, "who is the director of the film");
    expect(result.find((entry) => entry.id === "b")).toEqual({ id: "b", score: 6 + 0.75 * 10 });
    expect(result.find((entry) => entry.id === "a")).toEqual({ id: "a", score: 10 });
    expect(order(result)).toEqual(["b", "a", "n1", "n2", "n3"]);
    expect(ranked[4]).toEqual({ id: "b", score: 6 });
  });

  it("matches a title with its trailing parenthetical suffix removed, and hyphen / period / apostrophe titles at word boundaries", () => {
    const units = [
      { id: "a", text: "# Anchor\nThe Polish-Russian War, St. Louis and King's Landing all appear." },
      { id: "x1", text: "x" }, { id: "x2", text: "x" }, { id: "x3", text: "x" },
      { id: "p", text: "# Polish-Russian War (film)\nbody" },
      { id: "s", text: "# St. Louis\nbody" },
      { id: "k", text: "# King's Landing\nbody" },
    ];
    const result = linkTitleMentions(rank(["a", "x1", "x2", "x3", "p", "s", "k"]), units, "q");
    expect(order(result)).toEqual(["p", "s", "k", "a", "x1", "x2", "x3"]);
  });

  it("never matches a title inside a longer word (word boundaries, not substring)", () => {
    const units = [
      { id: "a", text: "# Anchor\nThe catalogue and the scatter plot." },
      { id: "x1", text: "x" }, { id: "x2", text: "x" }, { id: "x3", text: "x" },
      { id: "c", text: "# Cats\nbody" },
      { id: "cat", text: "# Catalog\nbody" },
    ];
    const ranked = rank(["a", "x1", "x2", "x3", "c", "cat"]);
    expect(linkTitleMentions(ranked, units, "q")).toEqual(ranked);
  });

  it("boosts a unit whose title the question names (x2) before anchors are frozen", () => {
    const units = [
      { id: "a", text: "# Top\nnothing relevant" },
      { id: "b", text: "# Second\nnothing relevant" },
      { id: "c", text: "# Third\nnothing relevant" },
      { id: "d", text: "# Ridley Scott\nbody" },
    ];
    const result = linkTitleMentions(rank(["a", "b", "c", "d"], 10), units, "Which films did Ridley Scott direct?");
    expect(result[0]).toEqual({ id: "d", score: 7 * 2 });
    expect(order(result)).toEqual(["d", "a", "b", "c"]);
  });

  it("anchors are chosen after the query-title boost, so a boosted unit can link on", () => {
    const units = [
      { id: "a", text: "# Alpha\nnothing" }, { id: "b", text: "# Bravo\nnothing" }, { id: "c", text: "# Charlie\nnothing" },
      { id: "q", text: "# Question Subject\nMentions Hidden Bridge here." },
      { id: "h", text: "# Hidden Bridge\nbody" },
    ];
    const ranked = [{ id: "a", score: 10 }, { id: "b", score: 9 }, { id: "c", score: 8 }, { id: "q", score: 5 }, { id: "h", score: 1 }];
    const result = linkTitleMentions(ranked, units, "tell me about question subject");
    expect(result.find((entry) => entry.id === "q")).toEqual({ id: "q", score: 10 });
    expect(result.find((entry) => entry.id === "h")?.score).toBeCloseTo(1 + 0.75 * 10, 10);
  });

  it("never promotes a unit that did not score (the bm25List score>0 contract)", () => {
    const units = [
      { id: "a", text: "# Anchor\nMentions Ghost Unit." },
      { id: "ghost", text: "# Ghost Unit\nbody" },
    ];
    expect(order(linkTitleMentions(rank(["a"]), units, "Ghost Unit?"))).toEqual(["a"]);
  });

  it("excludes self links and units with the same normalized title; titles under 4 characters never match", () => {
    const units = [
      { id: "a", text: "# Echo Valley (film)\nEcho Valley is a film. Also Echo Valley (band) and Zed." },
      { id: "x1", text: "x" }, { id: "x2", text: "x" }, { id: "x3", text: "x" },
      { id: "dup", text: "# Echo Valley (band)\nbody" },
      { id: "zed", text: "# Zed\nbody" },
    ];
    const ranked = rank(["a", "x1", "x2", "x3", "dup", "zed"]);
    expect(linkTitleMentions(ranked, units, "q")).toEqual(ranked);
  });

  it("ignores a multi-heading unit as title source, as link source, and as question match", () => {
    const units = [
      { id: "multi", text: "# Delta Force\nintro\n# Mentions\nSee Target Page." },
      { id: "x1", text: "x" }, { id: "x2", text: "x" },
      { id: "t", text: "# Target Page\nbody" },
      { id: "x3", text: "x" },
    ];
    const ranked = rank(["multi", "x1", "x2", "t", "x3"]);
    expect(linkTitleMentions(ranked, units, "Delta Force?")).toEqual(ranked);
  });

  it("does not link generic one-word titles that head many units of a large pool", () => {
    const filler = Array.from({ length: 48 }, (_, i) => ({ id: `f${i}`, text: `# Section ${i}\nOverview of revenue lines.` }));
    const units = [
      { id: "a", text: "# Anchor\nRevenue grew." },
      ...filler,
      { id: "rev", text: "# Revenue\nbody" },
    ];
    const ranked = rank(["a", ...filler.map((f) => f.id), "rev"], 100);
    expect(linkTitleMentions(ranked, units, "q")).toEqual(ranked);
  });

  it("is deterministic: score ties break on id, and repeated calls agree", () => {
    const units = [{ id: "b", text: "# Bee\nx" }, { id: "a", text: "# Ant\nx" }, { id: "c", text: "# Cow\nx" }];
    const ranked = [{ id: "b", score: 1 }, { id: "c", score: 1 }, { id: "a", score: 1 }];
    const first = linkTitleMentions(ranked, units, "q");
    expect(order(first)).toEqual(["a", "b", "c"]);
    expect(linkTitleMentions(ranked, units, "q")).toEqual(first);
  });

  it("empty ranking and a pool with no titles return the input order", () => {
    expect(linkTitleMentions([], [{ id: "a", text: "# Alpha Beta\nx" }], "Alpha Beta")).toEqual([]);
    const ranked = [{ id: "b", score: 2 }, { id: "a", score: 1 }];
    expect(linkTitleMentions(ranked, [{ id: "a", text: "plain a" }, { id: "b", text: "plain b" }], "q")).toEqual(ranked);
  });
});

describe("titleLink flag wiring", () => {
  const units = [
    { id: "a", text: "# Alpha Film\nquery query query. Directed by Bruno Marsh." },
    { id: "m1", text: "query one" }, { id: "m2", text: "query two" }, { id: "m3", text: "query three" },
    { id: "b", text: `# Bruno Marsh\nquery once ${"filler ".repeat(60)}` },
  ];
  const strip = (list: readonly { id: string }[]) => list.map((entry) => entry.id);

  it("is accepted, must be boolean, is default OFF and does not by itself activate any channel", () => {
    expect(assertSotaWiringConfig({ bm25: true, titleLink: true }).titleLink).toBe(true);
    expect(() => assertSotaWiringConfig({ titleLink: "yes" })).toThrow(/titleLink must be a boolean/);
    expect(assertSotaWiringConfig({ bm25: true }).titleLink).toBeUndefined();
    expect(sotaActive({ titleLink: true })).toBe(false);
    expect(sotaNeedsPool({ titleLink: true })).toBe(false);
  });

  it("OFF (omitted, false, or undefined) is identical to the existing BM25 list", () => {
    const base = bm25List(["query"], units);
    expect(bm25List(["query"], units, false, undefined)).toEqual(base);
    expect(bm25List(["query"], units, true, undefined)).toEqual(bm25List(["query"], units, true));
  });

  it("ON promotes the bridge unit; titleMention alone does not, and titleLink wins when both are set", () => {
    const base = strip(bm25List(["query"], units));
    expect(base.indexOf("b")).toBeGreaterThan(1);
    const mention = strip(bm25List(["query"], units, true));
    expect(mention.indexOf("b")).toBeGreaterThan(1);
    expect(mention).toEqual(base);
    const link = bm25List(["query"], units, false, { question: "query about the alpha film" });
    expect(strip(link).slice(0, 2)).toEqual(["a", "b"]);
    expect(bm25List(["query"], units, true, { question: "query about the alpha film" })).toEqual(link);
    expect(link.map((entry) => entry.rank)).toEqual([1, 2, 3, 4, 5]);
  });
});

describe("oneUnitPerSession (final selection rule, default OFF)", () => {
  it("accepts a boolean and nothing else", () => {
    for (const oneUnitPerSession of [true, false]) expect(assertSotaWiringConfig({ oneUnitPerSession })).toEqual({ oneUnitPerSession });
    for (const bad of ["on", 1, null, {}, []]) expect(() => assertSotaWiringConfig({ oneUnitPerSession: bad })).toThrow(/oneUnitPerSession must be a boolean/);
  });

  it("a typo of the key fails closed instead of silently measuring the base arm", () => {
    expect(() => assertSotaWiringConfig({ oneUnitPerSessions: true })).toThrow(/unknown key oneUnitPerSessions/);
  });

  it("sotaActive only when true; it reads no unit text, so sotaNeedsPool stays false", () => {
    for (const oneUnitPerSession of [undefined, false]) expect(sotaActive({ oneUnitPerSession })).toBe(false);
    expect(sotaActive({ oneUnitPerSession: true })).toBe(true);
    expect(sotaNeedsPool({ oneUnitPerSession: true })).toBe(false);
  });
});

describe("rerankerFusion (policy rrf1, default OFF, only with oneUnitPerSession)", () => {
  it("resolves to null when absent or false, and to the measured depth 30 for true or an empty object", () => {
    expect(resolveRerankerFusionConfig(undefined)).toBeNull();
    expect(resolveRerankerFusionConfig(false)).toBeNull();
    expect(resolveRerankerFusionConfig(true)).toEqual({ depth: 30 });
    expect(resolveRerankerFusionConfig({})).toEqual({ depth: 30 });
    expect(resolveRerankerFusionConfig({ depth: 20 })).toEqual({ depth: 20 });
  });

  it("accepts a boolean or { depth } next to oneUnitPerSession: true", () => {
    for (const rerankerFusion of [true, false, {}, { depth: 2 }, { depth: 30 }, { depth: 200 }]) {
      expect(assertSotaWiringConfig({ oneUnitPerSession: true, rerankerFusion })).toEqual({ oneUnitPerSession: true, rerankerFusion });
    }
  });

  it("rerankerFusion: false needs no oneUnitPerSession; any enabled form without it fails closed", () => {
    expect(assertSotaWiringConfig({ rerankerFusion: false })).toEqual({ rerankerFusion: false });
    for (const rerankerFusion of [true, {}, { depth: 10 }]) {
      for (const rest of [{}, { oneUnitPerSession: false }]) {
        expect(() => assertSotaWiringConfig({ ...rest, rerankerFusion })).toThrow(/rerankerFusion requires oneUnitPerSession: true/);
      }
    }
  });

  it("rejects malformed values and unknown keys instead of silently measuring another arm", () => {
    for (const bad of ["rrf1", 1, null, []]) {
      expect(() => assertSotaWiringConfig({ oneUnitPerSession: true, rerankerFusion: bad })).toThrow(/rerankerFusion must be a boolean or an object/);
    }
    expect(() => assertSotaWiringConfig({ oneUnitPerSession: true, rerankerFusion: { policy: "rrf2" } })).toThrow(/rerankerFusion: unknown key policy/);
    for (const depth of [1, 0, -5, 201, 2.5, "30", Number.NaN]) {
      expect(() => assertSotaWiringConfig({ oneUnitPerSession: true, rerankerFusion: { depth } })).toThrow(/depth must be an integer between 2 and 200/);
    }
    expect(() => assertSotaWiringConfig({ oneUnitPerSession: true, rerankerFusions: true })).toThrow(/unknown key rerankerFusions/);
  });

  it("is not a switch of its own: it neither activates the arm nor needs the hydrated pool", () => {
    expect(sotaActive({ rerankerFusion: true })).toBe(false);
    expect(sotaNeedsPool({ oneUnitPerSession: true, rerankerFusion: true })).toBe(false);
  });
});

describe("bm25List statement-title boost", () => {
  const units = [
    { id: "title", text: "Consolidated Balance Shee t\n(In millions)" },
    { id: "prose", text: "balance sheets financial position property balance sheets financial position property" },
    { id: "toc", text: "Consolidated Balance Sheets | 62\nConsolidated Statements of Cash Flows | 64" },
    { id: "income", text: "Consolidated Statements of Operations\nproperty" },
  ];
  const query = ["property", "balance", "sheets", "financial", "position"];
  const named = ["balance", "sheets", "financial", "position"];
  const run = (statementTokens?: readonly string[]) => bm25List(query, units, false, undefined, undefined, statementTokens);
  const order = (list: ReturnType<typeof run>) => list.map((entry) => entry.id);

  it("leaves the ranking unchanged when the question names no statement", () => {
    expect(run([])).toEqual(bm25List(query, units));
    expect(run(undefined)).toEqual(bm25List(query, units));
  });

  it("lifts the whitespace-split title unit of the named statement above longer prose", () => {
    expect(order(run())[0]).not.toBe("title");
    expect(order(run(named))[0]).toBe("title");
  });

  it("boosts neither contents pages nor another statement", () => {
    const rest = (list: ReturnType<typeof run>) => order(list).filter((id) => id !== "title");
    expect(rest(run(named))).toEqual(rest(run()));
  });

  it("does not add a unit that scored zero", () => {
    expect(bm25List(["property"], [units[0]!], false, undefined, undefined, named)).toEqual([]);
  });
});
