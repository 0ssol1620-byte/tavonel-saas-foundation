import { describe, expect, it } from "vitest";
import {
  askedRelationUnstated,
  crossWorldVerdict, offTopicWorlds,
  MAX_CROSS_WORLD_FANOUT,
  planFanout,
  revalidateCitation,
  type CrossWorldInput,
  type CrossWorldVerdict,
  type Evidence,
  type WorldFailure,
  type WorldResult,
} from "./v2-cross-world-verdict";

const FY2025 = { start: "2024-09-29", endExclusive: "2025-09-28" };
const CY2025 = { start: "2025-01-01", endExclusive: "2026-01-01" };
const hex = (seed: string) => [...seed].map((c) => c.charCodeAt(0).toString(16)).join("").padEnd(64, "0").slice(0, 64);

/** One cited figure. The id is also its file and region text unless a test says they are shared. */
const ev = (id: string, worldId: string, over: Partial<Evidence> = {}): Evidence => ({
  citationId: id, worldId, worldRevisionId: "rev-1", indexBuildId: "build-1",
  documentSha256: hex(`doc-${id}`), regionId: `region-${id}`, regionTextSha256: hex(`text-${id}`), pageNumber: 1,
  link: "confirmed", entityId: "apple", metric: "revenue", unit: "USD_millions", value: "100",
  denominator: null, period: FY2025, ...over,
});
const found = (worldId: string, ...evidence: Evidence[]): WorldResult => ({ worldId, status: "searched", evidence });
const failed = (worldId: string, status: WorldFailure): WorldResult => ({ worldId, status });
const run = (results: WorldResult[], over: Partial<CrossWorldInput> = {}) =>
  crossWorldVerdict({ question: { shape: "single" }, routedWorldIds: results.map((r) => r.worldId), results, ...over });
const versus = { shape: "comparison" as const, sides: [{ entityId: "apple" }, { entityId: "tsmc" }] };

/** What no verdict may ever say, whatever the input. */
function expectNoOverclaim(out: CrossWorldVerdict) {
  if (out.codes.includes("NO_EVIDENCE")) expect(out.coverage).toBe("complete");
  if (out.label === "cross-world") expect(new Set(out.claims.flatMap((c) => c.citationIds)).size).toBeGreaterThan(1);
  for (const c of out.claims) {
    if (c.relation === "conflict" || c.relation === "corroborated") {
      expect(c.independentSources).toBeGreaterThan(1);
      expect(c.citationIds.length).toBeGreaterThan(1);
    }
  }
  if (out.verdict === "conflict") expect(out.claims.some((c) => c.relation === "conflict")).toBe(true);
  if (out.verdict === "abstained") expect([out.claims, out.label]).toEqual([[], null]);
  if (out.verdict === "answered") {
    expect([out.coverage, out.missingSides, out.refusedDerivations]).toEqual(["complete", [], []]);
  }
}

