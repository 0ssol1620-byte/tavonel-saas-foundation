import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { API_ERROR_CODE_NAMES, API_RESULT_CODES } from "./api-error-codes";
import { CONNECT_CONSENT_TEXT_VERSION } from "./connect/consent";
import { CONNECT_ERRORS } from "./connect/error-codes";
import type { PlanConsents } from "./connect/plan-quote";
import { approveIngestPlan, createIngestPlan, issueIngestQuote, parseSubmittedPlan, type Deps } from "./ingest-plans";
import { makeFakeIngestStore, type FakeIngestStore } from "./ingest-plans-fake-store";
import { resetBridgeRateWindows } from "./bridge-auth";
import { mintBridgeToken } from "./source-grants";
import { intakePricingFingerprint, quoteCompilePages, reservationPageCeiling } from "./usage-pricing";

/*
  WO-CN-07 (server half): the four Bridge routes for sending approved files, from the request in to the answer out. The storage, admission,
  reservation and customer-data modules are replaced by recorders (they have their own suites and need real services); the flags, cohort,
  credential, plan store, approval, gate and every refusal are the real code against the in-memory plan store of WO-CN-06. What each route
  must never do is asserted as often as what it does: reserve for an item nobody approved, sign a URL for a revoked grant, spend twice, or
  say anything about a file but its opaque id.
*/

const WS = "pilot-1234567890abcdef";
const USER = "59d42924-a3cc-4a09-b92d-9c86b58901a1";
const GRANT = "29d42924-a3cc-4a09-b92d-9c86b58901a1";
const OTHER_GRANT = "39d42924-a3cc-4a09-b92d-9c86b58901a1";
const T0 = new Date("2026-12-07T12:00:00.000Z");
const PDF = "application/pdf";
const PNG = "image/png";
const DIGEST = `sha256:${"ab".repeat(32)}`;

const m = vi.hoisted(() => ({
  canAdmit: vi.fn<(...a: unknown[]) => Promise<boolean>>(),
  authorizeProduct: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  reserveIntake: vi.fn<(v: Record<string, unknown>) => Promise<unknown>>(),
  releaseIntake: vi.fn<(v: Record<string, unknown>) => Promise<unknown>>(),
  reserveCompute: vi.fn<(v: Record<string, unknown>) => Promise<unknown>>(),
  settleCompute: vi.fn<(v: Record<string, unknown>) => Promise<unknown>>(),
  presign: vi.fn<(...a: unknown[]) => unknown>(),
  readSigner: vi.fn<() => unknown>(),
  headObject: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  headSignature: vi.fn<(...a: unknown[]) => Promise<unknown>>(),
  intake: { open: true },
  native: { live: false },
}));
vi.mock("../../shared/nativeTextInputs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../shared/nativeTextInputs")>()),
  get NATIVE_TEXT_INPUTS_LIVE() { return m.native.live; },
}));
vi.mock("./activation-policy", async () => {
  const actual = await vi.importActual<typeof import("./activation-policy")>("./activation-policy");
  return { ...actual, activationPolicy: { ...actual.activationPolicy, customerIntake: { reason: "closed for the test", get enabled() { return m.intake.open; } } } };
});
vi.mock("./customer-data-admission", async () => ({ ...(await vi.importActual<object>("./customer-data-admission")), canAdmitCustomerSource: m.canAdmit }));
vi.mock("./billing-product-access", async () => ({ ...(await vi.importActual<object>("./billing-product-access")), authorizeFoundationProduct: m.authorizeProduct }));
vi.mock("./intake-admission", async () => ({ ...(await vi.importActual<object>("./intake-admission")), reserveFoundationIntake: m.reserveIntake, releaseFoundationIntake: m.releaseIntake }));
vi.mock("./compute-reservation", async () => ({ ...(await vi.importActual<object>("./compute-reservation")), reserveFoundationCompute: m.reserveCompute, settleFoundationCompute: m.settleCompute }));
vi.mock("./r2-presign", async () => ({ ...(await vi.importActual<object>("./r2-presign")), presignFoundationQuarantinePut: m.presign }));
vi.mock("./r2-synthetic-canary", async () => ({
  ...(await vi.importActual<object>("./r2-synthetic-canary")), readR2SignerEnv: m.readSigner, headFoundationQuarantineObject: m.headObject, headFoundationQuarantineSignature: m.headSignature,
}));

const live = (over: Record<string, unknown> = {}) => ({
  ok: true, credentialId: GRANT, grantId: GRANT, workspaceKey: WS, userId: USER, authorizationRevision: 1, deviceLabel: "Work laptop",
  actions: ["list_metadata", "upload_for_processing"], routePolicy: "cloud_allowed", shareWithAgent: "aggregates", autoApprovePlans: false,
  validUntil: "2026-12-20T12:00:00+00:00", maxFiles: 100, maxTotalBytes: 10 ** 9, maxCredits: 100_000, maxCreditsPerPlan: 50_000, usedFiles: 0, usedTotalBytes: 0, usedCredits: 0, ...over,
});
const consents = (over: Partial<PlanConsents> = {}): PlanConsents => ({ textVersion: CONNECT_CONSENT_TEXT_VERSION, cloud_native: true, cloud_ocr: true, local_only_items: false, ...over });
const item = (itemId: string, over: Record<string, unknown> = {}) => ({
  itemId, mime: PDF, bytes: 50_000, claimedPages: 10, claimedBasis: "pdf_page_tree", route: "cloud_native", skipReason: null, folderOrder: 0, ...over,
});
const planBody = () => ({
  clientKey: "client-key-0001", localEngineInstalled: false,
  items: [item("a1"), item("a2", { bytes: 60_000, claimedPages: 20, folderOrder: 1 }), item("s1", { mime: PNG, bytes: 10_000, route: "cloud_ocr", claimedPages: null, claimedBasis: null, folderOrder: 2 }),
    item("u1", { bytes: 70_000, claimedPages: null, claimedBasis: null, folderOrder: 3 })],
});

let fake: FakeIngestStore;
let credentialAnswer: unknown;
let confirmAnswer: Response | (() => Response);
let logged: string[];
let spent: number;
/** What the fit reads when the full hold is refused: the paid balance in units, and the open holds. */
let balance: number;
let openHolds: Array<Record<string, unknown>>;
const { token } = mintBridgeToken();

const depsFor = (): Partial<Deps> => ({ now: () => T0, pricingFingerprint: () => intakePricingFingerprint(), allowance: async () => ({ ok: true as const, pagesLeft: 100_000, revision: "rev-1" }) });
const principal = () => ({
  kind: "bridge" as const, credentialId: GRANT, grantId: GRANT, workspaceKey: WS, userId: USER, authorizationRevision: 1, deviceLabel: "Work laptop",
  actions: ["list_metadata", "upload_for_processing"] as const, routePolicy: "cloud_allowed" as const, shareWithAgent: "aggregates" as const, autoApprovePlans: false,
  validUntil: "2026-12-20T12:00:00+00:00", envelope: { maxFiles: 100, maxTotalBytes: 10 ** 9, maxCredits: 100_000, maxCreditsPerPlan: 50_000 }, used: { files: 0, totalBytes: 0, credits: 0 },
});

