import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { reserveFoundationCompute } from "./compute-reservation";

/*
  Warmup bug 6.2 on an in-process PostgreSQL. The reservation table, its constraints, the trial lifetime
  guard, the payer lookup and reserve_foundation_compute_v3 are the real migration SQL; the billing
  account, membership and auth tables are stubs with only the columns those read. The product's own
  adapter calls the function, so its receipt checks are part of what is proven.
*/

const root = resolve(import.meta.dirname, "../../supabase");
const sql = (path: string) => readFileSync(resolve(root, path), "utf8").replace(/\r\n/g, "\n");
const migration = (name: string) => sql(`migrations/${name}.sql`);

/** One statement exactly as a migration defines it. */
function statement(file: string, start: string, end = ";") {
  const text = migration(file);
  const from = text.indexOf(start);
  const to = text.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error(`${start} not found in ${file}`);
  return text.slice(from, to + end.length);
}

const PAYER = "20261124000100_workspace_payer_for_members";
const RESERVE = "create or replace function public.reserve_foundation_compute_v3(";
const FIX = migration("20261231020000_compute_reservation_rearm");
const ROLLBACK = sql("drafts/rollback-20261231020000-compute-reservation-rearm.sql");

const SCHEMA = [
  `create role anon; create role authenticated; create role service_role;
   create schema auth; create table auth.users (id uuid primary key);
   create table public.foundation_billing_accounts (workspace_key text primary key, user_id uuid, access_plan text,
     subscription_status text, billing_hold boolean not null default false, credit_balance integer not null default 0,
     updated_at timestamptz not null default now());
   create table public.foundation_workspace_members (workspace_key text, user_id uuid, role text, state text);`,
  statement("0009_foundation_billing_compute_reservations", "create type public.foundation_compute_state"),
  statement("0009_foundation_billing_compute_reservations", "create table public.foundation_compute_reservations (", "\n);"),
  statement("0033_page_based_compute_units", "alter table public.foundation_compute_reservations\n  drop constraint if exists foundation_compute_reservations_reserved_credits_check;"),
  statement("0033_page_based_compute_units", "alter table public.foundation_compute_reservations\n  drop constraint if exists foundation_compute_reservations_settled_credits_check;"),
  statement("0033_page_based_compute_units", "alter table public.foundation_compute_reservations\n  add constraint"),
  statement("0036_maximum_reservation_and_overage", "alter table public.foundation_compute_reservations\n  add column if not exists maximum_credits"),
  statement("0036_maximum_reservation_and_overage", "alter table public.foundation_compute_reservations\n  alter column maximum_credits"),
  statement("0045_self_service_trial_and_owner_access", "create table if not exists public.foundation_account_access_grants (", "\n);"),
  statement("0045_self_service_trial_and_owner_access", "create table if not exists public.foundation_trial_policy (", "\n);"),
  statement("0045_self_service_trial_and_owner_access", "insert into public.foundation_trial_policy ("),
  statement("0045_self_service_trial_and_owner_access", "create table if not exists public.foundation_self_service_trials (", "\n);"),
  statement("0045_self_service_trial_and_owner_access", "create table if not exists public.foundation_trial_daily_budget (", "\n);"),
  statement("0045_self_service_trial_and_owner_access", "alter table public.foundation_compute_reservations\n  add column if not exists billing_source"),
  statement("0008_foundation_intake_admission", "create type public.foundation_intake_state"),
  statement("0008_foundation_intake_admission", "create table public.foundation_intake_admissions (", "\n);"),
  statement("0032_foundation_intake_confirmation", "alter table public.foundation_intake_admissions"),
  statement(PAYER, "alter table public.foundation_compute_reservations"),
  statement(PAYER, "create function public.foundation_workspace_payer", "$$;"),
  migration("0046_trial_reservation_lifetime_guard"),
  statement(PAYER, RESERVE, "$$;"),
];

const WS = "pilot-4444444444444444";
const USER = "44444444-4444-4444-8444-444444444444";
const OTHER = "55555555-5555-4555-8555-555555555555";
const DOC = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const PAGES = 3; // quoteCompilePages(3): 12 reserved, 18 maximum

let db: PGlite;

/** PostgREST's RPC door over PGlite, by named arguments. */
async function postgrest(input: string | URL | Request, init?: RequestInit) {
  const name = String(input).split("/rpc/")[1];
  const args = Object.entries(JSON.parse(String(init?.body)) as Record<string, unknown>);
  try {
    const { rows } = await db.query<{ r: unknown }>(
      `select public.${name}(${args.map(([key], i) => `${key} => $${i + 1}`).join(", ")}) as r`,
      args.map(([, value]) => value),
    );
    return new Response(JSON.stringify(rows[0]!.r), { status: 200 });
  } catch (error) {
    return new Response(JSON.stringify({ message: (error as Error).message }), { status: 400 });
  }
}

