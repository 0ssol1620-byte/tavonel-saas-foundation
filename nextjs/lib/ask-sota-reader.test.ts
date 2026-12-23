import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These suites are about other gates; derived customer-data admission is pinned in derived-data-admission.test.ts.
vi.mock("@/lib/derived-data-admission", () => ({
  admitsDerivedCustomerData: async () => true, derivedCustomerDataRefusal: async () => null,
  DERIVED_DATA_REFUSED: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE",
}));


const { authorize, revalidate, activeWorld, pipeline, sourceIds, sourceAccess } = vi.hoisted(() => ({
  authorize: vi.fn(),
  revalidate: vi.fn(),
  activeWorld: vi.fn(),
  pipeline: vi.fn(),
  sourceIds: vi.fn(), sourceAccess: vi.fn(),
}));
vi.mock("@/lib/active-world-source-access", () => ({ loadActiveWorldSourceIds: sourceIds }));
vi.mock("@/lib/connector-source-access", () => ({ checkConnectorSourceAccess: sourceAccess, checkConnectorSourceAccessForViewer: sourceAccess }));
vi.mock("@/lib/developer-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./developer-auth")>()),
  authorizeFoundationRequest: authorize,
  revalidateFoundationAuthorization: revalidate,
}));
vi.mock("@/lib/world-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./world-store")>()),
  getFoundationActiveWorld: activeWorld,
}));
vi.mock("@/lib/retrieval-pipeline", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./retrieval-pipeline")>()),
  runRetrievalPipeline: pipeline,
}));

import { POST as ask } from "../app/api/collections/[id]/ask/route";
import { buildContextPacket } from "./context-packet";
import { resetWorkspaceCostGuard } from "./workspace-cost-guard";
import { resetLocalWorkspaceOperationsForTest } from "./workspace-operation-guard";

const COLLECTION = `collection-${"c".repeat(32)}`;
const PROVIDER = "https://llm.example.test/v1";
const params = Promise.resolve({ id: COLLECTION });
const packet = buildContextPacket([{
  unitId: "unit-notice", text: "The notice period is ninety days.", claimIds: [], entityIds: [],
  sourceVersionId: "version-a", evidenceIds: ["evidence-a"], pageNumber1: 1, bbox1000: null,
  authority: "official", lexicalRank: 1, rerankerScore: 0.9,
}], { worldId: COLLECTION, worldVersion: "3", retrievalProfile: "p", question: "notice period" });

const provider = vi.fn();
const post = (extra: object = {}, idempotencyKey?: string) => ask(new Request(`https://tavonel.test/api/collections/${COLLECTION}/ask`, {
  method: "POST",
  headers: {
    "content-type": "application/json", authorization: "Bearer tvnl_live_probe",
    ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
  },
  body: JSON.stringify({ question: "What is the notice period?", ...extra }),
}), { params });
const flagOn = () => {
  vi.stubEnv("TAVONEL_SOTA_ASK_READER", `collections:${COLLECTION}`);
  vi.stubEnv("TAVONEL_SOTA_ASK_READER_BASE_URL", PROVIDER);
  vi.stubEnv("TAVONEL_SOTA_ASK_READER_API_KEY", "key");
};
const on = { reader: { enabled: true } };

