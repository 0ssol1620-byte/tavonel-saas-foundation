import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These suites are about other gates; derived customer-data admission is pinned in derived-data-admission.test.ts.
vi.mock("@/lib/derived-data-admission", () => ({
  admitsDerivedCustomerData: async () => true, derivedCustomerDataRefusal: async () => null,
  DERIVED_DATA_REFUSED: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE",
}));

import {
  baseInput, COLLECTION, createHarness, MANIFEST, overlapReranker, PROFILE, stubEmbedder, unit, UNITS, WORLD_STATE,
} from "./__fixtures__/sota-wiring/pipeline-harness";

/*
  SOTAWIRE-MEASURE route contract. The REAL pipeline runs (PostgREST `fetch` is the only stub); the
  stores around it (active world, runtime resolution, attempt receipts) are fakes. What is proved:
  the door is shut unless every server-side condition holds, it never reaches a store before that,
  `sota` reaches the pipeline exactly as parsed, a bench token cannot read another workspace, and the
  response is a separate DTO without ranks or scores. Not proved: deployed behaviour.
*/

const BENCH = "pilot-acme01";
const OTHER_BENCH = "pilot-bench02";
const FOREIGN = "pilot-beta";
const FOREIGN_TEXT = "BETA-CONFIDENTIAL-SENTINEL";
const TOKEN = "t".repeat(40);
const URL_ = "https://example.test/api/internal/sota-measurement/search";

const h = vi.hoisted(() => ({
  activeWorld: vi.fn(),
  pipeline: vi.fn(),
  persist: vi.fn(),
  runtime: vi.fn(),
}));

vi.mock("@/lib/world-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./world-store")>()),
  getFoundationActiveWorld: h.activeWorld,
}));
vi.mock("@/lib/retrieval-index-status", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./retrieval-index-status")>()),
  readRetrievalIndexState: async () => ({ status: "compiled" }),
}));
vi.mock("@/lib/retrieval-runtime-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./retrieval-runtime-config")>()),
  resolveConfiguredProductionRetrievalRuntime: h.runtime,
}));
vi.mock("@/lib/model-attempt-receipt", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-attempt-receipt")>()),
  persistRetrievalModelAttempt: h.persist,
}));
vi.mock("@/lib/retrieval-pipeline", async (importOriginal) => {
  const real = await importOriginal<typeof import("./retrieval-pipeline")>();
  h.pipeline.mockImplementation(real.runRetrievalPipeline);
  return { ...real, runRetrievalPipeline: h.pipeline };
});

import { POST } from "../app/api/internal/sota-measurement/search/route";
import { runRetrievalPipeline } from "./retrieval-pipeline";

const harness = createHarness();

function enable(overrides: Record<string, string> = {}) {
  vi.stubEnv("TAVONEL_SOTA_MEASUREMENT_ROUTE", "enabled");
  vi.stubEnv("TAVONEL_SOTA_MEASUREMENT_TOKEN", TOKEN);
  vi.stubEnv("TAVONEL_SOTA_MEASUREMENT_WORKSPACES", `${BENCH},${OTHER_BENCH}`);
  for (const [name, value] of Object.entries(overrides)) vi.stubEnv(name, value);
}

