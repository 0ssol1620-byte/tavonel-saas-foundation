import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgePrincipal } from "./bridge-auth";
import { CONNECT_CONSENT_TEXT_VERSION } from "./connect/consent";
import { PLAN_QUOTE_TTL_MS, type PlanConsents } from "./connect/plan-quote";
import {
  PLAN_CLOUD_ITEMS_MAX, approveIngestPlan, createIngestPlan, issueIngestQuote, listIngestPlans, manifestDigestOf, parseConsents, parseSubmittedPlan,
  readIngestPlan, viewOfPlan, withdrawAllIngestPlans, withdrawIngestPlansOfGrant, type Deps,
} from "./ingest-plans";
import { makeFakeIngestStore, type FakeIngestStore } from "./ingest-plans-fake-store";

/*
  WO-CN-06: the ingest plan store and the single-use approval, against an in-memory store that answers the RPCs of migration
  20261201000100 in the order the SQL checks them (the SQL itself is proven by supabase/tests/ingest_plans.sql). What this proves is the
  TypeScript half: what it stores (no name), what it refuses before asking, what it hands the approval step, and that it reads every
  answer, including a refusal, as the code a person or a Bridge reads.
*/

const WS = "pilot-1234567890abcdef";
const USER = "59d42924-a3cc-4a09-b92d-9c86b58901a1";
const GRANT = "29d42924-a3cc-4a09-b92d-9c86b58901a1";
const OTHER_GRANT = "39d42924-a3cc-4a09-b92d-9c86b58901a1";
const T0 = new Date("2026-12-06T12:00:00.000Z");
const PDF = "application/pdf";
const PNG = "image/png";

const consents = (over: Partial<PlanConsents> = {}): PlanConsents => ({ textVersion: CONNECT_CONSENT_TEXT_VERSION, cloud_native: true, cloud_ocr: true, local_only_items: false, ...over });
const item = (itemId: string, over: Record<string, unknown> = {}) => ({
  itemId, mime: PDF, bytes: 50_000, claimedPages: 10, claimedBasis: "pdf_page_tree", route: "cloud_native", skipReason: null, folderOrder: 0, ...over,
});
const planBody = (
  items: unknown[] = [item("a1"), item("a2", { claimedPages: 20, folderOrder: 1 }), item("s1", { mime: PNG, route: "cloud_ocr", claimedPages: null, claimedBasis: null, folderOrder: 2 })],
  over: Record<string, unknown> = {},
) => ({ clientKey: "client-key-0001", items, localEngineInstalled: false, ...over });

let fake: FakeIngestStore;
let nowMs: number;
let fingerprint: string;
let allowance: { pagesLeft: number; revision: string };
const deps = (): Partial<Deps> => ({ now: () => new Date(nowMs), pricingFingerprint: async () => fingerprint, allowance: async () => ({ ok: true as const, ...allowance }) });
const principal = (over: Partial<BridgePrincipal> = {}): BridgePrincipal => ({
  kind: "bridge", credentialId: GRANT, grantId: GRANT, workspaceKey: WS, userId: USER, authorizationRevision: 1, deviceLabel: "Work laptop",
  actions: ["list_metadata", "upload_for_processing"], routePolicy: "cloud_allowed", shareWithAgent: "aggregates", autoApprovePlans: false,
  validUntil: "2026-12-20T12:00:00+00:00", envelope: { maxFiles: 100, maxTotalBytes: 10 ** 9, maxCredits: 100_000, maxCreditsPerPlan: 50_000 }, used: { files: 0, totalBytes: 0, credits: 0 }, ...over,
});

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://ingest-plans-test.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = `sb_secret_${"x".repeat(40)}`;
  fake = makeFakeIngestStore({ workspaceKey: WS, grantId: GRANT, userId: USER });
  nowMs = T0.getTime(); fingerprint = "pricing-fp-1"; allowance = { pagesLeft: 100_000, revision: "rev-1" };
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const name = String(input).split("/rest/v1/rpc/")[1] ?? String(input);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    return fake.answer(name, body);
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

