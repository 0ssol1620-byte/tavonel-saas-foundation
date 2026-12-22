import { describe, expect, it } from "vitest";
import {
  resolveSotaRetrievalGate,
  SOTA_CONVERSATIONAL_ONLY_KEYS,
  SOTA_DOCUMENT_CORPUS_KEYS,
  SOTA_RETRIEVAL_COLLECTIONS_ENV,
  SOTA_RETRIEVAL_PROFILE_ENV,
  sotaRetrievalLogFields,
} from "./sota-rollout";
import { assertSotaWiringConfig, sotaActive, sotaNeedsPool } from "./sota-wiring";

const A = `collection-${"a".repeat(32)}`;
const B = `collection-${"b".repeat(32)}`;
const env = (profile: string | undefined, collections: string | undefined): Record<string, string | undefined> => ({
  [SOTA_RETRIEVAL_PROFILE_ENV]: profile,
  [SOTA_RETRIEVAL_COLLECTIONS_ENV]: collections,
});

describe("resolveSotaRetrievalGate: fail closed", () => {
  it("C1 default ON: nothing configured serves docs-v1 to every collection; `off` is the kill switch", () => {
    for (const e of [{}, env(undefined, undefined), env("", ""), env("   ", undefined)]) {
      expect(resolveSotaRetrievalGate(e, A)?.profile).toBe("docs-v1");
      expect(resolveSotaRetrievalGate(e, B)?.sota).toEqual(resolveSotaRetrievalGate(e, A)?.sota);
    }
    expect(resolveSotaRetrievalGate(env("off", undefined), A)).toBeNull();
    expect(resolveSotaRetrievalGate(env("off", "all"), A)).toBeNull();
    expect(resolveSotaRetrievalGate({}, "")).toBeNull();
  });

  it("with no profile, an explicit scope still narrows the default and memory-v1 needs the memory list", () => {
    expect(resolveSotaRetrievalGate(env(undefined, `collections:${B}`), A)).toBeNull();
    expect(resolveSotaRetrievalGate(env(undefined, `collections:${A}`), A)?.profile).toBe("docs-v1");
    expect(resolveSotaRetrievalGate({ TAVONEL_SOTA_RETRIEVAL_MEMORY_COLLECTIONS: `collections:${A}` }, A)?.profile).toBe("memory-v1");
    expect(resolveSotaRetrievalGate({ TAVONEL_SOTA_RETRIEVAL_MEMORY_COLLECTIONS: `collections:${A}` }, B)?.profile).toBe("docs-v1");
  });

  it("is off for an unset, `off`, unknown or wrongly written profile, whatever the scope says", () => {
    for (const profile of ["off", "OFF", "docs", "docs-v2", "Docs-v1", "DOCS-V1", "docs_v1", "on", "true", "1", "all", "{\"bm25\":true}"]) {
      expect(resolveSotaRetrievalGate(env(profile, "all"), A), String(profile)).toBeNull();
      expect(resolveSotaRetrievalGate(env(profile, `collections:${A}`), A), String(profile)).toBeNull();
    }
  });

  it("is off for a known profile with no usable scope", () => {
    for (const scope of [undefined, "", "   ", "ALL", "All", "everything", "on", "true", "collections", "collections:", "collections: , ,", A, `collection:${A}`, `Collections:${A}`, `collections=${A}`, `*`]) {
      expect(resolveSotaRetrievalGate(env("docs-v1", scope), A), String(scope)).toBeNull();
      expect(resolveSotaRetrievalGate(env("memory-v1", scope), A), String(scope)).toBeNull();
    }
  });

  it("is off for a collection that is not listed (exact match only)", () => {
    expect(resolveSotaRetrievalGate(env("docs-v1", `collections:${A}`), B)).toBeNull();
    expect(resolveSotaRetrievalGate(env("docs-v1", `collections:${A}`), A.slice(0, -1))).toBeNull();
    expect(resolveSotaRetrievalGate(env("docs-v1", `collections:${A}`), `${A}x`)).toBeNull();
    expect(resolveSotaRetrievalGate(env("docs-v1", `collections:${A}`), A.toUpperCase())).toBeNull();
    expect(resolveSotaRetrievalGate(env("docs-v1", `collections:${A},,`), "")).toBeNull();
    expect(resolveSotaRetrievalGate(env("docs-v1", "all"), "")).toBeNull();
  });

  it("is on for a listed collection, with surrounding whitespace tolerated", () => {
    expect(resolveSotaRetrievalGate(env(" docs-v1 ", ` collections: ${A} , ${B} `), A)?.profile).toBe("docs-v1");
    expect(resolveSotaRetrievalGate(env("docs-v1", `collections:${A},${B}`), B)?.profile).toBe("docs-v1");
  });

  it("`all` turns docs-v1 on for every collection", () => {
    expect(resolveSotaRetrievalGate(env("docs-v1", " all "), A)?.profile).toBe("docs-v1");
    expect(resolveSotaRetrievalGate(env("docs-v1", "all"), B)?.profile).toBe("docs-v1");
  });

  it("never reads the legacy facet variable or a profile smuggled into the scope", () => {
    expect(resolveSotaRetrievalGate({ TAVONEL_ASK_FACET_RETRIEVAL: "all", TAVONEL_SOTA_RETRIEVAL_PROFILE: "off" }, A)).toBeNull();
    expect(resolveSotaRetrievalGate({ TAVONEL_ASK_FACET_RETRIEVAL: "off" }, A)?.profile).toBe("docs-v1");
    expect(resolveSotaRetrievalGate({ TAVONEL_SOTA_RETRIEVAL_PROFILE: "docs-v1" }, A)).toBeNull();
  });
});