describe("the sixteen-row decision table", () => {
  it("1: no World in scope abstains and searches nothing else", () => {
    const out = crossWorldVerdict({ question: { shape: "single" }, routedWorldIds: [], results: [] });
    expect([out.verdict, out.codes, out.worlds]).toEqual(["abstained", ["NO_WORLD_IN_SCOPE"], []]);
    expectNoOverclaim(out);
  });

  it("2: every searched World empty abstains and lists each World", () => {
    const out = run([found("w1"), found("w2")]);
    expect([out.verdict, out.coverage]).toEqual(["abstained", "complete"]);
    expect(out.codes).toEqual(["NO_EVIDENCE", "missing_evidence"]);
    expect(out.worlds).toEqual([{ worldId: "w1", status: "not_found" }, { worldId: "w2", status: "not_found" }]);
    expectNoOverclaim(out);
  });

  it("3: one World with evidence for a single subject answers as single-world, never cross-world", () => {
    const out = run([found("w1", ev("a", "w1")), found("w2")]);
    expect([out.verdict, out.label, out.codes]).toEqual(["answered", "single-world", []]);
    expectNoOverclaim(out);
  });

  it("4: a comparison with one side only is partial and names the missing side", () => {
    const out = run([found("w1", ev("a", "w1")), found("w2")], { question: versus });
    expect([out.verdict, out.missingSides]).toEqual(["partial", ["tsmc"]]);
    expect(out.codes).toEqual(["SIDE_MISSING", "missing_evidence"]);
    expect(out.claims.map((c) => c.relation)).toEqual(["single_source"]);
    expectNoOverclaim(out);
  });

  it("5: two documents in two Worlds agreeing are corroborated and both cited", () => {
    const out = run([found("w1", ev("a", "w1")), found("w2", ev("b", "w2", { value: "100.00" }))]);
    expect([out.verdict, out.label]).toEqual(["answered", "cross-world"]);
    expect(out.claims).toMatchObject([{ relation: "corroborated", citationIds: ["a", "b"], independentSources: 2 }]);
    expectNoOverclaim(out);
  });

  it("5b: the same file, or the same region text, in two Worlds is one source and corroborates nothing", () => {
    for (const shared of [{ documentSha256: `sha256:${hex("doc-a")}` }, { regionTextSha256: hex("text-a") }]) {
      const out = run([found("w1", ev("a", "w1")), found("w2", ev("b", "w2", shared))]);
      expect([out.verdict, out.label]).toEqual(["answered", "single-source"]);
      expect(out.claims).toMatchObject([{ relation: "single_source", independentSources: 1 }]);
      expectNoOverclaim(out);
    }
  });

  it("6: same entity, metric, unit and period with different figures is a conflict that picks no winner", () => {
    const out = run([found("w1", ev("a", "w1", { superseded: true })), found("w2", ev("b", "w2", { value: "90" }))]);
    expect(out.verdict).toBe("conflict");
    expect(out.claims).toMatchObject([{ relation: "conflict", citationIds: ["a", "b"], supersededCitationIds: ["a"] }]);
    expect(JSON.stringify(out)).not.toMatch(/"(?:value|average|winner)"/);
    expectNoOverclaim(out);
  });

  it("6b: two readings of one file are not a conflict", () => {
    const out = run([found("w1", ev("a", "w1")), found("w2", ev("b", "w2", { value: "90", documentSha256: hex("doc-a") }))]);
    expect([out.verdict, out.claims[0]!.relation]).toEqual(["juxtaposed", "juxtaposed"]);
    expectNoOverclaim(out);
  });

  it("7: a difference whose metric or comparability is not established is juxtaposed, not a conflict", () => {
    const cases: [Partial<Evidence>, string][] = [
      [{ metric: null }, "METRIC_UNCONFIRMED"],
      [{ entityId: null }, "METRIC_UNCONFIRMED"],
      [{ unit: "USD_billions" }, "UNIT_DIFFERS"],
      [{ denominator: "apple:total_revenue" }, "DENOMINATOR_DIFFERS"],
    ];
    for (const [over, code] of cases) {
      const out = run([found("w1", ev("a", "w1")), found("w2", ev("b", "w2", { value: "90", ...over }))]);
      expect([out.verdict, out.codes], code).toEqual(["juxtaposed", [code]]);
      expectNoOverclaim(out);
    }
    for (const over of [{ unit: null }, { value: "about 90" }, { value: "1,00" }]) {
      const out = run([found("w1", ev("a", "w1", over)), found("w2", ev("b", "w2", over))]);
      expect(out.verdict).toBe("juxtaposed");
      expectNoOverclaim(out);
    }
  });

  it("8: another period is juxtaposed with PERIOD_DIFFERS, even when the periods overlap", () => {
    const out = run([found("w1", ev("a", "w1")), found("w2", ev("b", "w2", { value: "90", period: CY2025 }))]);
    expect([out.verdict, out.codes]).toEqual(["juxtaposed", ["PERIOD_DIFFERS"]]);
    expectNoOverclaim(out);
    const sides = run([found("w1", ev("a", "w1")), found("w2", ev("b", "w2", { entityId: "tsmc", period: CY2025 }))], { question: versus });
    expect([sides.verdict, sides.codes]).toEqual(["juxtaposed", ["PERIOD_DIFFERS"]]);
    expectNoOverclaim(sides);
  });

  it("9: an unknown period is left out of a period-scoped question and never agrees or conflicts", () => {
    const results = [found("w1", ev("a", "w1")), found("w2", ev("b", "w2", { value: "90", period: null }))];
    const scoped = run(results, { question: { shape: "single", periodScoped: true } });
    expect([scoped.verdict, scoped.codes, scoped.label]).toEqual(["answered", ["PERIOD_UNKNOWN"], "single-world"]);
    expect(scoped.claims.flatMap((c) => c.citationIds)).toEqual(["a"]);
    expectNoOverclaim(scoped);
    const open = run([found("w1", ev("a", "w1", { period: null })), found("w2", ev("b", "w2", { value: "90", period: null }))]);
    expect([open.verdict, open.codes]).toEqual(["juxtaposed", ["PERIOD_UNKNOWN"]]);
    expectNoOverclaim(open);
  });

  it("10: evidence behind a proposed or ambiguous link is left out and reported as pending", () => {
    for (const link of ["proposed", "ambiguous"] as const) {
      const out = run([found("w1", ev("a", "w1")), found("w2", ev("b", "w2", { value: "90", link }))]);
      expect([out.verdict, out.label, out.codes, out.pendingLinkWorldIds]).toEqual(["answered", "single-world", ["LINK_UNCONFIRMED"], ["w2"]]);
      expectNoOverclaim(out);
    }
    const only = run([found("w1", ev("a", "w1", { link: "proposed" }))]);
    expect([only.verdict, only.codes]).toEqual(["abstained", ["LINK_UNCONFIRMED", "missing_evidence"]]);
    expectNoOverclaim(only);
  });

  it("11: an ambiguous entity is not answered; the candidates are returned", () => {
    const out = run([found("w1", ev("a", "w1"))], { question: { shape: "single", ambiguousEntityCandidates: ["apple-records", "apple-inc"] } });
    expect([out.verdict, out.claims, out.disambiguationCandidates]).toEqual(["needs_disambiguation", [], ["apple-inc", "apple-records"]]);
  });

  it("12: a stale or half-indexed World makes the answer partial and is named", () => {
    for (const [status, code] of [["stale", "STALE"], ["index_incomplete", "INDEX_INCOMPLETE"]] as const) {
      const out = run([found("w1", ev("a", "w1")), failed("w2", status)]);
      expect([out.verdict, out.coverage, out.codes]).toEqual(["partial", "incomplete_coverage", [code, "incomplete_coverage"]]);
      expect(out.worlds[1]).toEqual({ worldId: "w2", status });
      expectNoOverclaim(out);
    }
  });

  it("13: a timeout, 403, 409, error or missing result is never reported as no evidence", () => {
    for (const status of ["timeout", "forbidden", "conflict", "error", "not_searched"] as const) {
      const some = run([found("w1", ev("a", "w1")), failed("w2", status)]);
      expect([some.verdict, some.coverage, some.codes]).toEqual(["partial", "incomplete_coverage", ["WORLD_UNAVAILABLE", "incomplete_coverage"]]);
      const none = run([found("w1"), failed("w2", status)]);
      expect([none.verdict, none.codes]).toEqual(["abstained", ["WORLD_UNAVAILABLE", "incomplete_coverage", "missing_evidence"]]);
      expect(none.worlds[1]!.status).toBe(status);
      expectNoOverclaim(some);
      expectNoOverclaim(none);
    }
    const dropped = crossWorldVerdict({ question: { shape: "single" }, routedWorldIds: ["w1", "w2"], results: [found("w1")] });
    expect([dropped.coverage, dropped.worlds[1]!.status]).toEqual(["incomplete_coverage", "not_searched"]);
    expect(dropped.codes).not.toContain("NO_EVIDENCE");
  });

  it("14: more than eight Worlds is refused whole, not truncated", () => {
    const ids = Array.from({ length: MAX_CROSS_WORLD_FANOUT + 1 }, (_, i) => `w${i}`);
    expect(MAX_CROSS_WORLD_FANOUT).toBe(8);
    expect(planFanout(ids).ok).toBe(false);
    expect(planFanout([...ids.slice(1), ids[1]!])).toEqual({ ok: true, worldIds: ids.slice(1) });
    const out = run(ids.map((id) => found(id, ev(id, id))));
    expect([out.verdict, out.codes, out.worlds]).toEqual(["abstained", ["SCOPE_TOO_BROAD"], []]);
    expectNoOverclaim(out);
    expect(run(ids.slice(1).map((id) => found(id, ev(id, id)))).verdict).toBe("answered");
  });

  it("15: none-of-them or all-of-them abstains unless everything was searched and used", () => {
    const question = { shape: "universal" as const };
    for (const other of [failed("w2", "timeout"), found("w2", ev("b", "w2", { link: "proposed" }))]) {
      const out = run([found("w1", ev("a", "w1")), other], { question });
      expect(out.verdict).toBe("abstained");
      expect(out.codes).toContain("UNIVERSAL_CLAIM_INCOMPLETE");
      expectNoOverclaim(out);
    }
    expect(run([found("w1", ev("a", "w1")), found("w2")], { question }).verdict).toBe("answered");
    // Retrieval finding nothing does not prove that nothing exists.
    expect(run([found("w1"), found("w2")], { question }).codes).toContain("NO_EVIDENCE");
  });

  it("16: after a rebuild a citation is repinned on matching digests, otherwise stale", () => {
    const saved = ev("a", "w1");
    const now = (over: Partial<Evidence> = {}, indexBuildId = "build-2") => ({ indexBuildId, regions: [{ ...saved, ...over }] });
    expect(revalidateCitation(saved, now({}, "build-1"))).toBe("valid");
    expect(revalidateCitation(saved, now())).toBe("valid_repinned");
    expect(revalidateCitation(saved, now({ regionTextSha256: hex("changed") }))).toBe("citation_stale");
    expect(revalidateCitation(saved, now({ documentSha256: hex("other") }))).toBe("citation_stale");
    expect(revalidateCitation(saved, now({ regionId: "moved" }))).toBe("citation_stale");
    expect(revalidateCitation(saved, null)).toBe("unverifiable");
  });
});