async function proposed(body = planBody(), c: PlanConsents = consents()) {
  const created = await createIngestPlan(principal(), parseSubmittedPlan(body)!);
  if (!created.ok) throw new Error(`create ${created.code}`);
  const quoted = await issueIngestQuote({ workspaceKey: WS, planId: created.planId, grantId: null, userId: USER, consents: c, deps: deps() });
  if (!quoted.ok) throw new Error(`quote ${quoted.code} ${quoted.reason}`);
  return { planId: created.planId, quote: quoted.quote };
}
const approveInput = (planId: string, digest: string, over: Record<string, unknown> = {}) => ({
  workspaceKey: WS, userId: USER, authorizationRevision: 1, planId, quoteDigest: digest, consents: consents(), approve: { mode: "all" as const }, deps: deps(), ...over,
});
const consumeCalls = () => fake.rpcs.filter((r) => r.name === "consume_foundation_ingest_quote");

describe("parseSubmittedPlan", () => {
  it("accepts a plan of opaque items and returns them as the quote function reads them", () => {
    const parsed = parseSubmittedPlan(planBody());
    expect(parsed).not.toBeNull();
    expect(parsed!.items.map((i) => i.itemId)).toEqual(["a1", "a2", "s1"]);
    expect(parsed!.order).toBe("smaller_first");
  });

  it("refuses what the Bridge may not say: consents, a name, a path, content, any extra key", () => {
    for (const extra of [{ consents: consents() }, { name: "secret.docx" }, { path: "/home/x" }, { content: "hello" }, { workspaceKey: "pilot-other" }, { grantId: GRANT }]) {
      expect(parseSubmittedPlan({ ...planBody(), ...extra }), JSON.stringify(Object.keys(extra))).toBeNull();
    }
    for (const extra of [{ name: "a.pdf" }, { path: "/x" }, { displayName: "a" }, { sha256: "x" }]) {
      expect(parseSubmittedPlan(planBody([{ ...item("a1"), ...extra }])), JSON.stringify(Object.keys(extra))).toBeNull();
    }
  });

  const bad: Array<[string, unknown[]]> = [
    ["an item id that is a path", [item("../a")]], ["an item id with a space", [item("a b")]], ["a duplicate id", [item("a1"), item("a1")]], ["an empty plan", []],
    ["a mime that is not one", [item("a1", { mime: "pdf" })]], ["negative bytes", [item("a1", { bytes: -1 })]], ["fractional bytes", [item("a1", { bytes: 1.5 })]],
    ["bytes past 64 GiB", [item("a1", { bytes: 2 ** 36 + 1 })]], ["pages without a basis", [item("a1", { claimedBasis: null })]], ["a basis without pages", [item("a1", { claimedPages: null })]],
    ["an unknown basis", [item("a1", { claimedBasis: "guess" })]], ["an unknown route", [item("a1", { route: "everywhere" })]], ["an unknown skip reason", [item("a1", { skipReason: "boring" })]],
    ["a negative folder order", [item("a1", { folderOrder: -1 })]], ["pages past 10,000", [item("a1", { claimedPages: 10_001 })]],
  ];
  for (const [name, items] of bad) it(`refuses ${name}`, () => expect(parseSubmittedPlan(planBody(items))).toBeNull());

  it("refuses a client key that is not one, a non-boolean engine flag and an unknown order", () => {
    expect(parseSubmittedPlan(planBody(undefined, { clientKey: "short" }))).toBeNull();
    expect(parseSubmittedPlan(planBody(undefined, { localEngineInstalled: "no" }))).toBeNull();
    expect(parseSubmittedPlan(planBody(undefined, { order: "random" }))).toBeNull();
    expect(parseSubmittedPlan(null)).toBeNull();
    expect(parseSubmittedPlan([])).toBeNull();
  });

  it("holds 128 cloud items and refuses the 129th, however many local ones come with them", () => {
    const cloud = (n: number) => Array.from({ length: n }, (_, i) => item(`c${i}`));
    expect(parseSubmittedPlan(planBody(cloud(PLAN_CLOUD_ITEMS_MAX)))).not.toBeNull();
    expect(parseSubmittedPlan(planBody(cloud(PLAN_CLOUD_ITEMS_MAX + 1)))).toBeNull();
    const local = (n: number) => Array.from({ length: n }, (_, i) => item(`l${i}`, { route: "local_native", claimedPages: null, claimedBasis: null }));
    expect(parseSubmittedPlan(planBody([...cloud(PLAN_CLOUD_ITEMS_MAX), ...local(500)]))).not.toBeNull();
    expect(parseSubmittedPlan(planBody(local(1001)))).toBeNull();
  });

  it("the manifest digest does not depend on the order items arrive in, and changes with any of them", () => {
    const a = parseSubmittedPlan(planBody())!;
    const b = parseSubmittedPlan(planBody([...planBody().items].reverse()))!;
    expect(manifestDigestOf(a.items, false)).toBe(manifestDigestOf(b.items, false));
    expect(manifestDigestOf(a.items, true)).not.toBe(manifestDigestOf(a.items, false));
    expect(manifestDigestOf([...a.items.slice(1), { ...a.items[0]!, bytes: 1 }], false)).not.toBe(manifestDigestOf(a.items, false));
  });

  it("consents are exactly the three route kinds and the current text", () => {
    expect(parseConsents(consents())).toEqual(consents());
    for (const badValue of [null, {}, { ...consents(), extra: true }, { ...consents(), textVersion: "old" }, { ...consents(), cloud_native: "yes" }, { textVersion: CONNECT_CONSENT_TEXT_VERSION }]) {
      expect(parseConsents(badValue), JSON.stringify(badValue)).toBeNull();
    }
  });
});

