import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These suites are about other gates; derived customer-data admission is pinned in derived-data-admission.test.ts.
vi.mock("@/lib/derived-data-admission", () => ({
  admitsDerivedCustomerData: async () => true, derivedCustomerDataRefusal: async () => null,
  DERIVED_DATA_REFUSED: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE",
}));

import { runRetrievalPipeline } from "./retrieval-pipeline";
import { computeRetrievalProfileDigest, type RetrievalProfile } from "./retrieval-profile";
import {
  baseInput, createHarness, PROFILE, unit, UNITS, WORKSPACE, type StoredUnit,
} from "./__fixtures__/sota-wiring/pipeline-harness";

// R1 read side, through the REAL pipeline with only the network boundary stubbed. This proves the
// wiring: which profile id the dense RPC is asked about, that the query is embedded once, that the
// fallback and the projection filter still hold. It says nothing about ranking quality on real vectors.

const harness = createHarness();
afterEach(() => harness.undo());

const COMPANION_ID = "bge-m3-v1-user";

function companionFor(primary: RetrievalProfile, patch: Partial<RetrievalProfile["embedding"]> = {}): RetrievalProfile {
  const { profileDigest: _drop, ...rest } = primary;
  const next = {
    ...rest,
    id: COMPANION_ID,
    views: ["section" as const],
    reranker: null,
    embedding: { ...primary.embedding, textProjection: "user_turns" as const, ...patch },
  };
  return { ...next, profileDigest: computeRetrievalProfileDigest(next) };
}
const COMPANION = companionFor(PROFILE);

type DenseCall = { profileId: string; embedding: number[] };
let denseCalls: DenseCall[];
let companionRule: { ids: string[]; fail?: boolean };

// The harness answers EVERY dense RPC with scenario.denseIds. Wrap it so the companion profile id gets its
// own answer and every dense call is recorded with the profile it targeted.
// harness.reset() installs a fresh fetch stub, so the wrapper is (re)installed right after every reset.
function resetWorld(units?: StoredUnit[]) {
  harness.reset(units);
  denseCalls = [];
  const inner = globalThis.fetch;
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const href = typeof url === "string" ? url : url.toString();
    if (href.includes("/rpc/search_foundation_retrieval_units_dense")) {
      const body = JSON.parse(String(init?.body));
      denseCalls.push({ profileId: body.p_retrieval_profile_id, embedding: body.p_query_embedding });
      if (body.p_retrieval_profile_id === COMPANION_ID) {
        harness.state.requests.push({ url: href, body });
        if (companionRule.fail) return { ok: false, status: 500, json: async () => null } as unknown as Response;
        return {
          ok: true, status: 200,
          json: async () => companionRule.ids.map((id) => ({ unit_id: id, distance: 0.05 })),
        } as unknown as Response;
      }
    }
    return inner(url, init);
  });
}

beforeEach(() => {
  companionRule = { ids: [] };
  resetWorld();
});

const denseProfileIds = () => denseCalls.map((call) => call.profileId);
const run = (extra: Record<string, unknown> = {}) =>
  runRetrievalPipeline({ ...baseInput(), reranker: null, ...extra } as never);

describe("R1 pipeline: default OFF", () => {
  it("searches only the primary profile and leaves no trace in diagnostics", async () => {
    const result = await run();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(denseProfileIds()).toEqual([PROFILE.id]);
    expect(Object.keys(result.diagnostics)).not.toContain("userTurnDense");
    expect(result.diagnostics.degradations.join(" ")).not.toContain("user-turn");
  });

  it("is byte-identical, requests included, whether the field is absent or undefined", async () => {
    const absent = await run();
    const absentRequests = JSON.stringify(harness.state.requests);
    resetWorld();
    const undef = await run({ userTurnDense: undefined });
    expect(JSON.stringify(undef)).toBe(JSON.stringify(absent));
    expect(JSON.stringify(harness.state.requests)).toBe(absentRequests);
  });
});

