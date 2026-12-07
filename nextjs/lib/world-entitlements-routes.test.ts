import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
  WO-CN-17: the three /api/v1/entitlements routes. Flag off they do not exist (404 with the uniform body, before any credential is
  read); flag on they are a signed-in person's, and mounting or unmounting is an owner's or admin's act. The store is mocked at the
  module that calls it; the SQL is proven by supabase/tests/world_entitlements.sql and the race harness.
*/

const mocks = vi.hoisted(() => ({ session: vi.fn(), rpc: vi.fn(), config: vi.fn() }));
vi.mock("./developer-auth", () => ({ requireFoundationSession: (...args: unknown[]) => mocks.session(...args) }));
vi.mock("./supabase-admin", () => ({
  readSupabaseAdminConfig: () => mocks.config(),
  supabaseAdminRequest: async (_config: unknown, path: string, init?: { body?: string }) => mocks.rpc(path, init?.body ? JSON.parse(init.body) : null),
}));

import { DELETE } from "../app/api/v1/entitlements/mounts/[id]/route";
import { GET as GET_MOUNTS, POST as POST_MOUNT } from "../app/api/v1/entitlements/mounts/route";
import { GET as GET_ENTITLEMENTS } from "../app/api/v1/entitlements/route";

const ID = "11111111-2222-4333-8444-555555555555";
const MOUNT = "99999999-2222-4333-8444-555555555555";
const REF = `collection-${"a".repeat(32)}`;
const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, text: async () => JSON.stringify(body) });
const principal = (role: string) => ({ ok: true as const, principal: { kind: "session", workspaceKey: "pilot-alpha", userId: "u", scopes: [], authorizationRevision: 1, workspaceRole: role } });
const post = (body: unknown) => new Request("https://t.test/api/v1/entitlements/mounts", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
const get = () => new Request("https://t.test/api/v1/entitlements");
const del = () => new Request(`https://t.test/api/v1/entitlements/mounts/${MOUNT}`, { method: "DELETE" });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  mocks.session.mockReset();
  mocks.rpc.mockReset();
  mocks.config.mockReset();
  mocks.config.mockReturnValue({ url: "https://db.test", serviceRoleKey: "x" });
  vi.stubEnv("TAVONEL_CATALOG_MOUNTS_ENABLED", "true");
});
afterEach(() => vi.unstubAllEnvs());

describe("flag off: the routes do not exist", () => {
  for (const value of [undefined, "", "1", "TRUE", " true", "true ", "yes", "false"]) {
    it(`answers the uniform 404 for ${JSON.stringify(value)} and reads no credential and asks no store`, async () => {
      if (value === undefined) vi.stubEnv("TAVONEL_CATALOG_MOUNTS_ENABLED", undefined as unknown as string);
      else vi.stubEnv("TAVONEL_CATALOG_MOUNTS_ENABLED", value);
      const responses = [
        await GET_ENTITLEMENTS(get()), await GET_MOUNTS(get()), await POST_MOUNT(post({ entitlementId: ID })), await DELETE(del(), ctx(MOUNT)),
      ];
      for (const response of responses) {
        expect(response.status).toBe(404);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(await response.json()).toEqual({ code: "NOT_FOUND" });
      }
      expect(mocks.session).not.toHaveBeenCalled();
      expect(mocks.rpc).not.toHaveBeenCalled();
    });
  }
});