describe("no cross-World arithmetic", () => {
  // NVIDIA's two largest customers are 36% of NVIDIA's revenue; TSMC's two largest are 36% of TSMC's.
  // 36% x 36% = 12.96% is correct arithmetic and supports nothing about TSMC's dependence.
  const share = (id: string, worldId: string, entityId: string, value: string) =>
    ev(id, worldId, {
      entityId, metric: `customer_share:${id}`, unit: "percent", value, denominator: `${entityId}:total_revenue`,
      documentSha256: hex(`filing-${worldId}`),
    });
  const results = [
    found("nvda", share("n1", "nvda", "nvidia", "22"), share("n2", "nvda", "nvidia", "14")),
    found("tsmc", share("t1", "tsmc", "tsmc", "19"), share("t2", "tsmc", "tsmc", "17")),
  ];
  const question = { shape: "comparison" as const, sides: [{ entityId: "nvidia" }, { entityId: "tsmc" }] };
  const derive = (operation: "ratio" | "product" | "sum" | "difference", ...operandCitationIds: string[]) =>
    ({ question, proposedDerivations: [{ derivationId: "d", operation, operandCitationIds }] });

  it("refuses the 12.96% product as an unestablished denominator and as missing evidence, not a contradiction", () => {
    const out = run(results, derive("product", "n1", "t1"));
    expect(out.refusedDerivations).toEqual([{ derivationId: "d", code: "unestablished_cross_denominator" }]);
    expect(out.verdict).toBe("partial");
    expect(out.codes).toContain("missing_evidence");
    expect(out.claims.map((c) => c.relation)).not.toContain("conflict");
    expect(JSON.stringify(out)).not.toContain("12.96");
    expectNoOverclaim(out);
  });

  it("refuses a ratio with an unknown denominator across Worlds, and any sum or difference across Worlds", () => {
    const unknown = [found("w1", ev("a", "w1")), found("w2", ev("b", "w2", { entityId: "tsmc" }))];
    expect(run(unknown, { question: versus, proposedDerivations: [{ derivationId: "d", operation: "ratio", operandCitationIds: ["a", "b"] }] })
      .refusedDerivations[0]!.code).toBe("unestablished_cross_denominator");
    for (const operation of ["sum", "difference"] as const) {
      expect(run(results, derive(operation, "n1", "t1")).refusedDerivations[0]!.code).toBe("cross_world_arithmetic_refused");
    }
  });

  it("refuses an operand that was never cited or was left out", () => {
    for (const operands of [["n1", "ghost"], []]) {
      expect(run(results, derive("product", ...operands)).refusedDerivations[0]!.code).toBe("derivation_unsupported");
    }
  });

  it("refuses to scale two entities of one World when the denominator is unknown", () => {
    const sameWorld = [found("a",
      ev("a", "a", { entityId: "nvidia", unit: "percent", value: "36" }),
      ev("b", "a", { entityId: "tsmc", unit: "percent", value: "36" }))];
    for (const operation of ["product", "ratio"] as const) {
      expect(run(sameWorld, derive(operation, "a", "b")).refusedDerivations)
        .toEqual([{ derivationId: "d", code: "unestablished_cross_denominator" }]);
    }
  });

  it("leaves a within-World sum over one denominator alone", () => {
    expect(run(results, derive("sum", "n1", "n2")).refusedDerivations).toEqual([]);
  });
});