const reserve = (estimatedPages = PAGES, documentId = DOC, userId = USER) =>
  reserveFoundationCompute({ workspaceKey: WS, documentId, userId, estimatedPages });
const one = async <T = Record<string, unknown>>(query: string) => (await db.query<T>(query)).rows[0]!;
const row = () => one<Record<string, unknown>>(`select * from public.foundation_compute_reservations where document_id = '${DOC}'`);
const balance = async () => (await one<{ b: number }>(`select credit_balance as b from public.foundation_billing_accounts`)).b;
const dailyUnits = async () =>
  (await one<{ u: number }>(`select coalesce(sum(reserved_standard_units), 0)::int as u from public.foundation_trial_daily_budget`)).u;
const lapse = () => db.exec(`update public.foundation_compute_reservations
  set created_at = now() - interval '11 minutes', expires_at = now() - interval '1 minute' where document_id = '${DOC}'`);
const admit = (confirmed: boolean) => db.exec(`insert into public.foundation_intake_admissions
  (workspace_key, document_id, user_id, object_key, requested_bytes, declared_mime_type, expires_at, confirmed_at)
  values ('${WS}', '${DOC}', '${USER}', 'quarantine/${WS}/${DOC}/source', 100, 'application/pdf',
    now() + interval '10 minutes', ${confirmed ? "now()" : "null"})`);
const paidAccount = (credits: number) => db.exec(`insert into public.foundation_billing_accounts
  (workspace_key, user_id, access_plan, subscription_status, credit_balance) values ('${WS}', '${USER}', 'studio_access', 'active', ${credits})`);
/** The 0009 foreign key needs a billing row even for a trial workspace (the product writes a placeholder). */
const trialAccount = () => db.exec(`insert into public.foundation_billing_accounts (workspace_key, user_id) values ('${WS}', '${USER}');
  insert into public.foundation_self_service_trials (user_id, workspace_key, expires_at) values ('${USER}', '${WS}', now() + interval '7 days')`);

/*
  lapse() back-dates a hold by 11 minutes. In the first 11 minutes of a UTC day that lands on the day
  before, and the re-arm then charges the daily trial budget again. PGlite's now() reads the JS Date,
  so a fixed midday keeps both on one day whenever the suite runs. Timers stay real for PGlite.
*/
const NOON = new Date("2026-12-31T12:00:00Z");

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOON });
  db = new PGlite();
  for (const part of SCHEMA) await db.exec(part);
  await db.exec(`insert into auth.users values ('${USER}'), ('${OTHER}')`);
}, 120_000);
afterAll(async () => { await db.close(); vi.useRealTimers(); });

