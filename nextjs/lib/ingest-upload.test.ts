import { describe, expect, it } from "vitest";
import type { BridgePrincipal } from "./bridge-auth";
import {
  UPLOAD_BODY_MAX_BYTES, UPLOAD_URL_TTL_SECONDS, parseCapabilityInput, parseConfirmInput, parseReleaseInput, parseSyncInput, syncStatus, uploadDocumentId,
} from "./ingest-upload";

/*
  WO-CN-07: the parts of lib/ingest-upload.ts that need no store: what a Bridge may say (exactly its keys, nothing that names a file), the
  document id that makes a repeat the same item, and the read-only answer of sync for a grant with no plan. The gate, the spend and the
  revocation orders are proven against the plan store in lib/connect-ingest-upload-routes.test.ts.
*/

const WS = "pilot-1234567890abcdef";
const GRANT = "29d42924-a3cc-4a09-b92d-9c86b58901a1";
const PLAN = "49999999-a3cc-4a09-b92d-9c86b58901a1";
const DIGEST = `sha256:${"cd".repeat(32)}`;
const principal = (over: Partial<BridgePrincipal> = {}): BridgePrincipal => ({
  kind: "bridge", credentialId: GRANT, grantId: GRANT, workspaceKey: WS, userId: "59d42924-a3cc-4a09-b92d-9c86b58901a1", authorizationRevision: 1, deviceLabel: "Work laptop",
  actions: ["list_metadata", "upload_for_processing"], routePolicy: "cloud_allowed", shareWithAgent: "aggregates", autoApprovePlans: false,
  validUntil: "2026-12-20T12:00:00+00:00", envelope: { maxFiles: 10, maxTotalBytes: 1_000, maxCredits: 100, maxCreditsPerPlan: 50 }, used: { files: 4, totalBytes: 5_000, credits: 30 }, ...over,
});

