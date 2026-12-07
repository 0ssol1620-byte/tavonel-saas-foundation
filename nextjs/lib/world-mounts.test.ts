import { beforeEach, describe, expect, it, vi } from "vitest";

/*
  WO-CN-17: what a mount is and what it may be used for -- the reader check that fails closed, the pinned `provenance` shape, the
  `download_package` gate by redistribution, the exclusion from compile and `propose_*`, and the flag-off path (no store call at all).
*/

const mocks = vi.hoisted(() => ({ rpc: vi.fn(), config: vi.fn() }));
vi.mock("./supabase-admin", () => ({
  readSupabaseAdminConfig: () => mocks.config(),
  supabaseAdminRequest: async (_config: unknown, path: string, init?: { body?: string }) => mocks.rpc(path, init?.body ? JSON.parse(init.body) : null),
}));

import { downloadDecision, listWorldMounts, mountProvenance, mountWorld, readWorldMount, refuseMountedTargets, unmountWorld } from "./world-mounts";

const WS = "pilot-alpha";
const REF = `collection-${"a".repeat(32)}`;
const OWN = `collection-${"b".repeat(32)}`;
const ID = "11111111-2222-4333-8444-555555555555";
const ON = { TAVONEL_CATALOG_MOUNTS_ENABLED: "true" };
const reply = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, text: async () => (body === null ? "" : JSON.stringify(body)) });
const active = (extra: Record<string, unknown> = {}) => ({
  state: "active", mountId: ID, listingId: "nist-800-53", releaseId: "release-2026-12", licenceId: "CC0-1.0", updates: "pinned", redistribution: false, ...extra,
});

beforeEach(() => {
  mocks.rpc.mockReset();
  mocks.config.mockReset();
  mocks.config.mockReturnValue({ url: "https://db.test", serviceRoleKey: "x" });
});