describe("createIngestPlan", () => {
  it("stores items and counts and nothing that names a file", async () => {
    const created = await createIngestPlan(principal(), parseSubmittedPlan(planBody())!);
    expect(created).toMatchObject({ ok: true, state: "draft", created: true });
    const sent = fake.rpcs[0]!.body;
    expect(Object.keys(sent).sort()).toEqual(["p_client_key", "p_cloud_item_count", "p_grant_id", "p_item_count", "p_manifest_digest", "p_open_limit", "p_order", "p_plan", "p_workspace_key"]);
    expect(JSON.stringify(sent.p_plan)).not.toMatch(/name|path|content|\.pdf|\.docx/i);
    expect(sent).toMatchObject({ p_workspace_key: WS, p_grant_id: GRANT, p_item_count: 3, p_cloud_item_count: 3 });
  });

  it("a replay answers with the same plan, another manifest under the same key is a conflict, and the open-plan cap refuses", async () => {
    const first = await createIngestPlan(principal(), parseSubmittedPlan(planBody())!);
    const again = await createIngestPlan(principal(), parseSubmittedPlan(planBody())!);
    expect(again).toMatchObject({ ok: true, created: false });
    expect(again.ok && first.ok && again.planId === first.planId).toBe(true);
    expect(await createIngestPlan(principal(), parseSubmittedPlan(planBody([item("zz")]))!)).toMatchObject({ ok: false, code: "IDEMPOTENCY_CONFLICT", status: 409 });
    for (let i = 0; i < 25; i += 1) await createIngestPlan(principal(), parseSubmittedPlan(planBody([item(`p${i}`)], { clientKey: `client-key-${1000 + i}` }))!);
    expect(await createIngestPlan(principal(), parseSubmittedPlan(planBody([item("last")], { clientKey: "client-key-9999" }))!)).toMatchObject({ ok: false, code: "PLAN_LIMIT_REACHED", status: 409 });
  });

  it("a grant that may not send files cannot hold a plan with cloud items, and the store is not asked", async () => {
    expect(await createIngestPlan(principal({ routePolicy: "local_only" }), parseSubmittedPlan(planBody())!)).toMatchObject({ ok: false, code: "ROUTE_POLICY_LOCAL_ONLY", status: 403 });
    expect(await createIngestPlan(principal({ actions: ["list_metadata"] }), parseSubmittedPlan(planBody())!)).toMatchObject({ ok: false, code: "ROUTE_POLICY_LOCAL_ONLY" });
    expect(fake.rpcs).toEqual([]);
    const local = parseSubmittedPlan(planBody([item("m1", { mime: "text/markdown", route: "local_native", claimedPages: null, claimedBasis: null })]))!;
    expect(await createIngestPlan(principal({ routePolicy: "local_only" }), local)).toMatchObject({ ok: true });
  });

  it("a revoked grant refuses, and a store that fails or is not configured is UNAVAILABLE", async () => {
    fake.grant.live = false;
    expect(await createIngestPlan(principal(), parseSubmittedPlan(planBody())!)).toMatchObject({ ok: false, code: "GRANT_REVOKED", status: 409 });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>", { status: 502 })));
    expect(await createIngestPlan(principal(), parseSubmittedPlan(planBody())!)).toMatchObject({ ok: false, code: "UNAVAILABLE", status: 503 });
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    expect(await createIngestPlan(principal(), parseSubmittedPlan(planBody())!)).toMatchObject({ ok: false, code: "UNAVAILABLE" });
  });
});

