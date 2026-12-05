import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { AGENT_AUDIT_ACTIONS, AGENT_DENY_AUDIT_PER_HOUR, AGENT_DENY_AUDIT_WINDOW_MS, recordAgentAudit, recordAgentAuditLimited } from "./agent-audit";

/*
  WO-AGENT-OAUTH-2 B2: lib/agent-audit.ts writes one row of foundation_developer_audit_events (migration 20261130010000).
  The store is faked at fetch with the answers PostgREST gives: 201 for a row, 409 with code 23505 for the once-only
  index, 409 with 23503 for a foreign key, 5xx for an outage.
*/

const WS = "pilot-1234567890abcdef";
const USER = "59d42924-a3cc-4a09-b92d-9c86b58901a1";
let seen: Array<{ url: string; init: RequestInit }>;
const event = (overrides: Record<string, unknown> = {}) => ({
  workspaceKey: WS, action: "agent_proposal_confirmed" as const, targetId: "6a6a6a6a-6a6a-4a6a-8a6a-6a6a6a6a6a6a", actorUserId: USER,
  details: { actionType: "library_label", grantId: null }, ...overrides,
}) as Parameters<typeof recordAgentAudit>[0];
const answer = (response: Response | (() => never)) => {
  seen = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    return typeof response === "function" ? response() : response;
  }));
};