beforeEach(async () => {
  await db.exec(`truncate public.foundation_compute_reservations, public.foundation_billing_accounts,
    public.foundation_intake_admissions, public.foundation_self_service_trials, public.foundation_trial_daily_budget`);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://project.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", `sb_secret_${"s".repeat(31)}`);
  vi.stubGlobal("fetch", vi.fn(postgrest));
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe("before 20261231020000", () => {
  it("answers a retry of a lapsed, unconfirmed hold with COMPUTE_RESERVATION_RECEIPT_INVALID", async () => {
    await paidAccount(100);
    await admit(false);
    await expect(reserve()).resolves.toMatchObject({ ok: true });
    await lapse();
    await expect(reserve()).resolves.toEqual({ ok: false, code: "COMPUTE_RESERVATION_RECEIPT_INVALID" });
    await expect(reserve()).resolves.toEqual({ ok: false, code: "COMPUTE_RESERVATION_RECEIPT_INVALID" });
  });
});

describe("reserve_foundation_compute_v3 after 20261231020000", () => {
  beforeAll(() => db.exec(FIX));

  it("(a) reuses a live unconfirmed hold without a second debit", async () => {
    await paidAccount(100);
    await admit(false);
    const first = await reserve();
    const second = await reserve();
    if (!first.ok || !second.ok) throw new Error("expected two receipts");
    expect(second.result).toMatchObject({ reservationId: first.result.reservationId, expiresAt: first.result.expiresAt, idempotentReplay: true });
    expect(await balance()).toBe(88);
  });

  it("(b) re-arms a lapsed unconfirmed hold, debiting once net, and replays it afterwards", async () => {
    await paidAccount(100);
    await admit(false);
    const first = await reserve();
    await lapse();
    const retried = await reserve();
    if (!first.ok || !retried.ok) throw new Error("expected two receipts");
    expect(retried.result).toMatchObject({ reservationId: first.result.reservationId, idempotentReplay: false, billingSource: "paid" });
    expect(await row()).toMatchObject({ state: "reserved", reason_code: null, settled_credits: null, settled_at: null });
    expect(await balance()).toBe(88);
    await expect(reserve()).resolves.toMatchObject({ ok: true, result: { idempotentReplay: true } });
    expect(await balance()).toBe(88);
  });

  it("(b) re-arms a hold an earlier sweep already expired, for the smaller fitted amount", async () => {
    await paidAccount(12);
    await admit(false);
    await reserve();
    await lapse();
    await reserve(PAGES, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"); // sweeps DOC and takes the credits
    expect(await row()).toMatchObject({ state: "expired" });
    await db.exec(`update public.foundation_billing_accounts set credit_balance = 8`);
    await expect(reserve()).resolves.toEqual({ ok: false, code: "GPU_CREDITS_REQUIRED" });
    expect(await row()).toMatchObject({ state: "expired" });
    await expect(reserve(2)).resolves.toMatchObject({ ok: true, result: { reservedCredits: 8 } });
    expect(await balance()).toBe(0);
  });

  it("(b) re-arms a trial hold without counting it twice against the lifetime or daily limits", async () => {
    await trialAccount();
    await admit(false);
    await expect(reserve(50)).resolves.toMatchObject({ ok: true, result: { billingSource: "trial" } }); // the whole evaluation
    await lapse();
    await expect(reserve(50)).resolves.toMatchObject({ ok: true, result: { billingSource: "trial" } });
    expect(await dailyUnits()).toBe(200);
  });

  it("(b) charges the daily budget again when the re-arm falls on a later day", async () => {
    await trialAccount();
    await admit(false);
    await reserve();
    await db.exec(`update public.foundation_compute_reservations set created_at = now() - interval '2 days',
      expires_at = now() - interval '2 days' + interval '10 minutes'`);
    await db.exec(`truncate public.foundation_trial_daily_budget`);
    await expect(reserve()).resolves.toMatchObject({ ok: true });
    expect(await dailyUnits()).toBe(12);
  });

  it("(b) keeps the trial lifetime limit when a lapsed paid hold falls back to the trial", async () => {
    await trialAccount();
    await db.exec(`update public.foundation_billing_accounts set access_plan = 'studio_access', subscription_status = 'active', credit_balance = 100`);
    await admit(false);
    await reserve();
    await lapse();
    await db.exec(`update public.foundation_billing_accounts set subscription_status = 'canceled';
      insert into public.foundation_compute_reservations (workspace_key, document_id, user_id, reserved_credits, maximum_credits, billing_source, state, expires_at)
      values ('${WS}', gen_random_uuid(), '${USER}', 200, 200, 'trial', 'expired', now() + interval '1 minute')`);
    await expect(reserve()).resolves.toEqual({ ok: false, code: "TRIAL_PAGE_LIMIT_EXCEEDED" });
  });

  it.each(["settled", "released", "operator_review"])("(c) never replaces a %s hold", async (state) => {
    await paidAccount(100);
    await admit(false);
    await reserve();
    await lapse();
    await db.exec(`update public.foundation_compute_reservations set state = '${state}', settled_credits = 0, settled_at = now()`);
    const before = await row();
    await expect(reserve()).resolves.toEqual({ ok: false, code: "COMPUTE_RESERVATION_RECEIPT_INVALID" });
    expect(await row()).toEqual(before);
    expect(await balance()).toBe(88);
  });

  it("(c) never replaces the lapsed hold of a confirmed upload", async () => {
    await paidAccount(100);
    await admit(true);
    await reserve();
    await lapse();
    await expect(reserve()).resolves.toEqual({ ok: false, code: "COMPUTE_RESERVATION_RECEIPT_INVALID" });
    await reserve(PAGES, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"); // commits the sweep
    await expect(reserve()).resolves.toEqual({ ok: false, code: "COMPUTE_RESERVATION_RECEIPT_INVALID" });
    expect(await row()).toMatchObject({ state: "expired" });
  });

  it("(c) never replaces a hold an intake approval minted", async () => {
    await paidAccount(100);
    await admit(false);
    await reserve();
    await lapse();
    await db.exec(`create table public.foundation_intake_approval_files (document_id uuid);
      insert into public.foundation_intake_approval_files values ('${DOC}')`);
    try {
      await expect(reserve()).resolves.toEqual({ ok: false, code: "COMPUTE_RESERVATION_RECEIPT_INVALID" });
    } finally {
      await db.exec(`drop table public.foundation_intake_approval_files`);
    }
  });

  it("refuses another actor's lapsed hold, and a changed amount on a live one", async () => {
    await paidAccount(100);
    await admit(false);
    await reserve();
    await expect(reserve(2)).resolves.toEqual({ ok: false, code: "COMPUTE_IDEMPOTENCY_CONFLICT" });
    await lapse();
    await expect(reserve(PAGES, DOC, OTHER)).resolves.toEqual({ ok: false, code: "COMPUTE_IDEMPOTENCY_CONFLICT" });
    expect(await balance()).toBe(88);
  });

  it("rolls back to the previous body", async () => {
    await db.exec(ROLLBACK);
    await paidAccount(100);
    await admit(false);
    await reserve();
    await lapse();
    await expect(reserve()).resolves.toEqual({ ok: false, code: "COMPUTE_RESERVATION_RECEIPT_INVALID" });
  });
});
