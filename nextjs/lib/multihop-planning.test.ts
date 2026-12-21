import { describe, expect, it } from "vitest";
import { tokens } from "./lexical-tokens";
import {
  MAX_BRIDGE_TERMS,
  MAX_SUB_QUESTIONS,
  createIrcotState,
  decomposeQuestion,
  extractBridgeCandidates,
  extractNamedTerms,
  planSecondHop,
  promoteByGraphDepth,
  propagateEntityPassagePpr,
  recordRound,
  type FirstHopUnit,
  type PprCandidate,
} from "./multihop-planning";
import { reciprocalRankFusion, toRankedList } from "./rank-fusion";
import { rankByStructuralOverlap, type StructureCandidate } from "./structure-search";

const words = (text: string) => new Set(tokens(text));

describe("decomposeQuestion", () => {
  it("returns a single-hop question unchanged (no-op)", () => {
    for (const question of [
      "What is the capital of France?",
      "What are the terms and conditions?",
      "How did revenue grow in 2023?",
      "계약 해지 조건은 무엇인가요?",
      "",
    ]) {
      expect(decomposeQuestion(question)).toEqual({ kind: "single", subQuestions: [question], truncated: false });
    }
  });

  it("splits a comparison into one sub-question per conjunct, keeping the lead", () => {
    const result = decomposeQuestion("Compare Paris and London");
    expect(result.kind).toBe("comparison");
    expect(result.subQuestions).toEqual(["Compare Paris", "Compare London"]);
  });

  it("keeps the shared frame and the trailing predicate on every sub-question", () => {
    const question = "Were Scott Derrickson and Ed Wood of the same nationality?";
    const result = decomposeQuestion(question);
    expect(result.subQuestions).toEqual([
      "Were Scott Derrickson of the same nationality",
      "Were Ed Wood of the same nationality",
    ]);
    // every question term outside the other conjunct survives in each sub-question
    for (const sub of result.subQuestions) for (const term of words("Were of the same nationality")) expect(words(sub).has(term)).toBe(true);
  });

  it("splits a comma-and list and flags nothing as truncated at the bound", () => {
    const result = decomposeQuestion("Who founded Apple, Microsoft, and Google?");
    expect(result.kind).toBe("conjunction");
    expect(result.subQuestions).toEqual(["Who founded Apple", "Who founded Microsoft", "Who founded Google"]);
    expect(result.truncated).toBe(false);
  });

  it("keeps the comparison frame word on both sides of 'or'", () => {
    const result = decomposeQuestion("Which is larger, France or Germany?");
    expect(result.subQuestions).toEqual(["Which is larger, France", "Which is larger, Germany"]);
  });

  it("is bounded to MAX_SUB_QUESTIONS and says when it cut", () => {
    const result = decomposeQuestion("Who founded Apple, Microsoft, Google, Amazon, Meta, and Netflix?");
    expect(result.subQuestions).toHaveLength(MAX_SUB_QUESTIONS);
    expect(result.truncated).toBe(true);
    expect(result.subQuestions[3]).toBe("Who founded Amazon");
  });

  it("never adds a word the question did not contain", () => {
    for (const question of [
      "Compare Paris and London",
      "Who founded Apple, Microsoft, and Google?",
      "Were Scott Derrickson and Ed Wood of the same nationality?",
      "Which is larger, France or Germany?",
    ]) {
      const asked = words(question);
      for (const sub of decomposeQuestion(question).subQuestions) for (const term of words(sub)) expect(asked.has(term)).toBe(true);
    }
  });

  it("treats a repeated conjunct once and a lone name as single-hop", () => {
    expect(decomposeQuestion("Compare Paris and Paris").kind).toBe("single");
    expect(decomposeQuestion("Who founded Apple?").kind).toBe("single");
  });

  it("is deterministic", () => {
    const question = "Compare Paris and London";
    expect(decomposeQuestion(question)).toEqual(decomposeQuestion(question));
  });

  it("decomposes sentence-initial proper nouns and possessive coordinations", () => {
    const initial = decomposeQuestion("Apple and Microsoft revenue in 2023");
    expect(initial.kind).toBe("conjunction");
    expect(initial.subQuestions).toEqual(["Apple revenue in 2023", "Microsoft revenue in 2023"]);

    const possessive = decomposeQuestion("Compare Apple's and Microsoft's 2023 revenue");
    expect(possessive.kind).toBe("comparison");
    expect(possessive.subQuestions).toEqual(["Compare Apple's 2023 revenue", "Compare Microsoft's 2023 revenue"]);
  });

  it("q-d02: a metric-applicability fallback adds no aspect sub-question (it is a reader instruction, not a second lookup)", () => {
    const question = "What drove gross margin change as of FY2022 for JnJ? If gross margin is not a useful metric for a company like this, then please state that and explain why.";
    const result = decomposeQuestion(question);
    // Wave 2 R5: the clause was searched as "gross margin is not a useful metric ... FY2022 JnJ" (subQuestions 1) and the
    // packed set lost the page-34 lead-in "Cost of products sold increased as a percent to sales driven by:" that R4 had.
    expect(result).toEqual({ kind: "single", subQuestions: [question], truncated: false });
  });

  it("still makes an aspect of a conditional clause that names something the primary question does not", () => {
    const question = "What drove gross margin change as of FY2022 for JnJ? If restructuring charges affected it, then please state that and explain why.";
    const result = decomposeQuestion(question);
    expect(result.kind).toBe("multi_aspect");
    expect(result.subQuestions).toHaveLength(1);
    const aspect = result.subQuestions[0]!;
    expect(aspect).toContain("restructuring charges affected it");
    expect(aspect).not.toMatch(/\b(?:please|state|explain)\b/i);
    expect(aspect).toContain("FY2022");
    expect(aspect).toContain("JnJ");
    const asked = words(question);
    for (const term of words(aspect)) expect(asked.has(term)).toBe(true);
  });

  it("treats evaluative wording about the same metric as no new information need, for other metrics too", () => {
    expect(decomposeQuestion("What drove operating margin as of FY2022 for Adobe? If operating margin is not a meaningful measure for a company like this, then please state that.").kind).toBe("single");
    expect(decomposeQuestion("What drove EBITDA growth in 2023 at Amcor? If EBITDA is not an appropriate metric, explain why.").kind).toBe("single");
  });

  it("keeps a second independent question as its own aspect sub-question", () => {
    const result = decomposeQuestion("What was revenue in 2022? What was operating income in 2022?");
    expect(result.kind).toBe("multi_aspect");
    expect(result.subQuestions).toEqual(["What was operating income in 2022"]);
  });

  it("does not treat a single sentence or a bare imperative sentence as multi-aspect", () => {
    expect(decomposeQuestion("What drove gross margin change in 2022?").kind).toBe("single");
    expect(decomposeQuestion("What drove revenue? Please explain why.").kind).toBe("single");
  });
});