beforeEach(() => {
  vi.clearAllMocks();
  resetWorkspaceCostGuard();
  resetLocalWorkspaceOperationsForTest();
  sourceIds.mockResolvedValue({ ok: true, documentIds: ["source-fixture"] });
  sourceAccess.mockResolvedValue({ ok: true });
  revalidate.mockImplementation(async (_request, expected) => ({ ok: true, principal: expected }));
  authorize.mockResolvedValue({
    ok: true,
    principal: { kind: "api-key", workspaceKey: "pilot-reader", userId: "user-1", scopes: [], authorizationRevision: 7, workspaceRole: "owner" },
  });
  activeWorld.mockResolvedValue({
    ok: true,
    world: { manifestDigest: `sha256:${"d".repeat(64)}`, revision: 3, worldStateId: "world-state-1", candidateObjectKey: "k" },
  });
  pipeline.mockResolvedValue({
    ok: true, packet, validFromByUnitId: { "unit-notice": "2026-01-02" },
    diagnostics: { compileRunId: "run-1", retrievalProfileId: "p", rerankerApplied: true, gateRejections: [], degradations: [] },
  });
  provider.mockResolvedValue(Response.json({ choices: [{ finish_reason: "stop", message: {
    content: JSON.stringify({ status: "answered", answer: "Ninety days.", citations: ["E1"] }),
  } }] }));
  const inner = globalThis.fetch;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => (String(url).startsWith(PROVIDER) ? provider(url, init) : inner(url, init)));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Ask reader opt-in", () => {
  it("flag off: a reader key, even a malformed one, is ignored", async () => {
    for (const extra of [on, { reader: "nonsense" }]) {
      const response = await post(extra);
      expect(response.status).toBe(200);
      expect(await response.json()).not.toHaveProperty("reader");
      expect(pipeline.mock.lastCall![0]).not.toHaveProperty("includeValidFrom");
    }
    expect(provider).not.toHaveBeenCalled();
  });

  it("flag on for another collection, or not asked for: no provider call", async () => {
    flagOn();
    for (const extra of [{}, { reader: { enabled: false } }]) await post(extra);
    vi.stubEnv("TAVONEL_SOTA_ASK_READER", "collections:collection-other");
    await post(on);
    expect(provider).not.toHaveBeenCalled();
  });

  it("flag on and asked for: adds reader and leaves the excerpt answer as it was", async () => {
    const plain = await (await post()).json();
    flagOn();
    const json = await (await post(on)).json();
    expect(json.reader).toEqual({ ok: true, status: "answered", answer: "Ninety days.", citedEvidenceIds: ["evidence-a"], withheldUnits: 0 });
    expect(json.answerMode).toBe("evidence_excerpts");
    expect(json.answer).toBe(plain.answer);
    expect(json.receipt).toEqual(plain.receipt);
  });

  it("does not let a caller choose the model", async () => {
    flagOn();
    const response = await post({ reader: { enabled: true, model: "expensive" } });
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe("SOTA_READER_CONFIG_INVALID");
    expect(pipeline).not.toHaveBeenCalled();
  });

  it("a provider failure keeps the excerpt answer and leaks no detail", async () => {
    flagOn();
    provider.mockResolvedValue(new Response("SECRET", { status: 500 }));
    const json = await (await post(on)).json();
    expect(json.code).toBe("GROUNDED_ANSWER");
    expect(json.reader).toEqual({ ok: false, code: "SOTA_READER_TRANSPORT_FAILED", withheldUnits: 0 });
  });

  it("never runs over an abstention", async () => {
    flagOn();
    pipeline.mockResolvedValue({
      ok: true, packet: { ...packet, items: [] },
      diagnostics: { compileRunId: "run-1", retrievalProfileId: "p", rerankerApplied: false, gateRejections: [], degradations: [] },
    });
    const json = await (await post(on)).json();
    expect(json.code).toBe("ANSWER_ABSTAINED");
    expect(json).not.toHaveProperty("reader");
    expect(provider).not.toHaveBeenCalled();
  });

  it("an idempotency key is not shared between the reader and plain requests", async () => {
    flagOn();
    expect((await post({}, "reader-key-0001")).status).toBe(200);
    expect((await post(on, "reader-key-0001")).status).toBe(409);
  });

  it("flag covers the collection but the provider env is missing: reader is ignored silently", async () => {
    vi.stubEnv("TAVONEL_SOTA_ASK_READER", `collections:${COLLECTION}`);
    vi.stubEnv("TAVONEL_SOTA_ASK_READER_BASE_URL", "");
    vi.stubEnv("TAVONEL_SOTA_ASK_READER_API_KEY", "");
    for (const extra of [on, { reader: "nonsense" }]) {
      const response = await post(extra);
      expect(response.status).toBe(200);
      expect(await response.json()).not.toHaveProperty("reader");
    }
    expect(provider).not.toHaveBeenCalled();
  });
});

describe("Ask claim grounding shadow (J10)", () => {
  const run = async (mode?: string) => {
    if (mode) vi.stubEnv("TAVONEL_ASK_CLAIM_VERIFY_MODE", mode);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const response = await post(on);
    const lines = info.mock.calls.map((call) => String(call[0])).filter((text) => text.includes("tavonel.ask_claim_shadow.v1"));
    info.mockRestore();
    return { status: response.status, body: await response.json(), lines };
  };

  it("off by default: no line; shadow: one line and the same response", async () => {
    flagOn();
    const off = await run();
    // A Response body is read once, so the second request needs its own.
    provider.mockResolvedValue(Response.json({ choices: [{ finish_reason: "stop", message: {
      content: JSON.stringify({ status: "answered", answer: "Ninety days.", citations: ["E1"] }),
    } }] }));
    const shadow = await run("shadow");
    expect(off.lines).toEqual([]);
    expect(shadow.status).toBe(off.status);
    expect(shadow.body).toEqual(off.body);
    expect(shadow.lines).toHaveLength(1);
    expect(JSON.parse(shadow.lines[0]!)).toMatchObject({ evidenceCount: 1, claims: 1, escalate: 1, modelStage: "NOT_CONFIGURED" });
    expect(shadow.lines[0]).not.toContain("Ninety");
    expect(provider).toHaveBeenCalledTimes(2); // the reader only, once per request
  });

  it("a failed reader writes no line", async () => {
    flagOn();
    provider.mockResolvedValue(new Response("", { status: 500 }));
    expect((await run("shadow")).lines).toEqual([]);
  });
});
