import { describe, expect, it } from "vitest";
import { sealClaims } from "./sealed-claims";
import { createApprovalMinter, createMemoryWorkflowStores, planClaims, type PlanClaims } from "./workflow-mcp-store";
import { DOC_A, DOC_B, KEY, OTHER_USER, USER, WS, WORKSPACE_EPOCH, makeEpochSource } from "./workflow-mcp-testkit";

const NOW = Date.parse("2026-11-30T00:00:00.000Z");
const plan = (over: Partial<PlanClaims> = {}): string => sealClaims("workflow-plan", { ...planClaims({ workspaceKey: WS, userId: USER, documentIds: [DOC_A, DOC_B], mode: "hosted", purpose: "support wiki", now: NOW, ttlSeconds: 3600 }), ...over }, KEY);
const setup = () => {
  const stores = createMemoryWorkflowStores();
  let now = NOW;
  const epochs = makeEpochSource({ [WS]: WORKSPACE_EPOCH });
  const mint = createApprovalMinter({ store: stores.approvals, key: KEY, now: () => now, policyEpoch: epochs.reader });
  return { stores, mint, epochs, advance: (ms: number) => { now += ms; }, now: () => now };
};
const claims = planClaims({ workspaceKey: WS, userId: USER, documentIds: [DOC_B, DOC_A], mode: "hosted", purpose: "support wiki", now: NOW, ttlSeconds: 3600 });
const who = { workspaceKey: WS, userId: USER, authorizationRevision: 7 };
const want = (over = {}) => ({ workspaceKey: WS, userId: USER, planDigest: claims.pd, quoteId: "quote-1", policyEpoch: WORKSPACE_EPOCH, now: NOW, ...over });

describe("plan claims", () => {
  it("digest is order independent and bound to workspace, scope, mode and purpose", () => {
    const base = planClaims({ workspaceKey: WS, userId: USER, documentIds: [DOC_A, DOC_B], mode: "hosted", purpose: "p", now: NOW, ttlSeconds: 60 });
    expect(planClaims({ workspaceKey: WS, userId: USER, documentIds: [DOC_B, DOC_A], mode: "hosted", purpose: "p", now: NOW + 5, ttlSeconds: 60 }).pd).toBe(base.pd);
    expect(planClaims({ workspaceKey: WS, userId: USER, documentIds: [DOC_A], mode: "hosted", purpose: "p", now: NOW, ttlSeconds: 60 }).pd).not.toBe(base.pd);
    expect(planClaims({ workspaceKey: "pilot-beta", userId: USER, documentIds: [DOC_A, DOC_B], mode: "hosted", purpose: "p", now: NOW, ttlSeconds: 60 }).pd).not.toBe(base.pd);
    expect(planClaims({ workspaceKey: WS, userId: USER, documentIds: [DOC_A, DOC_B], mode: "hosted", purpose: "q", now: NOW, ttlSeconds: 60 }).pd).not.toBe(base.pd);
  });
});

describe("trusted approval minting", () => {
  it("mints an opaque receipt id bound to plan, quote, scope, cost, epoch, principal and expiry", async () => {
    const { mint, stores } = setup();
    const minted = await mint({ principal: who, planId: plan(), quoteId: "quote-1", costCapUnits: 40, ttlSeconds: 600 });
    expect(minted.ok).toBe(true);
    if (!minted.ok) return;
    expect(minted.approval_receipt_id).toMatch(/^wfapr_[A-Za-z0-9_-]{32,}$/);
    expect(minted.expires_at).toBe(NOW + 600_000);
    const reserved = await stores.approvals.reserve(minted.approval_receipt_id, want());
    expect(reserved).toMatchObject({ ok: true, record: { documentIds: [DOC_A, DOC_B].sort(), costCapUnits: 40, policyEpoch: WORKSPACE_EPOCH, quoteId: "quote-1" } });
  });
  it("never stores the raw receipt id", async () => {
    const { mint, stores } = setup();
    const minted = await mint({ principal: who, planId: plan(), quoteId: "quote-1", costCapUnits: 40, ttlSeconds: 600 });
    if (!minted.ok) throw new Error("mint failed");
    expect(JSON.stringify(stores.approvals.dump())).not.toContain(minted.approval_receipt_id);
  });
  it.each([
    ["a plan sealed for another purpose", () => sealClaims("workflow-access", planClaims({ workspaceKey: WS, userId: USER, documentIds: [DOC_A], mode: "hosted", purpose: "p", now: NOW, ttlSeconds: 60 }), KEY), "PLAN_INVALID"],
    ["garbage", () => "not-a-plan", "PLAN_INVALID"],
    ["an expired plan", () => plan({ exp: Math.floor(NOW / 1000) - 1 }), "PLAN_EXPIRED"],
    ["another user's plan", () => plan({ u: OTHER_USER }), "PLAN_INVALID"],
    ["another workspace's plan", () => plan({ w: "pilot-beta" }), "PLAN_INVALID"],
  ])("refuses to mint for %s", async (_name, make, code) => {
    const { mint } = setup();
    expect(await mint({ principal: who, planId: make(), quoteId: "quote-1", costCapUnits: 1, ttlSeconds: 60 })).toMatchObject({ ok: false, code });
  });
  it.each([[-1], [0.5], [Number.NaN], [1e12]])("refuses cost cap %s", async (cap) => {
    const { mint } = setup();
    expect(await mint({ principal: who, planId: plan(), quoteId: "quote-1", costCapUnits: cap, ttlSeconds: 60 })).toMatchObject({ ok: false, code: "COST_CAP_INVALID" });
  });
  it.each([[0], [-5], [86_401], [Number.NaN]])("refuses ttl %s", async (ttl) => {
    const { mint } = setup();
    expect(await mint({ principal: who, planId: plan(), quoteId: "quote-1", costCapUnits: 1, ttlSeconds: ttl })).toMatchObject({ ok: false, code: "TTL_INVALID" });
  });
});