const hop1: FirstHopUnit[] = [
  { unitId: "u1", rank: 1, text: "Film Zeta was directed by Jonas Brandt. He was born in Norway." },
  { unitId: "u2", rank: 2, text: "Jonas Brandt is a filmmaker. Brandt worked in Oslo." },
  { unitId: "u3", rank: 3, text: "a note about nothing in particular, all lower case." },
];
const QUESTION = "What nationality is the director of Film Zeta?";

describe("extractBridgeCandidates", () => {
  it("takes bridge terms only from retrieved evidence, never from the question", () => {
    const bridges = extractBridgeCandidates(QUESTION, hop1);
    const evidence = hop1.map((unit) => unit.text.toLowerCase()).join(" ");
    expect(bridges.length).toBeGreaterThan(0);
    expect(bridges.length).toBeLessThanOrEqual(MAX_BRIDGE_TERMS);
    for (const bridge of bridges) {
      expect(evidence).toContain(bridge.term);
      expect(words(QUESTION).has(bridge.term)).toBe(false);
    }
    expect(bridges.map((bridge) => bridge.term)).not.toContain("zeta");
  });

  it("ranks by frequency across units, then best first-hop rank, then term", () => {
    expect(extractBridgeCandidates(QUESTION, hop1, 10).map((bridge) => bridge.term)).toEqual(["brandt", "jonas", "norway", "oslo"]);
    expect(extractBridgeCandidates(QUESTION, hop1)[0]).toMatchObject({ term: "brandt", frequency: 2, bestRank: 1, unitIds: ["u1", "u2"] });
  });

  it("does not take sentence-initial capitals or numbers as names", () => {
    const bridges = extractBridgeCandidates("Who?", [{ unitId: "a", rank: 1, text: "He was there. The 2008 report said so." }], 10);
    expect(bridges).toEqual([]);
  });

  it("extracts sentence-initial multi-word proper nouns as bridge terms", () => {
    const bridges = extractBridgeCandidates(
      "Who built the sensor?",
      [{ unitId: "a", rank: 1, text: "Acme Corporation built the sensor." }],
      10,
    );
    expect(bridges.map((bridge) => bridge.term)).toEqual(["acme", "corporation"]);
    expect(extractNamedTerms("Jonas Brandt directed it.")).toEqual(["jonas", "brandt"]);
  });

  it("invents nothing from empty evidence, and honors a zero limit", () => {
    expect(extractBridgeCandidates(QUESTION, [])).toEqual([]);
    expect(extractBridgeCandidates(QUESTION, hop1, 0)).toEqual([]);
  });

  it("is deterministic under input order of equal-rank candidates", () => {
    const flipped = [...hop1].reverse();
    expect(extractBridgeCandidates(QUESTION, flipped, 10).map((bridge) => bridge.term)).toEqual(["brandt", "jonas", "norway", "oslo"]);
  });
});