describe("flag on: who may call", () => {
  it("refuses a request with no session, with the session's own code, and asks no store", async () => {
    mocks.session.mockResolvedValue({ ok: false, code: "AUTH_REQUIRED", status: 401 });
    for (const response of [await GET_ENTITLEMENTS(get()), await GET_MOUNTS(get()), await POST_MOUNT(post({ entitlementId: ID })), await DELETE(del(), ctx(MOUNT))]) {
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ code: "AUTH_REQUIRED" });
    }
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("lets a member read but only an owner or admin mount and unmount", async () => {
    mocks.session.mockResolvedValue(principal("member"));
    mocks.rpc.mockResolvedValue(reply(200, []));
    expect((await GET_ENTITLEMENTS(get())).status).toBe(200);
    expect((await GET_MOUNTS(get())).status).toBe(200);
    mocks.rpc.mockClear();
    for (const role of ["member", "viewer", "editor"]) {
      mocks.session.mockResolvedValue(principal(role));
      const mounted = await POST_MOUNT(post({ entitlementId: ID }));
      const unmounted = await DELETE(del(), ctx(MOUNT));
      expect(mounted.status).toBe(403);
      expect(await mounted.json()).toEqual({ code: "ENTITLEMENT_ROLE_REQUIRED" });
      expect(unmounted.status).toBe(403);
    }
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});

describe("flag on: what they do", () => {
  it("lists the workspace's entitlements and mounts for its own key only", async () => {
    mocks.session.mockResolvedValue(principal("owner"));
    mocks.rpc.mockResolvedValue(reply(200, []));
    const listed = await GET_ENTITLEMENTS(get());
    expect(await listed.json()).toEqual({ code: "OK", entitlements: [] });
    expect(mocks.rpc).toHaveBeenCalledWith("/rest/v1/rpc/list_foundation_world_entitlements", { p_workspace_key: "pilot-alpha" });
    mocks.rpc.mockResolvedValue(reply(200, [{ mountId: MOUNT, mountedCollectionRef: REF, listingId: "nist-800-53", releaseId: "release-2026-12", licenceId: "CC0-1.0", redistribution: false }]));
    const mounts = await GET_MOUNTS(get());
    expect((await mounts.json()).mounts).toEqual([{ mountId: MOUNT, collectionId: REF, listingId: "nist-800-53", releaseId: "release-2026-12", licence: "CC0-1.0", redistribution: false }]);
  });

  it("mounts for the signed-in workspace (201 first, 200 on replay) and takes the workspace from the session, never the body", async () => {
    mocks.session.mockResolvedValue(principal("admin"));
    const body = { mountId: MOUNT, mountedCollectionRef: REF, listingId: "nist-800-53", releaseId: "release-2026-12" };
    mocks.rpc.mockResolvedValue(reply(200, { ...body, replayed: false }));
    const first = await POST_MOUNT(post({ entitlementId: ID }));
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ code: "WORLD_MOUNTED", mount: { mountId: MOUNT, collectionId: REF, listingId: "nist-800-53", releaseId: "release-2026-12" } });
    expect(mocks.rpc).toHaveBeenCalledWith("/rest/v1/rpc/mount_foundation_world", { p_workspace_key: "pilot-alpha", p_entitlement_id: ID });
    mocks.rpc.mockResolvedValue(reply(200, { ...body, replayed: true }));
    expect((await POST_MOUNT(post({ entitlementId: ID }))).status).toBe(200);
  });

  it("refuses a body that is not exactly {entitlementId: uuid}, before any store call", async () => {
    mocks.session.mockResolvedValue(principal("owner"));
    for (const bad of ["not json", "[]", "null", {}, { entitlementId: "nope" }, { entitlementId: ID, workspaceKey: "pilot-other" }, { entitlementId: 5 }]) {
      const response = await POST_MOUNT(post(bad));
      expect(response.status, JSON.stringify(bad)).toBe(400);
    }
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("answers another workspace's entitlement and a missing one with the same 404, and a revoked one with 403 ENTITLEMENT_INACTIVE", async () => {
    mocks.session.mockResolvedValue(principal("owner"));
    mocks.rpc.mockResolvedValue(reply(404, { message: "world_mount_not_found" }));
    const other = await POST_MOUNT(post({ entitlementId: ID }));
    expect(other.status).toBe(404);
    expect(await other.json()).toEqual({ code: "NOT_FOUND" });
    mocks.rpc.mockResolvedValue(reply(403, { message: "world_entitlement_inactive" }));
    const revoked = await POST_MOUNT(post({ entitlementId: ID }));
    expect(revoked.status).toBe(403);
    expect(await revoked.json()).toEqual({ code: "ENTITLEMENT_INACTIVE" });
  });

  it("fails closed when the store cannot answer: 503, never a mount", async () => {
    mocks.session.mockResolvedValue(principal("owner"));
    mocks.rpc.mockResolvedValue(reply(500, { message: "something unexpected" }));
    const response = await POST_MOUNT(post({ entitlementId: ID }));
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ code: "ENTITLEMENT_STORE_UNAVAILABLE" });
    mocks.config.mockReturnValue(null);
    expect((await GET_ENTITLEMENTS(get())).status).toBe(503);
  });

  it("unmounts, and answers a malformed id, a foreign mount and a gone mount with the same 404", async () => {
    mocks.session.mockResolvedValue(principal("owner"));
    mocks.rpc.mockResolvedValue(reply(200, { removed: 1, replayed: false }));
    const removed = await DELETE(del(), ctx(MOUNT));
    expect(removed.status).toBe(200);
    expect(await removed.json()).toEqual({ code: "WORLD_UNMOUNTED" });
    mocks.rpc.mockClear();
    expect((await DELETE(del(), ctx("not-a-uuid"))).status).toBe(404);
    expect(mocks.rpc).not.toHaveBeenCalled();
    mocks.rpc.mockResolvedValue(reply(200, { removed: 0, replayed: true }));
    const gone = await DELETE(del(), ctx(MOUNT));
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ code: "NOT_FOUND" });
  });

  it("never puts an order reference or a workspace key in a public answer", async () => {
    mocks.session.mockResolvedValue(principal("owner"));
    mocks.rpc.mockResolvedValue(reply(200, [{
      entitlementId: ID, listingId: "nist-800-53", releaseId: "release-2026-12", licenceId: "CC0-1.0", source: "purchase", state: "active", updates: "pinned",
      redistribution: false, startedAt: "2026-12-07T00:00:00Z", endsAt: null, mounted: false, orderRef: "order-secret-1", workspaceKey: "pilot-alpha",
    }]));
    const text = JSON.stringify(await (await GET_ENTITLEMENTS(get())).json());
    expect(text).not.toContain("order-secret-1");
    expect(text).not.toContain("pilot-alpha");
  });
});