describe("what a Bridge may say", () => {
  it("the limits are the ones the routes document", () => {
    expect(UPLOAD_BODY_MAX_BYTES).toBe(1_024);
    expect(UPLOAD_URL_TTL_SECONDS).toBe(300);
  });

  it("a capability is a plan id, an item id and the size just measured, and nothing else", () => {
    expect(parseCapabilityInput({ planId: PLAN, itemId: "a1", bytes: 5 })).toEqual({ planId: PLAN, itemId: "a1", bytes: 5 });
    for (const extra of [{ name: "a.pdf" }, { originalFilename: "a.pdf" }, { path: "/x" }, { content: "x" }, { declaredMimeType: "application/pdf" }, { contentSha256: DIGEST }]) {
      expect(parseCapabilityInput({ planId: PLAN, itemId: "a1", bytes: 5, ...extra }), JSON.stringify(Object.keys(extra))).toBeNull();
    }
    for (const bad of [null, [], "x", {}, { planId: PLAN, itemId: "a1" }, { planId: PLAN, itemId: "a1", bytes: 0 }, { planId: PLAN, itemId: "a1", bytes: -1 }, { planId: PLAN, itemId: "a1", bytes: 1.5 },
      { planId: PLAN, itemId: "a1", bytes: Number.MAX_SAFE_INTEGER + 2 }, { planId: PLAN, itemId: "a1", bytes: "5" }, { planId: "nope", itemId: "a1", bytes: 5 }, { planId: PLAN, itemId: "a/b", bytes: 5 },
      { planId: PLAN, itemId: "x".repeat(65), bytes: 5 }, { planId: PLAN, itemId: "", bytes: 5 }]) {
      expect(parseCapabilityInput(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it("a confirmation carries the digest of what was sent; a malformed digest is told apart from a missing one", () => {
    expect(parseConfirmInput({ planId: PLAN, itemId: "a1", sourceSha256: DIGEST })).toEqual({ planId: PLAN, itemId: "a1", sourceSha256: DIGEST });
    expect(parseConfirmInput({ planId: PLAN, itemId: "a1" })).toEqual({ planId: PLAN, itemId: "a1", sourceSha256: null });
    expect(parseConfirmInput({ planId: PLAN, itemId: "a1", sourceSha256: null })).toEqual({ planId: PLAN, itemId: "a1", sourceSha256: null });
    for (const bad of ["abc", DIGEST.toUpperCase(), `sha256:${"a".repeat(63)}`, `sha256:${"a".repeat(65)}`, 7]) {
      expect(parseConfirmInput({ planId: PLAN, itemId: "a1", sourceSha256: bad }), String(bad)).toBe("digest_invalid");
    }
    expect(parseConfirmInput({ planId: PLAN, itemId: "a1", sourceSha256: DIGEST, extra: 1 })).toBeNull();
    expect(parseConfirmInput({ itemId: "a1" })).toBeNull();
  });

  it("a release names the plan and the item and nothing else", () => {
    expect(parseReleaseInput({ planId: PLAN, itemId: "a1" })).toEqual({ planId: PLAN, itemId: "a1" });
    expect(parseReleaseInput({ planId: PLAN, itemId: "a1", documentId: "x" })).toBeNull();
    expect(parseReleaseInput({ planId: PLAN })).toBeNull();
    expect(parseReleaseInput(null)).toBeNull();
  });

  it("a sync names at most a plan and whether the caller means to watch", () => {
    expect(parseSyncInput({})).toEqual({ planId: null, watch: false });
    expect(parseSyncInput({ planId: PLAN, watch: true })).toEqual({ planId: PLAN, watch: true });
    expect(parseSyncInput({ planId: null })).toEqual({ planId: null, watch: false });
    for (const bad of [[], null, { planId: "x" }, { watch: "true" }, { watch: 1 }, { other: 1 }]) expect(parseSyncInput(bad), JSON.stringify(bad)).toBeNull();
  });
});

describe("uploadDocumentId", () => {
  it("is a UUID, stable for the same grant, plan and item, and different for any other", async () => {
    const id = await uploadDocumentId(WS, GRANT, PLAN, "a1");
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(await uploadDocumentId(WS, GRANT, PLAN, "a1")).toBe(id);
    const others = await Promise.all([
      uploadDocumentId(WS, "39d42924-a3cc-4a09-b92d-9c86b58901a1", PLAN, "a1"), uploadDocumentId(WS, GRANT, "49999998-a3cc-4a09-b92d-9c86b58901a1", "a1"),
      uploadDocumentId(WS, GRANT, PLAN, "a2"), uploadDocumentId("pilot-another", GRANT, PLAN, "a1"),
    ]);
    expect(new Set([id, ...others]).size).toBe(5);
  });

  it("does not let two different triples meet by concatenation", async () => {
    expect(await uploadDocumentId(WS, GRANT, PLAN, "a1b")).not.toBe(await uploadDocumentId(WS, GRANT, `${PLAN}a`, "1b"));
  });
});

describe("syncStatus without a plan reads the credential and nothing else", () => {
  const pin = { pricingFingerprint: async () => { throw new Error("must not be asked"); } };
  it("reports what is left of each limit, never below zero, and whether sending and watching are allowed", async () => {
    const out = await syncStatus(principal(), { planId: null, watch: false }, pin);
    expect(out).toEqual({
      ok: true,
      body: { code: "SYNC_OK", plan: null, grant: { live: true, validUntil: "2026-12-20T12:00:00+00:00", routePolicy: "cloud_allowed", upload: true, watch: false, envelopeLeft: { files: 6, bytes: 0, credits: 70 } } },
    });
  });
  it("a grant that cannot send says upload false; watching without the action is refused by name", async () => {
    const local = principal({ routePolicy: "local_only", actions: ["list_metadata"] });
    expect(await syncStatus(local, { planId: null, watch: false }, pin)).toMatchObject({ ok: true, body: { grant: { upload: false } } });
    expect(await syncStatus(local, { planId: null, watch: true }, pin)).toEqual({ ok: false, code: "WATCH_NOT_ALLOWED", status: 403 });
    expect(await syncStatus(principal({ actions: ["list_metadata", "watch"] }), { planId: null, watch: true }, pin)).toMatchObject({ ok: true, body: { grant: { watch: true, upload: false } } });
  });
});