describe("the two corpora stay separate", () => {
  it("docs-v1 is exactly the document-corpus flags and none of the conversational ones", () => {
    const gate = resolveSotaRetrievalGate(env("docs-v1", "all"), A)!;
    expect(Object.keys(gate.sota).sort()).toEqual([...SOTA_DOCUMENT_CORPUS_KEYS].sort());
    for (const key of SOTA_DOCUMENT_CORPUS_KEYS) expect((gate.sota as Record<string, unknown>)[key], key).toBe(true);
    for (const key of SOTA_CONVERSATIONAL_ONLY_KEYS) expect(gate.sota, key).not.toHaveProperty(key);
  });

  it("names the three conversational-only flags, including the two that are not merged yet", () => {
    expect([...SOTA_CONVERSATIONAL_ONLY_KEYS].sort()).toEqual(["distinctSourceAnchors", "oneUnitPerSession", "sessionChannels"]);
    expect(SOTA_DOCUMENT_CORPUS_KEYS.filter((key) => SOTA_CONVERSATIONAL_ONLY_KEYS.includes(key))).toEqual([]);
  });

  it("memory-v1 needs an explicit collection list: `all` never reaches it", () => {
    expect(resolveSotaRetrievalGate(env("memory-v1", "all"), A)).toBeNull();
    expect(resolveSotaRetrievalGate(env("memory-v1", `collections:${B}`), A)).toBeNull();
    const gate = resolveSotaRetrievalGate(env("memory-v1", `collections:${A}`), A)!;
    expect(gate.profile).toBe("memory-v1");
    expect(gate.sota).toMatchObject({ distinctSourceAnchors: true });
    for (const key of SOTA_DOCUMENT_CORPUS_KEYS) expect(gate.sota, key).toHaveProperty(key, true);
  });

  it("a collection scoped to docs-v1 gets no conversational flag, however the list is written", () => {
    for (const scope of ["all", `collections:${A}`, `collections:${B},${A}`]) {
      const gate = resolveSotaRetrievalGate(env("docs-v1", scope), A)!;
      for (const key of SOTA_CONVERSATIONAL_ONLY_KEYS) expect(gate.sota, `${scope} ${key}`).not.toHaveProperty(key);
    }
  });
});