describe("input the verdict will not accept", () => {
  it("throws on a result outside the routed set, a second result, misfiled or duplicated evidence, or a one-sided comparison", () => {
    const question = { shape: "single" as const };
    expect(() => crossWorldVerdict({ question, routedWorldIds: ["w1"], results: [found("w2")] })).toThrow();
    expect(() => crossWorldVerdict({ question, routedWorldIds: ["w1"], results: [found("w1"), found("w1")] })).toThrow();
    expect(() => run([found("w1", ev("a", "w2"))])).toThrow();
    expect(() => run([found("w1", ev("a", "w1")), found("w2", ev("a", "w2"))])).toThrow();
    expect(() => run([found("w1")], { question: { shape: "comparison", sides: [{ entityId: "apple" }] } })).toThrow();
  });

  it("drops evidence that cannot be cited", () => {
    for (const over of [{ regionId: "" }, { documentSha256: "abc" }, { regionTextSha256: "" }, { indexBuildId: "" }]) {
      const out = run([found("w1", ev("a", "w1", over))]);
      expect([out.verdict, out.codes]).toEqual(["abstained", ["CITATION_INVALID", "missing_evidence"]]);
    }
  });

  it("gives the same verdict whatever order the Worlds and evidence arrive in", () => {
    const a = found("w1", ev("a", "w1"), ev("c", "w1", { metric: "margin" }));
    const b = found("w2", ev("b", "w2", { value: "90" }));
    const reversed = found("w1", ev("c", "w1", { metric: "margin" }), ev("a", "w1"));
    expect(run([b, reversed])).toEqual(run([a, b]));
  });
});

