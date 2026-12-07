import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { checkSql } from "./sql-static-gate";

/*
  WO-CN-17: the entitlement module on its own -- the flag, the refusals before any store call, the mapping of what the database says to
  the codes a caller gets, the strict public shape, and the migration, rollback and pgTAP files read as text (the hosted DB rehearsal and
  nextjs/scripts/db/world-entitlement-race.mjs are what execute them).
*/

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), config: vi.fn() }));
vi.mock("./supabase-admin", () => ({
  readSupabaseAdminConfig: () => mocks.config(),
  supabaseAdminRequest: async (_config: unknown, path: string, init?: { body?: string }) => mocks.rpc(path, init?.body ? JSON.parse(init.body) : null),
}));

import {
  catalogMountsEnabled, grantWorldEntitlement, listWorldEntitlements, parsePublicEntitlement, revokeWorldEntitlement, takedownWorldListing,
} from "./world-entitlements";

const WS = "pilot-alpha";
const ID = "11111111-2222-4333-8444-555555555555";
const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, text: async () => (body === null ? "" : JSON.stringify(body)) });
const row = (extra: Record<string, unknown> = {}) => ({
  entitlementId: ID, listingId: "nist-800-53", releaseId: "release-2026-12", licenceId: "CC0-1.0", source: "free", state: "active",
  updates: "pinned", redistribution: false, startedAt: "2026-12-07T00:00:00Z", endsAt: null, mounted: false, ...extra,
});
const grantInput = (extra: Record<string, unknown> = {}) => ({
  workspaceKey: WS, listingId: "nist-800-53", releaseId: "release-2026-12", licenceId: "CC0-1.0", source: "free" as const, updates: "pinned" as const, redistribution: false, ...extra,
});

beforeEach(() => {
  mocks.rpc.mockReset();
  mocks.config.mockReset();
  mocks.config.mockReturnValue({ url: "https://db.test", serviceRoleKey: "x" });
});

describe("the flag", () => {
  it("is on for the exact string true and nothing else", () => {
    expect(catalogMountsEnabled({ TAVONEL_CATALOG_MOUNTS_ENABLED: "true" })).toBe(true);
    for (const value of [undefined, "", "TRUE", "True", "1", "yes", " true", "true ", "false", "on"]) {
      expect(catalogMountsEnabled({ TAVONEL_CATALOG_MOUNTS_ENABLED: value })).toBe(false);
    }
    expect(catalogMountsEnabled({})).toBe(false);
  });
});