beforeEach(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://agent-audit-test.supabase.co";
  process.env.SUPABASE_SERVICE_ROLE_KEY = `sb_secret_${"x".repeat(40)}`;
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env.NEXT_PUBLIC_SUPABASE_URL;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

describe("recordAgentAudit", () => {
  it("the six actions are exactly the ones the migration's CHECK adds", () => {
    expect([...AGENT_AUDIT_ACTIONS]).toEqual([
      "agent_consent_approved", "agent_consent_denied", "agent_grant_disconnected", "agent_proposal_confirmed", "agent_proposal_rejected", "agent_proposal_undone",
    ]);
  });

  it("inserts one row as the person, with no key and the given details, and says ok on 201", async () => {
    answer(new Response(null, { status: 201 }));
    expect(await recordAgentAudit(event())).toEqual({ ok: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://agent-audit-test.supabase.co/rest/v1/foundation_developer_audit_events");
    expect(seen[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(seen[0]!.init.body))).toEqual({
      workspace_key: WS, action: "agent_proposal_confirmed", target_id: "6a6a6a6a-6a6a-4a6a-8a6a-6a6a6a6a6a6a", actor_user_id: USER, actor_key_id: null,
      details: { actionType: "library_label", grantId: null },
    });
  });

  it("the once-only index (409, 23505) means the row is already there: ok", async () => {
    answer(Response.json({ code: "23505", message: "duplicate key" }, { status: 409 }));
    expect(await recordAgentAudit(event())).toEqual({ ok: true });
  });

  it.each([
    ["a foreign-key conflict (409, 23503)", Response.json({ code: "23503" }, { status: 409 })],
    ["a 409 with no code", new Response("{}", { status: 409 })],
    ["a CHECK refusal (400, 23514): the migration is not applied", Response.json({ code: "23514" }, { status: 400 })],
    ["an outage (503)", new Response("{}", { status: 503 })],
    ["a permission refusal (401)", new Response("{}", { status: 401 })],
  ])("%s is NOT recorded, and says so", async (_name, response) => {
    answer(response);
    expect(await recordAgentAudit(event())).toEqual({ ok: false, code: "AGENT_AUDIT_NOT_RECORDED" });
  });

  it("a store that throws (network, timeout) is NOT recorded and never throws out of the call", async () => {
    answer(() => { throw new Error("network down"); });
    await expect(recordAgentAudit(event())).resolves.toEqual({ ok: false, code: "AGENT_AUDIT_NOT_RECORDED" });
  });

  it("no store configured: NOT recorded, nothing sent", async () => {
    answer(new Response(null, { status: 201 }));
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    expect(await recordAgentAudit(event())).toEqual({ ok: false, code: "AGENT_AUDIT_NOT_RECORDED" });
    expect(seen).toHaveLength(0);
  });

  it.each([
    ["an unknown action", { action: "api_key_created" }],
    ["a malformed workspace key", { workspaceKey: "tenant-1" }],
    ["a person id that is not a uuid", { actorUserId: "someone" }],
    ["an empty target", { targetId: "" }],
    ["a 129-character target", { targetId: "x".repeat(129) }],
    ["oversized details", { details: { requested: ["x".repeat(2_100)] } }],
  ])("%s is refused before the store is asked", async (_name, overrides) => {
    answer(new Response(null, { status: 201 }));
    expect(await recordAgentAudit(event(overrides))).toEqual({ ok: false, code: "AGENT_AUDIT_NOT_RECORDED" });
    expect(seen).toHaveLength(0);
  });

  it("a failure logs the action and the reason only: no workspace, person, target or detail", async () => {
    answer(new Response("{}", { status: 503 }));
    await recordAgentAudit(event());
    const lines = vi.mocked(console.warn).mock.calls.map((call) => String(call[0]));
    expect(lines).toEqual([JSON.stringify({ event: "agent_audit_write_failed", action: "agent_proposal_confirmed", reason: "store_status_503" })]);
  });
});

/*
  Review N2: a consent denial is the one row a person can write repeatedly, so it is capped per person per hour, counted from the ledger's own rows.
*/
describe("recordAgentAuditLimited", () => {
  const deny = (overrides: Record<string, unknown> = {}) => event({ action: "agent_consent_denied", targetId: "code-id-0001", ...overrides });
  /** A store that counts: GETs answer `existing` rows, POSTs answer 201 and are remembered. */
  const counting = (existing: number | "down" | "garbage") => {
    seen = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      if ((init.method ?? "GET") === "POST") return new Response(null, { status: 201 });
      if (existing === "down") return new Response("{}", { status: 503 });
      if (existing === "garbage") return Response.json({ rows: 1 });
      return Response.json(Array.from({ length: existing }, (_, index) => ({ event_id: `e${index}` })));
    }));
  };
  const posts = () => seen.filter((call) => call.init.method === "POST").length;

  it("counts this person's rows of this action in this workspace over the last hour, then writes one", async () => {
    counting(AGENT_DENY_AUDIT_PER_HOUR - 1);
    const now = Date.parse("2026-11-30T12:00:00.000Z");
    expect(await recordAgentAuditLimited(deny(), AGENT_DENY_AUDIT_PER_HOUR, now)).toEqual({ ok: true });
    const query = new URL(seen[0]!.url).searchParams;
    expect(Object.fromEntries(query)).toEqual({
      workspace_key: `eq.${WS}`, action: "eq.agent_consent_denied", actor_user_id: `eq.${USER}`,
      created_at: `gte.${new Date(now - AGENT_DENY_AUDIT_WINDOW_MS).toISOString()}`, select: "event_id", limit: String(AGENT_DENY_AUDIT_PER_HOUR),
    });
    expect(posts()).toBe(1);
  });

  it("at the cap the row is not written and the answer says rate-limited (the deny itself is the caller's, and is never blocked)", async () => {
    counting(AGENT_DENY_AUDIT_PER_HOUR);
    expect(await recordAgentAuditLimited(deny())).toEqual({ ok: false, code: "AGENT_AUDIT_RATE_LIMITED" });
    expect(posts()).toBe(0);
    expect(vi.mocked(console.warn).mock.calls.map((call) => String(call[0]))).toEqual([JSON.stringify({ event: "agent_audit_write_failed", action: "agent_consent_denied", reason: "rate_limited" })]);
  });

  it("a count that cannot be read, or answers a shape that is not a list, writes nothing; no store or a bad person writes nothing", async () => {
    for (const existing of ["down", "garbage"] as const) {
      counting(existing);
      expect(await recordAgentAuditLimited(deny())).toEqual({ ok: false, code: "AGENT_AUDIT_NOT_RECORDED" });
      expect(posts()).toBe(0);
    }
    counting(0);
    expect(await recordAgentAuditLimited(deny({ actorUserId: "someone" }))).toEqual({ ok: false, code: "AGENT_AUDIT_NOT_RECORDED" });
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    expect(await recordAgentAuditLimited(deny())).toEqual({ ok: false, code: "AGENT_AUDIT_NOT_RECORDED" });
    expect(seen).toHaveLength(0);
  });

  it("a store that throws on the count never throws out of the call", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
    await expect(recordAgentAuditLimited(deny())).resolves.toEqual({ ok: false, code: "AGENT_AUDIT_NOT_RECORDED" });
  });

  it("the oauth deny path goes through it (source), and the cap is a start value", () => {
    const source = readFileSync(resolve(import.meta.dirname, "./agent-oauth.ts"), "utf8");
    expect(source).toMatch(/recordAgentAuditLimited\(\{[^}]*action: "agent_consent_denied"/);
    expect(AGENT_DENY_AUDIT_PER_HOUR).toBe(20);
  });
});