describe("the profiles themselves", () => {
  it.each(["docs-v1", "memory-v1"] as const)("%s passes assertSotaWiringConfig, is active and needs the hydrated pool", (name) => {
    const gate = resolveSotaRetrievalGate(env(name, `collections:${A}`), A)!;
    expect(() => assertSotaWiringConfig(gate.sota)).not.toThrow();
    expect(sotaActive(gate.sota)).toBe(true);
    expect(sotaNeedsPool(gate.sota)).toBe(true);
  });

  it("keeps the measurement-only and unmeasured switches out of every deployed profile", () => {
    for (const name of ["docs-v1", "memory-v1"] as const) {
      const sota = resolveSotaRetrievalGate(env(name, `collections:${A}`), A)!.sota as Record<string, unknown>;
      for (const key of ["dates", "multihop", "packing", "mmr", "ppr", "linkExpansion", "sourceOne", "queryHygiene", "titleMention", "channelLimit"]) {
        expect(sota, `${name}.${key}`).not.toHaveProperty(key);
      }
    }
  });

  it("returns a fresh object per call, so one request cannot change the next one's profile", () => {
    const first = resolveSotaRetrievalGate(env("docs-v1", "all"), A)!;
    (first.sota as Record<string, unknown>).bm25 = false;
    delete (first.sota as Record<string, unknown>).exact;
    const second = resolveSotaRetrievalGate(env("docs-v1", "all"), A)!;
    expect(second.sota).toMatchObject({ bm25: true, exact: true });
    expect(second.sota).not.toBe(first.sota);
  });
});

describe("sotaRetrievalLogFields", () => {
  it("carries the profile, the collection and integers only", () => {
    const gate = resolveSotaRetrievalGate(env("docs-v1", "all"), A)!;
    const fields = sotaRetrievalLogFields(gate, "search", A, {
      bm25Count: 4, exactCount: 2, chunkCount: 1, claimCount: 0, entityCount: 3, expandedPoolCount: 9,
      matchedDateExpressions: ["last spring"],
    } as never);
    expect(fields).toEqual({
      event: "sota_retrieval", endpoint: "search", collectionId: A, profile: "docs-v1",
      bm25Count: 4, exactCount: 2, chunkCount: 1, claimCount: 0, entityCount: 3, expandedPoolCount: 9,
    });
    expect(JSON.stringify(fields)).not.toContain("last spring");
  });

  it("reports zeros when the pipeline returned no SOTA diagnostics", () => {
    const gate = resolveSotaRetrievalGate(env("docs-v1", "all"), A)!;
    expect(sotaRetrievalLogFields(gate, "ask", A, undefined)).toMatchObject({ bm25Count: 0, expandedPoolCount: 0 });
  });
});

describe("profile `auto`: docs-v1 unless the operator listed the collection as conversational", () => {
  const MEM = "TAVONEL_SOTA_RETRIEVAL_MEMORY_COLLECTIONS";
  const auto = (scope: string | undefined, memory?: string): Record<string, string | undefined> =>
    ({ ...env("auto", scope), [MEM]: memory });

  it("serves docs-v1 to every collection under `all`, and memory-v1 only to the listed ids", () => {
    expect(resolveSotaRetrievalGate(auto("all"), A)?.profile).toBe("docs-v1");
    expect(resolveSotaRetrievalGate(auto("all", `collections:${B}`), A)?.profile).toBe("docs-v1");
    const mem = resolveSotaRetrievalGate(auto("all", `collections:${B}`), B)!;
    expect(mem.profile).toBe("memory-v1");
    expect(mem.sota).toMatchObject({ distinctSourceAnchors: true });
  });

  it("a document collection never receives a conversational flag, whatever the memory list looks like", () => {
    for (const memory of [undefined, "", "all", "ALL", "collections:", `collections:${B}`, A, `collection:${A}`]) {
      const gate = resolveSotaRetrievalGate(auto("all", memory), A)!;
      expect(gate.profile, String(memory)).toBe("docs-v1");
      for (const key of SOTA_CONVERSATIONAL_ONLY_KEYS) expect(gate.sota, `${memory} ${key}`).not.toHaveProperty(key);
    }
  });

  it("still fails closed without a usable scope or for an unlisted collection", () => {
    for (const scope of [undefined, "", "ALL", "collections:", "*"]) expect(resolveSotaRetrievalGate(auto(scope, `collections:${A}`), A), String(scope)).toBeNull();
    expect(resolveSotaRetrievalGate(auto(`collections:${B}`, `collections:${A}`), A)).toBeNull();
    expect(resolveSotaRetrievalGate(auto("all"), "")).toBeNull();
  });

  it("is case-sensitive: `Auto` is off", () => {
    expect(resolveSotaRetrievalGate(env("Auto", "all"), A)).toBeNull();
    expect(resolveSotaRetrievalGate(env("AUTO", "all"), A)).toBeNull();
  });
});