describe("reading", () => {
  it("another grant's, another workspace's, an absent and a malformed plan id are the same NOT_FOUND", async () => {
    const { planId } = await proposed();
    expect(await readIngestPlan(WS, planId, GRANT)).toMatchObject({ ok: true });
    const outcomes = [
      await readIngestPlan(WS, planId, OTHER_GRANT), await readIngestPlan("pilot-other", planId, null), await readIngestPlan(WS, "49999999-a3cc-4a09-b92d-9c86b58901a1", null),
      await readIngestPlan(WS, "nope", null), await readIngestPlan("bad", planId, null),
    ];
    for (const outcome of outcomes) expect(outcome).toEqual({ ok: false, code: "NOT_FOUND", status: 404 });
  });

  it("the view carries counts, state and the quote, and no item, no manifest digest, no consumption key", async () => {
    const { planId } = await proposed();
    const read = await readIngestPlan(WS, planId, GRANT);
    if (!read.ok) throw new Error("setup");
    const view = viewOfPlan(read.plan);
    expect(view).toMatchObject({ planId, state: "proposed", itemCount: 3, cloudItemCount: 3, approved: null });
    const text = JSON.stringify(view);
    expect(text).not.toContain(read.plan.manifestDigest);
    expect(text).not.toMatch(/"itemId"|"items":\[|manifestDigest|issuedAtMs|issuedDigest|"mime"/);
  });

  it("lists the workspace's plans as summaries, and an unreadable row is UNAVAILABLE", async () => {
    await proposed();
    const listed = await listIngestPlans(WS);
    expect(listed).toMatchObject({ ok: true, truncated: false });
    expect(JSON.stringify(listed)).not.toMatch(/itemId|digest/i);
    vi.stubGlobal("fetch", vi.fn(async () => Response.json([{ planId: 1 }])));
    expect(await listIngestPlans(WS)).toMatchObject({ ok: false, code: "UNAVAILABLE" });
    expect(await listIngestPlans("bad")).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });
});

describe("issueIngestQuote", () => {
  it("a Bridge asks with no route agreed to: the figures come back and the missing routes are named", async () => {
    const created = await createIngestPlan(principal(), parseSubmittedPlan(planBody())!);
    if (!created.ok) throw new Error("setup");
    const quoted = await issueIngestQuote({ workspaceKey: WS, planId: created.planId, grantId: GRANT, userId: USER, consents: null, deps: deps() });
    expect(quoted.ok).toBe(true);
    if (!quoted.ok) return;
    expect(quoted.quote.consent.missing).toEqual(["cloud_native", "cloud_ocr"]);
    expect(fake.rpcs.at(-1)!.body.p_consents).toEqual(consents({ cloud_native: false, cloud_ocr: false }));
    expect(quoted.quote.fit.coveredNow.items).toBe(0);
  });

  it("a person's quote carries the routes they agreed to; the store keeps the digest and the server's own clock", async () => {
    const { planId, quote } = await proposed();
    const stored = fake.rpcs.find((r) => r.name === "store_foundation_ingest_quote")!.body;
    expect(stored.p_issued_digest).toBe(quote.digest);
    expect(stored.p_issued_at_ms).toBe(Date.parse(quote.quotedAt));
    expect(stored.p_issued_at_ms).toBe(T0.getTime());
    expect(stored.p_pricing_fingerprint).toBe("pricing-fp-1");
    expect(quote.fit.coveredNow.items).toBe(3);
    expect(fake.rows.get(planId)!.state).toBe("proposed");
  });

  it("a Bridge cannot read another grant's plan to quote it, and a revoked grant cannot be quoted", async () => {
    const created = await createIngestPlan(principal(), parseSubmittedPlan(planBody())!);
    if (!created.ok) throw new Error("setup");
    expect(await issueIngestQuote({ workspaceKey: WS, planId: created.planId, grantId: OTHER_GRANT, userId: USER, consents: null, deps: deps() })).toMatchObject({ ok: false, code: "NOT_FOUND" });
    fake.grant.live = false;
    expect(await issueIngestQuote({ workspaceKey: WS, planId: created.planId, grantId: GRANT, userId: USER, consents: null, deps: deps() })).toMatchObject({ ok: false, code: "GRANT_REVOKED" });
  });

  it("an approved, withdrawn or expired plan takes no new quote", async () => {
    const { planId, quote } = await proposed();
    expect((await approveIngestPlan(approveInput(planId, quote.digest))).ok).toBe(true);
    expect(await issueIngestQuote({ workspaceKey: WS, planId, grantId: null, userId: USER, consents: consents(), deps: deps() })).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "plan_not_open" });
    const b = await proposed(planBody([item("w1")], { clientKey: "client-key-0002" }));
    fake.rows.get(b.planId)!.state = "withdrawn";
    expect(await issueIngestQuote({ workspaceKey: WS, planId: b.planId, grantId: null, userId: USER, consents: consents(), deps: deps() })).toMatchObject({ ok: false, code: "QUOTE_STALE" });
    const c = await proposed(planBody([item("x1")], { clientKey: "client-key-0003" }));
    fake.rows.get(c.planId)!.expired = true;
    expect(await issueIngestQuote({ workspaceKey: WS, planId: c.planId, grantId: null, userId: USER, consents: consents(), deps: deps() })).toMatchObject({ ok: false, code: "QUOTE_STALE" });
  });

  it("an allowance that cannot be read, or a price that cannot, stops the quote", async () => {
    const created = await createIngestPlan(principal(), parseSubmittedPlan(planBody())!);
    if (!created.ok) throw new Error("setup");
    const base = { workspaceKey: WS, planId: created.planId, grantId: null, userId: USER, consents: consents() };
    expect(await issueIngestQuote({ ...base, deps: { ...deps(), allowance: async () => ({ ok: false as const, code: "UNAVAILABLE", status: 503 }) } })).toMatchObject({ ok: false, code: "UNAVAILABLE" });
    expect(await issueIngestQuote({ ...base, deps: { ...deps(), pricingFingerprint: async () => { throw new Error("pricing down"); } } })).toMatchObject({ ok: false, code: "UNAVAILABLE" });
    expect(fake.rows.get(created.planId)!.state).toBe("draft");
  });

  it("the grant's own limits bound what a quote can cover", async () => {
    fake.grant.maxCreditsPerPlan = 100;
    const { quote } = await proposed();
    expect(quote.allowance.envelopeCreditsLeft).toBe(100);
    expect(quote.fit.withinEnvelope).toBe(false);
    expect(quote.fit.coveredNow.credits).toBeLessThanOrEqual(100);
  });
});