describe("planSecondHop and stop conditions", () => {
  it("plans a query of the question's terms plus bridge terms from evidence", () => {
    const plan = planSecondHop(QUESTION, hop1, createIrcotState(QUESTION));
    expect(plan.stop).toBeNull();
    const queryTerms = words(plan.query ?? "");
    for (const term of words(QUESTION)) expect(queryTerms.has(term)).toBe(true);
    for (const bridge of plan.bridges) expect(queryTerms.has(bridge.term)).toBe(true);
  });

  it("stops with no_bridge when the evidence names nothing new", () => {
    const plan = planSecondHop(QUESTION, [hop1[2]!], createIrcotState(QUESTION));
    expect(plan).toMatchObject({ stop: "no_bridge", query: null });
  });

  it("stops with budget_exhausted when no extra round is allowed", () => {
    expect(planSecondHop(QUESTION, hop1, createIrcotState(QUESTION, { maxExtraRounds: 0 })).stop).toBe("budget_exhausted");
  });

  it("stops with coverage_sufficient when the caller says the evidence already answers", () => {
    expect(planSecondHop(QUESTION, hop1, createIrcotState(QUESTION), { coverageSufficient: true }).stop).toBe("coverage_sufficient");
  });

  it("stops with duplicate_query when the same query was already run", () => {
    let state = createIrcotState(QUESTION);
    state = recordRound(state, { query: QUESTION, unitIds: ["u1", "u2", "u3"], isFirst: true }).state;
    const first = planSecondHop(QUESTION, hop1, state);
    expect(first.stop).toBeNull();
    state = recordRound(state, { query: first.query!, unitIds: ["u4"] }).state;
    expect(planSecondHop(QUESTION, hop1, state)).toMatchObject({ stop: "duplicate_query", query: null });
  });

  it("treats a reordered, re-cased query as the same query", () => {
    const state = createIrcotState("Oslo Norway director");
    const { state: after } = recordRound(state, { query: "director NORWAY oslo", unitIds: [] , isFirst: true });
    expect(after.seenQueries.size).toBe(1);
  });
});