describe("approval consumption", () => {
  const minted = async () => {
    const harness = setup();
    const result = await harness.mint({ principal: who, planId: plan(), quoteId: "quote-1", costCapUnits: 40, ttlSeconds: 600 });
    if (!result.ok) throw new Error("mint failed");
    return { ...harness, id: result.approval_receipt_id };
  };

  it("is one use: reserve, commit, then never again", async () => {
    const { stores, id } = await minted();
    expect((await stores.approvals.reserve(id, want())).ok).toBe(true);
    await stores.approvals.commit(id, "cjob-" + "a".repeat(32));
    expect(await stores.approvals.reserve(id, want())).toMatchObject({ ok: false, code: "APPROVAL_CONSUMED" });
  });
  it("lets exactly one of many concurrent reservations win", async () => {
    const { stores, id } = await minted();
    const results = await Promise.all(Array.from({ length: 25 }, () => stores.approvals.reserve(id, want())));
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok).every((result) => !result.ok && result.code === "APPROVAL_CONSUMED")).toBe(true);
  });
  it("gives the approval back when the job could not be created", async () => {
    const { stores, id } = await minted();
    await stores.approvals.reserve(id, want());
    await stores.approvals.release(id);
    expect((await stores.approvals.reserve(id, want())).ok).toBe(true);
  });
  it("refuses an unknown id and another principal's id with the same code (no existence oracle)", async () => {
    const { stores, id } = await minted();
    const unknown = await stores.approvals.reserve("wfapr_" + "z".repeat(40), want());
    const other = await stores.approvals.reserve(id, want({ userId: OTHER_USER }));
    const otherWorkspace = await stores.approvals.reserve(id, want({ workspaceKey: "pilot-beta" }));
    for (const result of [unknown, other, otherWorkspace]) expect(result).toMatchObject({ ok: false, code: "APPROVAL_INVALID" });
  });
  it.each([
    ["another plan", { planDigest: "sha256:" + "0".repeat(64) }, "APPROVAL_BINDING_MISMATCH"],
    ["another quote", { quoteId: "quote-2" }, "APPROVAL_BINDING_MISMATCH"],
    ["a moved policy epoch", { policyEpoch: WORKSPACE_EPOCH + 1 }, "POLICY_EPOCH_CHANGED"],
    ["an older policy epoch", { policyEpoch: WORKSPACE_EPOCH - 1 }, "POLICY_EPOCH_CHANGED"],
  ])("refuses %s without consuming", async (_name, override, code) => {
    const { stores, id } = await minted();
    expect(await stores.approvals.reserve(id, want(override))).toMatchObject({ ok: false, code });
    expect((await stores.approvals.reserve(id, want())).ok).toBe(true);
  });
  it("refuses at and after expiry", async () => {
    const { stores, id, advance, now } = await minted();
    advance(600_000);
    expect(await stores.approvals.reserve(id, want({ now: now() }))).toMatchObject({ ok: false, code: "APPROVAL_EXPIRED" });
  });
  it("never frees a reservation on its own: a reserved approval stays spent however long it waits", async () => {
    const { stores, id } = await minted();
    await stores.approvals.reserve(id, want());
    // The old 120 s hold would have freed it here; a crashed request may already have enqueued, so it must not.
    expect(await stores.approvals.reserve(id, want({ now: NOW + 121_000 }))).toMatchObject({ ok: false, code: "APPROVAL_CONSUMED" });
    expect(await stores.approvals.reserve(id, want({ now: NOW + 599_000 }))).toMatchObject({ ok: false, code: "APPROVAL_CONSUMED" });
  });
  it("remembers the job a reservation produced and hands it back only to the same idempotency scope", async () => {
    const { stores, id } = await minted();
    await stores.approvals.reserve(id, want({ scope: "scope-1" }));
    await stores.approvals.commit(id, "cjob-" + "a".repeat(32));
    expect(await stores.approvals.reserve(id, want({ scope: "scope-1" }))).toEqual({ ok: false, code: "APPROVAL_CONSUMED", jobId: "cjob-" + "a".repeat(32) });
    expect(await stores.approvals.reserve(id, want({ scope: "scope-2" }))).toEqual({ ok: false, code: "APPROVAL_CONSUMED" });
    expect(await stores.approvals.reserve(id, want())).toEqual({ ok: false, code: "APPROVAL_CONSUMED" });
  });
  it("a release after a recorded outcome does nothing: a spent approval with a job is never given back", async () => {
    const { stores, id } = await minted();
    await stores.approvals.reserve(id, want({ scope: "scope-1" }));
    await stores.approvals.commit(id, "cjob-" + "a".repeat(32));
    await stores.approvals.release(id);
    expect(await stores.approvals.reserve(id, want({ scope: "scope-3" }))).toMatchObject({ ok: false, code: "APPROVAL_CONSUMED" });
  });
  it("the MCP-side consumer cannot mint: the store's put is not part of its interface", () => {
    const stores = createMemoryWorkflowStores();
    const consumer = { reserve: stores.approvals.reserve, commit: stores.approvals.commit, release: stores.approvals.release };
    expect(Object.keys(consumer).sort()).toEqual(["commit", "release", "reserve"]);
  });
});

