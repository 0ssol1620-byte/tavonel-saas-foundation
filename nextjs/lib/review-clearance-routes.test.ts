import { beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { compileCollectionCandidate, type CollectionOcrInput } from "./collection-compiler";

/*
  The promote route and the review-clearance route against a stored `review_required` candidate and an in-memory
  decision table (the real `review-clearance-store`, a fake PostgREST under it). What is pinned: the server reads
  the stored artifact and the stored decisions together, a decision names one reason on one digest, a defect is
  never opened, an unreadable store closes the gate, and refusals are typed and speak only of the caller's own
  candidate.
*/

type Row = Record<string, unknown>;
const { getUser, pilotAccess, productAccess, getCandidate, listObjects, promote, sourceAccess, ensureIndex, scope, db } = vi.hoisted(() => ({
  getUser: vi.fn(), pilotAccess: vi.fn(), productAccess: vi.fn(), getCandidate: vi.fn(), listObjects: vi.fn(),
  promote: vi.fn(), sourceAccess: vi.fn(), ensureIndex: vi.fn(), scope: vi.fn(),
  db: {
    configured: true,
    readFails: false,
    writeFails: false,
    writes: 0,
    failAfterWrites: -1,
    clearances: [] as Row[],
    jobs: [] as Row[],
    calls: [] as string[],
  },
}));

vi.mock("@/lib/promotion-receipt-check", () => ({ checkCandidateCompileReceipt: () => ({ ok: true }) }));
vi.mock("@/lib/foundation-pilot", () => ({ getRequestUser: getUser, foundationPilotAccess: pilotAccess }));
vi.mock("@/lib/billing-product-access", () => ({ authorizeFoundationProduct: productAccess }));
vi.mock("@/lib/member-source-scope", () => ({ memberCollectionScopeRefusal: scope }));
vi.mock("@/lib/r2-objects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./r2-objects")>()),
  getWorkspaceCollectionCandidate: getCandidate,
  listImmutableWorkspaceObjects: listObjects,
}));
vi.mock("@/lib/r2-synthetic-canary", () => ({
  readR2SignerEnv: () => ({ accountId: "account", bucket: "tavonel-foundation", accessKeyId: "key", secretAccessKey: "secret" }),
}));
vi.mock("@/lib/world-store", async (original) => ({ ...(await original<typeof import("./world-store")>()), promoteFoundationCandidate: promote }));
vi.mock("@/lib/activation-rate-limit", () => ({ checkActivationRateLimit: async () => ({ ok: true }) }));
vi.mock("@/lib/connector-source-access", () => ({ checkConnectorSourceAccess: sourceAccess, checkConnectorSourceAccessForViewer: sourceAccess }));
vi.mock("@/lib/retrieval-index-status", () => ({ ensureRetrievalIndexForActiveWorld: ensureIndex }));
/*
  A PostgREST stand-in for the two tables the clearance store touches. Unknown paths throw, so a read the
  store was not meant to make shows up as a failure rather than as silence.
*/
vi.mock("./supabase-admin", () => ({
  readSupabaseAdminConfig: () => (db.configured ? { url: "https://db.test", key: "k" } : null),
  supabaseAdminRequest: async (_config: unknown, path: string, init?: { method?: string; body?: string }) => {
    db.calls.push(`${init?.method ?? "GET"} ${path}`);
    const [table, queryString = ""] = path.replace("/rest/v1/", "").split("?");
    const query = new URLSearchParams(queryString);
    if (table === "foundation_review_clearances" && (init?.method ?? "GET") === "GET") {
      if (db.readFails) return new Response("{}", { status: 500 });
      const eq = (key: string) => query.get(key)?.replace(/^eq\./, "");
      return Response.json(db.clearances.filter((row) =>
        row.workspace_key === eq("workspace_key") && row.collection_id === eq("collection_id") && row.manifest_digest === eq("manifest_digest")));
    }
    if (table === "foundation_review_clearances" && init?.method === "POST") {
      if (db.writeFails) return new Response("{}", { status: 500 });
      db.writes += 1;
      if (db.failAfterWrites >= 0 && db.writes > db.failAfterWrites) return new Response("{}", { status: 500 });
      const body = JSON.parse(init.body ?? "{}") as Row;
      if (db.clearances.some((row) => ["workspace_key", "collection_id", "manifest_digest", "reason_key"].every((key) => row[key] === body[key]))) {
        return Response.json({ code: "23505" }, { status: 409 });
      }
      const row = { ...body, created_at: "2026-12-10T02:00:00.000Z" };
      db.clearances.push(row);
      return Response.json([row], { status: 201 });
    }
    if (table === "foundation_compile_jobs") {
      if (db.readFails) return new Response("{}", { status: 500 });
      return Response.json(db.jobs);
    }
    throw new Error(`unexpected supabase path ${path}`);
  },
}));