describe("promoteByGraphDepth", () => {
  const candidates: StructureCandidate[] = [
    { unitId: "seed", claimIds: ["c1"], entityIds: ["e1"] },
    { unitId: "d1", claimIds: ["c1"], entityIds: ["e2"] },
    { unitId: "d2", claimIds: ["c5"], entityIds: ["e2"] },
    { unitId: "d3", claimIds: ["c5"], entityIds: ["e7"] },
    { unitId: "far", claimIds: ["c8"], entityIds: ["e8"] },
    { unitId: "empty", claimIds: [], entityIds: [] },
  ];
  const params = { seedUnitIds: ["seed"], seedClaimIds: ["c1"], seedEntityIds: [] as string[] };

  it("reaches depth 2 through a depth-1 unit and stops there", () => {
    // d1 shares c1 (depth 1); d2 shares e2 with d1 (depth 2); d3 shares only c5 with d2 (depth 3: out).
    expect(promoteByGraphDepth(candidates, params)).toEqual([
      { id: "d1", rank: 1 },
      { id: "d2", rank: 2 },
    ]);
  });

  it("decays: an equal number of shared ids ranks depth 1 above depth 2", () => {
    const list = promoteByGraphDepth(candidates, params).map((item) => item.id);
    expect(list.indexOf("d1")).toBeLessThan(list.indexOf("d2"));
  });

  it("excludes depth-0 (seeded) units even when they share ids with the seeds", () => {
    expect(promoteByGraphDepth(candidates, params).map((item) => item.id)).not.toContain("seed");
  });

  it("drops zero-relation units rather than ranking them last", () => {
    const ids = promoteByGraphDepth(candidates, params).map((item) => item.id);
    expect(ids).not.toContain("far");
    expect(ids).not.toContain("empty");
    expect(promoteByGraphDepth(candidates, { seedUnitIds: [], seedClaimIds: [], seedEntityIds: [] })).toEqual([]);
  });

  it("does not confuse a claim id with an entity id of the same value", () => {
    const list = promoteByGraphDepth([{ unitId: "x", claimIds: ["same"], entityIds: [] }], { seedUnitIds: [], seedClaimIds: [], seedEntityIds: ["same"] });
    expect(list).toEqual([]);
  });

  it("breaks ties by unit id and is independent of candidate order", () => {
    const tied: StructureCandidate[] = [
      { unitId: "u-z", claimIds: ["c1"], entityIds: [] },
      { unitId: "u-a", claimIds: ["c1"], entityIds: [] },
    ];
    const seeds = { seedUnitIds: [], seedClaimIds: ["c1"], seedEntityIds: [] };
    expect(promoteByGraphDepth(tied, seeds).map((item) => item.id)).toEqual(["u-a", "u-z"]);
    expect(promoteByGraphDepth([...tied].reverse(), seeds)).toEqual(promoteByGraphDepth(tied, seeds));
    expect(promoteByGraphDepth([...candidates].reverse(), params)).toEqual(promoteByGraphDepth(candidates, params));
  });

  it("at maxDepth 1 equals the existing structure overlap ranking minus the seed units", () => {
    const rest = candidates.filter((candidate) => candidate.unitId !== "seed");
    const seeds = { seedUnitIds: ["seed"], seedClaimIds: ["c1"], seedEntityIds: ["e1"] };
    expect(promoteByGraphDepth(candidates, { ...seeds, maxDepth: 1 })).toEqual(
      rankByStructuralOverlap(rest, { seedClaimIds: seeds.seedClaimIds, seedEntityIds: seeds.seedEntityIds }),
    );
  });

  it("never goes past depth 2 even if asked", () => {
    expect(promoteByGraphDepth(candidates, { ...params, maxDepth: 5 }).map((item) => item.id)).not.toContain("d3");
  });

  it("is a valid RRF source beside structure", () => {
    const depth2 = promoteByGraphDepth(candidates, params);
    const fused = reciprocalRankFusion({ lexical: toRankedList(["seed", "d1"]), structure2: depth2 }, 60);
    expect(fused.find((item) => item.id === "d2")?.ranks).toEqual({ lexical: null, structure2: 2 });
  });
});

