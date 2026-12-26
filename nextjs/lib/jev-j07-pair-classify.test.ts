import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { classifyClaimPair, j07Mode, type J07Claim, type J07Judge, type J07Pair } from "./jev-j07-pair-classify";

const ON = { TAVONEL_JEV_J07_MODE: "shadow" };
const THRESHOLDS = { top1Min: 0.8, marginMin: 0.3 }; // test values, not calibrated ones

const claim = (id: string, text: string, extra: Partial<J07Claim> = {}): J07Claim => ({ id, text, documentId: "doc-1", ...extra });
const pair = (a: Partial<J07Claim> = {}, b: Partial<J07Claim> = {}, coreReason: J07Pair["coreReason"] | null = "numeric_disagreement"): J07Pair => ({
  a: claim("a", "Revenue was 5 million.", a),
  b: claim("b", "Revenue was 7 million.", b),
  ...(coreReason ? { coreReason } : {}),
});
const scope = { subject: "Acme", period: "FY2024" };

const answer = (probabilities: Record<string, unknown>) =>
  ({ ok: true as const, probabilities, responseModel: "jev-test-1", inputTokens: 100, outputTokens: 10 });
const judgeOf = (over: Partial<J07Judge> = {}): J07Judge => ({
  private: false,
  sensitive: false,
  injectionSuspect: false,
  capReservationId: "cap-1",
  pin: {
    modelId: "jev-test",
    promptSha256: "a".repeat(64),
    schemaSha256: "b".repeat(64),
    priceSnapshot: { date: "2026-12-01", revision: "r1", promptUsdPerToken: 0.000001, completionUsdPerToken: 0.000002 },
  },
  judge: vi.fn(async () => answer({ contradiction: 0.9, revision_update: 0.05, scope_difference: 0.05 })),
  ...over,
});
const run = (p: J07Pair, judge?: J07Judge, thresholds = THRESHOLDS) => classifyClaimPair(p, { env: ON, judge, thresholds });

let info: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  info = vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("J07 flag", () => {
  it("is off by default and on any value but shadow, and then calls and logs nothing", async () => {
    for (const env of [{}, { TAVONEL_JEV_J07_MODE: "off" }, { TAVONEL_JEV_J07_MODE: "true" }, { TAVONEL_JEV_J07_MODE: "active" }]) {
      const judge = judgeOf();
      expect(j07Mode(env)).toBe("off");
      expect(await classifyClaimPair(pair(), { env, judge })).toMatchObject({
        state: "DISABLED", verdict: "uncertain", reasonCodes: ["G7_KILL_SWITCH_OFF"], cost: { calls: 0 },
      });
      expect(judge.judge).not.toHaveBeenCalled();
    }
    expect(info).not.toHaveBeenCalled();
  });
});

describe("J07 structural verdicts", () => {
  it("contradiction: same declared subject and period, across documents or within one revision", async () => {
    for (const p of [pair({ scope }, { scope, documentId: "doc-2" }), pair({ scope, revision: 2 }, { scope, revision: 2 })]) {
      expect(await run(p)).toMatchObject({
        advisory: true, verdict: "contradiction", confidence: "medium", reasonCodes: ["SAME_SCOPE_DISAGREEMENT"], cost: { calls: 0 },
      });
    }
  });

  it("no contradiction without a Core flag, a full scope, or a known revision order", async () => {
    for (const p of [
      pair({ scope }, { scope, documentId: "doc-2" }, null),
      pair({ scope: { subject: "Acme" } }, { scope: { subject: "Acme" }, documentId: "doc-2" }),
      pair({ scope }, { scope }),
    ]) expect(await run(p)).toMatchObject({ verdict: "uncertain", reasonCodes: ["NO_JUDGE"] });
  });

  it("revision_update: a later version of the same document, firmer when the scope matches", async () => {
    expect(await run(pair({ revision: 1 }, { revision: 2 }))).toMatchObject({
      verdict: "revision_update", confidence: "low", reasonCodes: ["SAME_LINEAGE_LATER_REVISION"],
    });
    expect(await run(pair({ revision: 1, scope }, { revision: 2, scope }))).toMatchObject({ verdict: "revision_update", confidence: "medium" });
  });

  it("revision numbers of different documents are not an order", async () => {
    expect(await run(pair({ revision: 1 }, { revision: 2, documentId: "doc-2" }))).toMatchObject({ verdict: "uncertain" });
  });

  it("scope_diff: a declared key differs, and outranks a later revision", async () => {
    const p = pair({ revision: 1, scope }, { revision: 2, scope: { ...scope, period: "FY2025" } });
    expect(await run(p)).toMatchObject({ verdict: "scope_difference", reasonCodes: ["SCOPE_KEY_DIFFERS"], confidence: "medium" });
  });

  it.each([
    ["Revenue was 5 million in 2023.", "Revenue was 7 million in 2024."],
    ["Q1 revenue was 5 million in 2024.", "Q2 revenue was 7 million in 2024."],
    ["2023년 매출은 5억이다.", "2024년 매출은 7억이다."],
  ])("scope_diff from period cues: %s / %s", async (a, b) => {
    expect(await run(pair({ text: a }, { text: b }))).toMatchObject({
      verdict: "scope_difference", reasonCodes: ["PERIOD_DIFFERS"], confidence: "low",
    });
  });

  it("does not read bare quantities as years", async () => {
    const p = pair({ text: "The plan allows 2000 users." }, { text: "The plan allows 2024 users." });
    expect(await run(p)).toMatchObject({ verdict: "uncertain" });
  });

  it("does not call a disputed year a difference of scope", async () => {
    const p = pair({ text: "Acme was founded in 1998." }, { text: "Acme was founded in 1999." });
    expect(await run(p)).toMatchObject({ verdict: "uncertain", reasonCodes: ["NO_JUDGE"] });
  });

  it("identical text is not a disagreement", async () => {
    expect(await run(pair({ text: "Same." }, { text: " Same. " }))).toMatchObject({ verdict: "uncertain", reasonCodes: ["IDENTICAL_TEXT"] });
  });
});