/** A plan the person has approved: created by the Bridge, quoted with their agreement, approved (all of it, or the named items). */
async function approvedPlan(approve: { mode: "all" } | { mode: "subset"; itemIds: string[] } = { mode: "all" }) {
  const created = await createIngestPlan(principal(), parseSubmittedPlan(planBody())!);
  if (!created.ok) throw new Error(`create ${created.code}`);
  const quoted = await issueIngestQuote({ workspaceKey: WS, planId: created.planId, grantId: null, userId: USER, consents: consents(), deps: depsFor() });
  if (!quoted.ok) throw new Error(`quote ${quoted.code} ${quoted.reason}`);
  const approved = await approveIngestPlan({
    workspaceKey: WS, userId: USER, authorizationRevision: 1, planId: created.planId, quoteDigest: quoted.quote.digest, consents: consents(), approve, deps: depsFor(),
  });
  if (!approved.ok) throw new Error(`approve ${approved.code} ${approved.reason}`);
  return created.planId;
}
const row = (planId: string) => fake.rows.get(planId)!;

function post(op: string, body: unknown, over: { auth?: string | null; contentType?: string | null; raw?: string } = {}) {
  const headers: Record<string, string> = {};
  if (over.contentType !== null) headers["content-type"] = over.contentType ?? "application/json";
  if (over.auth !== null) headers.authorization = over.auth ?? `Bearer ${token}`;
  return new Request(`https://tavonel.test/api/v1/ingest/${op === "sync" ? "sync" : `upload/${op}`}`, { method: "POST", headers, body: over.raw ?? JSON.stringify(body) });
}
async function route(op: "capability" | "confirm" | "release" | "sync") {
  return op === "sync" ? import("../app/api/v1/ingest/sync/route") : import(`../app/api/v1/ingest/upload/${op}/route`);
}
async function call(op: "capability" | "confirm" | "release" | "sync", body: unknown, over: Parameters<typeof post>[2] = {}) {
  const { POST } = await route(op);
  const response = await POST(post(op, body, over));
  return { status: response.status, headers: response.headers, body: await response.json() as Record<string, unknown> };
}
const capability = (planId: string, itemId = "a1", bytes = 50_000) => call("capability", { planId, itemId, bytes });
const noSpend = () => {
  expect(m.reserveIntake).not.toHaveBeenCalled();
  expect(m.reserveCompute).not.toHaveBeenCalled();
  expect(m.presign).not.toHaveBeenCalled();
};

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://upload-routes-test.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = `sb_secret_${"x".repeat(40)}`;
  vi.stubEnv("TAVONEL_CONNECT_BRIDGE_ENABLED", "true");
  vi.stubEnv("TAVONEL_CONNECT_PLAN_ENABLED", "true");
  vi.stubEnv("TAVONEL_CONNECT_COHORT", WS);
  resetBridgeRateWindows();
  fake = makeFakeIngestStore({ workspaceKey: WS, grantId: GRANT, userId: USER });
  credentialAnswer = live();
  confirmAnswer = () => Response.json({ documentId: "ignored", status: "confirmed", confirmedAt: "2026-12-07T12:01:00+00:00" });
  logged = [];
  spent = 0;
  balance = 0;
  openHolds = [];
  for (const level of ["log", "info", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
  m.intake.open = true;
  m.native.live = false;
  for (const fn of Object.values(m)) if (typeof fn === "function") fn.mockReset();
  m.canAdmit.mockResolvedValue(true);
  m.authorizeProduct.mockResolvedValue({ ok: true, source: "paid", billingExempt: false });
  m.readSigner.mockReturnValue({ bucket: "b", accountId: "a", accessKeyId: "k", secretAccessKey: "s" });
  m.reserveIntake.mockImplementation(async (v) => ({ ok: true, result: { documentId: v.documentId, objectKey: v.objectKey, expiresAt: "2026-12-07T12:05:00+00:00", idempotentReplay: spent > 0, confirmed: false } }));
  m.reserveCompute.mockImplementation(async (v) => {
    const quote = quoteCompilePages(v.estimatedPages as number)!;
    const result = {
      reservationId: "5b9d42924-a3cc-4a09-b92d-9c86b58901a1".slice(1), documentId: v.documentId, state: "reserved", expiresAt: "2026-12-07T12:10:00+00:00",
      reservedCredits: quote.standardUnits, maximumCredits: quote.maximumUnits, billingSource: "paid", idempotentReplay: spent > 0, quote,
    };
    spent += 1;
    return { ok: true, result };
  });
  m.releaseIntake.mockResolvedValue({ ok: true });
  m.settleCompute.mockResolvedValue({ ok: true, result: {} });
  m.presign.mockImplementation((_env, input) => ({ ok: true, uploadUrl: `https://r2.test/${(input as { key: string }).key}?X-Amz-Signature=sig`, contentLength: (input as { contentLength: number }).contentLength }));
  m.headObject.mockResolvedValue({ ok: true, exists: true, key: "k", sizeBytes: 50_000, contentType: PDF, etag: "e1" });
  m.headSignature.mockResolvedValue({ ok: true, exists: true, bytes: new TextEncoder().encode("%PDF-1.7\n") });
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const name = String(input).split("/rest/v1/rpc/")[1] ?? String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    if (name === "authenticate_foundation_bridge_credential") return Response.json(credentialAnswer);
    if (name === "confirm_foundation_intake_admission") {
      const answer = typeof confirmAnswer === "function" ? confirmAnswer() : confirmAnswer;
      const payload = await answer.clone().json().catch(() => null) as Record<string, unknown> | null;
      return payload && payload.documentId === "ignored" ? Response.json({ ...payload, documentId: body.p_document_id }) : answer;
    }
    if (name.includes("/rest/v1/foundation_billing_accounts?")) return Response.json([{ credit_balance: balance }]);
    if (name.includes("/rest/v1/foundation_compute_reservations?")) return Response.json(openHolds);
    return fake.answer(name, body);
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

const OPS = ["capability", "confirm", "release", "sync"] as const;
const goodBody = (op: (typeof OPS)[number], planId: string) =>
  op === "capability" ? { planId, itemId: "a1", bytes: 50_000 } : op === "confirm" ? { planId, itemId: "a1", sourceSha256: DIGEST } : op === "release" ? { planId, itemId: "a1" } : { planId };

describe("flags, cohort and credential", () => {
  for (const op of OPS) {
    it(`${op}: bridge flag off is the 404 a missing route gives, and nothing is read`, async () => {
      const planId = await approvedPlan();
      fake.rpcs.length = 0;
      vi.stubEnv("TAVONEL_CONNECT_BRIDGE_ENABLED", "");
      const out = await call(op, goodBody(op, planId));
      expect(out.status).toBe(404);
      expect(out.body).toEqual({ code: "NOT_FOUND" });
      expect(fake.rpcs).toEqual([]);
      noSpend();
    });
    it(`${op}: plan flag off is 404 although the bridge flag is on`, async () => {
      const planId = await approvedPlan();
      fake.rpcs.length = 0;
      vi.stubEnv("TAVONEL_CONNECT_PLAN_ENABLED", "");
      expect((await call(op, goodBody(op, planId))).status).toBe(404);
      expect(fake.rpcs).toEqual([]);
      noSpend();
    });
    it(`${op}: a workspace outside the cohort, and a cohort list that is not valid, read exactly like the flag off`, async () => {
      const planId = await approvedPlan();
      vi.stubEnv("TAVONEL_CONNECT_COHORT", "pilot-someoneelse");
      const out = await call(op, goodBody(op, planId));
      expect(out.status).toBe(404);
      expect(out.body).toEqual({ code: "NOT_FOUND" });
      vi.stubEnv("TAVONEL_CONNECT_COHORT", "*");
      expect((await call(op, goodBody(op, planId))).status).toBe(404);
      noSpend();
    });
    it(`${op}: no credential, a foreign credential and a session token are each refused before any store is asked`, async () => {
      const planId = await approvedPlan();
      fake.rpcs.length = 0;
      expect(await call(op, goodBody(op, planId), { auth: null })).toMatchObject({ status: 401, body: { code: "AUTH_REQUIRED" } });
      for (const foreign of ["tvnl_live_abcdefabcdef_" + "a".repeat(43), "tvnl_mcp_abcdefabcdef_" + "a".repeat(43), "tvnl_agt_abcdefabcdef_" + "a".repeat(43)]) {
        expect(await call(op, goodBody(op, planId), { auth: `Bearer ${foreign}` })).toMatchObject({ status: 401, body: { code: "API_KEY_AUDIENCE_INVALID" } });
      }
      expect(await call(op, goodBody(op, planId), { auth: "Bearer eyJhbGciOiJIUzI1NiJ9.e30.x" })).toMatchObject({ status: 401, body: { code: "API_KEY_INVALID" } });
      expect(fake.rpcs).toEqual([]);
      noSpend();
    });
  }

  it("only POST exists on the four routes: nothing a Bridge can call reads a document or removes one (T-19)", async () => {
    for (const op of OPS) {
      const mod = await route(op) as Record<string, unknown>;
      expect(Object.keys(mod).filter((k) => /^(GET|PUT|PATCH|DELETE|HEAD)$/.test(k)), op).toEqual([]);
      expect(typeof mod.POST).toBe("function");
    }
  });

  it("the library takes no session and sets no cookie: a Bridge call never needs one", () => {
    const source = readFileSync(join(__dirname, "ingest-upload.ts"), "utf8");
    expect(source).not.toMatch(/requireFoundationSession|authorizeFoundationRequest|cookies\(|Set-Cookie/i);
  });
});

describe("the customer-intake kill switch (activationPolicy.customerIntake.enabled), as the /uploads routes read it", () => {
  const rpcCalls = () => (fetch as unknown as { mock: { calls: Array<[unknown]> } }).mock.calls.filter((c) => String(c[0]).includes("/rest/v1/rpc/"));
  for (const op of ["capability", "confirm"] as const) {
    it(`${op}: switch off is INTAKE_DISABLED 503 with Retry-After, before auth: no reservation, no signed URL, no admission or ledger write, nothing read`, async () => {
      const planId = await approvedPlan();
      fake.rpcs.length = 0;
      (fetch as unknown as { mockClear: () => void }).mockClear();
      m.intake.open = false;
      const out = await call(op, goodBody(op, planId));
      expect(out.status).toBe(503);
      expect(out.headers.get("retry-after")).toBe("60");
      expect(out.headers.get("cache-control")).toContain("no-store");
      expect(out.body).toEqual({ code: "INTAKE_DISABLED", reason: "closed for the test" });
      noSpend();
      expect(m.releaseIntake).not.toHaveBeenCalled();
      expect(m.settleCompute).not.toHaveBeenCalled();
      expect(m.headObject).not.toHaveBeenCalled();
      expect(m.headSignature).not.toHaveBeenCalled();
      expect(fake.rpcs).toEqual([]);
      expect(rpcCalls()).toEqual([]);
    });
    it(`${op}: switch off answers a caller with no credential the same (the siblings check it before auth), and the bridge flag off still wins as a 404`, async () => {
      const planId = await approvedPlan();
      m.intake.open = false;
      expect((await call(op, goodBody(op, planId), { auth: null })).status).toBe(503);
      vi.stubEnv("TAVONEL_CONNECT_BRIDGE_ENABLED", "");
      expect((await call(op, goodBody(op, planId))).status).toBe(404);
    });
  }
  it("switch on: capability and confirm behave as before (a reservation, a URL, a confirmation)", async () => {
    const planId = await approvedPlan();
    expect(await call("capability", goodBody("capability", planId))).toMatchObject({ status: 200, body: { code: "QUALIFIED" } });
    expect(m.reserveIntake).toHaveBeenCalledTimes(1);
    expect(m.presign).toHaveBeenCalledTimes(1);
    expect(await call("confirm", goodBody("confirm", planId))).toMatchObject({ status: 200, body: { code: "UPLOAD_CONFIRMED" } });
  });
  it("release and sync stay open with the switch off, as the sibling release route and a read-only sync do: a hold can be given back, a pause can be read", async () => {
    const planId = await approvedPlan();
    expect((await call("capability", goodBody("capability", planId))).status).toBe(200);
    m.intake.open = false;
    expect((await call("release", goodBody("release", planId))).status).not.toBe(503);
    expect((await call("sync", goodBody("sync", planId))).status).toBe(200);
  });
});

describe("a grant that cannot send files has no upload action (T-12 c)", () => {
  for (const [label, over] of [
    ["local-only policy", { routePolicy: "local_only", actions: ["list_metadata", "upload_for_processing"] }],
    ["no upload action", { routePolicy: "cloud_allowed", actions: ["list_metadata"] }],
  ] as const) {
    for (const op of ["capability", "confirm", "release"] as const) {
      it(`${op} for a ${label} grant is ROUTE_POLICY_LOCAL_ONLY and nothing is read or reserved`, async () => {
        const planId = await approvedPlan();
        credentialAnswer = live(over);
        fake.rpcs.length = 0;
        const out = await call(op, goodBody(op, planId));
        expect(out).toMatchObject({ status: 403, body: { code: "ROUTE_POLICY_LOCAL_ONLY" } });
        expect(fake.rpcs).toEqual([]);
        noSpend();
        expect(m.settleCompute).not.toHaveBeenCalled();
        expect(m.headObject).not.toHaveBeenCalled();
      });
    }
  }
  it("the database's own word on the grant counts too: a store that says local-only refuses although the credential read cloud", async () => {
    const planId = await approvedPlan();
    fake.grant.routePolicy = "local_only";
    expect(await capability(planId)).toMatchObject({ status: 403, body: { code: "ROUTE_POLICY_LOCAL_ONLY" } });
    noSpend();
  });
});

describe("capability", () => {
  it("answers the one-use URL of an approved item: exactly the item's quote is reserved, no name travels, nothing about the plan leaks", async () => {
    const planId = await approvedPlan();
    const out = await capability(planId);
    expect(out.status).toBe(200);
    expect(out.headers.get("cache-control")).toContain("no-store");
    expect(Object.keys(out.body).sort()).toEqual(["code", "computeReservation", "contentLength", "declaredMimeType", "documentId", "expiresInSeconds", "itemId", "replayed", "uploadUrl"]);
    expect(out.body).toMatchObject({ code: "QUALIFIED", itemId: "a1", contentLength: 50_000, declaredMimeType: PDF, expiresInSeconds: 300, replayed: false });
    expect(String(out.body.uploadUrl)).toContain(String(out.body.documentId));
    // 10 measured pages: 4 units each standard, 6 each at most.
    expect(out.body.computeReservation).toMatchObject({ reservedCredits: 40, maximumCredits: 60 });
    expect(m.reserveIntake).toHaveBeenCalledTimes(1);
    expect(m.reserveIntake.mock.calls[0]![0]).toMatchObject({
      workspaceKey: WS, userId: USER, requestedBytes: 50_000, declaredMimeType: PDF, documentId: out.body.documentId,
      objectKey: `quarantine/${WS}/${String(out.body.documentId)}/source`,
    });
    expect(m.reserveCompute.mock.calls[0]![0]).toMatchObject({ workspaceKey: WS, documentId: out.body.documentId, userId: USER, estimatedPages: 10 });
    expect(m.presign.mock.calls[0]![1]).toMatchObject({ contentType: PDF, contentLength: 50_000, expiresInSeconds: 300 });
    expect(JSON.stringify({ ...out.body, uploadUrl: undefined })).not.toMatch(new RegExp(`${GRANT}|${WS}|pilot-|quarantine/|grantId|workspaceKey|source\\.pdf|digest|fingerprint`, "i"));
    expect(logged.join("\n")).not.toContain("X-Amz-Signature");
  });

  it("an unmeasured page count is reserved at the ceiling the quote used, never less", async () => {
    const planId = await approvedPlan();
    const out = await capability(planId, "u1", 70_000);
    expect(out.status).toBe(200);
    const pages = (m.reserveCompute.mock.calls[0]![0] as { estimatedPages: number }).estimatedPages;
    expect(pages).toBe(reservationPageCeiling({ bytes: 70_000, mimeType: PDF }));
    expect(pages).toBeGreaterThan(10);
    expect(out.body.computeReservation).toMatchObject({ reservedCredits: pages * 4, maximumCredits: pages * 6 });
  });

  /** The ledger's own refusal for a hold the balance cannot cover. */
  const onBalance = (units: number) => {
    balance = units;
    m.reserveCompute.mockImplementation(async (v) => {
      const quote = quoteCompilePages(v.estimatedPages as number)!;
      if (quote.standardUnits > balance) return { ok: false, code: "GPU_CREDITS_REQUIRED" };
      return { ok: true, result: { reservationId: "r", documentId: v.documentId, state: "reserved", expiresAt: "2026-12-07T12:10:00+00:00",
        reservedCredits: quote.standardUnits, maximumCredits: quote.maximumUnits, billingSource: "paid", idempotentReplay: false } };
    });
  };

  it("an uncounted file on a balance under the ceiling holds all that is left, and is signed", async () => {
    const planId = await approvedPlan();
    onBalance(40);
    expect(await capability(planId, "u1", 70_000)).toMatchObject({ status: 200, body: { computeReservation: { reservedCredits: 40, maximumCredits: 60 } } });
    expect(m.reserveCompute.mock.calls.map(([v]) => v.estimatedPages)).toEqual([reservationPageCeiling({ bytes: 70_000, mimeType: PDF }), 10]);
  });

  it("an uncounted file takes no smaller hold beside one in flight, nor under one page", async () => {
    const planId = await approvedPlan();
    onBalance(40);
    openHolds = [{ reservation_id: "h", state: "reserved", expires_at: "2999-01-01T00:00:00+00:00", reserved_credits: 800 }];
    expect(await capability(planId, "u1", 70_000)).toMatchObject({ status: 402, body: { code: "NEEDS_ALLOWANCE" } });
    openHolds = [];
    onBalance(3);
    expect(await capability(planId, "u1", 70_000)).toMatchObject({ status: 402, body: { code: "NEEDS_ALLOWANCE" } });
    expect(m.presign).not.toHaveBeenCalled();
  });

  it("a counted item is never held below its quote, whatever is left", async () => {
    const planId = await approvedPlan();
    onBalance(36);
    expect(await capability(planId)).toMatchObject({ status: 402, body: { code: "NEEDS_ALLOWANCE" } });
    expect(m.reserveCompute).toHaveBeenCalledTimes(1);
    // Nor accepted below it if the ledger answers short.
    m.reserveCompute.mockImplementationOnce(async (v) => ({
      ok: true, result: { reservationId: "r", documentId: v.documentId, state: "reserved", expiresAt: "2026-12-07T12:10:00+00:00", reservedCredits: 4, maximumCredits: 6, billingSource: "paid", idempotentReplay: false },
    }));
    expect(await capability(planId)).toMatchObject({ status: 409, body: { code: "ENVELOPE_EXCEEDED", reason: "reservation_differs" } });
    expect(m.presign).not.toHaveBeenCalled();
  });

  it("a repeat of the same item is the same document and the ledger answers it, never a second document (T-24)", async () => {
    const planId = await approvedPlan();
    const first = await capability(planId);
    const second = await capability(planId);
    expect(second.body.documentId).toBe(first.body.documentId);
    expect(second.body.replayed).toBe(true);
    expect(m.reserveCompute.mock.calls.map((c) => c[0].documentId)).toEqual([first.body.documentId, first.body.documentId]);
    const other = await capability(planId, "a2", 60_000);
    expect(other.body.documentId).not.toBe(first.body.documentId);
  });

  it("the document id is namespaced by grant, plan and item", async () => {
    const { uploadDocumentId } = await import("./ingest-upload");
    const P1 = "49999999-a3cc-4a09-b92d-9c86b58901a1";
    const P2 = "49999998-a3cc-4a09-b92d-9c86b58901a1";
    const base = await uploadDocumentId(WS, GRANT, P1, "a1");
    expect(await uploadDocumentId(WS, GRANT, P1, "a1")).toBe(base);
    expect(new Set([base, await uploadDocumentId(WS, OTHER_GRANT, P1, "a1"), await uploadDocumentId(WS, GRANT, P2, "a1"), await uploadDocumentId(WS, GRANT, P1, "a2"), await uploadDocumentId("pilot-other", GRANT, P1, "a1")]).size).toBe(5);
  });

  it("a plan nobody approved has no capability (T-7): draft, proposed, withdrawn and expired are each refused with nothing reserved", async () => {
    const approved = await approvedPlan();
    row(approved).expired = true;
    expect(await capability(approved)).toMatchObject({ status: 409, body: { code: "PLAN_APPROVAL_EXPIRED" } });
    const created = await createIngestPlan(principal(), { ...parseSubmittedPlan(planBody())!, clientKey: "client-key-0002" });
    const planId = created.ok ? created.planId : "";
    expect(await capability(planId)).toMatchObject({ status: 409, body: { code: "NOT_APPROVED" } });
    const quoted = await issueIngestQuote({ workspaceKey: WS, planId, grantId: null, userId: USER, consents: consents(), deps: depsFor() });
    expect(quoted.ok).toBe(true);
    expect(await capability(planId)).toMatchObject({ status: 409, body: { code: "NOT_APPROVED" } });
    row(planId).state = "withdrawn";
    expect(await capability(planId)).toMatchObject({ status: 409, body: { code: "PLAN_APPROVAL_EXPIRED" } });
    noSpend();
  });

  it("an item the person did not approve is ITEM_NOT_FOUND: a held item, an id the plan lacks, and another grant's plan", async () => {
    const planId = await approvedPlan({ mode: "subset", itemIds: ["a1"] });
    expect(await capability(planId, "a2", 60_000)).toMatchObject({ status: 404, body: { code: "ITEM_NOT_FOUND" } });
    expect(await capability(planId, "s1", 10_000)).toMatchObject({ status: 404, body: { code: "ITEM_NOT_FOUND" } });
    expect(await capability(planId, "zz", 1)).toMatchObject({ status: 404, body: { code: "ITEM_NOT_FOUND" } });
    row(planId).grantId = OTHER_GRANT;
    expect(await capability(planId)).toMatchObject({ status: 404, body: { code: "NOT_FOUND" } });
    noSpend();
  });

  it("a route the person did not agree to has no capability (T-12 b): the consent flag, the consent record, a foreign text version and a record of another plan", async () => {
    const planId = await approvedPlan();
    const approval = () => row(planId).approval as { consents: Record<string, unknown>; consentRecords: Array<Record<string, unknown>> };
    const original = structuredClone(approval());
    const cases: Array<[string, () => void]> = [
      ["flag false", () => { approval().consents.cloud_native = false; }],
      ["no record of the route", () => { approval().consentRecords = approval().consentRecords.filter((r) => r.kind !== "cloud_native"); }],
      ["record by someone else", () => { approval().consentRecords.forEach((r) => { r.recordedBy = "agent"; }); }],
      ["record for another plan", () => { approval().consentRecords.forEach((r) => { r.planId = "49999990-a3cc-4a09-b92d-9c86b58901a1"; }); }],
      ["record for another grant", () => { approval().consentRecords.forEach((r) => { r.grantId = OTHER_GRANT; }); }],
      ["record that covers no item", () => { approval().consentRecords.forEach((r) => { r.itemCount = 0; }); }],
      ["unknown text version on the consents", () => { approval().consents.textVersion = "tavonel.consent.v0"; }],
      ["unknown text version on the record", () => { approval().consentRecords.forEach((r) => { r.textVersion = "tavonel.consent.v0"; }); }],
    ];
    for (const [label, tamper] of cases) {
      row(planId).approval = structuredClone(original);
      tamper();
      expect(await capability(planId), label).toMatchObject({ status: 403, body: { code: "ROUTE_CONSENT_MISSING" } });
    }
    noSpend();
    // The OCR item is judged by its own route: agreeing to the native route is not agreement to the other.
    row(planId).approval = structuredClone(original);
    approval().consentRecords = approval().consentRecords.filter((r) => r.kind !== "cloud_ocr");
    expect((await capability(planId, "a1")).status).toBe(200);
    expect(await capability(planId, "s1", 10_000)).toMatchObject({ status: 403, body: { code: "ROUTE_CONSENT_MISSING" } });
  });

  it("a file that is not the size that was approved is ITEM_CHANGED and nothing is reserved (T-14)", async () => {
    const planId = await approvedPlan();
    for (const bytes of [49_999, 50_001, 1, 10 ** 9]) expect(await capability(planId, "a1", bytes), String(bytes)).toMatchObject({ status: 409, body: { code: "ITEM_CHANGED" } });
    noSpend();
  });

  it("a price that moved since the quote the person saw is INTAKE_PRICE_STALE and nothing is reserved (T-7)", async () => {
    const planId = await approvedPlan();
    row(planId).pricingFingerprint = "an-older-price";
    expect(await capability(planId)).toMatchObject({ status: 409, body: { code: "INTAKE_PRICE_STALE" } });
    row(planId).pricingFingerprint = null;
    expect(await capability(planId)).toMatchObject({ status: 409, body: { code: "INTAKE_PRICE_STALE" } });
    noSpend();
  });

  it("an approval that no longer covers its items is ENVELOPE_EXCEEDED and nothing is reserved (T-11)", async () => {
    const planId = await approvedPlan();
    const original = { files: row(planId).approvedFiles, bytes: row(planId).approvedBytes, credits: row(planId).approvedCredits };
    expect(original.credits).toBeGreaterThan(1);
    for (const [label, tamper] of [
      ["credits", () => { row(planId).approvedCredits = original.credits - 1; }],
      ["bytes", () => { row(planId).approvedBytes = original.bytes - 1; }],
      ["files", () => { row(planId).approvedFiles = original.files - 1; }],
    ] as const) {
      Object.assign(row(planId), { approvedFiles: original.files, approvedBytes: original.bytes, approvedCredits: original.credits });
      tamper();
      expect(await capability(planId), label).toMatchObject({ status: 409, body: { code: "ENVELOPE_EXCEEDED", reason: label } });
    }
    Object.assign(row(planId), { approvedFiles: original.files, approvedBytes: original.bytes, approvedCredits: original.credits });
    fake.grant.usedCredits = fake.grant.maxCredits + 1;
    expect(await capability(planId)).toMatchObject({ status: 409, body: { code: "ENVELOPE_EXCEEDED", reason: "grant" } });
    fake.grant.usedCredits = 0;
    fake.grant.usedFiles = fake.grant.maxFiles + 1;
    expect(await capability(planId)).toMatchObject({ status: 409, body: { code: "ENVELOPE_EXCEEDED", reason: "grant" } });
    fake.grant.usedFiles = 0;
    fake.grant.maxCreditsPerPlan = 59;
    expect(await capability(planId)).toMatchObject({ status: 409, body: { code: "ENVELOPE_EXCEEDED", reason: "per_plan" } });
    noSpend();
  });

  it("a reservation that is not the item's own quote is undone and no URL is signed (T-11)", async () => {
    const planId = await approvedPlan();
    m.reserveCompute.mockImplementationOnce(async (v) => ({
      ok: true, result: { reservationId: "r", documentId: v.documentId, state: "reserved", expiresAt: "2026-12-07T12:10:00+00:00", reservedCredits: 40, maximumCredits: 61, billingSource: "paid", idempotentReplay: false },
    }));
    expect(await capability(planId)).toMatchObject({ status: 409, body: { code: "ENVELOPE_EXCEEDED", reason: "reservation_differs" } });
    expect(m.settleCompute).toHaveBeenCalledWith(expect.objectContaining({ outcome: "released", actualCredits: 0, workspaceKey: WS }));
    expect(m.releaseIntake).toHaveBeenCalledTimes(1);
    expect(m.presign).not.toHaveBeenCalled();
  });

  it("the plan's included pages used up pauses it as NEEDS_ALLOWANCE with a way back, gives the hold back, and signs nothing", async () => {
    const planId = await approvedPlan();
    for (const code of ["GPU_CREDITS_REQUIRED", "STUDIO_SUBSCRIPTION_REQUIRED", "SUBSCRIPTION_REQUIRED", "BILLING_ACCOUNT_REQUIRED", "TRIAL_PAGE_LIMIT_EXCEEDED"]) {
      m.releaseIntake.mockClear();
      m.reserveCompute.mockResolvedValueOnce({ ok: false, code });
      const out = await capability(planId);
      expect(out, code).toMatchObject({ status: 402, body: { code: "NEEDS_ALLOWANCE", reason: "allowance_used", requote: "new_plan" } });
      expect(out.body.message).toBe(CONNECT_ERRORS.NEEDS_ALLOWANCE.message);
      expect(out.body.next).toBe(CONNECT_ERRORS.NEEDS_ALLOWANCE.next);
      expect(m.releaseIntake, code).toHaveBeenCalledTimes(1);
    }
    expect(m.presign).not.toHaveBeenCalled();
    // Everything else the ledger refuses stays its own code: only the allowance pauses the plan.
    m.reserveCompute.mockResolvedValueOnce({ ok: false, code: "COMPUTE_LEDGER_FAILED" });
    expect(await capability(planId)).toMatchObject({ status: 503, body: { code: "COMPUTE_LEDGER_FAILED" } });
    m.reserveCompute.mockResolvedValueOnce({ ok: false, code: "BILLING_HOLD" });
    expect(await capability(planId)).toMatchObject({ status: 402, body: { code: "BILLING_HOLD" } });
    m.reserveCompute.mockResolvedValueOnce({ ok: false, code: "COMPUTE_IDEMPOTENCY_CONFLICT" });
    expect(await capability(planId)).toMatchObject({ status: 409, body: { code: "COMPUTE_IDEMPOTENCY_CONFLICT" } });
  });

  it("an admission the intake refuses keeps its own answer and reserves no compute", async () => {
    const planId = await approvedPlan();
    for (const [code, status, shown] of [
      ["INTAKE_FILE_TOO_LARGE", 413, "SOURCE_EXCEEDS_PROCESSING_CEILING"], ["INTAKE_RATE_LIMITED", 429, "INTAKE_RATE_LIMITED"], ["STORAGE_ALLOWANCE_EXHAUSTED", 402, "STORAGE_ALLOWANCE_EXHAUSTED"],
      ["INTAKE_IDEMPOTENCY_CONFLICT", 409, "IDEMPOTENCY_CONFLICT"], ["INTAKE_ADMISSION_FAILED", 503, "INTAKE_ADMISSION_FAILED"],
    ] as const) {
      m.reserveIntake.mockResolvedValueOnce({ ok: false, code });
      expect(await capability(planId), code).toMatchObject({ status, body: { code: shown } });
    }
    expect(m.reserveCompute).not.toHaveBeenCalled();
    expect(m.presign).not.toHaveBeenCalled();
  });

  it("an item already stored is UPLOAD_ALREADY_STORED: no second hold and no second URL (T-24)", async () => {
    const planId = await approvedPlan();
    m.reserveIntake.mockImplementationOnce(async (v) => ({ ok: true, result: { documentId: v.documentId, objectKey: v.objectKey, expiresAt: "2026-12-07T12:05:00+00:00", idempotentReplay: true, confirmed: true } }));
    expect(await capability(planId)).toMatchObject({ status: 409, body: { code: "UPLOAD_ALREADY_STORED" } });
    expect(m.reserveCompute).not.toHaveBeenCalled();
    expect(m.presign).not.toHaveBeenCalled();
  });

  it("the customer-data gate, the signer and the product each refuse before any reservation", async () => {
    const planId = await approvedPlan();
    m.canAdmit.mockResolvedValueOnce(false);
    expect(await capability(planId)).toMatchObject({ status: 403, body: { code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE" } });
    m.readSigner.mockReturnValueOnce(null);
    expect(await capability(planId)).toMatchObject({ status: 503, body: { code: "SIGNER_NOT_CONFIGURED" } });
    m.authorizeProduct.mockResolvedValueOnce({ ok: false, code: "SUBSCRIPTION_REQUIRED", status: 402 });
    expect(await capability(planId)).toMatchObject({ status: 402, body: { code: "SUBSCRIPTION_REQUIRED" } });
    noSpend();
  });

  it("a signer that fails gives the holds back", async () => {
    const planId = await approvedPlan();
    m.presign.mockReturnValueOnce({ ok: false, code: "PRESIGN_FAILED" });
    expect(await capability(planId)).toMatchObject({ status: 503, body: { code: "PRESIGN_FAILED" } });
    expect(m.settleCompute).toHaveBeenCalledTimes(1);
    expect(m.releaseIntake).toHaveBeenCalledTimes(1);
  });

  it("only metadata is accepted: another content type, an oversize body, a name, a path, content or any extra key is refused before the plan is read", async () => {
    const planId = await approvedPlan();
    fake.rpcs.length = 0;
    expect(await call("capability", { planId, itemId: "a1", bytes: 50_000 }, { contentType: "text/plain" })).toMatchObject({ status: 415, body: { code: "METADATA_ONLY_ENDPOINT" } });
    expect(await call("capability", { planId, itemId: "a1", bytes: 50_000 }, { contentType: null })).toMatchObject({ status: 415 });
    expect(await call("capability", { planId, itemId: "a1", bytes: 50_000, pad: "x".repeat(2_000) })).toMatchObject({ status: 413 });
    expect(await call("capability", null, { raw: "{not json" })).toMatchObject({ status: 400, body: { code: "INVALID_JSON" } });
    for (const extra of [{ originalFilename: "payroll.pdf" }, { path: "C:/x" }, { content: "aGk=" }, { declaredMimeType: PDF }, { workspaceKey: "pilot-other" }, { grantId: GRANT }]) {
      expect(await call("capability", { planId, itemId: "a1", bytes: 50_000, ...extra }), JSON.stringify(Object.keys(extra))).toMatchObject({ status: 400, body: { code: "INPUT_INVALID" } });
    }
    for (const bad of [{ planId: "x", itemId: "a1", bytes: 1 }, { planId, itemId: "../a", bytes: 1 }, { planId, itemId: "a1", bytes: "50000" }, { planId, itemId: "a1", bytes: 0 }, { planId, itemId: "a1", bytes: -5 }, { planId, itemId: "a1", bytes: 1.5 }, { planId, itemId: "a1" }, []]) {
      expect(await call("capability", bad), JSON.stringify(bad)).toMatchObject({ status: 400, body: { code: "INPUT_INVALID" } });
    }
    expect(fake.rpcs.filter((r) => r.name !== "authenticate_foundation_bridge_credential")).toEqual([]);
    noSpend();
  });
});

describe("revoke ends the calls at once, in both orders (T-9)", () => {
  it("a revoke before the call: the credential is refused first, and a store that already says so refuses the same way", async () => {
    const planId = await approvedPlan();
    credentialAnswer = { ok: false, reason: "revoked" };
    expect(await capability(planId)).toMatchObject({ status: 401, body: { code: "GRANT_REVOKED" } });
    credentialAnswer = { ok: false, reason: "expired" };
    expect(await capability(planId)).toMatchObject({ status: 401, body: { code: "GRANT_EXPIRED" } });
    credentialAnswer = { ok: false, reason: "authorization_changed" };
    expect(await capability(planId)).toMatchObject({ status: 403, body: { code: "API_KEY_AUTHORIZATION_REVOKED" } });
    credentialAnswer = live();
    fake.grant.live = false;
    for (const op of ["capability", "confirm", "release", "sync"] as const) expect(await call(op, goodBody(op, planId)), op).toMatchObject({ status: 401, body: { code: "GRANT_REVOKED" } });
    noSpend();
    expect(m.settleCompute).not.toHaveBeenCalled();
    expect(m.headObject).not.toHaveBeenCalled();
  });

  it("a revoke that lands while the holds are being made: they are given back and no URL is signed", async () => {
    const planId = await approvedPlan();
    m.reserveCompute.mockImplementationOnce(async (v) => {
      fake.grant.live = false;
      const quote = quoteCompilePages(v.estimatedPages as number)!;
      return { ok: true, result: { reservationId: "r", documentId: v.documentId, state: "reserved", expiresAt: "2026-12-07T12:10:00+00:00", reservedCredits: quote.standardUnits, maximumCredits: quote.maximumUnits, billingSource: "paid", idempotentReplay: false } };
    });
    expect(await capability(planId)).toMatchObject({ status: 401, body: { code: "GRANT_REVOKED" } });
    expect(m.reserveCompute).toHaveBeenCalledTimes(1);
    expect(m.settleCompute).toHaveBeenCalledWith(expect.objectContaining({ outcome: "released", reasonCode: "GRANT_REVOKED" }));
    expect(m.releaseIntake).toHaveBeenCalledTimes(1);
    expect(m.presign).not.toHaveBeenCalled();
  });

  it("a revoke that lands while the admission is being made is caught by the same second read", async () => {
    const planId = await approvedPlan();
    m.reserveIntake.mockImplementationOnce(async (v) => {
      fake.grant.live = false;
      return { ok: true, result: { documentId: v.documentId, objectKey: v.objectKey, expiresAt: "2026-12-07T12:05:00+00:00", idempotentReplay: false, confirmed: false } };
    });
    expect(await capability(planId)).toMatchObject({ status: 401, body: { code: "GRANT_REVOKED" } });
    expect(m.presign).not.toHaveBeenCalled();
    expect(m.settleCompute).toHaveBeenCalled();
  });
});

describe("confirm", () => {
  it("confirms an approved item whose stored object is the approved one, with the digest the Bridge computed", async () => {
    const planId = await approvedPlan();
    const out = await call("confirm", { planId, itemId: "a1", sourceSha256: DIGEST });
    expect(out.status).toBe(200);
    expect(out.body).toMatchObject({ code: "UPLOAD_CONFIRMED", itemId: "a1", confirmedAt: "2026-12-07T12:01:00+00:00" });
    expect(Object.keys(out.body).sort()).toEqual(["code", "confirmedAt", "documentId", "itemId"]);
    const rpc = (fetch as unknown as { mock: { calls: Array<[unknown, RequestInit]> } }).mock.calls.find((c) => String(c[0]).includes("confirm_foundation_intake_admission"))!;
    expect(JSON.parse(String(rpc[1].body))).toMatchObject({ p_workspace_key: WS, p_user_id: USER, p_source_sha256: DIGEST, p_observed_bytes: 50_000, p_observed_mime: PDF });
  });

  it("no digest is SOURCE_DIGEST_REQUIRED and a malformed one INVALID_SOURCE_DIGEST, before any storage is asked", async () => {
    const planId = await approvedPlan();
    expect(await call("confirm", { planId, itemId: "a1" })).toMatchObject({ status: 400, body: { code: "SOURCE_DIGEST_REQUIRED" } });
    expect(await call("confirm", { planId, itemId: "a1", sourceSha256: null })).toMatchObject({ status: 400, body: { code: "SOURCE_DIGEST_REQUIRED" } });
    for (const bad of ["abc", "sha256:ABC", `sha256:${"g".repeat(64)}`, 5]) expect(await call("confirm", { planId, itemId: "a1", sourceSha256: bad }), String(bad)).toMatchObject({ status: 400, body: { code: "INVALID_SOURCE_DIGEST" } });
    expect(m.headObject).not.toHaveBeenCalled();
  });

  it("an object that is missing, another size, another type or not what its type claims is not confirmed (T-14)", async () => {
    const planId = await approvedPlan();
    const confirmCalls = () => (fetch as unknown as { mock: { calls: Array<[unknown]> } }).mock.calls.filter((c) => String(c[0]).includes("confirm_foundation_intake_admission")).length;
    m.headObject.mockResolvedValueOnce({ ok: true, exists: false });
    expect(await call("confirm", { planId, itemId: "a1", sourceSha256: DIGEST })).toMatchObject({ status: 409, body: { code: "QUARANTINE_OBJECT_NOT_FOUND" } });
    m.headObject.mockResolvedValueOnce({ ok: true, exists: true, key: "k", sizeBytes: 50_001, contentType: PDF, etag: "e" });
    expect(await call("confirm", { planId, itemId: "a1", sourceSha256: DIGEST })).toMatchObject({ status: 409, body: { code: "ITEM_CHANGED", reason: "object_differs" } });
    m.headObject.mockResolvedValueOnce({ ok: true, exists: true, key: "k", sizeBytes: null, contentType: PDF, etag: "e" });
    expect(await call("confirm", { planId, itemId: "a1", sourceSha256: DIGEST })).toMatchObject({ status: 409, body: { code: "ITEM_CHANGED" } });
    m.headObject.mockResolvedValueOnce({ ok: true, exists: true, key: "k", sizeBytes: 50_000, contentType: "text/html", etag: "e" });
    expect(await call("confirm", { planId, itemId: "a1", sourceSha256: DIGEST })).toMatchObject({ status: 409, body: { code: "ITEM_CHANGED" } });
    m.headSignature.mockResolvedValueOnce({ ok: true, exists: true, bytes: new TextEncoder().encode("<html><script>") });
    expect(await call("confirm", { planId, itemId: "a1", sourceSha256: DIGEST })).toMatchObject({ status: 415 });
    m.headSignature.mockResolvedValueOnce({ ok: true, exists: false });
    expect(await call("confirm", { planId, itemId: "a1", sourceSha256: DIGEST })).toMatchObject({ status: 409, body: { code: "QUARANTINE_OBJECT_NOT_FOUND" } });
    m.headObject.mockResolvedValueOnce({ ok: false, code: "HEAD_FAILED", status: 500 });
    expect(await call("confirm", { planId, itemId: "a1", sourceSha256: DIGEST })).toMatchObject({ status: 503, body: { code: "HEAD_FAILED" } });
    expect(confirmCalls()).toBe(0);
  });

  it("the database's own refusals keep their codes, and a receipt that is not for this document is refused", async () => {
    const planId = await approvedPlan();
    for (const [message, status, code] of [
      ["foundation_intake_content_length_mismatch", 409, "CONTENT_LENGTH_MISMATCH"], ["foundation_intake_source_digest_conflict", 409, "SOURCE_DIGEST_CONFLICT"],
      ["foundation_intake_confirmation_not_found", 409, "QUARANTINE_ADMISSION_NOT_FOUND"], ["something else", 503, "INTAKE_CONFIRMATION_FAILED"],
    ] as const) {
      confirmAnswer = () => Response.json({ code: "P0001", message }, { status: 400 });
      expect(await call("confirm", { planId, itemId: "a1", sourceSha256: DIGEST }), message).toMatchObject({ status, body: { code } });
    }
    confirmAnswer = () => Response.json({ documentId: "00000000-0000-4000-8000-000000000000", status: "confirmed", confirmedAt: "2026-12-07T12:01:00+00:00" });
    expect(await call("confirm", { planId, itemId: "a1", sourceSha256: DIGEST })).toMatchObject({ status: 503, body: { code: "INTAKE_CONFIRMATION_RECEIPT_INVALID" } });
  });

  it("an item nobody approved, a route nobody agreed to and a plan nobody approved are refused before storage is asked", async () => {
    const planId = await approvedPlan({ mode: "subset", itemIds: ["a1"] });
    expect(await call("confirm", { planId, itemId: "a2", sourceSha256: DIGEST })).toMatchObject({ status: 404, body: { code: "ITEM_NOT_FOUND" } });
    (row(planId).approval as { consentRecords: unknown[] }).consentRecords = [];
    expect(await call("confirm", { planId, itemId: "a1", sourceSha256: DIGEST })).toMatchObject({ status: 403, body: { code: "ROUTE_CONSENT_MISSING" } });
    row(planId).state = "proposed";
    expect(await call("confirm", { planId, itemId: "a1", sourceSha256: DIGEST })).toMatchObject({ status: 409, body: { code: "NOT_APPROVED" } });
    expect(m.headObject).not.toHaveBeenCalled();
  });

  it("the customer-data gate is read again at confirmation", async () => {
    const planId = await approvedPlan();
    m.canAdmit.mockResolvedValueOnce(false);
    expect(await call("confirm", { planId, itemId: "a1", sourceSha256: DIGEST })).toMatchObject({ status: 403, body: { code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE" } });
    expect(m.headObject).not.toHaveBeenCalled();
  });
});

describe("release", () => {
  it("gives back the hold of an item whose object never arrived", async () => {
    const planId = await approvedPlan();
    m.headObject.mockResolvedValueOnce({ ok: true, exists: false });
    expect(await call("release", { planId, itemId: "a1" })).toMatchObject({ status: 200, body: { code: "UPLOAD_CREDITS_RELEASED", itemId: "a1" } });
    expect(m.settleCompute).toHaveBeenCalledWith({ workspaceKey: WS, documentId: expect.any(String), outcome: "released", actualCredits: 0, reasonCode: "UPLOAD_TRANSFER_FAILED" });
  });

  it("never releases, and never removes, an object that is stored (T-19)", async () => {
    const planId = await approvedPlan();
    expect(await call("release", { planId, itemId: "a1" })).toMatchObject({ status: 409, body: { code: "UPLOAD_ALREADY_STORED" } });
    expect(m.settleCompute).not.toHaveBeenCalled();
    expect(m.headObject).toHaveBeenCalledTimes(1);
  });

  it("a ledger that cannot settle is a 503 and storage that cannot answer is too; an item nobody approved is not touched", async () => {
    const planId = await approvedPlan({ mode: "subset", itemIds: ["a1"] });
    m.headObject.mockResolvedValueOnce({ ok: true, exists: false });
    m.settleCompute.mockResolvedValueOnce({ ok: false, code: "COMPUTE_LEDGER_FAILED" });
    expect(await call("release", { planId, itemId: "a1" })).toMatchObject({ status: 503, body: { code: "COMPUTE_LEDGER_FAILED" } });
    m.headObject.mockResolvedValueOnce({ ok: false, code: "HEAD_FAILED", status: 500 });
    expect(await call("release", { planId, itemId: "a1" })).toMatchObject({ status: 503, body: { code: "HEAD_FAILED" } });
    m.settleCompute.mockClear();
    expect(await call("release", { planId, itemId: "a2" })).toMatchObject({ status: 404, body: { code: "ITEM_NOT_FOUND" } });
    expect(m.settleCompute).not.toHaveBeenCalled();
  });
});

describe("sync", () => {
  it("answers whether this computer may go on and what is left of its limit, and changes nothing", async () => {
    credentialAnswer = live({ usedFiles: 3, usedTotalBytes: 1_000, usedCredits: 70 });
    const out = await call("sync", {});
    expect(out.status).toBe(200);
    expect(out.body).toEqual({
      code: "SYNC_OK", plan: null,
      grant: { live: true, validUntil: "2026-12-20T12:00:00+00:00", routePolicy: "cloud_allowed", upload: true, watch: false, envelopeLeft: { files: 97, bytes: 10 ** 9 - 1_000, credits: 99_930 } },
    });
    expect(fake.rpcs).toEqual([]);
    noSpend();
  });

  it("reports a plan's state and whether the price moved, and never reserves, signs or settles", async () => {
    const planId = await approvedPlan({ mode: "subset", itemIds: ["a1"] });
    fake.rpcs.length = 0;
    const out = await call("sync", { planId });
    expect(out.body.plan).toEqual({ planId, state: "approved", expired: false, mayUpload: true, approvedItemCount: 1, requote: false });
    row(planId).pricingFingerprint = "an-older-price";
    expect((await call("sync", { planId })).body.plan).toMatchObject({ requote: true, mayUpload: true });
    row(planId).expired = true;
    expect((await call("sync", { planId })).body.plan).toMatchObject({ mayUpload: false, approvedItemCount: 0, requote: false });
    expect(fake.rpcs.every((r) => r.name === "read_foundation_ingest_plan")).toBe(true);
    noSpend();
    expect(m.settleCompute).not.toHaveBeenCalled();
  });

  it("a local-only grant can still ask, and is told it has no upload", async () => {
    credentialAnswer = live({ routePolicy: "local_only", actions: ["list_metadata"] });
    expect((await call("sync", {})).body.grant).toMatchObject({ upload: false });
  });

  it("watching needs the watch action: without it WATCH_NOT_ALLOWED, with it the answer says so", async () => {
    expect(await call("sync", { watch: true })).toMatchObject({ status: 403, body: { code: "WATCH_NOT_ALLOWED" } });
    credentialAnswer = live({ actions: ["list_metadata", "upload_for_processing", "watch"] });
    const out = await call("sync", { watch: true });
    expect(out.status).toBe(200);
    expect(out.body.grant).toMatchObject({ watch: true });
  });

  it("another grant's plan, a malformed id and any extra key are refused", async () => {
    const planId = await approvedPlan();
    row(planId).grantId = OTHER_GRANT;
    expect(await call("sync", { planId })).toMatchObject({ status: 404, body: { code: "NOT_FOUND" } });
    for (const bad of [{ planId: "nope" }, { planId, extra: 1 }, { watch: "yes" }, []]) expect(await call("sync", bad), JSON.stringify(bad)).toMatchObject({ status: 400, body: { code: "INPUT_INVALID" } });
  });
});

describe("every code the library can answer has a sentence", () => {
  it("each machine code in lib/ingest-upload.ts is a Connect code or in the catalogue, so a Bridge or a developer can read it", () => {
    const source = readFileSync(join(__dirname, "ingest-upload.ts"), "utf8");
    // Ledger codes passed through unchanged, as the browser's own upload routes pass them (those routes do not catalogue them either); the
    // reasons handed to the ledger when a hold is given back, which are never an answer; and this route's own success word.
    const PASS_THROUGH = ["BILLING_ACCOUNT_REQUIRED", "BILLING_HOLD"];
    const LEDGER_REASONS = ["RESERVATION_OUTSIDE_APPROVAL", "SIGNER_FAILED", "UPLOAD_TRANSFER_FAILED"];
    const known = new Set<string>([...Object.keys(CONNECT_ERRORS), ...API_ERROR_CODE_NAMES, ...API_RESULT_CODES, ...PASS_THROUGH, ...LEDGER_REASONS, "SYNC_OK"]);
    const unknown = [...new Set([...source.matchAll(/"([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)"/g)].map((x) => x[1]!))].filter((code) => !known.has(code));
    expect(unknown).toEqual([]);
  });
});

describe("native text through the Bridge", () => {
  const textPlan = () => ({ clientKey: "client-key-text", localEngineInstalled: false, items: [item("a1", { mime: "text/markdown", claimedPages: null, claimedBasis: null })] });

  async function approvedTextPlan() {
    const created = await createIngestPlan(principal(), parseSubmittedPlan(textPlan())!);
    if (!created.ok) throw new Error(`create ${created.code}`);
    const quoted = await issueIngestQuote({ workspaceKey: WS, planId: created.planId, grantId: null, userId: USER, consents: consents(), deps: depsFor() });
    if (!quoted.ok) return quoted;
    return approveIngestPlan({
      workspaceKey: WS, userId: USER, authorizationRevision: 1, planId: created.planId, quoteDigest: quoted.quote.digest, consents: consents(),
      approve: { mode: "all" }, deps: depsFor(),
    }).then((approved) => ({ ...approved, planId: created.planId }));
  }

  it("has no cloud route while the gate is off", async () => {
    expect((await approvedTextPlan()).ok).toBe(false);
  });

  it("with the gate on, signs the upload and confirms the stored text", async () => {
    m.native.live = true;
    const approved = await approvedTextPlan();
    if (!approved.ok || !("planId" in approved)) throw new Error("not approved");
    const out = await capability(approved.planId);
    expect(out.status).toBe(200);
    expect(out.body.declaredMimeType).toBe("text/markdown");
    m.headObject.mockResolvedValue({ ok: true, exists: true, key: "k", sizeBytes: 50_000, contentType: "text/markdown", etag: "e1" });
    m.headSignature.mockResolvedValue({ ok: true, exists: true, bytes: new TextEncoder().encode("# title\n") });
    const confirmed = await call("confirm", { planId: approved.planId, itemId: "a1", sourceSha256: DIGEST });
    expect(confirmed.body.code).toBe("UPLOAD_CONFIRMED");
  });
});
