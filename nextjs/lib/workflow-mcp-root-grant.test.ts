import { describe, expect, it } from "vitest";
import {
  ROOT_GRANT_DEFAULT_TTL_SECONDS, ROOT_GRANT_MAX_TTL_SECONDS, ROOT_GRANT_PREFIX, ROOT_KINDS, openRootGrant, rootGrantRef, sealRootGrant,
} from "./workflow-mcp-root-grant";
import { KEY, OTHER_USER, USER, WS } from "./workflow-mcp-testkit";
import { ROOT_GRANT_PATTERN } from "./workflow-mcp";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");
const base = { key: KEY, now: NOW, workspaceKey: WS, userId: USER, kind: "library" as const, epoch: 41 };
const open = (grantId: string, over: Partial<Parameters<typeof openRootGrant>[0]> = {}) =>
  openRootGrant({ grantId, key: KEY, now: NOW, workspaceKey: WS, userId: USER, policyEpoch: async () => 41, ...over });

describe("root grants", () => {
  it("seals to a handle the schema accepts and opens for its person, workspace and epoch", async () => {
    const { id, expiresAt } = sealRootGrant(base);
    expect(id.startsWith(ROOT_GRANT_PREFIX)).toBe(true);
    expect(new RegExp(ROOT_GRANT_PATTERN).test(id)).toBe(true);
    expect(expiresAt).toBe(NOW + ROOT_GRANT_DEFAULT_TTL_SECONDS * 1000);
    const used = await open(id);
    expect(used).toMatchObject({ ok: true, claims: { w: WS, u: USER, k: "library", pe: 41 }, ref: rootGrantRef(id) });
    expect(JSON.stringify(used)).not.toContain(id.slice(ROOT_GRANT_PREFIX.length));
  });

  it("is never the same twice, and only `library` is a root kind", () => {
    expect(sealRootGrant(base).id).not.toBe(sealRootGrant(base).id);
    expect(ROOT_KINDS).toEqual(["library"]);
  });

  it("caps its life at four hours and floors it at a second, whatever is asked", () => {
    expect(sealRootGrant({ ...base, ttlSeconds: 10 * 3600 }).expiresAt).toBe(NOW + ROOT_GRANT_MAX_TTL_SECONDS * 1000);
    expect(sealRootGrant({ ...base, ttlSeconds: -5 }).expiresAt).toBe(NOW + 1000);
    expect(sealRootGrant({ ...base, ttlSeconds: 900 }).expiresAt).toBe(NOW + 900_000);
  });

  it("reads as invalid, with one answer, for another person, another workspace, a forgery, a tamper and an expiry", async () => {
    const { id } = sealRootGrant({ ...base, ttlSeconds: 900 });
    const invalid = { ok: false, code: "ROOT_GRANT_INVALID" };
    expect(await open(id, { userId: OTHER_USER })).toEqual(invalid);
    expect(await open(id, { workspaceKey: "other-ws" })).toEqual(invalid);
    expect(await open(id, { now: NOW + 900_000 })).toEqual(invalid);
    expect(await open(id, { now: NOW + 900_000 - 1 })).toMatchObject({ ok: true });
    expect(await open(`${ROOT_GRANT_PREFIX}${"A".repeat(60)}`)).toEqual(invalid);
    expect(await open(id.slice(0, -2) + (id.endsWith("AA") ? "BB" : "AA"))).toEqual(invalid);
    expect(await open("plan_x")).toEqual(invalid);
    expect(await open(id, { key: Buffer.alloc(32, 1) })).toEqual(invalid);
  });

  it("dies with a change of the workspace's policy epoch, and an unreadable epoch is its own retryable answer", async () => {
    const { id } = sealRootGrant(base);
    expect(await open(id, { policyEpoch: async () => 42 })).toEqual({ ok: false, code: "POLICY_EPOCH_CHANGED" });
    expect(await open(id, { policyEpoch: async () => null as unknown as number })).toEqual({ ok: false, code: "AUTHORITY_UNAVAILABLE" });
    expect(await open(id, { policyEpoch: async () => { throw new Error("db down"); } })).toEqual({ ok: false, code: "AUTHORITY_UNAVAILABLE" });
    expect(await open(id, { policyEpoch: undefined })).toEqual({ ok: false, code: "AUTHORITY_UNAVAILABLE" });
  });
});
