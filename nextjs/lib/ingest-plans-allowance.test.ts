import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { STANDARD_UNITS_PER_PAGE } from "./usage-pricing";

/*
  WO-CN-06 review r1 (d): the allowance a quote is made against is the balance minus what approved plans have promised and nothing has
  reserved yet, so an earlier approval can never leave a later quote showing credits that are already spoken for.
*/

const getFoundationBillingAccount = vi.hoisted(() => vi.fn());
vi.mock("./billing-store", async () => ({ ...(await vi.importActual<object>("./billing-store")), getFoundationBillingAccount }));

import { DEFAULT_DEPS, allowanceFrom } from "./ingest-plans";
import { makeFakeIngestStore, type FakeIngestStore } from "./ingest-plans-fake-store";

const WS = "pilot-1234567890abcdef";
const USER = "59d42924-a3cc-4a09-b92d-9c86b58901a1";
const GRANT = "29d42924-a3cc-4a09-b92d-9c86b58901a1";
const account = (over: Record<string, unknown> = {}) => ({ creditBalance: 400, subscriptionStatus: "active", billingHold: false, planCode: "team", accessPlan: "paid", ...over });

describe("allowanceFrom", () => {
  it("subtracts what approved plans promised before turning credits into pages", () => {
    expect(allowanceFrom(account(), 0).pagesLeft).toBe(400 / STANDARD_UNITS_PER_PAGE);
    expect(allowanceFrom(account(), 120).pagesLeft).toBe(Math.floor(280 / STANDARD_UNITS_PER_PAGE));
  });

  it("can never be overstated: more promised never gives more pages, and past the balance it is zero", () => {
    let last = Infinity;
    for (let committed = 0; committed <= 500; committed += 7) {
      const { pagesLeft } = allowanceFrom(account(), committed);
      expect(pagesLeft).toBeLessThanOrEqual(last);
      expect(pagesLeft).toBeGreaterThanOrEqual(0);
      last = pagesLeft;
    }
    expect(allowanceFrom(account(), 10_000).pagesLeft).toBe(0);
    expect(allowanceFrom(account(), -50).pagesLeft).toBe(allowanceFrom(account(), 0).pagesLeft);
  });

  it("a hold or an inactive subscription is zero whatever the balance", () => {
    expect(allowanceFrom(account({ billingHold: true }), 0).pagesLeft).toBe(0);
    expect(allowanceFrom(account({ subscriptionStatus: "inactive" }), 0).pagesLeft).toBe(0);
  });

  it("the revision moves when the commitments do, so a quote made before another approval is QUOTE_STALE at its own", () => {
    expect(allowanceFrom(account(), 0).revision).not.toBe(allowanceFrom(account(), 20).revision);
    expect(allowanceFrom(account(), 20).revision).toBe(allowanceFrom(account(), 20).revision);
  });
});

describe("the default reader", () => {
  let fake: FakeIngestStore;
  beforeEach(() => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://allowance-test.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = `sb_secret_${"x".repeat(40)}`;
    fake = makeFakeIngestStore({ workspaceKey: WS, grantId: GRANT, userId: USER });
    getFoundationBillingAccount.mockReset().mockResolvedValue({ ok: true, account: account() });
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => fake.answer(String(input).split("/rest/v1/rpc/")[1] ?? "", init?.body ? JSON.parse(String(init.body)) : {})));
  });
  afterEach(() => { vi.unstubAllGlobals(); delete process.env.NEXT_PUBLIC_SUPABASE_URL; delete process.env.SUPABASE_SERVICE_ROLE_KEY; });

  const approvedRow = (credits: number, state = "approved") => fake.rows.set(`p-${credits}-${state}`, {
    planId: `p-${credits}-${state}`, grantId: GRANT, workspaceKey: WS, clientKey: "k", state, expired: false, plan: {}, manifestDigest: "m", itemCount: 1, cloudItemCount: 1, order: "smaller_first",
    consents: null, issuedDigest: null, issuedAtMs: null, pricingFingerprint: null, quote: null, approval: null, approvedFiles: 1, approvedBytes: 1, approvedCredits: credits,
  });

  it("reads the commitments of the workspace and takes them off the balance", async () => {
    approvedRow(100); approvedRow(20, "transferring"); approvedRow(500, "withdrawn");
    const answered = await DEFAULT_DEPS.allowance(WS, USER);
    expect(answered).toMatchObject({ ok: true, pagesLeft: Math.floor(280 / STANDARD_UNITS_PER_PAGE) });
    expect(fake.rpcs.at(-1)).toMatchObject({ name: "foundation_ingest_plan_commitments", body: { p_workspace_key: WS } });
  });

  it("a commitment count it cannot read stops the quote; it does not guess zero", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>", { status: 502 })));
    expect(await DEFAULT_DEPS.allowance(WS, USER)).toMatchObject({ ok: false, code: "UNAVAILABLE" });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ credits: "many" })));
    expect(await DEFAULT_DEPS.allowance(WS, USER)).toMatchObject({ ok: false, code: "UNAVAILABLE" });
    getFoundationBillingAccount.mockResolvedValue({ ok: false });
    expect(await DEFAULT_DEPS.allowance(WS, USER)).toMatchObject({ ok: false, code: "UNAVAILABLE" });
  });
});