describe("offTopicWorlds", () => {
  const world = (worldId: string, text: string, rerankerScore: number | null = null, labels: string[] = []) =>
    ({ worldId, labels, regions: [{ text, rerankerScore }] });
  const off = (question: string, ...worlds: ReturnType<typeof world>[]) => [...offTopicWorlds(question, worlds)];
  const FED = "The Federal Open Market Committee decided to hold the interest rate.";

  it("refuses a name no World holds, whatever the shared words and the reranker say", () => {
    expect(off("What was the ECB interest rate decision?", world("w1", FED, 0.9))).toEqual(["w1"]);
    expect(off("Who won the 2022 World Cup?", world("w1", "The world economy grew in 2022.", 0.02))).toEqual(["w1"]);
  });

  it("reads an acronym the source spells out, and a name the label carries", () => {
    expect(off("What did the FOMC decide on the interest rate?", world("w1", FED))).toEqual([]);
    expect(off("What was Apple's revenue?", world("w1", "The Company's revenue rose.", null, ["Apple Inc. — Form 10-K"]))).toEqual([]);
  });

  it("judges each World on its own once every name is held somewhere", () => {
    expect(off("Compare Apple and NVIDIA revenue",
      world("w1", "Apple revenue rose."), world("w2", "NVIDIA revenue rose."), world("w3", "Revenue rose."))).toEqual(["w3"]);
  });

  // Live 2026-12-30: a labor World and a housing World. The wording below stands in for theirs, which was not captured.
  const labor = world("labor", "The Consumer Price Index (CPI) and personal consumption expenditures (PCE) price index rose. "
    + "The Federal Open Market Committee (FOMC) held the interest rate. These estimates can be revised. "
    + "Hotel prices rose during the World Cup, a decision travellers won't like.", 0.9);
  const housing = world("housing", "Sales of new single-family homes, known as new home sales, rose last month.");

  it("keeps each World that answers one part of a question spanning both", () => {
    for (const question of [
      "How do PCE, CPI and the FOMC rate decision compare with new home sales?",
      "What do PCE, CPI and FOMC say, and what happened to new home sales?",
    ]) expect(off(question, labor, housing), question).toEqual([]);
  });

  it("still leaves out a World that shares at most one word with such a question", () => {
    expect(off("What do CPI and FOMC say about new vehicles?", labor, housing)).toEqual(["housing"]);
    expect(off("What was Apple's revenue?", world("w1", "Apple revenue rose."), world("w2", "NVIDIA revenue rose.")))
      .toEqual(["w2"]);
  });

  it("does not read lower-case words as an acronym, or a mention of an event as its winner", () => {
    expect(off("What was the ECB rate decision?", labor, housing)).toEqual(["labor", "housing"]);
    expect(off("Who won the 2022 World Cup?", labor, housing)).toEqual(["labor", "housing"]);
    expect(off("Who won the 2022 World Cup?", world("w1", "Argentina won the 2022 World Cup."))).toEqual([]);
  });

  // Live 2026-12-30 on 9a92ff186: the four excerpts the ECB question was answered with.
  const FED_EXCERPTS = [
    "The Federal Reserve has made the following decisions ... Federal Open Market Committee in its statement on December 9, 2026:",
    "The Committee decided to raise the target range for the federal funds rate by 1/4 percentage point to 4 to 4-1/4 percent, ...",
    "Meanwhile, the labor force participation rate has moved down since reaching its recent peak in 2023, ...",
    "- The Board of Governors of the Federal Reserve System voted unanimously to raise the interest rate paid on reserve balances to 4.15 percent, effective December 10, 2026.",
  ].map((text) => ({ text, rerankerScore: 0.9 }));

  it("abstains on the ECB question answered with Federal Reserve excerpts, even if uncited text mentions the ECB", () => {
    // The uncited mention stands in for the packet text, which was not captured.
    for (const uncited of [[], [{ text: "The ECB also met.", context: true }]]) {
      const fed = { worldId: "fed", labels: [], regions: [...uncited, ...FED_EXCERPTS] };
      expect([...offTopicWorlds("What was the ECB rate decision?", [fed])]).toEqual(["fed"]);
      const out = run([found("fed", ev("a", "fed", { onTopic: false }))]);
      expect([out.verdict, out.label]).toEqual(["abstained", null]);
    }
  });

  // Live 2026-12-30 on efcdf34ad. The texts stand in for the cited excerpts and packet units, which were not captured.
  const split = (worldId: string, cited: string, uncited: string) =>
    ({ worldId, labels: [], regions: [{ text: cited, rerankerScore: 0.9 }, { text: uncited, context: true }] });
  const gate = (question: string, ...worlds: ReturnType<typeof split>[]) => [...offTopicWorlds(question, worlds)];

  it("keeps a spanning question when one of its names is only in an uncited unit", () => {
    const cited = split("labor", "The Consumer Price Index (CPI) rose. The Federal Open Market Committee (FOMC) held the interest rate.",
      "The personal consumption expenditures (PCE) price index rose.");
    expect(gate("How do PCE, CPI and the FOMC rate decision compare with new home sales?",
      cited, split("housing", housing.regions[0]!.text, ""))).toEqual([]);
  });

  it("abstains when no name is shown, even though uncited units hold them all", () => {
    const fed = split("fed", FED_EXCERPTS.map((e) => e.text).join(" "), "The ECB also met.");
    expect(gate("What was the ECB rate decision?", fed)).toEqual(["fed"]);
    const sport = split("labor", "Employment rose in 2022.", "Argentina won the World Cup.");
    expect(gate("Who won the 2022 World Cup?", sport)).toEqual(["labor"]);
  });

  it("does not let one cited word of a two-word name anchor it", () => {
    const sport = split("labor", "The world economy grew in 2022.", "Argentina won the Cup.");
    expect(gate("Who won the 2022 World Cup?", sport)).toEqual(["labor"]);
  });

  it("answers ECB and FOMC with only the FOMC shown if the ECB is in uncited text, and abstains if it is nowhere", () => {
    const question = "What was the ECB and FOMC rate decision?";
    expect(gate(question, split("fed", FED, "The ECB also met."))).toEqual([]);
    expect(gate(question, split("fed", FED, "Nothing else."))).toEqual(["fed"]);
  });
});