describe("readWorldMount", () => {
  it("answers none, ended and active from the database row", async () => {
    mocks.rpc.mockResolvedValueOnce(reply(200, { state: "none" }));
    expect(await readWorldMount(WS, REF)).toEqual({ ok: true, state: "none" });
    mocks.rpc.mockResolvedValueOnce(reply(200, { state: "ended" }));
    expect(await readWorldMount(WS, REF)).toEqual({ ok: true, state: "ended" });
    mocks.rpc.mockResolvedValueOnce(reply(200, active({ redistribution: true })));
    expect(await readWorldMount(WS, REF)).toEqual({
      ok: true, state: "active",
      mount: { mountId: ID, listingId: "nist-800-53", releaseId: "release-2026-12", licenceId: "CC0-1.0", updates: "pinned", redistribution: true },
    });
    expect(mocks.rpc.mock.calls[0]![1]).toEqual({ p_workspace_key: WS, p_mounted_collection_ref: REF });
  });

  it("does not ask the store about something that is not collection-shaped", async () => {
    for (const ref of ["", "collection-short", "mount-123", `${REF}\n`, REF.toUpperCase()]) {
      expect(await readWorldMount(WS, ref)).toEqual({ ok: true, state: "none" });
    }
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("fails closed: a state it does not know, an active row missing a field, a failure or no store is a refusal, never none and never active", async () => {
    const strange = [null, [], "active", { state: "maybe" }, { state: "active" }, active({ mountId: "x" }), active({ redistribution: "no" }), active({ updates: "x" }), active({ licenceId: "has space" })];
    for (const body of strange) {
      mocks.rpc.mockResolvedValueOnce(reply(200, body));
      expect(await readWorldMount(WS, REF)).toMatchObject({ ok: false, code: "ENTITLEMENT_STORE_UNAVAILABLE", status: 503 });
    }
    mocks.rpc.mockRejectedValueOnce(new Error("down"));
    expect(await readWorldMount(WS, REF)).toMatchObject({ ok: false, code: "ENTITLEMENT_STORE_UNAVAILABLE" });
    mocks.rpc.mockResolvedValueOnce(reply(500, { message: "boom" }));
    expect(await readWorldMount(WS, REF)).toMatchObject({ ok: false, code: "ENTITLEMENT_STORE_UNAVAILABLE" });
    mocks.config.mockReturnValue(null);
    expect(await readWorldMount(WS, REF)).toMatchObject({ ok: false, code: "ENTITLEMENT_STORE_UNAVAILABLE" });
  });

  it("refuses a malformed workspace key without a store call", async () => {
    expect(await readWorldMount("alpha", REF)).toMatchObject({ ok: false, code: "ENTITLEMENT_INVALID" });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});

describe("provenance", () => {
  it("is additive and pinned to exactly three keys", () => {
    const provenance = mountProvenance({ releaseId: "release-2026-12", licenceId: "CC0-1.0" });
    expect(provenance).toEqual({ kind: "mounted", releaseId: "release-2026-12", licence: "CC0-1.0" });
    expect(Object.keys(provenance).sort()).toEqual(["kind", "licence", "releaseId"]);
  });
});

describe("downloadDecision: download_package of a mounted World is gated by redistribution", () => {
  it("refuses a mount whose entitlement does not allow redistribution, with its own code", async () => {
    mocks.rpc.mockResolvedValueOnce(reply(200, active({ redistribution: false })));
    expect(await downloadDecision(WS, REF, ON)).toEqual({ ok: false, code: "MOUNT_DOWNLOAD_NOT_ALLOWED", status: 403 });
  });

  it("allows it, with provenance, when redistribution is allowed", async () => {
    mocks.rpc.mockResolvedValueOnce(reply(200, active({ redistribution: true })));
    expect(await downloadDecision(WS, REF, ON)).toEqual({ ok: true, mounted: true, provenance: { kind: "mounted", releaseId: "release-2026-12", licence: "CC0-1.0" } });
  });

  it("treats an ended mount as a World that is not there, a non-mount as the workspace's own, and a store failure as a refusal", async () => {
    mocks.rpc.mockResolvedValueOnce(reply(200, { state: "ended" }));
    expect(await downloadDecision(WS, REF, ON)).toEqual({ ok: false, code: "NOT_FOUND", status: 404 });
    mocks.rpc.mockResolvedValueOnce(reply(200, { state: "none" }));
    expect(await downloadDecision(WS, OWN, ON)).toEqual({ ok: true, mounted: false });
    mocks.rpc.mockRejectedValueOnce(new Error("down"));
    expect(await downloadDecision(WS, REF, ON)).toMatchObject({ ok: false, code: "ENTITLEMENT_STORE_UNAVAILABLE", status: 503 });
  });

  it("with the flag off answers as if mounts did not exist, and asks the store nothing", async () => {
    for (const env of [{}, { TAVONEL_CATALOG_MOUNTS_ENABLED: "1" }, { TAVONEL_CATALOG_MOUNTS_ENABLED: "TRUE" }]) {
      expect(await downloadDecision(WS, REF, env)).toEqual({ ok: true, mounted: false });
    }
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});

describe("refuseMountedTargets: a mounted World is never a compile input and never a propose_* target", () => {
  it("answers NOT_FOUND, the answer for an id that does not exist, when any id is a mount (active or ended)", async () => {
    mocks.rpc.mockResolvedValueOnce(reply(200, { state: "none" })).mockResolvedValueOnce(reply(200, active()));
    expect(await refuseMountedTargets(WS, [OWN, REF], ON)).toEqual({ ok: false, code: "NOT_FOUND", status: 404 });
    mocks.rpc.mockResolvedValueOnce(reply(200, { state: "ended" }));
    expect(await refuseMountedTargets(WS, [REF], ON)).toEqual({ ok: false, code: "NOT_FOUND", status: 404 });
  });

  it("passes only when every collection id is not a mount, skips ids that are not collection-shaped, and asks once per distinct id", async () => {
    mocks.rpc.mockResolvedValue(reply(200, { state: "none" }));
    expect(await refuseMountedTargets(WS, [OWN, OWN, "document-1", ""], ON)).toEqual({ ok: true });
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
  });

  it("cannot tell, so refuses: a store failure never lets a possible mount into a compile", async () => {
    mocks.rpc.mockRejectedValueOnce(new Error("down"));
    expect(await refuseMountedTargets(WS, [REF], ON)).toMatchObject({ ok: false, code: "ENTITLEMENT_STORE_UNAVAILABLE", status: 503 });
    mocks.rpc.mockResolvedValueOnce(reply(200, { state: "who knows" }));
    expect(await refuseMountedTargets(WS, [REF], ON)).toMatchObject({ ok: false, status: 503 });
  });

  it("with the flag off is ok with no store call", async () => {
    expect(await refuseMountedTargets(WS, [REF, OWN], {})).toEqual({ ok: true });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
});

describe("mount, unmount and list", () => {
  it("returns the mount with its collection ref and says whether it was a replay", async () => {
    mocks.rpc.mockResolvedValueOnce(reply(200, { mountId: ID, mountedCollectionRef: REF, listingId: "nist-800-53", releaseId: "release-2026-12", replayed: false }));
    expect(await mountWorld(WS, ID)).toEqual({ ok: true, mount: { mountId: ID, collectionId: REF, listingId: "nist-800-53", releaseId: "release-2026-12" }, replayed: false });
  });

  it("gives another workspace's entitlement and a missing one the same NOT_FOUND, and an inactive one its own code", async () => {
    mocks.rpc.mockResolvedValueOnce(reply(404, { message: "world_mount_not_found" }));
    expect(await mountWorld(WS, ID)).toEqual({ ok: false, code: "NOT_FOUND", status: 404 });
    mocks.rpc.mockResolvedValueOnce(reply(403, { message: "world_entitlement_inactive" }));
    expect(await mountWorld(WS, ID)).toEqual({ ok: false, code: "ENTITLEMENT_INACTIVE", status: 403 });
    expect(await mountWorld(WS, "not-a-uuid")).toMatchObject({ ok: false, code: "ENTITLEMENT_INVALID" });
  });

  it("refuses a mount body the store garbled", async () => {
    mocks.rpc.mockResolvedValueOnce(reply(200, { mountId: ID, mountedCollectionRef: "mount-1", listingId: "nist-800-53", releaseId: "release-2026-12", replayed: false }));
    expect(await mountWorld(WS, ID)).toMatchObject({ ok: false, code: "ENTITLEMENT_STORE_UNAVAILABLE" });
  });

  it("unmounts and reports whether anything was there", async () => {
    mocks.rpc.mockResolvedValueOnce(reply(200, { removed: 1, replayed: false }));
    expect(await unmountWorld(WS, ID)).toEqual({ ok: true, removed: true });
    mocks.rpc.mockResolvedValueOnce(reply(200, { removed: 0, replayed: true }));
    expect(await unmountWorld(WS, ID)).toEqual({ ok: true, removed: false });
    expect(await unmountWorld(WS, "x")).toMatchObject({ ok: false, code: "ENTITLEMENT_INVALID" });
  });

  it("lists mounts strictly: one malformed row refuses the list", async () => {
    const good = { mountId: ID, mountedCollectionRef: REF, listingId: "nist-800-53", releaseId: "release-2026-12", licenceId: "CC0-1.0", redistribution: false };
    mocks.rpc.mockResolvedValueOnce(reply(200, [good]));
    expect(await listWorldMounts(WS)).toEqual({
      ok: true, mounts: [{ mountId: ID, collectionId: REF, listingId: "nist-800-53", releaseId: "release-2026-12", licence: "CC0-1.0", redistribution: false }],
    });
    mocks.rpc.mockResolvedValueOnce(reply(200, [good, { ...good, mountedCollectionRef: "x" }]));
    expect(await listWorldMounts(WS)).toMatchObject({ ok: false, code: "ENTITLEMENT_STORE_UNAVAILABLE" });
  });
});