describe("J07 model stage", () => {
  it("takes a confident answer at low confidence and accounts for the call", async () => {
    expect(await run(pair(), judgeOf())).toMatchObject({
      verdict: "contradiction", confidence: "low", reasonCodes: ["MODEL_VERDICT"],
      cost: { calls: 1, inputTokens: 100, outputTokens: 10, spendMicroUsd: 120, capReservationId: "cap-1" },
    });
  });

  it("stays uncertain with the shipped null thresholds", async () => {
    expect(await classifyClaimPair(pair(), { env: ON, judge: judgeOf() })).toMatchObject({
      verdict: "uncertain", reasonCodes: ["G2_THRESHOLD_UNCALIBRATED"], cost: { calls: 1 },
    });
  });

  it.each([
    [{ contradiction: 0.5, revision_update: 0.3, scope_difference: 0.2 }, "G2_BELOW_THRESHOLD"],
    [{ contradiction: 0.9, scope_difference: 0.9 }, "G2_BAD_PROBABILITY"],
    [{ merge: 1 }, "G2_BAD_PROBABILITY"],
    [{}, "G2_BAD_PROBABILITY"],
    [{ revision_update: 1 }, "POLICY_NO_REVISION_ORDER"],
  ])("uncertain: %o", async (probabilities, reason) => {
    const judge = judgeOf({ judge: async () => answer(probabilities) });
    expect(await run(pair(), judge)).toMatchObject({ verdict: "uncertain", confidence: "none", reasonCodes: [reason] });
  });

  it.each([
    [{ private: undefined }, "G0_PRIVACY_REFUSED_OR_UNKNOWN"],
    [{ sensitive: true }, "G0_PRIVACY_REFUSED_OR_UNKNOWN"],
    [{ injectionSuspect: undefined }, "G0_INJECTION_SUSPECT_OR_UNKNOWN"],
    [{ capReservationId: " " }, "G0_NO_CAP_RESERVATION"],
    [{ pin: undefined }, "G1_PIN_INVALID"],
  ] as [Partial<J07Judge>, string][])("refuses before any call: %o", async (over, reason) => {
    const judge = judgeOf(over);
    expect(await run(pair(), judge)).toMatchObject({ state: "REFUSED", verdict: "uncertain", reasonCodes: [reason], cost: { calls: 0 } });
    expect(judge.judge).not.toHaveBeenCalled();
  });
});

describe("J07 error fallback", () => {
  it.each([
    ["throws", async () => { throw new Error("body echoes Revenue was 5 million."); }, "JUDGE_FAILED"],
    ["refuses", async () => ({ ok: false as const }), "JUDGE_REFUSED"],
    ["hangs", () => new Promise<never>(() => {}), "JUDGE_FAILED"],
  ] as [string, J07Judge["judge"], string][])("a judge that %s leaves uncertain with unknown spend", async (_name, judge, reason) => {
    const out = await run(pair(), judgeOf({ judge, timeoutMs: 5 }));
    expect(out).toMatchObject({ state: "FAILED", verdict: "uncertain", cost: { calls: 1, spendMicroUsd: -1 } });
    expect(out.reasonCodes).toContain(reason);
  });

  it("a drifted response model is rejected", async () => {
    const judge = judgeOf({ judge: async () => ({ ...answer({ contradiction: 1 }), responseModel: "other" }) });
    expect(await run(pair(), judge)).toMatchObject({ state: "FAILED", verdict: "uncertain", reasonCodes: ["G1_PIN_INVALID"] });
  });

  it("bad input never throws", async () => {
    expect(await run(pair({ text: "  " }))).toMatchObject({ verdict: "uncertain", reasonCodes: ["INPUT_INVALID"] });
    expect(await run({ a: null, b: null } as unknown as J07Pair)).toMatchObject({ state: "FAILED", reasonCodes: ["INTERNAL_ERROR"] });
  });

  it("logs hashes and labels, never claim text", async () => {
    await run(pair(), judgeOf());
    expect(info).toHaveBeenCalledTimes(1);
    expect(String(info.mock.calls[0]![0])).not.toContain("Revenue");
  });
});