describe("propagateEntityPassagePpr (2-hop entity/claim-to-passage PPR)", () => {
  const graph: PprCandidate[] = [
    { unitId: "seed", claimIds: ["c1"], entityIds: ["e1"] },
    { unitId: "d1", claimIds: ["c1"], entityIds: ["e2"] },
    { unitId: "d2", claimIds: ["c5"], entityIds: ["e2"] },
    { unitId: "d3", claimIds: ["c5"], entityIds: ["e7"] },
    { unitId: "far", claimIds: ["c8"], entityIds: ["e8"] },
  ];

  it("propagates 2 hops from seed -> depth-1 -> bridge entity -> depth-2 and stops at depth 2", () => {
    const ranked = propagateEntityPassagePpr(graph, { seedUnitIds: ["seed"] });
    expect(ranked).toEqual([
      { id: "d1", rank: 1 },
      { id: "d2", rank: 2 },
    ]);
  });

  it("still fires when seedUnitIds covers the entire candidate pool (dense/small collection)", () => {
    const small: PprCandidate[] = [
      { unitId: "u1", claimIds: ["c1"], entityIds: [] },
      { unitId: "u2", claimIds: ["c1"], entityIds: ["e2"] },
      { unitId: "u3", claimIds: [], entityIds: ["e2"] },
    ];
    // Unweighted BFS with all 3 units in seedUnitIds returns [] (structure2=0);
    // PPR caps primary seeds so u2 and u3 are still promoted via 2-hop propagation.
    const ranked = propagateEntityPassagePpr(small, { seedUnitIds: ["u1", "u2", "u3"] });
    expect(ranked.map((item) => item.id)).toEqual(["u2", "u3"]);
  });

  it("damps high-degree hub entities so a rare bridge entity ranks higher", () => {
    const hubGraph: PprCandidate[] = [
      { unitId: "seed", claimIds: [], entityIds: ["e-hub", "e-rare"] },
      { unitId: "rare-hit", claimIds: [], entityIds: ["e-rare"] },
      { unitId: "hub-1", claimIds: [], entityIds: ["e-hub"] },
      { unitId: "hub-2", claimIds: [], entityIds: ["e-hub"] },
      { unitId: "hub-3", claimIds: [], entityIds: ["e-hub"] },
      { unitId: "hub-4", claimIds: [], entityIds: ["e-hub"] },
    ];
    const ranked = propagateEntityPassagePpr(hubGraph, { seedUnitIds: ["seed"] });
    expect(ranked[0]?.id).toBe("rare-hit");
  });

  it("propagates over text bridgeTerms when canonical claimIds/entityIds are empty", () => {
    const textGraph: PprCandidate[] = [
      { unitId: "p1", claimIds: [], entityIds: [], bridgeTerms: ["acme", "widget"] },
      { unitId: "p2", claimIds: [], entityIds: [], bridgeTerms: ["acme", "jane"] },
      { unitId: "p3", claimIds: [], entityIds: [], bridgeTerms: ["jane", "oslo"] },
      { unitId: "p4", claimIds: [], entityIds: [], bridgeTerms: ["unrelated"] },
    ];
    const ranked = propagateEntityPassagePpr(textGraph, { seedUnitIds: ["p1", "p2", "p3", "p4"], maxPrimarySeeds: 1 });
    expect(ranked.map((item) => item.id)).toEqual(["p2", "p3"]);
  });

  it("returns empty when no candidate shares a claim, entity, or term with the seeds", () => {
    expect(propagateEntityPassagePpr([
      { unitId: "a", claimIds: [], entityIds: [] },
      { unitId: "b", claimIds: [], entityIds: [] },
    ], { seedUnitIds: ["a"] })).toEqual([]);
  });
});

