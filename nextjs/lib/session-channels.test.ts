import { describe, expect, it } from "vitest";
import { normalizeBm25Tokens } from "./lexical-tokens";
import {
  composeSessionFirstWindow, groupSessions, pickEvidenceUnit, questionAsksAboutAssistant, repickEvidenceUnits,
  applySessionHopBoost, sessionAggregateList, sessionHopSimilarity, sessionKeyOf, unitIdf, userTurnText, SESSION_CHANNELS_DEFAULT,
  type SessionUnit,
} from "./session-channels";

const u = (id: string, documentId: string | undefined, text: string): SessionUnit => ({ id, documentId, text });
const ids = (list: Array<{ id: string }>) => list.map((entry) => entry.id);

describe("userTurnText", () => {
  it("keeps the user turns and their continuation lines, drops assistant turns", () => {
    const text = "Session date: 2023/05/20\nuser: I planted tomatoes\nin my greenhouse.\nassistant: Nice! Tomatoes like sun.\nuser: Thanks";
    expect(userTurnText(text)).toBe("I planted tomatoes\nin my greenhouse.\nThanks");
  });

  it("returns an unlabelled unit whole (it is not a conversation) and a labelled unit without user turns as empty", () => {
    expect(userTurnText("Quarterly report. Revenue grew.")).toBe("Quarterly report. Revenue grew.");
    expect(userTurnText("assistant: Here is a long answer.")).toBe("");
  });
});

describe("questionAsksAboutAssistant", () => {
  it("fires on questions about what the assistant said and stays quiet on ordinary ones", () => {
    expect(questionAsksAboutAssistant("What did you recommend for my garden?")).toBe(true);
    expect(questionAsksAboutAssistant("Remind me what you said about tomatoes")).toBe(true);
    expect(questionAsksAboutAssistant("What did I plant in my greenhouse?")).toBe(false);
  });
});

describe("groupSessions", () => {
  it("groups by documentId in first-appearance order; a unit without a documentId is its own session", () => {
    const sessions = groupSessions([u("1", "a", "x"), u("2", "b", "x"), u("3", "a", "x"), u("4", undefined, "x"), u("5", "", "x")]);
    expect(sessions.map((session) => session.unitIds)).toEqual([["1", "3"], ["2"], ["4"], ["5"]]);
  });
});

describe("SESSION_CHANNELS_DEFAULT", () => {
  it("is R2 + R3 + R4 with R5 asked for by name, and is frozen", () => {
    expect(SESSION_CHANNELS_DEFAULT).toMatchObject({ aggregate: true, hop: true, evidence: true, depth: false });
    expect(Object.isFrozen(SESSION_CHANNELS_DEFAULT)).toBe(true);
  });
});

describe("sessionAggregateList (R2)", () => {
  const POOL = [
    u("a1", "A", "user: I booked the wedding venue today.\nassistant: Great choice."),
    u("a2", "A", "user: The ceremony starts at noon.\nassistant: Noted."),
    u("a3", "A", "user: Flowers will be roses.\nassistant: Lovely."),
    u("b1", "B", "user: The wedding was boring.\nassistant: Sorry to hear that."),
    u("c1", "C", "user: How do I fix my bike chain?\nassistant: A wedding ceremony with flowers is unrelated, so here is the chain fix."),
  ];
  const QUERY = ["wedding", "ceremony", "flowers"];

  it("ranks the session whose units together cover the question first, represented by one of its own units", () => {
    const { list, matchedSessionCount } = sessionAggregateList(QUERY, POOL, { userOnly: true, sessionLimit: 25 });
    expect(list.map((entry) => entry.rank)).toEqual([1, 2]);
    expect(["a1", "a2", "a3"]).toContain(list[0]!.id);
    expect(list[1]!.id).toBe("b1");
    expect(matchedSessionCount).toBe(2);
  });

  it("scores user turns only: an assistant answer that repeats the question words does not make its session a match", () => {
    const userOnly = sessionAggregateList(QUERY, POOL, { userOnly: true, sessionLimit: 25 });
    expect(ids(userOnly.list)).not.toContain("c1");
    const whole = sessionAggregateList(QUERY, POOL, { userOnly: false, sessionLimit: 25 });
    expect(ids(whole.list)).toContain("c1");
  });

  it("respects sessionLimit and is total on an empty query or pool", () => {
    expect(sessionAggregateList(QUERY, POOL, { userOnly: true, sessionLimit: 1 }).list).toHaveLength(1);
    expect(sessionAggregateList([], POOL, { userOnly: true, sessionLimit: 25 })).toEqual({ list: [], matchedSessionCount: 0 });
    expect(sessionAggregateList(QUERY, [], { userOnly: true, sessionLimit: 25 })).toEqual({ list: [], matchedSessionCount: 0 });
    expect(sessionAggregateList(["zzzz"], POOL, { userOnly: true, sessionLimit: 25 }).list).toEqual([]);
  });

  it("treats a pool of unlabelled, document-less units as one-unit sessions (no throw, unit-level behaviour)", () => {
    const plain = [u("p1", undefined, "budget meeting notes"), u("p2", undefined, "lunch menu"), u("p3", undefined, "budget budget approved")];
    const { list } = sessionAggregateList(["budget"], plain, { userOnly: true, sessionLimit: 25 });
    expect(ids(list).sort()).toEqual(["p1", "p3"]);
  });

  it("is deterministic", () => {
    const first = sessionAggregateList(QUERY, POOL, { userOnly: true, sessionLimit: 25 });
    expect(sessionAggregateList(QUERY, [...POOL], { userOnly: true, sessionLimit: 25 })).toEqual(first);
  });
});

