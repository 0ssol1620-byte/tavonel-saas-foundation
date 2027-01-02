import { describe, expect, it } from "vitest";
import { getCorpusRefusalJson, putCorpusRefusalJson } from "./r2-objects";
import {
  BLOCKED_RECHECK_MS, CORPUS_PERMANENT_REFUSAL_LIMIT, CORPUS_REFUSAL_LIMIT, nextRefusal, refusalHeld,
  type CorpusRefusal,
} from "./v2-corpus-reduce-refusals";

const refuse = (codes: string[]) => codes.reduce<CorpusRefusal | null>((state, code) => nextRefusal(state, code, 0), null)!;

describe("corpus_reduce refusal count", () => {
  it("blocks at the limit, sooner for a code that cannot change by itself", () => {
    expect(refuse(Array(CORPUS_REFUSAL_LIMIT - 1).fill("OCR_NOT_READY")).blockedAt).toBeUndefined();
    expect(refuse(Array(CORPUS_REFUSAL_LIMIT).fill("OCR_NOT_READY")).blockedAt).toBeDefined();
    expect(refuse(Array(CORPUS_PERMANENT_REFUSAL_LIMIT).fill("OCR_BINDING_INVALID")).blockedAt).toBeDefined();
  });

  it("does not start over when the codes alternate", () => {
    const codes = Array.from({ length: CORPUS_REFUSAL_LIMIT }, (_, i) => (i % 2 ? "OCR_NOT_READY" : "SCOPED_RELEASE_NOT_FOUND"));
    expect(refuse(codes)).toMatchObject({ count: CORPUS_REFUSAL_LIMIT, blockedAt: expect.any(String) });
  });

  it("blocks a corpus whose read keeps running out of time, also between other codes", () => {
    expect(refuse(Array(CORPUS_REFUSAL_LIMIT - 1).fill("CORPUS_READ_DEADLINE")).blockedAt).toBeUndefined();
    expect(refuse(Array(CORPUS_REFUSAL_LIMIT).fill("CORPUS_READ_DEADLINE"))).toMatchObject(
      { code: "CORPUS_READ_DEADLINE", count: CORPUS_REFUSAL_LIMIT, blockedAt: expect.any(String) });
    const codes = Array.from({ length: CORPUS_REFUSAL_LIMIT }, (_, i) => (i % 2 ? "OCR_NOT_READY" : "CORPUS_READ_DEADLINE"));
    expect(refuse(codes).blockedAt).toBeDefined();
  });

  it("holds a block until its re-check, and keeps the first block time", () => {
    const blocked = refuse(Array(CORPUS_REFUSAL_LIMIT).fill("OCR_NOT_READY"));
    expect(refusalHeld(blocked, BLOCKED_RECHECK_MS - 1)).toBe(true);
    expect(refusalHeld(blocked, BLOCKED_RECHECK_MS)).toBe(false);
    const again = nextRefusal(blocked, "OCR_NOT_READY", BLOCKED_RECHECK_MS);
    expect(again.blockedAt).toBe(blocked.blockedAt);
    expect(refusalHeld(again, BLOCKED_RECHECK_MS)).toBe(true);
  });

  it("refuses a key outside one workspace's corpus before any request", async () => {
    const env = { bucket: "tavonel-saas-foundation-quarantine", accountId: "a", accessKeyId: "b", secretAccessKey: "c" };
    const corpus = `corpus-${"a".repeat(32)}`;
    for (const [workspace, id] of [["../pilot-abc", corpus], ["pilot-abc", "../x"]] as const) {
      expect(await getCorpusRefusalJson(env as never, workspace, id)).toEqual({ ok: false, code: "CORPUS_KEY_INVALID" });
      expect(await putCorpusRefusalJson(env as never, workspace, id, {})).toEqual({ ok: false, code: "CORPUS_KEY_INVALID" });
    }
  });
});