describe("IRCoT loop state", () => {
  it("defaults to two extra rounds, then budget_exhausted", () => {
    let state = createIrcotState(QUESTION);
    expect(state.maxExtraRounds).toBe(2);
    state = recordRound(state, { query: QUESTION, unitIds: ["a"], isFirst: true }).state;
    expect(state.extraRounds).toBe(0);
    state = recordRound(state, { query: "q two", unitIds: ["b"] }).state;
    state = recordRound(state, { query: "q three", unitIds: ["c"] }).state;
    expect(state.extraRounds).toBe(2);
    expect(planSecondHop(QUESTION, hop1, state).stop).toBe("budget_exhausted");
  });

  it("clamps the iteration cap to 0..4", () => {
    expect(createIrcotState("q", { maxExtraRounds: 99 }).maxExtraRounds).toBe(4);
    expect(createIrcotState("q", { maxExtraRounds: -3 }).maxExtraRounds).toBe(0);
  });

  it("dedups unit ids across rounds and caps new units per round, best first", () => {
    let state = createIrcotState("q", { perRoundUnitBudget: 2 });
    const first = recordRound(state, { query: "q", unitIds: ["a", "b", "c", "a"], isFirst: true });
    expect(first.newUnitIds).toEqual(["a", "b"]);
    state = first.state;
    const second = recordRound(state, { query: "q2", unitIds: ["c", "b", "d", "e"] });
    expect(second.newUnitIds).toEqual(["c", "d"]);
    expect([...second.state.seenUnitIds]).toEqual(["a", "b", "c", "d"]);
  });

  it("terminates with no_new_units when a hop-2 round adds nothing, and keeps that verdict", () => {
    let state = createIrcotState("q");
    state = recordRound(state, { query: "q", unitIds: ["a", "b"], isFirst: true }).state;
    expect(state.terminated).toBeNull();
    state = recordRound(state, { query: "q two", unitIds: ["a", "b"] }).state;
    expect(state.terminated).toBe("no_new_units");
    expect(planSecondHop(QUESTION, hop1, state)).toMatchObject({ stop: "no_new_units", query: null });
    expect(recordRound(state, { query: "q three", unitIds: ["z"] }).state.terminated).toBe("no_new_units");
  });

  it("does not terminate on an empty FIRST round", () => {
    expect(recordRound(createIrcotState("q"), { query: "q", unitIds: [], isFirst: true }).state.terminated).toBeNull();
  });

  it("does not mutate the state it is given", () => {
    const state = createIrcotState("q");
    recordRound(state, { query: "q2", unitIds: ["a"] });
    expect(state.extraRounds).toBe(0);
    expect(state.seenUnitIds.size).toBe(0);
    expect(state.seenQueries.size).toBe(1);
  });
});