import { POST as promoteRoute } from "../app/api/collections/[id]/promote/route";
import { GET as clearanceGet, POST as clearancePost } from "../app/api/collections/[id]/review-clearance/route";

const workspaceId = "pilot-clearance";
const userId = "969dc192-daa2-4119-a5d9-9a7621f171a1";
const CONTRADICTION = "CONTRADICTION_CANDIDATE:claim-a:claim-b";
const GROUP = "CONTRADICTION_GROUP_TOO_LARGE:contradiction_group_91a2:claims=216:pairs=23220";
const OCR = "OCR_TIMEOUT_OR_NETWORK:doc-one";
const NOTE = "Compared both pages; the table repeats the sentence.";

function input(documentId: string, versionKey: string, text: string): CollectionOcrInput {
  const sanitizedKey = `immutable/${workspaceId}/${workspaceId}/${documentId}/${versionKey}/sanitized.pdf`;
  return {
    documentId, versionKey, sanitizedKey, ocrJsonKey: sanitizedKey.replace("sanitized.pdf", "ocr.json"), pageCount: 1, text,
    inputSha256: `sha256:${versionKey}`, sourceImmutableKey: sanitizedKey,
    regions: [{
      regionId: `${documentId}-p1-b1`, pageIndex0: 0, pageNumber1: 1, order: 0, blockType: "paragraph", text,
      bbox1000: [80, 120, 920, 320], confidence: 0.99, authority: "contractual",
    }],
  };
}

const compiled = compileCollectionCandidate([input("doc-one", "a".repeat(64), "Quarterly revenue increased after the reviewed policy change.")]);
const receipt = {
  requestId: "core-proof", outputSha256: compiled.manifestDigest, candidatePromotion: false, equivalence: "not_run",
  totalArtifacts: 8, rebuiltArtifacts: 8, workAvoidedArtifacts: 0,
};
const clean = {
  ...compiled,
  coreExecution: { status: "completed", runtime: "tavonel-python-core-v2", worldStateId: "world-state-1", receipt },
};
const id = compiled.collectionId;
const digest = compiled.manifestDigest;

/** The same package held back for `reasons`: lifecycle, both statuses and the validation report say so together. */
function heldFor(reasons: string[], manifestDigest = digest) {
  const report = `${JSON.stringify({ status: "review_required", reviewReasons: reasons }, null, 2)}\n`;
  return {
    ...clean,
    manifestDigest,
    lifecycle: "review_required",
    reviewReasons: reasons,
    package: {
      ...clean.package,
      files: clean.package.files.map((file) => file.path === "validation/report.json" ? {
        ...file, content: report, sizeBytes: Buffer.byteLength(report, "utf8"), sha256: `sha256:${createHash("sha256").update(report, "utf8").digest("hex")}`,
      } : file),
    },
    validation: { ...clean.validation, status: "review_required", reviewReasons: reasons },
    coreExecution: { ...clean.coreExecution, status: "review_required" },
  };
}

const decide = (reasonKey: string, patch: Row = {}): Row => ({
  workspace_key: workspaceId, collection_id: id, manifest_digest: digest, reason_key: reasonKey, decision: "accepted",
  note: NOTE, actor_user_id: userId, created_at: "2026-12-10T01:00:00.000Z", ...patch,
});

const params = { params: Promise.resolve({ id }) };
function promoteRequest() {
  return new Request(`https://tavonel.com/api/collections/${id}/promote`, {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer session" },
    body: JSON.stringify({
      operationId: "11111111-1111-4111-8111-111111111111", manifestDigest: digest,
      expectedCurrentManifest: null, expectedCurrentRevision: 0, reason: "Reviewed exact evidence.",
    }),
  });
}
function clearRequest(body: Record<string, unknown>, init: { auth?: boolean } = {}) {
  return new Request(`https://tavonel.com/api/collections/${id}/review-clearance`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(init.auth === false ? {} : { authorization: "Bearer session" }) },
    body: JSON.stringify({ manifestDigest: digest, note: NOTE, ...body }),
  });
}
const readRequest = (manifestDigest = digest) =>
  new Request(`https://tavonel.com/api/collections/${id}/review-clearance?manifestDigest=${manifestDigest}`, { headers: { authorization: "Bearer session" } });