const request = (body: unknown, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) =>
  new Request(URL_, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
const valid = (extra: Record<string, unknown> = {}) => ({
  workspace_key: BENCH, collection_id: COLLECTION, query: "계약 해지 통보 기간은 얼마입니까?", ...extra,
});

beforeEach(() => {
  harness.reset();
  h.activeWorld.mockReset().mockImplementation(async (workspace: string, collection: string) => (
    workspace === BENCH && collection === COLLECTION
      ? { ok: true, world: { workspaceKey: workspace, collectionId: collection, manifestDigest: MANIFEST, revision: 1, worldStateId: WORLD_STATE } }
      : { ok: false, code: "ACTIVE_WORLD_NOT_FOUND" }));
  h.runtime.mockReset().mockImplementation(async () => ({
    ok: true,
    runtime: { profile: PROFILE, embedder: stubEmbedder(), reranker: overlapReranker(), decision: { selections: [], fallbacks: [] }, routerDecision: null, controlPlaneLineage: null },
  }));
  h.persist.mockReset().mockResolvedValue({ required: false, ok: true });
  h.pipeline.mockClear();
});
afterEach(() => harness.undo());

const noStoreTouched = () => {
  expect(h.activeWorld).not.toHaveBeenCalled();
  expect(h.pipeline).not.toHaveBeenCalled();
  expect(h.runtime).not.toHaveBeenCalled();
  expect(h.persist).not.toHaveBeenCalled();
  expect(harness.state.requests).toEqual([]);
};

describe("the route does not exist unless the server-side flag is set", () => {
  it("flag unset: 404, empty body, no store touched, even with a valid token and body", async () => {
    vi.stubEnv("TAVONEL_SOTA_MEASUREMENT_TOKEN", TOKEN);
    vi.stubEnv("TAVONEL_SOTA_MEASUREMENT_WORKSPACES", BENCH);
    const response = await POST(request(valid({ sota: { bm25: true } })));
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("");
    noStoreTouched();
  });

  it.each(["", "1", "true", "ENABLED", "enabled "])("flag %j is not 'enabled': 404", async (value) => {
    enable({ TAVONEL_SOTA_MEASUREMENT_ROUTE: value });
    expect((await POST(request(valid()))).status).toBe(404);
    noStoreTouched();
  });

  it.each([
    ["no token", { TAVONEL_SOTA_MEASUREMENT_TOKEN: "" }],
    ["short token", { TAVONEL_SOTA_MEASUREMENT_TOKEN: "x".repeat(31) }],
    ["empty allow-list", { TAVONEL_SOTA_MEASUREMENT_WORKSPACES: "" }],
    ["malformed workspace in the allow-list", { TAVONEL_SOTA_MEASUREMENT_WORKSPACES: `${BENCH},../x` }],
  ])("flag on but %s: 503, never an open door", async (_label, override) => {
    enable(override);
    const response = await POST(request(valid()));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ code: "MEASUREMENT_NOT_CONFIGURED" });
    noStoreTouched();
  });
});

describe("token and workspace allow-list", () => {
  beforeEach(() => enable());

  it.each([
    ["no header", {}],
    ["wrong token", { authorization: `Bearer ${"u".repeat(40)}` }],
    ["wrong length", { authorization: "Bearer short" }],
    ["token without the Bearer scheme", { authorization: TOKEN }],
    ["Basic scheme", { authorization: `Basic ${TOKEN}` }],
    ["token one character longer", { authorization: `Bearer ${TOKEN}x` }],
  ])("%s: 401 and no store touched", async (_label, headers) => {
    const response = await POST(request(valid(), headers as Record<string, string>));
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ code: "MEASUREMENT_NOT_AUTHORIZED" });
    noStoreTouched();
  });

  it("compares digests with timingSafeEqual, not ===", () => {
    const source = readFileSync(resolve(import.meta.dirname, "sota-measurement.ts"), "utf8");
    expect(source).toContain("timingSafeEqual(digest(");
    expect(source).not.toMatch(/===\s*token|token\s*===/);
  });

  it("a workspace outside the allow-list is 403 before any store is read", async () => {
    const response = await POST(request(valid({ workspace_key: FOREIGN })));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: "MEASUREMENT_WORKSPACE_NOT_ALLOWED" });
    noStoreTouched();
  });

  it("LEAK: an allow-listed bench workspace cannot read another workspace's collection", async () => {
    // The collection belongs to BENCH; OTHER_BENCH is also allow-listed but owns nothing.
    h.activeWorld.mockImplementation(async (workspace: string, collection: string) => (
      workspace === BENCH && collection === COLLECTION
        ? { ok: true, world: { workspaceKey: workspace, collectionId: collection, manifestDigest: MANIFEST, revision: 1, worldStateId: WORLD_STATE } }
        : { ok: false, code: "ACTIVE_WORLD_NOT_FOUND" }));
    harness.state.scenario.units = UNITS.map((row) => ({ ...row, text: `${FOREIGN_TEXT} ${row.text}` }));
    const response = await POST(request(valid({ workspace_key: OTHER_BENCH })));
    expect(response.status).toBe(409);
    expect(await response.text()).not.toContain(FOREIGN_TEXT);
    expect(h.activeWorld.mock.calls).toEqual([[OTHER_BENCH, COLLECTION]]);
    expect(h.pipeline).not.toHaveBeenCalled();
    expect(harness.state.requests).toEqual([]);
  });

  it("every store call is scoped to the requested workspace, and the pipeline receives only that workspace", async () => {
    expect((await POST(request(valid()))).status).toBe(200);
    expect(h.activeWorld.mock.calls.map((call) => call[0])).toEqual([BENCH]);
    expect(h.pipeline.mock.calls[0]![0].workspaceKey).toBe(BENCH);
    expect(h.runtime.mock.calls[0]![0].workspaceKey).toBe(BENCH);
    expect(h.persist.mock.calls.every((call) => call[0].workspaceKey === BENCH)).toBe(true);
  });
});