describe("session hop (R3): similarity + additive boost", () => {
  const POOL = [
    u("s1", "S1", "user: My cousin's wedding had a bride and groomsmen at the vineyard ceremony.\nassistant: Lovely."),
    u("s2", "S2", "user: Another wedding: the bride and groomsmen stood at the beach ceremony.\nassistant: Sounds nice."),
    u("s3", "S3", "user: I am repairing my bicycle brakes and chain.\nassistant: Use fresh cable."),
    u("s4", "S4", "user: Cooking pasta with garlic and basil tonight.\nassistant: Add olive oil."),
  ];
  const OPTIONS = { userOnly: true, hopSeeds: 3 };
  const keys = (hop: { similarity: Map<string, number> }) => [...hop.similarity.keys()];

  it("scores the sibling session of a seed session and nothing unrelated; the seed itself is never scored", () => {
    const result = sessionHopSimilarity(POOL, [{ id: "s1", score: 1 }], OPTIONS);
    expect(keys(result)).toEqual(["doc:S2"]);
    expect(result.similarity.get("doc:S2")!).toBeGreaterThan(0);
    expect([...result.seedKeys]).toEqual(["doc:S1"]);
    expect(result.seedSessionCount).toBe(1);
  });

  it("seeds only the first hopSeeds DISTINCT sessions: a second unit of the same session does not use a seed slot", () => {
    const pool = [...POOL, u("s1b", "S1", "user: The wedding cake was lemon.")];
    const seeds = [{ id: "s1", score: 1 }, { id: "s1b", score: 0.9 }, { id: "s3", score: 0.8 }];
    expect(sessionHopSimilarity(pool, seeds, { ...OPTIONS, hopSeeds: 2 }).seedSessionCount).toBe(2);
  });

  it("a seed with no similar session yields nothing, and the seed limit decides which session seeds", () => {
    const seeds = [{ id: "s3", score: 1 }, { id: "s1", score: 0.5 }];
    expect(sessionHopSimilarity(POOL, seeds, { ...OPTIONS, hopSeeds: 1 }).similarity.size).toBe(0);
    expect(keys(sessionHopSimilarity(POOL, seeds, { ...OPTIONS, hopSeeds: 2 }))).toContain("doc:S2");
  });

  it("is total on no seeds, unknown seed ids, a single session and an empty pool", () => {
    for (const result of [
      sessionHopSimilarity(POOL, [], OPTIONS),
      sessionHopSimilarity(POOL, [{ id: "missing", score: 1 }], OPTIONS),
      sessionHopSimilarity([POOL[0]!], [{ id: "s1", score: 1 }], OPTIONS),
      sessionHopSimilarity([], [{ id: "s1", score: 1 }], OPTIONS),
    ]) {
      expect(result.similarity.size).toBe(0);
      expect(result.seedSessionCount).toBe(0);
    }
  });

  describe("applySessionHopBoost", () => {
    // Fused order: a seed (s1), an unrelated unit (s3), the sibling of the seed (s2), another unrelated one (s4).
    const fused = [
      { id: "s1", fusedScore: 0.05, fusedRank: 1 },
      { id: "s3", fusedScore: 0.04, fusedRank: 2 },
      { id: "s2", fusedScore: 0.03, fusedRank: 3 },
      { id: "s4", fusedScore: 0.02, fusedRank: 4 },
    ];
    const hop = sessionHopSimilarity(POOL, [{ id: "s1", score: 0.05 }], OPTIONS);
    const sessionOf = (id: string) => sessionKeyOf(POOL.find((unit) => unit.id === id)!);

    it("raises the sibling of a seed past an unrelated unit, re-ranks, and reports the count", () => {
      const result = applySessionHopBoost(fused, hop, sessionOf, { hopBoost: 1 });
      expect(ids(result.fused)).toEqual(["s1", "s2", "s3", "s4"]);
      expect(result.fused.map((item) => item.fusedRank)).toEqual([1, 2, 3, 4]);
      expect(result.boostedUnitCount).toBe(1);
    });

    it("never demotes a seed session: the boost is capped below the seed's best unit and seed scores never change", () => {
      const huge = applySessionHopBoost(fused, hop, sessionOf, { hopBoost: 1000 });
      expect(huge.fused[0]).toMatchObject({ id: "s1", fusedScore: 0.05 });
      const sibling = huge.fused.find((item) => item.id === "s2")!;
      expect(sibling.fusedScore).toBeLessThanOrEqual(0.05);
      expect(ids(huge.fused)[0]).toBe("s1");
    });

    it("with several seeds the cap is the weakest seed's best unit, so no seed session is overtaken by a boosted unit", () => {
      const seeds = [{ id: "s1", score: 0.05 }, { id: "s3", score: 0.04 }];
      const twoSeeds = sessionHopSimilarity(POOL, seeds, OPTIONS);
      const result = applySessionHopBoost(fused, twoSeeds, sessionOf, { hopBoost: 1000 });
      const order = ids(result.fused);
      expect(order.indexOf("s2")).toBeGreaterThan(order.indexOf("s3"));
      expect(order.indexOf("s2")).toBeGreaterThan(order.indexOf("s1"));
    });

    it("a unit that already ranks above the cap keeps its own score (the boost never lowers anything)", () => {
      const result = applySessionHopBoost(fused, hop, sessionOf, { hopBoost: 1 });
      for (const item of fused) expect(result.fused.find((entry) => entry.id === item.id)!.fusedScore).toBeGreaterThanOrEqual(item.fusedScore);
    });

    it("hopBoost 0, an empty hop and an empty ranking return the ranking unchanged without mutating the input", () => {
      const before = JSON.stringify(fused);
      expect(applySessionHopBoost(fused, hop, sessionOf, { hopBoost: 0 })).toEqual({ fused, boostedUnitCount: 0 });
      expect(applySessionHopBoost(fused, sessionHopSimilarity(POOL, [], OPTIONS), sessionOf, { hopBoost: 1 }).boostedUnitCount).toBe(0);
      expect(applySessionHopBoost([], hop, sessionOf, { hopBoost: 1 })).toEqual({ fused: [], boostedUnitCount: 0 });
      expect(JSON.stringify(fused)).toBe(before);
    });

    it("protectSeeds: false lets the sibling pass the seed (measurement only)", () => {
      const result = applySessionHopBoost(fused, hop, sessionOf, { hopBoost: 1000, protectSeeds: false });
      expect(ids(result.fused)[0]).toBe("s2");
    });
  });
});