describe("the migration and the code name the same actions", () => {
  const read = (name: string) => readFileSync(resolve(import.meta.dirname, "../../supabase", name), "utf8");
  const MIGRATION = read("migrations/20261130010000_agent_consent_audit.sql");
  const withoutComments = (sql: string) => sql.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");

  it("every action in lib/agent-audit.ts is in the CHECK and in the once-only index, and the older twelve survive", () => {
    const sql = withoutComments(MIGRATION);
    for (const action of AGENT_AUDIT_ACTIONS) expect(sql.split(`'${action}'`).length - 1, action).toBe(2);
    for (const action of ["api_key_created", "api_key_revoked", "api_key_rotated", "connection_created", "connection_updated", "connection_revoked",
      "connection_batch_applied", "oauth_authorization_started", "oauth_connection_created", "oauth_connection_revoked", "oauth_connection_synced",
      "oauth_connection_reauthorization_required"]) expect(sql.split(`'${action}'`).length - 1, action).toBe(1);
    expect(sql).toContain("create unique index if not exists foundation_developer_audit_agent_once_idx");
  });

  it("N4: the one-withdrawal index is keyed on the very reason the Undo writes, and the pgTAP file and the rollback know it", () => {
    const source = readFileSync(resolve(import.meta.dirname, "./proposal-label-correction.ts"), "utf8");
    const reason = /export const LABEL_CORRECTION_WITHDRAWN_REASON = "([^"]+)"/.exec(source)?.[1];
    expect(reason).toBeTruthy();
    const sql = withoutComments(MIGRATION);
    expect(sql).toContain("create unique index if not exists foundation_review_decisions_one_withdrawal_idx");
    expect(sql).toContain("(workspace_key, collection_id, manifest_digest)");
    expect(sql).toContain(`where action = 'reject' and reason = '${reason}'`);
    expect(read("tests/agent_consent_audit.sql").split(reason as string).length - 1).toBeGreaterThanOrEqual(3);
    expect(read("drafts/rollback-20261130010000-agent-consent-audit.sql")).toContain("foundation_review_decisions_one_withdrawal_idx");
  });

  it("is expand-only and sorts after the newest migration on main and after its sibling", () => {
    expect(withoutComments(MIGRATION)).not.toMatch(/\b(drop table|drop column|drop function|truncate|delete from)\b/i);
    const migrations = readdirSync(resolve(import.meta.dirname, "../../supabase/migrations")).filter((name) => name.endsWith(".sql")).sort();
    // Train: later lanes append migrations after these two, so the pin is their position, not the end of the list.
    const at = migrations.indexOf("20261130010000_agent_consent_audit.sql");
    expect(at).toBeGreaterThan(1);
    expect(migrations[at - 1]).toBe("20261130000000_agent_grant_live_first_and_rotation.sql");
    expect(migrations[at - 2]).toBe("20261127110000_local_folder_source_bindings.sql");
    for (const version of ["20261130000000", "20261130010000"]) expect(migrations.filter((name) => name.startsWith(version)), version).toHaveLength(1);
  });

  it("has a rollback that refuses while a row exists, and a pgTAP file", () => {
    const rollback = read("drafts/rollback-20261130010000-agent-consent-audit.sql");
    expect(rollback).toContain("refused: agent audit rows exist");
    expect(rollback).toContain("delete from supabase_migrations.schema_migrations where version = '20261130010000'");
    expect(read("tests/agent_consent_audit.sql")).toContain("select plan(19);");
  });
});