describe("body validation fails closed", () => {
  beforeEach(() => enable());

  it.each([
    ["unknown top-level field", valid({ known_at: "2026-01-01T00:00:00Z" }), "MEASUREMENT_FIELD_UNKNOWN"],
    ["unknown sota flag", valid({ sota: { bm25: true, bm26: true } }), "SOTA_CONFIG_INVALID"],
    ["unknown multihop flag", valid({ sota: { multihop: { decompose: true, deepen: true } } }), "SOTA_CONFIG_INVALID"],
    ["unknown dates key", valid({ sota: { dates: { anchorDate: "2023-05-18", tz: "KST" } } }), "SOTA_CONFIG_INVALID"],
    ["sota flag of the wrong type", valid({ sota: { bm25: "yes" } }), "SOTA_CONFIG_INVALID"],
    ["impossible anchor date", valid({ sota: { dates: { anchorDate: "2023-02-30" } } }), "SOTA_CONFIG_INVALID"],
    ["anchor date missing", valid({ sota: { dates: {} } }), "SOTA_CONFIG_INVALID"],
    ["sota is an array", valid({ sota: [] }), "SOTA_CONFIG_INVALID"],
    ["sota is null", valid({ sota: null }), "SOTA_CONFIG_INVALID"],
    ["maxExtraRounds not an integer", valid({ sota: { multihop: { bridgeHop: true, maxExtraRounds: 1.5 } } }), "SOTA_CONFIG_INVALID"],
    ["unknown packing key", valid({ sota: { packing: { tau_min: 0.25 } } }), "SOTA_CONFIG_INVALID"],
    ["packing tauMin out of range", valid({ sota: { packing: { tauMin: 1.5 } } }), "SOTA_CONFIG_INVALID"],
    ["packing tokenBudget out of range", valid({ sota: { packing: { tokenBudget: 50 } } }), "SOTA_CONFIG_INVALID"],
    ["bad workspace id", valid({ workspace_key: "a b" }), "WORKSPACE_ID_INVALID"],
    ["bad collection id", valid({ collection_id: "collection-x" }), "COLLECTION_ID_INVALID"],
    ["short query", valid({ query: "ab" }), "QUERY_INVALID"],
    ["limit out of range", valid({ limit: 26 }), "LIMIT_INVALID"],
    ["body is an array", [], "MEASUREMENT_BODY_INVALID"],
    ["not JSON", "{not json", "INVALID_JSON"],
  ])("%s: 400 %s and no store touched", async (_label, body, code) => {
    const response = await POST(request(body));
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe(code);
    noStoreTouched();
  });

  it("an oversized body is 413 and no store is touched", async () => {
    const response = await POST(request(valid({ query: "x".repeat(5_000) })));
    expect(response.status).toBe(413);
    noStoreTouched();
  });
});