beforeEach(() => {
  db.configured = true; db.readFails = false; db.writeFails = false; db.clearances = []; db.jobs = []; db.calls = [];
  db.writes = 0; db.failAfterWrites = -1;
  getUser.mockReset().mockResolvedValue({ id: userId });
  pilotAccess.mockReset().mockReturnValue({ membership: { workspaceId, role: "owner" } });
  productAccess.mockReset().mockResolvedValue({ ok: true });
  scope.mockReset().mockResolvedValue(null);
  getCandidate.mockReset().mockResolvedValue({ ok: true, json: heldFor([CONTRADICTION]) });
  listObjects.mockReset().mockResolvedValue({
    ok: true,
    objects: clean.sourceDocuments.flatMap((document) => [
      { key: document.sanitizedKey, size: 100, lastModified: "2026-09-10T00:00:00.000Z" },
      { key: document.ocrJsonKey, size: 100, lastModified: "2026-09-10T00:01:00.000Z" },
    ]),
  });
  promote.mockReset().mockResolvedValue({ ok: true, result: { status: "active" } });
  sourceAccess.mockReset().mockResolvedValue({ ok: true });
  ensureIndex.mockReset().mockResolvedValue({ status: "compiled", runId: "rrun-1", retrievalProfileId: "rprof-1" });
});