describe("grantWorldEntitlement", () => {
  it("sends one RPC with the terms copied into it and returns the new entitlement", async () => {
    mocks.rpc.mockResolvedValue(reply(200, { entitlementId: ID, state: "active", created: true }));
    const out = await grantWorldEntitlement(grantInput({ source: "purchase", orderRef: "order-0001", redistribution: true, updates: "follow" }));
    expect(out).toEqual({ ok: true, entitlementId: ID, state: "active", created: true });
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(mocks.rpc.mock.calls[0]![0]).toBe("/rest/v1/rpc/grant_foundation_world_entitlement");
    expect(mocks.rpc.mock.calls[0]![1]).toMatchObject({ p_source: "purchase", p_order_ref: "order-0001", p_updates: "follow", p_redistribution: true, p_ends_at: null });
  });

  it("refuses bad input before any store call", async () => {
    const bad = [
      grantInput({ workspaceKey: "alpha" }), grantInput({ listingId: "Bad Listing" }), grantInput({ listingId: "ab" }), grantInput({ releaseId: "" }),
      grantInput({ licenceId: "has space" }), grantInput({ source: "gift" }), grantInput({ source: "purchase" }), grantInput({ source: "purchase", orderRef: "x" }),
      grantInput({ updates: "latest" }), grantInput({ redistribution: "yes" }), grantInput({ endsAt: "not a date" }),
    ];
    for (const input of bad) {
      expect(await grantWorldEntitlement(input as never)).toEqual({ ok: false, code: "ENTITLEMENT_INVALID", status: 400 });
    }
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("maps what the database refuses with to the code the caller gets", async () => {
    const cases: [string, string, number][] = [
      ["world_entitlement_order_conflict", "ENTITLEMENT_ORDER_CONFLICT", 409],
      ["world_entitlement_already_active", "ENTITLEMENT_ALREADY_ACTIVE", 409],
      ["world_entitlement_request_invalid", "ENTITLEMENT_INVALID", 400],
      ["world_entitlement_workspace_unknown", "ENTITLEMENT_INVALID", 400],
    ];
    for (const [message, code, status] of cases) {
      mocks.rpc.mockResolvedValueOnce(reply(400, { message }));
      expect(await grantWorldEntitlement(grantInput())).toEqual({ ok: false, code, status });
    }
  });

  it("fails closed: an unknown error text, no store configuration, a thrown request and an unparsable body are all unavailable", async () => {
    mocks.rpc.mockResolvedValueOnce(reply(500, { message: "some other failure" }));
    expect(await grantWorldEntitlement(grantInput())).toEqual({ ok: false, code: "ENTITLEMENT_STORE_UNAVAILABLE", status: 503 });
    mocks.rpc.mockRejectedValueOnce(new Error("network"));
    expect(await grantWorldEntitlement(grantInput())).toMatchObject({ ok: false, code: "ENTITLEMENT_STORE_UNAVAILABLE" });
    for (const body of [{}, { entitlementId: "nope", state: "active", created: true }, { entitlementId: ID, state: "weird", created: true }, { entitlementId: ID, state: "active" }, [], "x"]) {
      mocks.rpc.mockResolvedValueOnce(reply(200, body));
      expect(await grantWorldEntitlement(grantInput())).toMatchObject({ ok: false, code: "ENTITLEMENT_STORE_UNAVAILABLE" });
    }
    mocks.config.mockReturnValue(null);
    expect(await grantWorldEntitlement(grantInput())).toMatchObject({ ok: false, code: "ENTITLEMENT_STORE_UNAVAILABLE" });
  });
});

describe("revokeWorldEntitlement and takedownWorldListing", () => {
  it("takes exactly one selector", async () => {
    expect(await revokeWorldEntitlement(WS, { entitlementId: ID, orderRef: "order-0001" } as never, "refunded")).toMatchObject({ ok: false, code: "ENTITLEMENT_INVALID" });
    expect(await revokeWorldEntitlement(WS, {} as never, "refunded")).toMatchObject({ ok: false, code: "ENTITLEMENT_INVALID" });
    expect(await revokeWorldEntitlement(WS, { entitlementId: "nope" }, "refunded")).toMatchObject({ ok: false, code: "ENTITLEMENT_INVALID" });
    expect(await revokeWorldEntitlement(WS, { entitlementId: ID }, "active" as never)).toMatchObject({ ok: false, code: "ENTITLEMENT_INVALID" });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("answers what the database did, in the one call", async () => {
    mocks.rpc.mockResolvedValueOnce(reply(200, { revoked: 1, mountsRemoved: 1, replayed: false }));
    expect(await revokeWorldEntitlement(WS, { orderRef: "order-0001" }, "refunded")).toEqual({ ok: true, revoked: 1, mountsRemoved: 1, replayed: false });
    expect(mocks.rpc.mock.calls[0]![1]).toMatchObject({ p_entitlement_id: null, p_order_ref: "order-0001", p_state: "refunded" });
    mocks.rpc.mockResolvedValueOnce(reply(200, { revoked: 2, mountsRemoved: 2, replayed: false }));
    expect(await takedownWorldListing("nist-800-53")).toEqual({ ok: true, revoked: 2, mountsRemoved: 2, replayed: false });
  });

  it("does not turn a missing entitlement into a success, and a store failure is never a revoke", async () => {
    mocks.rpc.mockResolvedValueOnce(reply(404, { message: "world_entitlement_not_found" }));
    expect(await revokeWorldEntitlement(WS, { entitlementId: ID }, "revoked")).toEqual({ ok: false, code: "NOT_FOUND", status: 404 });
    mocks.rpc.mockRejectedValueOnce(new Error("down"));
    expect(await revokeWorldEntitlement(WS, { entitlementId: ID }, "revoked")).toMatchObject({ ok: false, code: "ENTITLEMENT_STORE_UNAVAILABLE" });
    mocks.rpc.mockResolvedValueOnce(reply(200, { revoked: "1", mountsRemoved: 0, replayed: false }));
    expect(await takedownWorldListing("nist-800-53")).toMatchObject({ ok: false, code: "ENTITLEMENT_STORE_UNAVAILABLE" });
    expect(await takedownWorldListing("Not A Listing")).toMatchObject({ ok: false, code: "ENTITLEMENT_INVALID" });
  });
});

describe("the public shape", () => {
  it("keeps exactly the public fields and drops anything else the store sent, order reference included", () => {
    const parsed = parsePublicEntitlement(row({ orderRef: "order-secret", workspaceKey: WS }));
    expect(parsed).toEqual({
      entitlementId: ID, listingId: "nist-800-53", releaseId: "release-2026-12", licence: "CC0-1.0", source: "free", state: "active",
      updates: "pinned", redistribution: false, startedAt: "2026-12-07T00:00:00Z", endsAt: null, mounted: false,
    });
    expect(JSON.stringify(parsed)).not.toMatch(/order|pilot-/);
  });

  it("refuses a row with one field out of shape, and so the whole list", async () => {
    for (const extra of [{ state: "gone" }, { source: "gift" }, { updates: "x" }, { redistribution: "no" }, { entitlementId: "x" }, { endsAt: "tomorrow" }, { mounted: 1 }]) {
      expect(parsePublicEntitlement(row(extra))).toBeNull();
    }
    mocks.rpc.mockResolvedValueOnce(reply(200, [row(), row({ state: "gone" })]));
    expect(await listWorldEntitlements(WS)).toMatchObject({ ok: false, code: "ENTITLEMENT_STORE_UNAVAILABLE" });
    mocks.rpc.mockResolvedValueOnce(reply(200, [row(), row({ state: "refunded" })]));
    expect(await listWorldEntitlements(WS)).toMatchObject({ ok: true });
    mocks.rpc.mockResolvedValueOnce(reply(200, { not: "a list" }));
    expect(await listWorldEntitlements(WS)).toMatchObject({ ok: false });
    mocks.rpc.mockResolvedValueOnce(reply(200, Array.from({ length: 201 }, () => row())));
    expect(await listWorldEntitlements(WS)).toMatchObject({ ok: false });
  });
});

describe("the migration, its rollback and the pgTAP file, read as text", () => {
  const root = resolve(process.cwd(), "..", "supabase");
  const migration = readFileSync(resolve(root, "migrations/20261207010000_world_entitlements.sql"), "utf8");
  const rollback = readFileSync(resolve(root, "drafts/rollback-20261207010000-world-entitlements.sql"), "utf8");
  const pgtap = readFileSync(resolve(root, "tests/world_entitlements.sql"), "utf8");
  const reset = readFileSync(resolve(root, "migrations/20261207010100_founder_test_reset_world_mounts.sql"), "utf8");

  it("pass the repository's SQL gate", () => {
    expect(checkSql(migration, "migration")).toEqual([]);
    expect(checkSql(rollback, "draft")).toEqual([]);
    expect(checkSql(pgtap, "pgtap")).toEqual([]);
    expect(checkSql(reset, "migration")).toEqual([]);
  });

  it("put row level security on both tables, grant no API role anything on them, and open the eight functions to service_role alone", () => {
    for (const table of ["foundation_world_entitlements", "foundation_world_mounts"]) {
      expect(migration).toContain("'" + table + "'");
    }
    expect(migration).toMatch(/enable row level security/);
    expect(migration).toMatch(/revoke all on public\.' \|\| v_table \|\| ' from public, anon, authenticated, service_role/);
    const functions = [...migration.matchAll(/create or replace function public\.(\w+)\(/g)].map((m) => m[1]);
    expect(functions).toHaveLength(8);
    for (const name of functions) {
      expect(migration).toMatch(new RegExp(`grant execute on function public\\.${name}\\([^)]*\\) to service_role;`));
      expect(migration).toMatch(new RegExp(`revoke all on function public\\.${name}\\([^)]*\\) from public, anon, authenticated;`));
    }
    expect(migration.match(/security definer\s+set search_path = ''/g)).toHaveLength(8);
    expect(migration).not.toMatch(/grant (select|insert|update|delete|all)/i);
  });

  it("make a mount read-only by a check, bind it to its own workspace and listing by a composite key, and revoke in the same transaction as the flip", () => {
    expect(migration).toMatch(/read_only boolean not null default true check \(read_only\)/);
    expect(migration).toMatch(/foreign key \(entitlement_id, workspace_key, listing_id, release_id\)\s+references public\.foundation_world_entitlements \(entitlement_id, workspace_key, listing_id, release_id\)/);
    const revoke = /function public\.revoke_foundation_world_entitlement[\s\S]*?\n\$\$;/.exec(migration)![0];
    expect(revoke).toMatch(/for update/);
    expect(revoke).toMatch(/update public\.foundation_world_entitlements set state = p_state/);
    expect(revoke).toMatch(/delete from public\.foundation_world_mounts where entitlement_id = v_id/);
    const mount = /function public\.mount_foundation_world[\s\S]*?\n\$\$;/.exec(migration)![0];
    expect(mount).toMatch(/for share/);
  });

  it("have a rollback that refuses while any row exists, and no `if exists` that would hide a missing object", () => {
    expect(rollback).toContain("rollback_refused_world_entitlements_exist");
    expect(rollback).toMatch(/exists \(select 1 from public\.foundation_world_mounts\) or exists \(select 1 from public\.foundation_world_entitlements\)/);
    expect(rollback).not.toMatch(/drops+w+s+if exists/i);
    expect(rollback.match(/^drop function /gm)).toHaveLength(8);
  });
});

describe("no route can grant an entitlement", () => {
  it("the entitlements routes export no POST, PUT or PATCH on the entitlements path", () => {
    const source = readFileSync(resolve(process.cwd(), "app/api/v1/entitlements/route.ts"), "utf8");
    expect(source).toMatch(/export async function GET/);
    expect(source).not.toMatch(/export async function (POST|PUT|PATCH|DELETE)/);
  });
});