describe("sota reaches the pipeline exactly as parsed", () => {
  beforeEach(() => enable());

  it("OFF arm (sota absent): the pipeline input has no `sota` key and the receipt says so", async () => {
    const response = await POST(request(valid()));
    expect(response.status).toBe(200);
    expect(Object.keys(h.pipeline.mock.calls[0]![0])).not.toContain("sota");
    const body = await response.json();
    expect(body.receipt).toMatchObject({ flagsApplied: null, sotaActive: false, workspaceKey: BENCH, collectionId: COLLECTION });
    expect(Object.keys(body.channelCounts)).toEqual(["fused"]);
  });

  it("OFF-equality golden: sota absent, {} and all-false return the same items as the direct pipeline call", async () => {
    harness.reset();
    const direct = await runRetrievalPipeline({ ...baseInput(), reranker: overlapReranker(), contextLimit: 10 });
    if (!direct.ok) throw new Error("direct pipeline failed");
    const expected = direct.packet.items.map((item) => item.unitId);
    expect(expected.length).toBeGreaterThan(0);
    const allFalse = { bm25: false, exact: false, multihop: { decompose: false, bridgeHop: false, graphDepth2: false } };
    for (const sota of [undefined, {}, allFalse]) {
      harness.reset();
      const response = await POST(request(valid(sota === undefined ? {} : { sota })));
      const body = await response.json();
      expect(body.items.map((item: { unitId: string }) => item.unitId)).toEqual(expected);
      expect(body.receipt.sotaActive).toBe(false);
    }
  });

  it("MEASUREMENT_EMPTY keeps the requested arm and zero channel counters instead of dropping to the OFF shape", async () => {
    harness.state.scenario.lexicalIds = [];
    harness.state.scenario.denseIds = [];
    const sota = { bm25: true, exact: true, dates: { anchorDate: "2023-05-18" } };
    const response = await POST(request(valid({ sota })));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.code).toBe("MEASUREMENT_EMPTY");
    expect(body.items).toEqual([]);
    expect(body.abstentionReasons).toContain("no retrieval source returned a candidate for this question");
    expect(body.receipt).toMatchObject({ flagsApplied: sota, sotaActive: true });
    expect(body.channelCounts).toMatchObject({
      fused: 0, bm25: 0, exact: 0, dates: 0, chunk: 0, claim: 0, entity: 0, ppr: 0, linkExpansion: 0,
      pprEdgeCount: 0, linkExpansionLinkCount: 0, mmrDeferred: 0, subQuestions: 0, structure2: 0, bridgeRounds: 0,
    });
  });

  it("ON arm: the parsed config is what the pipeline gets and what the receipt records", async () => {
    const sota = { bm25: true, exact: true };
    const response = await POST(request(valid({ sota })));
    expect(response.status).toBe(200);
    expect(h.pipeline.mock.calls[0]![0].sota).toEqual(sota);
    expect(h.pipeline.mock.calls[0]![0].facetExpansion).toBeUndefined();
    const body = await response.json();
    expect(body.receipt).toMatchObject({ flagsApplied: sota, sotaActive: true });
    expect(body.channelCounts).toMatchObject({ fused: expect.any(Number), bm25: expect.any(Number), exact: expect.any(Number) });
  });

  it("packing: the switch reaches the pipeline and integer packing counts are exposed without leaking scores", async () => {
    const sota = { packing: true };
    const response = await POST(request(valid({ sota })));
    expect(response.status).toBe(200);
    expect(h.pipeline.mock.calls[0]![0].sota).toEqual(sota);
    const body = await response.json();
    expect(body.receipt).toMatchObject({ flagsApplied: sota, sotaActive: true });
    expect(body.channelCounts).toMatchObject({
      fused: expect.any(Number),
      packingSelected: expect.any(Number),
      packingAnchors: expect.any(Number),
      packingTokens: expect.any(Number),
      packingDroppedByTau: expect.any(Number),
      packingDroppedByDuplicate: expect.any(Number),
      packingDroppedByBudget: expect.any(Number),
    });
  });

  it("PPR edge counts and valid-time diagnostics are exposed as integers in channelCounts", async () => {
    harness.reset([
      unit({ unit_id: "retrieval-unit-1", claim_ids: ["claim-term"], entity_ids: ["entity-acme"], valid_from: "2026-01-01", valid_to: "2026-06-01" }),
      unit({ unit_id: "retrieval-unit-2", claim_ids: ["claim-term"], entity_ids: ["entity-acme"], valid_from: "2026-06-01", valid_to: null }),
      unit({ unit_id: "retrieval-unit-3" }),
    ]);
    const response = await POST(request(valid({ sota: { ppr: true, linkExpansion: true } })));
    expect(response.status).toBe(200);
    const body = await response.json();
    const counts = body.channelCounts as Record<string, number>;
    for (const key of [
      "pprEdgeCount", "pprMentionEdgeCount", "pprSynonymyEdgeCount", "pprMatchedEntityCount",
      "pprEntitySeedCount", "pprDenseFallback",
      "linkExpansionLinkCount", "linkExpansionFactCount", "linkExpansionCooccurrenceCount",
      "linkExpansionSemanticCount", "linkExpansionTemporalCount", "linkExpansionCausalCount",
      "temporalMetadataUnitCount", "temporalSupersededUnitCount", "temporalInvertedIntervalCount",
      "temporalQuestionRangePresent", "temporalBoostApplied", "temporalBoostedUnitCount",
      "temporalChronologicalPackingApplied", "temporalChronologicalPackingReordered",
    ]) {
      expect(Number.isInteger(counts[key]), key).toBe(true);
    }
    expect(counts.pprEdgeCount).toBe(counts.pprMentionEdgeCount! + counts.pprSynonymyEdgeCount!);
    expect(counts.linkExpansionCooccurrenceCount! + counts.linkExpansionSemanticCount!
      + counts.linkExpansionTemporalCount! + counts.linkExpansionCausalCount!).toBe(counts.linkExpansionLinkCount);
    expect(counts.temporalMetadataUnitCount).toBe(2);
    expect(counts.temporalSupersededUnitCount).toBe(1);
    expect(counts.temporalInvertedIntervalCount).toBe(0);
    // No entity keys, dates or free text leak into the counts DTO.
    const serialized = JSON.stringify(body.channelCounts);
    expect(serialized).not.toContain("entity-acme");
    expect(serialized).not.toContain("2026-06-01");
  });

  it("a pipeline refusal keeps its class: no compiled run is 409 and the attempt is still recorded", async () => {
    harness.state.scenario.runRows = [];
    expect((await POST(request(valid()))).status).toBe(409);
    expect(h.persist).toHaveBeenCalled();
  });
});