describe("a question split across Worlds", () => {
  const world = (worldId: string, text: string) => ({ worldId, labels: [], regions: [{ text }] });
  const chips = world("chips", "NVIDIA data center revenue rose. TSMC wafer shipments rose.");
  const macro = world("macro", "The FOMC held the rate and CPI rose.");
  const question = "NVIDIA 10-K와 TSMC 20-F를 FOMC, CPI, Beige Book과 비교해줘";

  it("keeps the Worlds that show their own names although one name surfaced nowhere", () => {
    expect([...offTopicWorlds(question, [chips, macro])]).toEqual([]);
  });

  it("still drops a World showing none of the names, and everything when the Worlds are not split", () => {
    expect([...offTopicWorlds(question, [chips, macro, world("farm", "Wheat output fell.")])]).toEqual(["farm"]);
    expect([...offTopicWorlds("What did the ECB and FOMC decide?", [macro, world("fed", "The FOMC met.")])])
      .toEqual(["macro", "fed"]);
  });
});

describe("askedRelationUnstated", () => {
  const asks = (question: string, text: string, aliases: string[] = []) => askedRelationUnstated(question, [{ aliases, texts: [text] }]);
  const T1 = "TSMC 순매출 중 NVIDIA의 비중은?";
  const T2 = "BIS 수출통제가 NVIDIA 중국 DC 매출을 몇 % 감소시켰나?";

  it("is true when only neighbouring figures are cited", () => {
    expect(asks(T1, "Our ten largest customers accounted for 70%, 76% and 78% of our net revenue.", ["tsmc"])).toBe(true);
    expect(asks(T1, "TSMC's ten largest customers accounted for 76% of net revenue.")).toBe(true);
    expect(asks(T2, "Data Center revenue was up 66%. China revenue was $17 billion. BIS export controls apply.")).toBe(true);
  });

  it("is false when a sentence states the relation", () => {
    expect(asks(T1, "NVIDIA accounted for 12% of our net revenue.")).toBe(false);
    expect(asks(T1, "NVIDIA accounted for 12% of net revenue.", ["tsmc"])).toBe(false);
    expect(asks(T2, "China Data Center revenue declined 45% due to the export controls.")).toBe(false);
  });

  it("does not judge a question that asks for neither", () => {
    for (const question of [
      "NVIDIA 매출은 몇 % 증가했나?", "What was Apple's revenue?", "Compare the share of NVIDIA and TSMC in AI",
      "What share of revenue came from services?",
    ]) expect(asks(question, "Nothing."), question).toBe(false);
  });
});