describe("evidence unit selection (R4)", () => {
  const D1 = u("d1", "D", "user: Any tips for my garden?\nassistant: For tomatoes in a greenhouse, tomatoes need sun, water and greenhouse ventilation.");
  const D2 = u("d2", "D", "user: I planted tomatoes in my greenhouse last week.\nassistant: Nice.");
  const E1 = u("e1", "E", "user: My cat sleeps all day.\nassistant: Cats do.");
  const QUERY = ["tomatoes", "greenhouse"];

  it("pickEvidenceUnit prefers the unit whose USER turns cover the question, not the one whose assistant text does", () => {
    const query = unitIdf([D1, D2, E1], normalizeBm25Tokens(QUERY), true);
    expect(pickEvidenceUnit([D1, D2], query, true).id).toBe("d2");
    expect(pickEvidenceUnit([D1, D2], query, true).coverage).toBeGreaterThan(0);
  });

  it("keeps the first-ranked unit when nothing in the session covers any term", () => {
    const query = unitIdf([D1, D2, E1], ["zzzz"], true);
    expect(pickEvidenceUnit([D1, D2], query, true)).toEqual({ id: "d1", coverage: 0 });
  });

  it("repick swaps the picked unit of a session for its evidence unit in place, leaving the other sessions alone", () => {
    const result = repickEvidenceUnits("What did I plant in my greenhouse?", QUERY, ["e1", "d1"], [E1, D1, D2]);
    expect(result).toEqual({ ids: ["e1", "d2"], swapped: 1 });
  });

  it("repick does nothing when the question asks what the assistant said (whole text coverage ties and the ranked unit stays)", () => {
    const result = repickEvidenceUnits("What did you recommend about tomatoes in a greenhouse?", QUERY, ["d1"], [D1, D2]);
    expect(result).toEqual({ ids: ["d1"], swapped: 0 });
  });

  it("repick never duplicates a unit that is already picked and only swaps the first pick of a session", () => {
    expect(repickEvidenceUnits("What did I plant in my greenhouse?", QUERY, ["d1", "d2"], [D1, D2]).ids).toEqual(["d1", "d2"]);
    expect(repickEvidenceUnits("What did I plant in my greenhouse?", QUERY, ["d1", "e1"], [D1, E1, D2]).ids).toEqual(["d2", "e1"]);
  });

  it("repick keeps an id that is not among the candidates", () => {
    expect(repickEvidenceUnits("What did I plant?", QUERY, ["ghost"], [D1, D2])).toEqual({ ids: ["ghost"], swapped: 0 });
  });
});

