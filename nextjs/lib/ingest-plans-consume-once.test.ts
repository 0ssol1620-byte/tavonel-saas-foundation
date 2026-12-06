import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BridgePrincipal } from "./bridge-auth";
import { CONNECT_CONSENT_TEXT_VERSION } from "./connect/consent";
import type { PlanConsents } from "./connect/plan-quote";
import { approveIngestPlan, createIngestPlan, issueIngestQuote, parseSubmittedPlan, type Deps } from "./ingest-plans";
import { makeFakeIngestStore, type ConsumeGuard, type FakeIngestStore } from "./ingest-plans-fake-store";

/*
  WO-CN-06 review r1 (e): the in-memory store is what the TypeScript half of consume-once is tested against, so a guard in it that no test
  depends on proves nothing. It has three independent guards -- the consumed state, the open-state check, the digest primary key -- and each
  is load-bearing here: remove it and the double-approval scenario below fails. The real guards are the SQL's, proven by
  supabase/tests/ingest_plans.sql; this keeps the model honest.
*/

const WS = "pilot-1234567890abcdef";
const USER = "59d42924-a3cc-4a09-b92d-9c86b58901a1";
const GRANT = "29d42924-a3cc-4a09-b92d-9c86b58901a1";
const T0 = new Date("2026-12-06T12:00:00.000Z");
const consents: PlanConsents = { textVersion: CONNECT_CONSENT_TEXT_VERSION, cloud_native: true, cloud_ocr: true, local_only_items: false };
const deps = (): Partial<Deps> => ({ now: () => T0, pricingFingerprint: async () => "fp", allowance: async () => ({ ok: true as const, pagesLeft: 100_000, revision: "r" }) });
const bridge: BridgePrincipal = {
  kind: "bridge", credentialId: GRANT, grantId: GRANT, workspaceKey: WS, userId: USER, authorizationRevision: 1, deviceLabel: "Work laptop",
  actions: ["list_metadata", "upload_for_processing"], routePolicy: "cloud_allowed", shareWithAgent: "aggregates", autoApprovePlans: false, validUntil: "2026-12-20T12:00:00+00:00",
  envelope: { maxFiles: 100, maxTotalBytes: 10 ** 9, maxCredits: 100_000, maxCreditsPerPlan: 50_000 }, used: { files: 0, totalBytes: 0, credits: 0 },
};

let fake: FakeIngestStore;
function install(disable: readonly ConsumeGuard[]) {
  fake = makeFakeIngestStore({ workspaceKey: WS, grantId: GRANT, userId: USER }, { disable });
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => fake.answer(String(input).split("/rest/v1/rpc/")[1] ?? "", init?.body ? JSON.parse(String(init.body)) : {})));
}
beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://consume-once-test.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = `sb_secret_${"x".repeat(40)}`;
});
afterEach(() => { vi.unstubAllGlobals(); delete process.env.NEXT_PUBLIC_SUPABASE_URL; delete process.env.SUPABASE_SERVICE_ROLE_KEY; });

type Mode = "race" | "restore";

/**
 * "race": two confirmations that both read the plan as proposed (the TypeScript pre-check cannot tell them apart), so only the store stops the
 * second. "restore": the plan row and the grant counters are put back as they were before the first approval (a restore, an operator), so
 * the plan reads as proposed and the envelope looks untouched; only the spent digest stops the second.
 */
async function approvedTwice(mode: Mode) {
  const created = await createIngestPlan(bridge, parseSubmittedPlan({
    clientKey: "client-key-0001", localEngineInstalled: false,
    items: [{ itemId: "a1", mime: "application/pdf", bytes: 50_000, claimedPages: 10, claimedBasis: "pdf_page_tree", route: "cloud_native", skipReason: null, folderOrder: 0 }],
  })!);
  if (!created.ok) throw new Error("setup");
  const quoted = await issueIngestQuote({ workspaceKey: WS, planId: created.planId, grantId: null, userId: USER, consents, deps: deps() });
  if (!quoted.ok) throw new Error("setup");
  const input = { workspaceKey: WS, userId: USER, authorizationRevision: 1, planId: created.planId, quoteDigest: quoted.quote.digest, consents, approve: { mode: "all" as const }, deps: deps() };
  let results;
  if (mode === "race") results = await Promise.all([approveIngestPlan(input), approveIngestPlan(input)]);
  else {
    const first = await approveIngestPlan(input);
    fake.rows.get(created.planId)!.state = "proposed";
    Object.assign(fake.grant, { usedFiles: 0, usedBytes: 0, usedCredits: 0 });
    results = [first, await approveIngestPlan(input)];
  }
  return { results, wins: results.filter((r) => r.ok).length, loser: results.find((r) => !r.ok), spent: fake.consumed() };
}

/** True when the scenario ended as it must: exactly one approval, the other refused as already consumed, and the digest spent once. */
const heldOnce = (r: Awaited<ReturnType<typeof approvedTwice>>) =>
  r.wins === 1 && r.loser !== undefined && !r.loser.ok && r.loser.code === "QUOTE_STALE" && r.loser.reason === "already_consumed" && r.spent === 1;

describe("consume-once, and what each guard of the model is for", () => {
  it("with every guard in place one confirmation wins and the other is refused as consumed, in a race and after a restore", async () => {
    install([]);
    expect(heldOnce(await approvedTwice("race"))).toBe(true);
    install([]);
    expect(heldOnce(await approvedTwice("restore"))).toBe(true);
  });

  it("MUTANT: without the consumed-state check the loser is refused for another reason, so the scenario fails", async () => {
    install(["consumed_state"]);
    const r = await approvedTwice("race");
    expect(r.wins).toBe(1);
    expect(heldOnce(r)).toBe(false);
  });

  it("MUTANT: with only the digest key left, a race and a restore are still held once", async () => {
    install(["consumed_state", "open_state"]);
    expect(heldOnce(await approvedTwice("race"))).toBe(true);
    install(["consumed_state", "open_state"]);
    expect(heldOnce(await approvedTwice("restore"))).toBe(true);
  });

  it("MUTANT: with no guard at all both confirmations are approved and the digest is spent twice", async () => {
    install(["consumed_state", "open_state", "digest_key"]);
    const r = await approvedTwice("race");
    expect(r.wins).toBe(2);
    expect(heldOnce(r)).toBe(false);
  });

  it("MUTANT: without the digest key a plan restored to proposed is approved a second time", async () => {
    install(["digest_key"]);
    const r = await approvedTwice("restore");
    expect(r.wins).toBe(2);
    expect(heldOnce(r)).toBe(false);
  });
});