describe("promote: the server reads the stored artifact and the stored decisions together", () => {
  it("activates a review_required candidate once its one contradiction has a decision on this digest, and returns the record", async () => {
    db.clearances = [decide(CONTRADICTION)];
    const response = await promoteRoute(promoteRequest(), params);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.code).toBe("WORLD_ACTIVE");
    expect(body.reviewClearance).toEqual([{ reasonKey: CONTRADICTION, actorUserId: userId, clearedAt: "2026-12-10T01:00:00.000Z" }]);
    expect(promote).toHaveBeenCalledOnce();
    // The decisions were read for the caller's own workspace, collection and digest, nothing broader.
    const read = db.calls.find((call) => call.startsWith("GET /rest/v1/foundation_review_clearances"))!;
    const query = new URLSearchParams(read.split("?")[1]);
    expect(query.get("workspace_key")).toBe(`eq.${workspaceId}`);
    expect(query.get("collection_id")).toBe(`eq.${id}`);
    expect(query.get("manifest_digest")).toBe(`eq.${digest}`);
  });

  it("refuses with WORLD_CANDIDATE_REVIEW_OPEN and names only this candidate's remaining reasons", async () => {
    getCandidate.mockResolvedValue({ ok: true, json: heldFor([CONTRADICTION, GROUP]) });
    db.clearances = [decide(GROUP)];
    const response = await promoteRoute(promoteRequest(), params);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ code: "WORLD_CANDIDATE_REVIEW_OPEN", remainingReasonKeys: [CONTRADICTION] });
    expect(promote).not.toHaveBeenCalled();
    expect(ensureIndex).not.toHaveBeenCalled();
  });

  it("needs a decision for every reason: none recorded leaves all of them remaining", async () => {
    getCandidate.mockResolvedValue({ ok: true, json: heldFor([CONTRADICTION, GROUP]) });
    const response = await promoteRoute(promoteRequest(), params);
    expect(await response.json()).toEqual({ code: "WORLD_CANDIDATE_REVIEW_OPEN", remainingReasonKeys: [CONTRADICTION, GROUP] });
    expect(promote).not.toHaveBeenCalled();
  });

  it("(d) a decision recorded on another digest does not open this one", async () => {
    db.clearances = [decide(CONTRADICTION, { manifest_digest: `sha256:${"c".repeat(64)}` })];
    const response = await promoteRoute(promoteRequest(), params);
    expect(response.status).toBe(422);
    expect((await response.json()).code).toBe("WORLD_CANDIDATE_REVIEW_OPEN");
    expect(promote).not.toHaveBeenCalled();
  });

  it("(d') a decision recorded in another workspace does not open this one", async () => {
    db.clearances = [decide(CONTRADICTION, { workspace_key: "pilot-someone-else" })];
    expect((await promoteRoute(promoteRequest(), params)).status).toBe(422);
    expect(promote).not.toHaveBeenCalled();
  });

  it("(e) an OCR reason is a defect even when a decision row exists for it, and the body carries codes, not ids", async () => {
    getCandidate.mockResolvedValue({ ok: true, json: heldFor([OCR]) });
    db.clearances = [decide(OCR)];
    const response = await promoteRoute(promoteRequest(), params);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ code: "WORLD_CANDIDATE_REVIEW_DEFECT", defectReasonCodes: ["OCR_TIMEOUT_OR_NETWORK"] });
    expect(promote).not.toHaveBeenCalled();
    // A defect needs no decision store: it was refused without reading one.
    expect(db.calls.filter((call) => call.includes("foundation_review_clearances"))).toEqual([]);
  });

  it("(g) a contradiction mixed with an OCR reason stays closed with the contradiction decided", async () => {
    getCandidate.mockResolvedValue({ ok: true, json: heldFor([CONTRADICTION, OCR]) });
    db.clearances = [decide(CONTRADICTION), decide(OCR)];
    const response = await promoteRoute(promoteRequest(), params);
    expect(response.status).toBe(422);
    expect((await response.json()).code).toBe("WORLD_CANDIDATE_REVIEW_DEFECT");
    expect(promote).not.toHaveBeenCalled();
  });

  it("a code this service does not list is a defect by default", async () => {
    getCandidate.mockResolvedValue({ ok: true, json: heldFor(["NEW_CORE_REASON:x"]) });
    const response = await promoteRoute(promoteRequest(), params);
    expect((await response.json()).code).toBe("WORLD_CANDIDATE_REVIEW_DEFECT");
    expect(promote).not.toHaveBeenCalled();
  });

  it("(f) an unreadable decision store closes it with WORLD_CANDIDATE_REVIEW_UNAVAILABLE", async () => {
    db.clearances = [decide(CONTRADICTION)];
    db.readFails = true;
    const response = await promoteRoute(promoteRequest(), params);
    expect(response.status).toBe(503);
    expect((await response.json()).code).toBe("WORLD_CANDIDATE_REVIEW_UNAVAILABLE");
    expect(promote).not.toHaveBeenCalled();
  });

  it("(f') a decision store that is not configured closes it too", async () => {
    db.clearances = [decide(CONTRADICTION)];
    db.configured = false;
    const response = await promoteRoute(promoteRequest(), params);
    expect(response.status).toBe(503);
    expect((await response.json()).code).toBe("WORLD_CANDIDATE_REVIEW_UNAVAILABLE");
    expect(promote).not.toHaveBeenCalled();
  });

  it("a security blocker still standing on the compile job is a defect; one resolved by removing the source is not", async () => {
    db.clearances = [decide(CONTRADICTION)];
    db.jobs = [{ blocked: [{ documentId: "doc-two", kind: "security", reason: "malware" }], blocked_resolution: null }];
    const refused = await promoteRoute(promoteRequest(), params);
    expect(refused.status).toBe(422);
    expect((await refused.json()).code).toBe("WORLD_CANDIDATE_REVIEW_DEFECT");
    db.jobs = [{ blocked: [{ documentId: "doc-two", kind: "security", reason: "malware" }], blocked_resolution: "remove_blocked" }];
    expect((await promoteRoute(promoteRequest(), params)).status).toBe(200);
  });

  it("(a) a clean candidate activates without reading any decision, so an unreachable store never closes it", async () => {
    getCandidate.mockResolvedValue({ ok: true, json: clean });
    db.readFails = true; db.configured = false;
    const response = await promoteRoute(promoteRequest(), params);
    expect(response.status).toBe(200);
    expect((await response.json()).reviewClearance).toEqual([]);
    expect(db.calls).toEqual([]);
  });

  it("an incoherent artifact keeps the old refusal and its code", async () => {
    getCandidate.mockResolvedValue({ ok: true, json: { ...heldFor([CONTRADICTION]), validation: { ...clean.validation, status: "passed" } } });
    const response = await promoteRoute(promoteRequest(), params);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ code: "WORLD_CANDIDATE_NOT_PROMOTABLE" });
  });

  it("keeps every earlier guard in front of the decision read: no session, no plan, no read", async () => {
    getUser.mockResolvedValue(null);
    expect((await promoteRoute(promoteRequest(), params)).status).toBe(401);
    getUser.mockResolvedValue({ id: userId });
    productAccess.mockResolvedValue({ ok: false, code: "ACTIVATION_PLAN_REQUIRED", status: 402 });
    expect((await promoteRoute(promoteRequest(), params)).status).toBe(402);
    expect(db.calls).toEqual([]);
    expect(getCandidate).not.toHaveBeenCalled();
  });
});