describe("decomposeQuestion: compound names and stated formulas (Wave 2 R5 q-c03, q-b08)", () => {
  const QC03 =
    "What is the FY2019 fixed asset turnover ratio for Activision Blizzard? Fixed asset turnover ratio is defined as: FY2019 revenue / (average PP&E between FY2018 and FY2019). Round your answer to two decimal places. Base your judgments on the information provided primarily in the statement of income and the statement of financial position.";

  it("splits a stated formula into one anchored aspect per operand", () => {
    const result = decomposeQuestion(QC03);
    expect(result.kind).toBe("formula");
    expect(result.subQuestions).toEqual([
      "FY2019 revenue Activision Blizzard",
      "average PP&E between FY2018 and FY2019 Activision Blizzard",
    ]);
    expect(result.truncated).toBe(false);
  });

  it("never cuts an abbreviation like PP&E in half (it used to become 'average PP' and 'average E')", () => {
    for (const sub of decomposeQuestion(QC03).subQuestions) expect(sub).not.toMatch(/\baverage (?:PP|E) /u);
    expect(decomposeQuestion(QC03).subQuestions.join(" ")).toContain("PP&E");
  });

  it("only adds words the question already contained", () => {
    const allowed = words(QC03);
    for (const sub of decomposeQuestion(QC03).subQuestions) for (const word of words(sub)) expect(allowed.has(word)).toBe(true);
  });

  it("handles worded operators, parentheses and a leading definition clause", () => {
    const result = decomposeQuestion("What is the current ratio of Acme Corp in FY2021? The current ratio is calculated as total current assets divided by total current liabilities.");
    expect(result.kind).toBe("formula");
    expect(result.subQuestions).toEqual([
      "total current assets Acme Corp FY2021",
      "total current liabilities Acme Corp FY2021",
    ]);
    const grouped = decomposeQuestion("Compute the margin for Acme Corp. Margin is defined as (revenue - cost of sales) / revenue.");
    expect(grouped.kind).toBe("formula");
    expect(grouped.subQuestions[0]).toContain("revenue - cost of sales");
  });

  it("does not treat a single-operand definition, a bare constant, or unspaced slashes as a formula", () => {
    expect(decomposeQuestion("What is churn at Acme Corp? Churn is defined as the share of customers lost in the year.").kind).not.toBe("formula");
    expect(decomposeQuestion("What is the margin at Acme Corp? Margin is defined as profit x 100.").kind).not.toBe("formula");
    expect(decomposeQuestion("What is the A/R balance of Acme Corp? A/R is defined as accounts receivable net of allowances.").kind).not.toBe("formula");
  });

  it("does not split compound identifiers joined by an unspaced slash (LiCl/NaCl/I2 sensor)", () => {
    const question = "In Table 1 (Characteristics of Ammonia Sensors), what are the baseline (ppm NH3 equiv) and NH3 response (nA ppm-1) for Sensor 2, the LiCl/NaCl/I2 sensor?";
    const result = decomposeQuestion(question);
    expect(result.kind).toBe("single");
    expect(result.subQuestions).toEqual([question]);
  });

  it("does not split a name on an ampersand (Procter & Gamble, AT&T, S&P 500)", () => {
    expect(decomposeQuestion("What was the gross margin of Procter & Gamble in 2022?").kind).toBe("single");
    expect(decomposeQuestion("How much did AT&T spend on capex in 2021?").kind).toBe("single");
    const comparison = decomposeQuestion("Compare revenue of Procter & Gamble and Colgate in 2022");
    expect(comparison.kind).toBe("comparison");
    expect(comparison.subQuestions).toEqual(["Compare revenue of Procter & Gamble in 2022", "Compare revenue of Colgate in 2022"]);
  });

  it("still coordinates on a spaced slash and on a comma list", () => {
    expect(decomposeQuestion("Compare Apple / Microsoft revenue in 2022").subQuestions).toEqual([
      "Compare Apple revenue in 2022",
      "Compare Microsoft revenue in 2022",
    ]);
  });

  it("keeps a comma-grouped number as one word (40Q audit F4, q-a11 U.S. Pat. No. 5,004,302)", () => {
    const question = "Which two U.S. patent numbers exemplify a conventional anti-skid brake control system, and whose U.S. Pat. No. 5,004,302 is cited for the passage-area switching means?";
    const result = decomposeQuestion(question);
    // Before: three "conjunction" sub-questions, one per digit run ("No. 5", "No. 004", "No. 302").
    expect(result.kind).toBe("single");
    expect(result.subQuestions).toEqual([question]);
    expect(result.truncated).toBe(false);
    const withComma = decomposeQuestion("Which patent, U.S. Pat. No. 5,004,302, is cited for the passage-area switching means?");
    expect(withComma.kind).toBe("single");
    for (const text of withComma.subQuestions) expect(text).not.toMatch(/\bNo\. (?:5|004|302)(?![\d,])/u);
  });

  it("does not fabricate sub-questions from a large grouped number or a $-amount", () => {
    expect(decomposeQuestion("Was revenue of 1,234,567 higher than in 2019?").kind).toBe("single");
    expect(decomposeQuestion("How much is $1,577 in 2020?").kind).toBe("single");
    expect(decomposeQuestion("What is U.S. Pat. No. 4,915,459?").subQuestions).toEqual(["What is U.S. Pat. No. 4,915,459?"]);
  });

  it("still coordinates two grouped numbers or a short list that is not grouped", () => {
    const grouped = decomposeQuestion("Compare patents 5,004,302 and 4,915,459 in claims");
    expect(grouped.kind).toBe("comparison");
    expect(grouped.subQuestions).toEqual(["Compare patents 5,004,302 in claims", "Compare patents 4,915,459 in claims"]);
    expect(decomposeQuestion("What do valves 10 and 11 do").subQuestions).toEqual(["What do valves 10 do", "What do valves 11 do"]);
  });

  it("does not turn a patent citation into a fake secondary aspect once the number is one word (q-a11, no comma after the lead)", () => {
    for (const question of [
      "Who is the assignee of U.S. Pat. No. 5,004,302?",
      "The brake is described in U.S. Pat. No. 4,915,459, filed Aug. 1, 1988. Who owns it?",
    ]) {
      const result = decomposeQuestion(question);
      for (const text of result.subQuestions) expect(text, question).not.toMatch(/^No\. /u);
    }
    expect(decomposeQuestion("Who is the assignee of U.S. Pat. No. 5,004,302?").kind).toBe("single");
  });

  it("splits a real secondary sentence after an abbreviation-bearing first sentence", () => {
    const result = decomposeQuestion("What did U.S. Pat. No. 5,004,302 claim in FY2019? If the claim is broad, then please state that and explain why.");
    expect(result.kind).toBe("multi_aspect");
    expect(result.subQuestions.length).toBe(1);
    expect(result.subQuestions[0]).toMatch(/claim is broad/u);
  });
});
