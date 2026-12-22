import { assertSotaWiringConfig, type SotaDiagnostics, type SotaWiringConfig } from "./sota-wiring";

/*
  SOTA runtime gate: the ONE place where a deployed Ask/Search can turn the SOTA retrieval switchboard
  (sota-wiring.ts) on. Everything is OFF unless BOTH environment variables below name the request's
  collection; unset, empty, misspelled, wrongly cased or unknown values are OFF. That is the pipeline that
  ran before this file existed, byte for byte (retrieval-sota-flag-off.test.ts pins it).

    TAVONEL_SOTA_RETRIEVAL_PROFILE      off (default) | docs-v1 | memory-v1 | auto
    TAVONEL_SOTA_RETRIEVAL_MEMORY_COLLECTIONS  collections:<id>,...  (auto only: these get memory-v1, rest docs-v1)
    TAVONEL_SOTA_RETRIEVAL_COLLECTIONS  collections:<id>,<id>,...  (exact ids)   | all  (docs-v1 only)

  Why there are two profiles and why they never share a scope:

    docs-v1     the document-corpus flags: bm25, exact, chunk, claim, entity, titleLink. Every one of them
                scores a unit on its own text, so it makes no assumption about what a `documentId` is.
    memory-v1   docs-v1 plus the conversational-only flags. oneUnitPerSession, sessionChannels and
                distinctSourceAnchors were tuned on LongMemEval, where `documentId` is a chat SESSION and the
                answer's evidence is spread over several sessions. In a 10-K or a patent one document holds
                several pieces of the answer (q-a10), and collapsing to one unit or one anchor per document
                drops them. memory-v1 is therefore never reachable through `all`: it needs an explicit
                collection list, so a document collection cannot get it by a broad switch.

  A profile is a constant in this file, checked at module load by assertSotaWiringConfig and by the
  key-set checks below. There is deliberately no env variable that carries JSON or single flags: a typo would
  silently become a different measurement arm. Values are read per request, so a changed value takes effect
  on the next deployment that carries it; clearing either variable and redeploying is the rollback.

  Changing what a deployed profile does, or setting these variables in a deployed environment, is a
  founder-gated decision (see the header of sota-wiring.ts).
*/

export const SOTA_RETRIEVAL_PROFILE_ENV = "TAVONEL_SOTA_RETRIEVAL_PROFILE";
export const SOTA_RETRIEVAL_COLLECTIONS_ENV = "TAVONEL_SOTA_RETRIEVAL_COLLECTIONS";
/**
 * Profile `auto` only: collection ids (`collections:<id>,<id>`) that hold CONVERSATIONAL content and therefore get
 * memory-v1. Every other collection gets docs-v1. There is no stored collection type to read this from, so the
 * operator declares it here; an unlisted conversational collection merely gets the safe document profile.
 */
export const SOTA_RETRIEVAL_MEMORY_COLLECTIONS_ENV = "TAVONEL_SOTA_RETRIEVAL_MEMORY_COLLECTIONS";

export type SotaRetrievalProfileName = "docs-v1" | "memory-v1";

/** Flags that score a unit on its own text: safe on a document corpus. */
export const SOTA_DOCUMENT_CORPUS_KEYS: readonly string[] = Object.freeze([
  "bm25", "exact", "chunk", "claim", "entity", "titleLink",
]);

/**
 * Flags whose premise is "documentId = a conversation session". They are listed by name here, not derived from
 * SotaWiringConfig, so the ban already holds for the ones that are not merged yet (oneUnitPerSession #557,
 * sessionChannels #546) and still holds when they land.
 */
export const SOTA_CONVERSATIONAL_ONLY_KEYS: readonly string[] = Object.freeze([
  "oneUnitPerSession", "sessionChannels", "distinctSourceAnchors",
]);

const DOCS_V1 = { bm25: true, exact: true, chunk: true, claim: true, entity: true, titleLink: true } as const;
// oneUnitPerSession / sessionChannels join this object in the PRs that add those keys to SotaWiringConfig.
const MEMORY_V1 = { ...DOCS_V1, distinctSourceAnchors: true } as const;