describe("review-clearance POST: one decision, one reason, one digest", () => {
  it("records the decision with the caller as actor, trimmed, on this digest, and reports what remains", async () => {
    const response = await clearancePost(clearRequest({ reasonKey: CONTRADICTION, note: `  ${NOTE}  ` }), params);
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.code).toBe("CLEARANCE_RECORDED");
    expect(body.clearance).toEqual({ reasonKey: CONTRADICTION, note: NOTE, actorUserId: userId, clearedAt: "2026-12-10T02:00:00.000Z" });
    expect(body.activationOpen).toBe(true);
    expect(db.clearances).toEqual([expect.objectContaining({
      workspace_key: workspaceId, collection_id: id, manifest_digest: digest, reason_key: CONTRADICTION,
      decision: "accepted", note: NOTE, actor_user_id: userId,
    })]);
  });

  it("one decision does not open a candidate with a second reason, and says which is left", async () => {
    getCandidate.mockResolvedValue({ ok: true, json: heldFor([CONTRADICTION, GROUP]) });
    const body = await (await clearancePost(clearRequest({ reasonKey: CONTRADICTION }), params)).json();
    expect(body.activationOpen).toBe(false);
    expect(body.remaining).toEqual([GROUP]);
    expect((await promoteRoute(promoteRequest(), params)).status).toBe(422);
  });

  it("decisions recorded through the route are what the promote route then accepts", async () => {
    getCandidate.mockResolvedValue({ ok: true, json: heldFor([CONTRADICTION, GROUP]) });
    await clearancePost(clearRequest({ reasonKey: CONTRADICTION }), params);
    await clearancePost(clearRequest({ reasonKey: GROUP, note: "Group is a repeated table; accepted." }), params);
    expect((await promoteRoute(promoteRequest(), params)).status).toBe(200);
  });

  it("a second decision for the same reason is not an overwrite: the first stands", async () => {
    await clearancePost(clearRequest({ reasonKey: CONTRADICTION }), params);
    const again = await clearancePost(clearRequest({ reasonKey: CONTRADICTION, note: "A different later opinion entirely." }), params);
    expect(again.status).toBe(200);
    const body = await again.json();
    expect(body.code).toBe("CLEARANCE_ALREADY_RECORDED");
    expect(body.clearance.note).toBe(NOTE);
    expect(db.clearances).toHaveLength(1);
  });

  it.each([
    ["an OCR reason of this candidate", [CONTRADICTION, OCR], OCR, "CLEARANCE_REASON_NOT_CLEARABLE"],
    ["a reason that is not this candidate's", [CONTRADICTION], "CONTRADICTION_CANDIDATE:other:ids", "CLEARANCE_REASON_UNKNOWN"],
  ])("refuses %s with 422 and writes nothing", async (_name, reasons, reasonKey, code) => {
    getCandidate.mockResolvedValue({ ok: true, json: heldFor(reasons) });
    const response = await clearancePost(clearRequest({ reasonKey }), params);
    expect(response.status).toBe(422);
    expect((await response.json()).code).toBe(code);
    expect(db.clearances).toEqual([]);
  });

  it("refuses a decision on a candidate that was not held back", async () => {
    getCandidate.mockResolvedValue({ ok: true, json: clean });
    const response = await clearancePost(clearRequest({ reasonKey: CONTRADICTION }), params);
    expect(response.status).toBe(422);
    expect((await response.json()).code).toBe("CLEARANCE_NOT_REQUIRED");
    expect(db.clearances).toEqual([]);
  });

  it.each([
    ["too short", { note: "short" }],
    ["too long", { note: "x".repeat(501) }],
    ["missing", { note: undefined }],
    ["no reason key", { reasonKey: "" }],
    ["a malformed digest", { reasonKey: CONTRADICTION, manifestDigest: "sha256:nope" }],
  ])("refuses a decision that is %s with 400", async (_name, patch) => {
    const response = await clearancePost(clearRequest({ reasonKey: CONTRADICTION, ...patch }), params);
    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe("REVIEW_CLEARANCE_INVALID");
    expect(db.clearances).toEqual([]);
  });

  it("refuses a digest that is not the stored candidate: nothing is written for another version", async () => {
    getCandidate.mockResolvedValue({ ok: true, json: heldFor([CONTRADICTION], `sha256:${"d".repeat(64)}`) });
    const response = await clearancePost(clearRequest({ reasonKey: CONTRADICTION }), params);
    expect(response.status).toBe(422);
    expect(db.clearances).toEqual([]);
  });

  it("applies the promote route's guards: session, workspace, plan, role, member scope", async () => {
    const body = { reasonKey: CONTRADICTION };
    getUser.mockResolvedValueOnce(null);
    expect((await clearancePost(clearRequest(body), params)).status).toBe(401);
    pilotAccess.mockReturnValueOnce(null);
    expect((await clearancePost(clearRequest(body), params)).status).toBe(403);
    productAccess.mockResolvedValueOnce({ ok: false, code: "ACTIVATION_PLAN_REQUIRED", status: 402 });
    expect((await clearancePost(clearRequest(body), params)).status).toBe(402);
    pilotAccess.mockReturnValueOnce({ membership: { workspaceId, role: "viewer" } });
    const viewer = await clearancePost(clearRequest(body), params);
    expect(viewer.status).toBe(403);
    expect((await viewer.json()).code).toBe("REVIEW_CLEARANCE_ROLE_REQUIRED");
    pilotAccess.mockReturnValueOnce({ membership: { workspaceId, role: "member" } });
    scope.mockResolvedValueOnce({ code: "MEMBER_SOURCE_SCOPE_DENIED", status: 403 });
    const member = await clearancePost(clearRequest(body), params);
    expect(member.status).toBe(403);
    expect((await member.json()).code).toBe("MEMBER_SOURCE_SCOPE_DENIED");
    expect(scope).toHaveBeenLastCalledWith({ workspaceKey: workspaceId, userId, workspaceRole: "member" }, id, digest);
    expect(db.clearances).toEqual([]);
    expect(getCandidate).not.toHaveBeenCalled();
  });

  it("re-checks the session before it writes", async () => {
    getUser.mockResolvedValueOnce({ id: userId }).mockResolvedValueOnce(null);
    const response = await clearancePost(clearRequest({ reasonKey: CONTRADICTION }), params);
    expect(response.status).toBe(403);
    expect((await response.json()).code).toBe("AUTHORIZATION_CHANGED_RETRY");
    expect(db.clearances).toEqual([]);
  });

  it("reads the candidate from the caller's own workspace key, so another workspace's candidate is not reachable", async () => {
    await clearancePost(clearRequest({ reasonKey: CONTRADICTION }), params);
    const [, workspaceKey, key] = getCandidate.mock.calls[0];
    expect(workspaceKey).toBe(workspaceId);
    expect(key).toContain(workspaceId);
    getCandidate.mockResolvedValue({ ok: false, code: "NOT_FOUND" });
    expect((await clearancePost(clearRequest({ reasonKey: GROUP }), params)).status).toBe(404);
  });

  it("answers 503 when the store cannot write, and records nothing", async () => {
    db.writeFails = true;
    const response = await clearancePost(clearRequest({ reasonKey: CONTRADICTION }), params);
    expect(response.status).toBe(503);
    expect((await response.json()).code).toBe("REVIEW_CLEARANCE_WRITE_FAILED");
    db.writeFails = false; db.configured = false;
    expect((await (await clearancePost(clearRequest({ reasonKey: CONTRADICTION }), params)).json()).code).toBe("REVIEW_CLEARANCE_STORE_NOT_CONFIGURED");
    expect(db.clearances).toEqual([]);
  });
});