describe("R1 pipeline: user-turn dense ON", () => {
  it("replaces the dense list with the companion's and never asks the primary profile", async () => {
    harness.state.scenario.denseIds = ["retrieval-unit-2", "retrieval-unit-1"];
    companionRule.ids = ["retrieval-unit-3"];
    const result = await run({ userTurnDense: { profile: COMPANION } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(denseProfileIds()).toEqual([COMPANION_ID]);
    // The list that reached fusion is the companion's one unit, not the primary's two.
    expect(result.diagnostics.denseCandidateCount).toBe(1);
    expect(result.diagnostics.userTurnDense).toEqual({ profileId: COMPANION_ID, searches: 1, fallbackSearches: 0 });
    expect(result.diagnostics.degradations.join(" ")).not.toContain("user-turn");
  });

  it("searches the companion rows of the SAME compile run, workspace and metric", async () => {
    companionRule.ids = ["retrieval-unit-3"];
    await run({ userTurnDense: { profile: COMPANION } });
    const call = harness.state.requests.find((r) => r.url.includes("search_foundation_retrieval_units_dense"));
    expect(call?.body).toMatchObject({
      p_workspace_key: WORKSPACE,
      p_compile_run_id: "retrieval-run-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      p_retrieval_profile_id: COMPANION_ID,
      p_metric: PROFILE.indexMetric,
    });
  });

  it("embeds the query once and searches with that one vector", async () => {
    companionRule.ids = ["retrieval-unit-3"];
    const embedder = baseInput().embedder;
    const embed = vi.spyOn(embedder, "embedQuery");
    await run({ embedder, userTurnDense: { profile: COMPANION } });
    expect(embed).toHaveBeenCalledTimes(1);
    expect(denseCalls).toHaveLength(1);
    expect(denseCalls[0].embedding).toHaveLength(PROFILE.embedding.dimension);
  });

  it("falls back to the primary dense list when the world has no companion rows, and says so", async () => {
    harness.state.scenario.denseIds = ["retrieval-unit-2", "retrieval-unit-1"];
    companionRule.ids = [];
    const result = await run({ userTurnDense: { profile: COMPANION } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(denseProfileIds()).toEqual([COMPANION_ID, PROFILE.id]);
    expect(result.diagnostics.denseCandidateCount).toBe(2);
    expect(result.diagnostics.userTurnDense).toEqual({ profileId: COMPANION_ID, searches: 1, fallbackSearches: 1 });
    expect(result.diagnostics.degradations).toContain(
      "user-turn dense returned no rows for this world; used the full-text dense channel",
    );
  });

  it("falls back when the companion RPC fails, and records the failure code", async () => {
    harness.state.scenario.denseIds = ["retrieval-unit-2"];
    companionRule.fail = true;
    const result = await run({ userTurnDense: { profile: COMPANION } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(denseProfileIds()).toEqual([COMPANION_ID, PROFILE.id]);
    expect(result.diagnostics.denseCandidateCount).toBe(1);
    expect(result.diagnostics.degradations.join(" ")).toMatch(/user-turn dense skipped: RETRIEVAL_STORE_READ_FAILED/);
  });

  it("ignores an incompatible companion before any dense call and searches only the primary", async () => {
    const wrongSpace = companionFor(PROFILE, { revision: "some-other-revision" });
    companionRule.ids = ["retrieval-unit-3"];
    const result = await run({ userTurnDense: { profile: wrongSpace } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(denseProfileIds()).toEqual([PROFILE.id]);
    expect(Object.keys(result.diagnostics)).not.toContain("userTurnDense");
    expect(result.diagnostics.degradations.join(" ")).toContain("user-turn dense skipped: companion profile is in a different embedding space");
  });

  it("ignores a companion that does not declare the user_turns projection", async () => {
    const { profileDigest: _d, ...rest } = COMPANION;
    const undeclared = { ...rest, embedding: { ...PROFILE.embedding } };
    const asFull: RetrievalProfile = { ...undeclared, profileDigest: computeRetrievalProfileDigest(undeclared) };
    const result = await run({ userTurnDense: { profile: asFull } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(denseProfileIds()).toEqual([PROFILE.id]);
    expect(result.diagnostics.degradations.join(" ")).toContain("does not declare the user_turns projection");
  });

  it("does nothing without an embedder (no vector, so no search of either profile)", async () => {
    const result = await run({ embedder: null, userTurnDense: { profile: COMPANION } });
    expect(result.ok).toBe(true);
    expect(denseCalls).toHaveLength(0);
  });

  it("also routes sub-question dense searches through the companion", async () => {
    const world: StoredUnit[] = [
      unit({ unit_id: "retrieval-unit-apple", text: "Apple reported revenue growth." }),
      unit({ unit_id: "retrieval-unit-ms", text: "Microsoft reported revenue growth too." }),
    ];
    resetWorld(world);
    harness.state.scenario.lexicalIds = ["retrieval-unit-apple"];
    companionRule.ids = ["retrieval-unit-ms"];
    const result = await run({
      question: "Compare Apple and Microsoft revenue",
      userTurnDense: { profile: COMPANION },
      sota: { multihop: { decompose: true } },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Main question + two sub-questions: three dense searches, all against the companion.
    expect(denseProfileIds()).toEqual([COMPANION_ID, COMPANION_ID, COMPANION_ID]);
    expect(result.diagnostics.userTurnDense).toEqual({ profileId: COMPANION_ID, searches: 3, fallbackSearches: 0 });
  });
});

describe("R1 pipeline: access control still applies to the companion list", () => {
  it("drops a companion hit from a document the viewer's projection does not admit", async () => {
    const world: StoredUnit[] = [
      unit({ unit_id: "retrieval-unit-1", document_id: "doc-1", text: "계약 해지 통보 기간은 30일입니다." }),
      unit({ unit_id: "retrieval-unit-2", document_id: "doc-2", text: "HIDDEN document about the notice period." }),
    ];
    resetWorld(world);
    harness.state.scenario.lexicalIds = ["retrieval-unit-1"];
    companionRule.ids = ["retrieval-unit-2", "retrieval-unit-1"];
    const projection = {
      kind: "partial", key: "7:sha256:x", allowedDocumentIds: new Set(["doc-1"]), sourceCount: 2, admittedSourceCount: 1,
    };
    const result = await run({ projection, userTurnDense: { profile: COMPANION } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(denseProfileIds()).toEqual([COMPANION_ID]);
    // Only the admitted hit survived the projection filter, exactly as for the primary list.
    expect(result.diagnostics.denseCandidateCount).toBe(1);
    expect(result.packet.items.map((item) => item.unitId)).toEqual(["retrieval-unit-1"]);
    expect(JSON.stringify(result.packet)).not.toContain("HIDDEN");
  });

  it("returns the same packet as the primary list would when the companion returns the same ids", async () => {
    harness.state.scenario.denseIds = ["retrieval-unit-2", "retrieval-unit-1"];
    const off = await run();
    resetWorld();
    harness.state.scenario.denseIds = ["retrieval-unit-2", "retrieval-unit-1"];
    companionRule.ids = ["retrieval-unit-2", "retrieval-unit-1"];
    const on = await run({ userTurnDense: { profile: COMPANION } });
    expect(on.ok && off.ok).toBe(true);
    if (!on.ok || !off.ok) return;
    expect(on.packet.items.map((i) => i.unitId)).toEqual(off.packet.items.map((i) => i.unitId));
    expect(UNITS.length).toBeGreaterThan(0);
  });
});