describe("approveIngestPlan", () => {
  it("approves what was quoted, once: the store gets the issued digest, the counts and the per-route consent, and the envelope rises", async () => {
    const { planId, quote } = await proposed();
    const approved = await approveIngestPlan(approveInput(planId, quote.digest));
    expect(approved).toMatchObject({ ok: true, approvedFiles: 3, replayed: false, heldItemCount: 0 });
    if (!approved.ok) return;
    expect([...approved.approvedItemIds].sort()).toEqual(["a1", "a2", "s1"]);
    const sent = consumeCalls()[0]!.body;
    expect(sent).toMatchObject({ p_expected_digest: quote.digest, p_actor_user_id: USER, p_authorization_revision: 1, p_files: 3, p_bytes: 150_000 });
    expect(sent.p_credits).toBe(approved.approvedCredits);
    expect(approved.approvedCredits).toBeGreaterThan(0);
    const record = sent.p_approval as { consentRecords: Array<{ kind: string; textVersion: string; itemCount: number; grantId: string; planId: string }>; textVersion: string };
    expect(record.textVersion).toBe(CONNECT_CONSENT_TEXT_VERSION);
    expect(record.consentRecords.map((r) => [r.kind, r.itemCount])).toEqual([["cloud_native", 2], ["cloud_ocr", 1]]);
    expect(record.consentRecords.every((r) => r.grantId === GRANT && r.planId === planId && r.textVersion === CONNECT_CONSENT_TEXT_VERSION)).toBe(true);
    expect(fake.grant.usedFiles).toBe(3);
    expect(fake.grant.usedCredits).toBe(approved.approvedCredits);
  });

  it("T-24: the same approval twice spends once -- the second is refused as already consumed", async () => {
    const { planId, quote } = await proposed();
    expect((await approveIngestPlan(approveInput(planId, quote.digest))).ok).toBe(true);
    const usedAfterFirst = fake.grant.usedCredits;
    expect(await approveIngestPlan(approveInput(planId, quote.digest))).toMatchObject({ ok: false, code: "QUOTE_STALE", status: 409, reason: "already_consumed" });
    expect(fake.grant.usedCredits).toBe(usedAfterFirst);
    expect(consumeCalls().length).toBe(1);
  });

  it("two confirmations racing: both read the plan as proposed, exactly one is approved, the other is refused, and the envelope rose once", async () => {
    const { planId, quote } = await proposed();
    const results = await Promise.all([approveIngestPlan(approveInput(planId, quote.digest)), approveIngestPlan(approveInput(planId, quote.digest))]);
    expect(results.filter((r) => r.ok).length).toBe(1);
    expect(results.find((r) => !r.ok)).toMatchObject({ ok: false, code: "QUOTE_STALE", status: 409 });
    expect(consumeCalls().length).toBe(2);
    expect(fake.grant.usedFiles).toBe(3);
  });

  it("a confirmation of the same proposal answers with the first result and spends nothing more", async () => {
    const { planId, quote } = await proposed();
    const first = await approveIngestPlan(approveInput(planId, quote.digest, { proposalId: "proposal-0001" }));
    expect(first).toMatchObject({ ok: true, replayed: false });
    const credits = fake.grant.usedCredits;
    const second = await approveIngestPlan(approveInput(planId, quote.digest, { proposalId: "proposal-0001" }));
    expect(second).toMatchObject({ ok: true, replayed: true });
    expect(first.ok && second.ok && first.approvedFiles === second.approvedFiles && first.approvedCredits === second.approvedCredits).toBe(true);
    expect(fake.grant.usedCredits).toBe(credits);
    // Another proposal for the same quote is not a replay: the quote is spent.
    expect(await approveIngestPlan(approveInput(planId, quote.digest, { proposalId: "proposal-0002" }))).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "already_consumed" });
  });

  it("a quote that was replaced is not the one the person saw: PROPOSAL_PREVIEW_CHANGED, nothing spent", async () => {
    const { planId, quote } = await proposed();
    allowance = { pagesLeft: 99_000, revision: "rev-2" };
    const requoted = await issueIngestQuote({ workspaceKey: WS, planId, grantId: null, userId: USER, consents: consents(), deps: deps() });
    expect(requoted.ok && requoted.quote.digest !== quote.digest).toBe(true);
    expect(await approveIngestPlan(approveInput(planId, quote.digest))).toMatchObject({ ok: false, code: "PROPOSAL_PREVIEW_CHANGED", status: 409 });
    expect(fake.grant.usedFiles).toBe(0);
  });

  it("consents other than the ones the quote was issued with are refused: the person approves what they were shown", async () => {
    const { planId, quote } = await proposed();
    expect(await approveIngestPlan(approveInput(planId, quote.digest, { consents: consents({ cloud_ocr: false }) }))).toMatchObject({ ok: false, code: "PROPOSAL_PREVIEW_CHANGED" });
    expect(await approveIngestPlan(approveInput(planId, quote.digest, { consents: consents({ textVersion: "old" } as never) }))).toMatchObject({ ok: false });
    expect(fake.grant.usedFiles).toBe(0);
  });

  it("a price that changed since the quote is QUOTE_STALE (pricing_changed), and the allowance too", async () => {
    const a = await proposed();
    fingerprint = "pricing-fp-2";
    expect(await approveIngestPlan(approveInput(a.planId, a.quote.digest))).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "pricing_changed" });
    fingerprint = "pricing-fp-1";
    allowance = { pagesLeft: 5, revision: "rev-2" };
    expect(await approveIngestPlan(approveInput(a.planId, a.quote.digest))).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "allowance_changed" });
    expect(fake.grant.usedFiles).toBe(0);
    expect(consumeCalls().length).toBe(0);
  });

  it("another approval against the same grant moves the envelope, so an earlier quote must be asked for again", async () => {
    const a = await proposed();
    const b = await proposed(planBody([item("b1")], { clientKey: "client-key-0002" }));
    expect((await approveIngestPlan(approveInput(b.planId, b.quote.digest))).ok).toBe(true);
    expect(await approveIngestPlan(approveInput(a.planId, a.quote.digest))).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "allowance_changed" });
  });

  it("a quote older than its window is QUOTE_STALE (expired), and one issued in the future is refused", async () => {
    const { planId, quote } = await proposed();
    nowMs += PLAN_QUOTE_TTL_MS + 1;
    expect(await approveIngestPlan(approveInput(planId, quote.digest))).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "expired" });
    nowMs = T0.getTime() - 60_000;
    expect(await approveIngestPlan(approveInput(planId, quote.digest))).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "issued_in_future" });
    expect(fake.grant.usedFiles).toBe(0);
  });

  it("a plan not yet quoted by a person, an expired plan and a withdrawn plan cannot be approved", async () => {
    const created = await createIngestPlan(principal(), parseSubmittedPlan(planBody())!);
    if (!created.ok) throw new Error("setup");
    expect(await approveIngestPlan(approveInput(created.planId, `sha256:${"a".repeat(64)}`))).toMatchObject({ ok: false, code: "QUOTE_STALE", reason: "plan_not_open" });
    const { planId, quote } = await proposed(planBody([item("e1")], { clientKey: "client-key-0002" }));
    fake.rows.get(planId)!.expired = true;
    expect(await approveIngestPlan(approveInput(planId, quote.digest))).toMatchObject({ ok: false, code: "QUOTE_STALE" });
    fake.rows.get(planId)!.expired = false;
    fake.rows.get(planId)!.state = "withdrawn";
    expect(await approveIngestPlan(approveInput(planId, quote.digest))).toMatchObject({ ok: false, code: "QUOTE_STALE" });
  });

  it("a revoked grant cannot be approved against, whichever order the revoke and the approval meet in", async () => {
    // Revoke first: the approval reads a dead grant.
    const a = await proposed();
    fake.grant.live = false;
    expect(await approveIngestPlan(approveInput(a.planId, a.quote.digest))).toMatchObject({ ok: false, code: "GRANT_REVOKED", status: 409 });
    // The approval read the grant live and the revoke landed before the store's own check: the store refuses and nothing is spent.
    fake.grant.live = true;
    const b = await proposed(planBody([item("r1")], { clientKey: "client-key-0002" }));
    fake.beforeConsume = () => { fake.grant.live = false; };
    expect(await approveIngestPlan(approveInput(b.planId, b.quote.digest))).toMatchObject({ ok: false, code: "GRANT_REVOKED" });
    expect(fake.grant.usedFiles).toBe(0);
    // Approval first, then the revoke: the approval stands and the revoke ends the computer; nothing is undone.
    fake.beforeConsume = null;
    fake.grant.live = true;
    const c = await proposed(planBody([item("q1")], { clientKey: "client-key-0003" }));
    expect((await approveIngestPlan(approveInput(c.planId, c.quote.digest))).ok).toBe(true);
    fake.grant.live = false;
    expect(fake.rows.get(c.planId)!.state).toBe("approved");
  });

  it("partial approval covers only the chosen items; the rest of the cloud items stay held, not dropped", async () => {
    const { planId, quote } = await proposed();
    const approved = await approveIngestPlan(approveInput(planId, quote.digest, { approve: { mode: "subset", itemIds: ["a1"] } }));
    expect(approved).toMatchObject({ ok: true, approvedFiles: 1, heldItemCount: 2 });
    if (!approved.ok) return;
    expect(approved.approvedItemIds).toEqual(["a1"]);
    expect(approved.approvedBytes).toBe(50_000);
    expect(fake.rows.get(planId)!.approval).toMatchObject({ approvedItemIds: ["a1"], heldItemCount: 2, mode: "subset" });
    expect(fake.grant.usedFiles).toBe(1);
    const read = await readIngestPlan(WS, planId, GRANT);
    expect(read.ok && viewOfPlan(read.plan).approved).toMatchObject({ itemIds: ["a1"], heldItemCount: 2 });
  });

  it("a subset naming an item the plan does not have, or an empty one, is refused and spends nothing", async () => {
    const { planId, quote } = await proposed();
    expect(await approveIngestPlan(approveInput(planId, quote.digest, { approve: { mode: "subset", itemIds: ["nope"] } }))).toMatchObject({ ok: false, code: "INPUT_INVALID", status: 400 });
    expect(await approveIngestPlan(approveInput(planId, quote.digest, { approve: { mode: "subset", itemIds: [] } }))).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(fake.grant.usedFiles).toBe(0);
  });

  it("an allowance that covers only some of the plan refuses 'all' and offers the part that fits; the part that does not fit stays held", async () => {
    allowance = { pagesLeft: 12, revision: "rev-1" };
    const { planId, quote } = await proposed();
    expect(quote.fit.needsMore.items).toBeGreaterThan(0);
    expect(await approveIngestPlan(approveInput(planId, quote.digest))).toMatchObject({ ok: false, code: "NEEDS_ALLOWANCE", status: 409 });
    const part = await approveIngestPlan(approveInput(planId, quote.digest, { approve: { mode: "subset", itemIds: quote.fit.coveredNow.itemIds.slice(0, 1) } }));
    expect(part).toMatchObject({ ok: true, approvedFiles: 1 });
    expect(fake.grant.usedFiles).toBe(1);
  });

  it("the store's own envelope check is the last word: a limit that tightened between quote and approval is ENVELOPE_EXCEEDED, with nothing spent", async () => {
    for (const tighten of [
      () => { fake.grant.maxFiles = 1; }, () => { fake.grant.maxBytes = 1; }, () => { fake.grant.maxCredits = 1; }, () => { fake.grant.maxCreditsPerPlan = 1; },
    ]) {
      const { planId, quote } = await proposed(planBody([item("a1"), item("a2", { folderOrder: 1 })], { clientKey: `client-key-${fake.rows.size}-x` }));
      fake.beforeConsume = tighten;
      expect(await approveIngestPlan(approveInput(planId, quote.digest))).toMatchObject({ ok: false, code: "ENVELOPE_EXCEEDED", status: 409 });
      expect(fake.grant.usedFiles).toBe(0);
      expect(fake.rows.get(planId)!.state).toBe("proposed");
      fake.beforeConsume = null;
      fake.reset();
    }
  });

  it("a person who is no longer an owner or administrator, and a local-only grant, are refused by the store with their own codes", async () => {
    const a = await proposed();
    expect(await approveIngestPlan(approveInput(a.planId, a.quote.digest, { userId: "69d42924-a3cc-4a09-b92d-9c86b58901a1" }))).toMatchObject({ ok: false, code: "AUTHORIZATION_CHANGED_RETRY", status: 403 });
    fake.grant.routePolicy = "local_only";
    expect(await approveIngestPlan(approveInput(a.planId, a.quote.digest))).toMatchObject({ ok: false, code: "ROUTE_POLICY_LOCAL_ONLY", status: 403 });
    expect(fake.grant.usedFiles).toBe(0);
  });

  it("a malformed digest is refused before the store is read", async () => {
    const { planId } = await proposed();
    const before = fake.rpcs.length;
    expect(await approveIngestPlan(approveInput(planId, "sha256:xyz"))).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(fake.rpcs.length).toBe(before);
  });

  it("a store that fails or answers nonsense at the last step is UNAVAILABLE, never an approval", async () => {
    const { planId, quote } = await proposed();
    const original = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => (String(input).includes("consume_foundation_ingest_quote") ? Response.json({ state: "weird" }) : original(input, init))));
    expect(await approveIngestPlan(approveInput(planId, quote.digest))).toMatchObject({ ok: false, code: "UNAVAILABLE" });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => (String(input).includes("consume_foundation_ingest_quote") ? new Response("", { status: 502 }) : original(input, init))));
    expect(await approveIngestPlan(approveInput(planId, quote.digest))).toMatchObject({ ok: false, code: "UNAVAILABLE" });
  });
});

describe("withdrawing plans with their grant", () => {
  it("ends the open plans of a grant, leaves an approved one alone, and the kill switch ends every open plan", async () => {
    const a = await proposed();
    const b = await proposed(planBody([item("b1")], { clientKey: "client-key-0002" }));
    expect((await approveIngestPlan(approveInput(a.planId, a.quote.digest))).ok).toBe(true);
    expect(await withdrawIngestPlansOfGrant(WS, GRANT)).toEqual({ ok: true, withdrawn: 1 });
    expect(fake.rows.get(a.planId)!.state).toBe("approved");
    expect(fake.rows.get(b.planId)!.state).toBe("withdrawn");
    await proposed(planBody([item("c1")], { clientKey: "client-key-0003" }));
    expect(await withdrawAllIngestPlans()).toEqual({ ok: true, withdrawn: 1 });
    expect(await withdrawIngestPlansOfGrant("bad", GRANT)).toMatchObject({ ok: false, code: "NOT_FOUND" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response("", { status: 500 })));
    expect(await withdrawAllIngestPlans()).toMatchObject({ ok: false, code: "UNAVAILABLE" });
  });
});
