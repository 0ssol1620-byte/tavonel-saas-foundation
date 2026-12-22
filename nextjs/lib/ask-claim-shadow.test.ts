import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLAIM_SHADOW_EVENT, claimVerifyMode, recordAskClaimShadow, type ClaimJudge } from "./ask-claim-shadow";

const SHADOW = { TAVONEL_ASK_CLAIM_VERIFY_MODE: "shadow" };
const info = vi.fn();
const error = vi.fn();
beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "info").mockImplementation(info);
  vi.spyOn(console, "error").mockImplementation(error);
});
afterEach(() => { vi.restoreAllMocks(); });

const run = (extra: Partial<Parameters<typeof recordAskClaimShadow>[0]> = {}) => recordAskClaimShadow({
  collectionId: "collection-a", question: "SECRETQUESTION?", readerStatus: "answered", answer: "SECRETCLAIM grew.",
  build: () => ["SECRETEVIDENCE shrank."], env: SHADOW, ...extra,
});
const line = () => JSON.parse(String(info.mock.lastCall![0]));
const admitted = (judge: ClaimJudge["judge"]): ClaimJudge => ({ private: false, sensitive: false, judge });
const answers = (p: unknown) => admitted(async () => ({ ok: true, pUnsupported: new Map([[0, p]]) }));

describe("TAVONEL_ASK_CLAIM_VERIFY_MODE", () => {
  it("is off unless it is exactly shadow", () => {
    for (const value of [undefined, "", "off", " off "]) expect(claimVerifyMode({ TAVONEL_ASK_CLAIM_VERIFY_MODE: value })).toBe("off");
    expect(error).not.toHaveBeenCalled();
    for (const value of ["on", "enforce", "SHADOW", "true", "1"]) expect(claimVerifyMode({ TAVONEL_ASK_CLAIM_VERIFY_MODE: value }), value).toBe("off");
    expect(String(error.mock.calls[0]![0])).toContain("TAVONEL_ASK_CLAIM_VERIFY_MODE_INVALID");
  });

  it("off: computes nothing, calls nothing, logs nothing", async () => {
    const build = vi.fn(() => []);
    const judge = vi.fn();
    await run({ env: {}, build, judge: admitted(judge) });
    expect(build).not.toHaveBeenCalled();
    expect(judge).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });
});

describe("ask claim shadow", () => {
  it("with no judge logs one line of hashes and counters, escalating what is not quoted", async () => {
    await run();
    expect(info).toHaveBeenCalledTimes(1);
    expect(line()).toMatchObject({ event: CLAIM_SHADOW_EVENT, modelStage: "NOT_CONFIGURED", claims: 1, accept: 0, escalate: 1 });
    expect(String(info.mock.lastCall![0])).not.toContain("SECRET");
  });

  it("accepts only on a low score from an admitted judge", async () => {
    await run({ judge: answers(0.01) });
    expect(line()).toMatchObject({ modelStage: "ANSWERED", accept: 1, escalate: 0, scored: 1 });
  });

  it.each([
    ["refuses", admitted(async () => ({ ok: false }))],
    ["throws", admitted(async () => { throw new Error("SECRETEVIDENCE echoed"); })],
    ["never answers", { ...admitted(() => new Promise(() => {})), timeoutMs: 5 }],
    ["returns no score", admitted(async () => ({ ok: true, pUnsupported: new Map() }))],
    ["returns a bad score", answers("0.0")],
    ["returns a malformed result", admitted(async () => ({ ok: true }) as never)],
  ] as [string, ClaimJudge][])("never accepts when the judge %s", async (_name, judge) => {
    await run({ judge });
    const logged = String((info.mock.lastCall ?? error.mock.lastCall)![0]);
    expect(JSON.parse(logged)).not.toMatchObject({ accept: 1 });
    expect(logged).toContain("ESCALATE");
    expect(logged).not.toContain("SECRET");
  });

  it.each([
    [{}], [{ private: false }], [{ sensitive: false }], [{ private: true, sensitive: false }], [{ private: false, sensitive: true }],
  ])("sends nothing unless both admission facts are confirmed false: %j", async (facts) => {
    const judge = vi.fn();
    await run({ judge: { ...facts, judge } });
    expect(judge).not.toHaveBeenCalled();
    expect(line()).toMatchObject({ modelStage: "NOT_ADMITTED", accept: 0, escalate: 1 });
  });

  it("does not call the judge when nothing is pending", async () => {
    const judge = vi.fn();
    await run({ answer: "SECRETEVIDENCE shrank.", judge: admitted(judge) });
    expect(judge).not.toHaveBeenCalled();
    expect(line()).toMatchObject({ modelStage: "NOTHING_PENDING", accept: 1 });
  });

  it("never rejects, and reports a failure as ESCALATE without the message", async () => {
    await expect(run({ build: () => { throw new TypeError("SECRETEVIDENCE"); } })).resolves.toBeUndefined();
    expect(info).not.toHaveBeenCalled();
    expect(JSON.parse(String(error.mock.lastCall![0]))).toEqual(
      { event: "ask_claim_shadow_failed", collectionId: "collection-a", route: "ESCALATE", code: "TypeError" });
  });
});