describe("composeSessionFirstWindow (R5)", () => {
  const A1 = u("a1", "A", "user: alpha beta");
  const A2 = u("a2", "A", "user: alpha beta gamma");
  const A3 = u("a3", "A", "user: gamma");
  const B1 = u("b1", "B", "user: gamma");
  const B2 = u("b2", "B", "user: beta gamma");
  const C1 = u("c1", "C", "user: nothing relevant here");
  // Ranked eligible order; the selection that came out of ranking is [a1, b1, c1].
  const CANDIDATES = [A1, B1, C1, A2, A3, B2];
  const QUERY = ["alpha", "beta", "gamma"];
  const run = (limit: number, windowSessions: number) =>
    composeSessionFirstWindow("What is alpha beta gamma?", QUERY, ["a1", "b1", "c1"], CANDIDATES, { limit, windowSessions });

  it("emits each of the first windowSessions sessions' evidence unit first, then their second and third units", () => {
    expect(run(5, 2)).toEqual({ ids: ["a2", "b2", "a1", "b1", "a3"], sessionCount: 2 });
  });

  it("never exceeds limit; fills the rest from the ranked selection and then the candidates, without repeats", () => {
    expect(run(3, 2).ids).toEqual(["a2", "b2", "a1"]);
    const full = run(10, 2);
    expect(full.ids).toHaveLength(6);
    expect(new Set(full.ids).size).toBe(6);
    expect(full.ids.slice(0, 5)).toEqual(["a2", "b2", "a1", "b1", "a3"]);
    expect(full.ids[5]).toBe("c1");
  });

  it("with a session budget larger than the limit the window is the best unit of the top sessions only", () => {
    expect(run(2, 5).ids).toEqual(["a2", "b2"]);
    expect(run(3, 5).ids).toEqual(["a2", "b2", "c1"]);
  });

  it("is total on an empty selection and unknown ids", () => {
    expect(composeSessionFirstWindow("q", QUERY, [], [], { limit: 5, windowSessions: 2 })).toEqual({ ids: [], sessionCount: 0 });
    expect(composeSessionFirstWindow("q", QUERY, ["ghost"], CANDIDATES, { limit: 2, windowSessions: 2 }).ids).toEqual(["a1", "b1"]);
  });
});