describe("review-clearance GET: what the activation screen draws", () => {
  it("lists each reason with its class and its decision, who and when", async () => {
    getCandidate.mockResolvedValue({ ok: true, json: heldFor([CONTRADICTION, GROUP]) });
    db.clearances = [decide(GROUP)];
    const response = await clearanceGet(readRequest(), params);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body).toMatchObject({ code: "OK", manifestDigest: digest, activationOpen: false, verdictCode: "WORLD_CANDIDATE_REVIEW_OPEN", securityBlocked: false, remaining: [CONTRADICTION] });
    expect(body.reasons).toEqual([
      { reasonKey: CONTRADICTION, reasonCode: "CONTRADICTION_CANDIDATE", class: "reviewable", cleared: null },
      { reasonKey: GROUP, reasonCode: "CONTRADICTION_GROUP_TOO_LARGE", class: "reviewable",
        cleared: { note: NOTE, actorUserId: userId, clearedAt: "2026-12-10T01:00:00.000Z" } },
    ]);
  });

  it("marks defects as defects, and reports a standing security blocker", async () => {
    getCandidate.mockResolvedValue({ ok: true, json: heldFor([OCR]) });
    expect((await (await clearanceGet(readRequest(), params)).json()).reasons[0]).toMatchObject({ class: "defect", cleared: null });
    getCandidate.mockResolvedValue({ ok: true, json: heldFor([CONTRADICTION]) });
    db.clearances = [decide(CONTRADICTION)];
    db.jobs = [{ blocked: [{ documentId: "d", kind: "security", reason: "r" }], blocked_resolution: null }];
    expect(await (await clearanceGet(readRequest(), params)).json()).toMatchObject({ activationOpen: false, securityBlocked: true });
  });

  it("is open for a candidate whose every reason has its decision, and says nothing is unavailable when the store is down for a clean one", async () => {
    db.clearances = [decide(CONTRADICTION)];
    expect(await (await clearanceGet(readRequest(), params)).json()).toMatchObject({ activationOpen: true, verdictCode: "OPEN", remaining: [] });
  });

  it("needs a session and a well-formed digest, and refuses another version's digest", async () => {
    getUser.mockResolvedValueOnce(null);
    expect((await clearanceGet(readRequest(), params)).status).toBe(401);
    expect((await clearanceGet(readRequest("sha256:nope"), params)).status).toBe(400);
    expect((await clearanceGet(readRequest(`sha256:${"e".repeat(64)}`), params)).status).toBe(422);
  });

  it("applies the member's source scope to a read", async () => {
    pilotAccess.mockReturnValueOnce({ membership: { workspaceId, role: "member" } });
    scope.mockResolvedValueOnce({ code: "MEMBER_SOURCE_SCOPE_DENIED", status: 403 });
    expect((await clearanceGet(readRequest(), params)).status).toBe(403);
    expect(getCandidate).not.toHaveBeenCalled();
  });
});