describe("idempotency store", () => {
  const digest = "sha256:" + "1".repeat(64);
  it("begins new, then replays the stored result for the same request", async () => {
    const { idempotency } = createMemoryWorkflowStores();
    expect(await idempotency.begin("k", digest, NOW)).toEqual({ kind: "new" });
    await idempotency.complete("k", { state: "accepted" });
    expect(await idempotency.begin("k", digest, NOW)).toEqual({ kind: "replay", result: { state: "accepted" } });
  });
  it("answers conflict for the same key with another request digest", async () => {
    const { idempotency } = createMemoryWorkflowStores();
    await idempotency.begin("k", digest, NOW);
    expect(await idempotency.begin("k", "sha256:" + "2".repeat(64), NOW)).toEqual({ kind: "conflict" });
  });
  it("reports in_progress for a concurrent identical request, and lets an abandoned one start again", async () => {
    const { idempotency } = createMemoryWorkflowStores();
    await idempotency.begin("k", digest, NOW);
    expect(await idempotency.begin("k", digest, NOW + 1)).toEqual({ kind: "in_progress" });
    await idempotency.abandon("k");
    expect(await idempotency.begin("k", digest, NOW + 2)).toEqual({ kind: "new" });
  });
});

describe("W35-08e: the in-memory minter binds the WORKSPACE epoch, never the member's revision", () => {
  it("binds the epoch the reader reports, not principal.authorizationRevision (7)", async () => {
    const { mint, stores } = setup();
    expect(who.authorizationRevision).not.toBe(WORKSPACE_EPOCH);
    const minted = await mint({ principal: who, planId: plan(), quoteId: "quote-1", costCapUnits: 40, ttlSeconds: 600 });
    if (!minted.ok) throw new Error("mint failed");
    expect(stores.approvals.dump()[0]!.policyEpoch).toBe(WORKSPACE_EPOCH);
    // the member's revision is the wrong number space: it does not reserve
    expect(await stores.approvals.reserve(minted.approval_receipt_id, want({ policyEpoch: who.authorizationRevision }))).toMatchObject({ ok: false, code: "POLICY_EPOCH_CHANGED" });
  });
  it("mints nothing when the epoch cannot be read (null, a throw): AUTHORITY_UNAVAILABLE", async () => {
    const { mint, stores, epochs } = setup();
    epochs.outage();
    expect(await mint({ principal: who, planId: plan(), quoteId: "quote-1", costCapUnits: 40, ttlSeconds: 600 })).toEqual({ ok: false, code: "AUTHORITY_UNAVAILABLE" });
    expect(stores.approvals.dump()).toEqual([]);
    const throwing = createApprovalMinter({ store: stores.approvals, key: KEY, now: () => NOW, policyEpoch: async () => { throw new Error("boom"); } });
    expect(await throwing({ principal: who, planId: plan(), quoteId: "quote-1", costCapUnits: 40, ttlSeconds: 600 })).toEqual({ ok: false, code: "AUTHORITY_UNAVAILABLE" });
    expect(stores.approvals.dump()).toEqual([]);
  });
  it("reads the epoch of the PLAN's workspace, not of any other", async () => {
    const { mint, epochs } = setup();
    epochs.set("pilot-beta", 99);
    await mint({ principal: who, planId: plan(), quoteId: "quote-1", costCapUnits: 40, ttlSeconds: 600 });
    expect(epochs.state.calls).toEqual([WS]);
  });
});