describe("receipt and public DTO", () => {
  beforeEach(() => enable());

  it("the receipt carries a request id, the pinned code sha placeholder and the world; the sha comes from the env when set", async () => {
    const first = await (await POST(request(valid()))).json();
    const second = await (await POST(request(valid()))).json();
    expect(first.receipt.receiptVersion).toBe("sota-measurement-receipt-v1");
    expect(first.receipt.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(first.receipt.requestId).not.toBe(second.receipt.requestId);
    expect(first.receipt.codeSha).toBe("UNPINNED_PLACEHOLDER");
    expect(first.receipt.worldManifestDigest).toBe(MANIFEST);
    vi.stubEnv("TAVONEL_SOTA_MEASUREMENT_CODE_SHA", "64683246a7dc8be80a0dd397405fd66c28be7170");
    expect((await (await POST(request(valid()))).json()).receipt.codeSha).toBe("64683246a7dc8be80a0dd397405fd66c28be7170");
  });

  it("exposes no rank, score, threshold, prompt, feature, cost or cut-line key anywhere, and has an exact top-level shape", async () => {
    const response = await POST(request(valid({ sota: { bm25: true, packing: true, multihop: { decompose: true, bridgeHop: true, graphDepth2: true } } })));
    const body = await response.json();
    expect(Object.keys(body).sort()).toEqual(["abstentionReasons", "channelCounts", "code", "heldConflicts", "items", "receipt"]);
    const keys: string[] = [];
    const walk = (value: unknown) => {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === "object") for (const [key, inner] of Object.entries(value)) { keys.push(key); walk(inner); }
    };
    walk(body);
    expect(keys.filter((key) => /rank|score|threshold|prompt|feature|cost|cutoff|route|diagnostic|degradation|retrieval/i.test(key))).toEqual([]);
    expect(body.items[0]).not.toHaveProperty("retrieval");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});

describe("no change to any existing route and no deployed config names the flags", () => {
  const nextjsRoot = resolve(import.meta.dirname, "..");

  // The ask route itself is no longer listed: it carries the default-OFF reader opt-in (ask-sota-reader.test.ts).
  it("the /v1 delegates do not mention sota", () => {
    for (const file of [
      "app/api/v1/collections/[id]/search/route.ts", "app/api/v1/collections/[id]/ask/route.ts",
    ]) expect(readFileSync(join(nextjsRoot, file), "utf8"), file).not.toMatch(/sota/i);
  });

  // The production search route reaches the switchboard only through the fail-closed runtime gate
  // (sota-rollout.ts, pinned in sota-rollout-routes.test.ts): no direct import of the wiring or the measurement lib.
  it("the production search route mentions sota only through the sota-rollout gate", () => {
    const source = readFileSync(join(nextjsRoot, "app/api/collections/[id]/search/route.ts"), "utf8");
    expect(source).toMatch(/from "@\/lib\/sota-rollout"/);
    expect(source).not.toMatch(/sota-(wiring|measurement|reader)/);
  });

  it("only the measurement route imports sota-wiring or sota-measurement outside lib", () => {
    const importers: string[] = [];
    const walk = (directory: string) => {
      for (const name of readdirSync(directory)) {
        const path = join(directory, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/route\.tsx?$/.test(name) && /sota-(wiring|measurement|reader)/.test(readFileSync(path, "utf8"))) importers.push(path.slice(nextjsRoot.length + 1).replace(/\\/g, "/"));
      }
    };
    walk(join(nextjsRoot, "app"));
    expect(importers.sort()).toEqual([
      // Ask: its own flag plus a per-request opt-in (ask-sota-reader.test.ts).
      "app/api/collections/[id]/ask/route.ts",
      "app/api/internal/sota-measurement/search/route.ts",
    ]);
  });

  it("no env, vercel or workflow file names a measurement variable", () => {
    const files = [join(nextjsRoot, "vercel.json"), ...readdirSync(nextjsRoot).filter((name) => name.startsWith(".env")).map((name) => join(nextjsRoot, name))];
    const workflows = resolve(nextjsRoot, "../.github/workflows");
    try { for (const name of readdirSync(workflows)) files.push(join(workflows, name)); } catch { /* no workflow directory in this checkout */ }
    for (const file of files) expect(readFileSync(file, "utf8"), file).not.toContain("TAVONEL_SOTA_MEASUREMENT");
  });
});

describe("reader opt-in", () => {
  const reader = { enabled: true };
  it("an unknown reader key is a 400", async () => {
    enable();
    const response = await POST(request(valid({ reader: { enable: true } })));
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe("SOTA_READER_CONFIG_INVALID");
  });
  it("asked for but not configured: 503 before any store read", async () => {
    enable();
    const response = await POST(request(valid({ reader })));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ code: "MEASUREMENT_READER_NOT_CONFIGURED" });
    expect(h.activeWorld).not.toHaveBeenCalled();
  });
  it("reader absent or disabled leaves the pipeline input and response without reader fields", async () => {
    enable();
    for (const extra of [{}, { reader: { enabled: false } }]) {
      const json = await (await POST(request(valid(extra)))).json();
      expect(json).not.toHaveProperty("reader");
      expect(vi.mocked(runRetrievalPipeline).mock.lastCall![0]).not.toHaveProperty("includeValidFrom");
    }
  });
  it("configured: a provider failure is reported and retrieval items are still returned", async () => {
    enable({
      TAVONEL_SOTA_MEASUREMENT_READER: "enabled",
      TAVONEL_SOTA_MEASUREMENT_READER_BASE_URL: "https://llm.example.test/v1",
      TAVONEL_SOTA_MEASUREMENT_READER_API_KEY: "key",
    });
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => (
      String(url).startsWith("https://llm.example.test") ? Promise.resolve(new Response("", { status: 500 })) : inner(url, init)));
    const response = await POST(request(valid({ reader })));
    expect(response.status).toBe(200);
    const json = await response.json();
    expect(json.items.length).toBeGreaterThan(0);
    expect(json.reader.result).toMatchObject({ ok: false, code: "SOTA_READER_TRANSPORT_FAILED" });
    expect(json.reader.result).not.toHaveProperty("citedEvidenceIds");
  });
  it("cited evidence IDs include those of a unit merged into the cited one", async () => {
    enable({
      TAVONEL_SOTA_MEASUREMENT_READER: "enabled",
      TAVONEL_SOTA_MEASUREMENT_READER_BASE_URL: "https://llm.example.test/v1",
      TAVONEL_SOTA_MEASUREMENT_READER_API_KEY: "key",
    });
    // The second unit's text is inside the first's, so the reader sees one unit (E1) for both.
    harness.reset([
      unit({ unit_id: "retrieval-unit-1", evidence_ids: ["evidence-outer"], text: "계약 해지 통보 기간은 90일입니다. 서면으로 통보합니다." }),
      unit({ unit_id: "retrieval-unit-2", evidence_ids: ["evidence-inner"], text: "계약 해지 통보 기간은 90일입니다." }),
    ]);
    const inner = globalThis.fetch;
    const content = JSON.stringify({ status: "answered", answer: "90일", citations: ["E1"] });
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => (
      String(url).startsWith("https://llm.example.test")
        ? Promise.resolve(Response.json({ choices: [{ finish_reason: "stop", message: { content } }] }))
        : inner(url, init)));
    const json = await (await POST(request(valid({ reader })))).json();
    expect(json.items).toHaveLength(2);
    expect(json.reader.result).toMatchObject({ ok: true, citedUnitIds: ["retrieval-unit-1"] });
    expect(json.reader.result.citedEvidenceIds).toEqual(["evidence-outer", "evidence-inner"]);
  });
});