describe("review-clearance POST: a batch clears one reason group with one note", () => {
  const PAIR_A = "CONTRADICTION_CANDIDATE:claim-a:claim-b";
  const PAIR_B = "CONTRADICTION_CANDIDATE:claim-c:claim-d";
  const PAIR_C = "CONTRADICTION_CANDIDATE:claim-e:claim-f";
  const SIX = [
    PAIR_A, PAIR_B, PAIR_C,
    "CONTRADICTION_CANDIDATE:claim-g:claim-h",
    "CONTRADICTION_CANDIDATE:claim-i:claim-j",
    "CONTRADICTION_CANDIDATE:claim-k:claim-l",
  ];
  const batchRequest = (reasonKeys: string[], patch: Record<string, unknown> = {}) => clearRequest({ reasonKeys, ...patch });

  it("reproduces the queue: six pairs, one note, one request, six decisions — and the gate opens", async () => {
    getCandidate.mockResolvedValue({ ok: true, json: heldFor(SIX) });
    const response = await clearancePost(batchRequest(SIX), params);
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.code).toBe("CLEARANCE_BATCH_RECORDED");
    expect(body.clearances).toHaveLength(6);
    expect(body.clearances.map((entry: { reasonKey: string }) => entry.reasonKey)).toEqual(SIX);
    expect(body.clearances.every((entry: { note: string; actorUserId: string }) => entry.note === NOTE && entry.actorUserId === userId)).toBe(true);
    expect(body.clearances.every((entry: { replayed: boolean }) => entry.replayed === false)).toBe(true);
    expect(body.activationOpen).toBe(true);
    expect(body.remaining).toEqual([]);
    expect(db.clearances).toHaveLength(6);
    // Every reason still has its own row: the gate reads them one by one.
    expect((await promoteRoute(promoteRequest(), params)).status).toBe(200);
  });

  it("refuses a batch that mixes groups, a defect, or a reason that is not this candidate's — and writes nothing", async () => {
    getCandidate.mockResolvedValue({ ok: true, json: heldFor([PAIR_A, PAIR_B, GROUP, OCR]) });
    for (const [reasonKeys, code] of [
      [[PAIR_A, GROUP], "CLEARANCE_BATCH_MIXED_GROUPS"],
      [[PAIR_A, OCR], "CLEARANCE_REASON_NOT_CLEARABLE"],
      [[PAIR_A, "CONTRADICTION_CANDIDATE:other:ids"], "CLEARANCE_REASON_UNKNOWN"],
      [[PAIR_A], "CLEARANCE_BATCH_TOO_SMALL"],
      [[PAIR_A, PAIR_A], "CLEARANCE_BATCH_DUPLICATE_KEYS"],
    ] as Array<[string[], string]>) {
      const response = await clearancePost(batchRequest(reasonKeys), params);
      expect(response.status).toBe(422);
      expect((await response.json()).code).toBe(code);
    }
    expect(db.clearances).toEqual([]);
  });

  it("a batch that fails halfway reports what landed, and a retry replays it instead of overwriting", async () => {
    getCandidate.mockResolvedValue({ ok: true, json: heldFor([PAIR_A, PAIR_B, PAIR_C]) });
    db.failAfterWrites = 1;
    const failed = await clearancePost(batchRequest([PAIR_A, PAIR_B, PAIR_C]), params);
    expect(failed.status).toBe(503);
    const failedBody = await failed.json();
    expect(failedBody.code).toBe("CLEARANCE_BATCH_PARTIAL");
    expect(failedBody.recorded.map((entry: { reasonKey: string }) => entry.reasonKey)).toEqual([PAIR_A]);
    expect(failedBody.failed).toEqual([PAIR_B, PAIR_C]);
    expect(db.clearances).toHaveLength(1);
    db.failAfterWrites = -1;
    const retried = await clearancePost(batchRequest([PAIR_A, PAIR_B, PAIR_C]), params);
    expect(retried.status).toBe(201);
    const retriedBody = await retried.json();
    expect(retriedBody.code).toBe("CLEARANCE_BATCH_RECORDED");
    expect(retriedBody.clearances[0]).toMatchObject({ reasonKey: PAIR_A, replayed: true });
    expect(retriedBody.clearances.slice(1).every((entry: { replayed: boolean }) => entry.replayed === false)).toBe(true);
    expect(retriedBody.activationOpen).toBe(true);
    expect(db.clearances).toHaveLength(3);
    const again = await clearancePost(batchRequest([PAIR_A, PAIR_B, PAIR_C]), params);
    expect(again.status).toBe(200);
    expect((await again.json()).code).toBe("CLEARANCE_BATCH_ALREADY_RECORDED");
    expect(db.clearances).toHaveLength(3);
  });

  it("refuses a batch body that is not an array of reason keys, and a note that is too short", async () => {
    const badKeys = await clearancePost(batchRequest("not-an-array" as unknown as string[]), params);
    expect(badKeys.status).toBe(400);
    expect((await badKeys.json()).code).toBe("REVIEW_CLEARANCE_INVALID");
    const shortNote = await clearancePost(batchRequest([PAIR_A, PAIR_B], { note: "short" }), params);
    expect(shortNote.status).toBe(400);
    expect((await shortNote.json()).code).toBe("REVIEW_CLEARANCE_INVALID");
    expect(db.clearances).toEqual([]);
  });

  it("refuses a body too large to be a batch, and keeps the single guards in front of a batch", async () => {
    const huge = await clearancePost(
      new Request(`https://tavonel.com/api/collections/${id}/review-clearance`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer <redacted>" },
        body: JSON.stringify({ manifestDigest: digest, reasonKeys: [PAIR_A, PAIR_B], note: "x".repeat(17000) }),
      }),
      params,
    );
    expect(huge.status).toBe(413);
    expect((await huge.json()).code).toBe("REVIEW_CLEARANCE_TOO_LARGE");
    getUser.mockResolvedValueOnce(null);
    expect((await clearancePost(batchRequest([PAIR_A, PAIR_B]), params)).status).toBe(401);
    productAccess.mockResolvedValueOnce({ ok: false, code: "ACTIVATION_PLAN_REQUIRED", status: 402 });
    expect((await clearancePost(batchRequest([PAIR_A, PAIR_B]), params)).status).toBe(402);
    expect(db.clearances).toEqual([]);
    expect(getCandidate).not.toHaveBeenCalled();
  });
});