function checkedProfile(name: SotaRetrievalProfileName, raw: Readonly<Record<string, unknown>>): Readonly<SotaWiringConfig> {
  const keys = Object.keys(raw);
  if (name === "docs-v1") {
    const outside = keys.filter((key) => !SOTA_DOCUMENT_CORPUS_KEYS.includes(key));
    if (outside.length > 0) throw new Error(`SOTA profile docs-v1 may only use document-corpus flags, found ${outside.join(", ")}`);
  } else {
    const missing = SOTA_DOCUMENT_CORPUS_KEYS.filter((key) => !keys.includes(key));
    if (missing.length > 0) throw new Error(`SOTA profile ${name} must include the docs-v1 flags, missing ${missing.join(", ")}`);
  }
  return Object.freeze(assertSotaWiringConfig({ ...raw }));
}

const PROFILES: Readonly<Record<SotaRetrievalProfileName, Readonly<SotaWiringConfig>>> = Object.freeze({
  "docs-v1": checkedProfile("docs-v1", DOCS_V1),
  "memory-v1": checkedProfile("memory-v1", MEMORY_V1),
});

export type SotaRetrievalGate = {
  profile: SotaRetrievalProfileName;
  /** A fresh copy per call: the caller may hand it to the pipeline without sharing state between requests. */
  sota: SotaWiringConfig;
};

function profileName(raw: string): SotaRetrievalProfileName | null {
  return raw === "docs-v1" || raw === "memory-v1" ? raw : null;
}

/** `all` -> "all"; `collections:a,b` -> the ids; anything else (including `collections:` with no id) -> null. */
function parseScope(raw: string): "all" | readonly string[] | null {
  if (raw === "all") return "all";
  if (!raw.startsWith("collections:")) return null;
  const ids = raw.slice("collections:".length).split(",").map((id) => id.trim()).filter(Boolean);
  return ids.length > 0 ? ids : null;
}

/**
 * The SOTA switchboard for this request, or null (the pre-gate pipeline). Fail closed: null unless the profile
 * is a known name AND the scope names this collection. Both values are trimmed and matched case-sensitively.
 */
export function resolveSotaRetrievalGate(
  env: Readonly<Record<string, string | undefined>>,
  collectionId: string,
): SotaRetrievalGate | null {
  const configured = (env[SOTA_RETRIEVAL_PROFILE_ENV] ?? "").trim();
  // C1 default ON: an unset (or empty) profile is `auto` over every collection. `off` is the kill switch, and any
  // other value (misspelled, wrongly cased) is still OFF.
  const rawProfile = configured === "" ? "auto" : configured;
  if (collectionId === "") return null;
  if (rawProfile === "auto") {
    // docs-v1 unless the operator listed this id as conversational; the scope variable still has to admit it.
    const scopeRaw = (env[SOTA_RETRIEVAL_COLLECTIONS_ENV] ?? "").trim();
    const autoScope = parseScope(configured === "" && scopeRaw === "" ? "all" : scopeRaw);
    if (autoScope === null || (autoScope !== "all" && !autoScope.includes(collectionId))) return null;
    const memoryScope = parseScope((env[SOTA_RETRIEVAL_MEMORY_COLLECTIONS_ENV] ?? "").trim());
    const memory = memoryScope !== null && memoryScope !== "all" && memoryScope.includes(collectionId);
    const picked: SotaRetrievalProfileName = memory ? "memory-v1" : "docs-v1";
    return { profile: picked, sota: structuredClone(PROFILES[picked]) as SotaWiringConfig };
  }
  const profile = profileName(rawProfile);
  if (profile === null) return null;
  const scope = parseScope((env[SOTA_RETRIEVAL_COLLECTIONS_ENV] ?? "").trim());
  if (scope === null) return null;
  if (scope === "all") {
    // The conversational flags never ride a deployment-wide switch.
    if (profile !== "docs-v1") return null;
  } else if (!scope.includes(collectionId)) {
    return null;
  }
  return { profile, sota: structuredClone(PROFILES[profile]) as SotaWiringConfig };
}

/** Integers and the profile name only: never the question, a unit's text, a term or an id of a unit. */
export function sotaRetrievalLogFields(
  gate: SotaRetrievalGate,
  endpoint: "ask" | "search",
  collectionId: string,
  diagnostics: SotaDiagnostics | undefined,
): Record<string, unknown> {
  return {
    event: "sota_retrieval",
    endpoint,
    collectionId,
    profile: gate.profile,
    bm25Count: diagnostics?.bm25Count ?? 0,
    exactCount: diagnostics?.exactCount ?? 0,
    chunkCount: diagnostics?.chunkCount ?? 0,
    claimCount: diagnostics?.claimCount ?? 0,
    entityCount: diagnostics?.entityCount ?? 0,
    expandedPoolCount: diagnostics?.expandedPoolCount ?? 0,
  };
}
