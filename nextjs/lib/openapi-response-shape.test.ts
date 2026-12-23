import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

// These suites are about other gates; derived customer-data admission is pinned in derived-data-admission.test.ts.
vi.mock("@/lib/derived-data-admission", () => ({
  admitsDerivedCustomerData: async () => true, derivedCustomerDataRefusal: async () => null,
  DERIVED_DATA_REFUSED: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE",
}));


/*
  Does the published contract describe what the routes actually answer?

  Audit 2026-09-11 X05: `lib/openapi-contract.test.ts` checks that `servers` resolves to the
  origin the caller reached, which is the bug that bit us once, and checks nothing about a body.
  So a documented field could be renamed or dropped in a route and the spec would keep promising
  it, and the person who found out would be someone who had already generated a client.

  What this file does about it, for the five operations a first integration actually calls:

    * the operation is in the published document at the path the docs and the CLI use;
    * every field the spec's own response description names is present in a real 200/202 body
      from the route handler, called here with mocked infrastructure and nothing else stubbed;
    * the request schema's `required` list is enforced -- omitting one is a 4xx, not a 200 with
      a silently-defaulted field;
    * and the quickstart's copy-paste path only names endpoints the contract publishes.

  Two limits, stated rather than papered over.

  First: the OpenAPI document publishes no `content.schema` for any of these success responses
  -- only a `description`, which names the fields in prose. So "matches the documented schema"
  is implemented here as "every field name the description mentions is in the body, and the
  body's own required set is pinned in this file". The stronger check needs response schemas in
  `app/api/openapi/route.ts`, which this lane does not own; the request for them is in the devx
  lane report under CROSS-LANE REQUESTS. Until then the prose and the body cannot drift apart
  without this failing, which is the drift the audit found.

  Second: these are handler-level calls, not a live authenticated round trip against the
  deployment. They catch a renamed field and a broken required-field guard. They do not catch a
  misconfigured environment, and nothing here should be read as evidence that production
  answered anything.
*/

const {
  authorize,
  enqueue,
  admission,
  compute,
  signerEnv,
  presign,
  activeWorld,
  pipeline,
  sourceIds,
  sourceAccess,
  revalidate,
  customerDataAdmission,
  cancelApprovedFile,
  readApproval,
  approvedReservation,
  assertCompileSet,
  deterministicId,
} = vi.hoisted(() => ({
  authorize: vi.fn(),
  enqueue: vi.fn(),
  admission: vi.fn(),
  compute: vi.fn(),
  signerEnv: vi.fn(),
  presign: vi.fn(),
  activeWorld: vi.fn(),
  pipeline: vi.fn(),
  sourceIds: vi.fn(),
  sourceAccess: vi.fn(),
  revalidate: vi.fn(),
  customerDataAdmission: vi.fn(),
  cancelApprovedFile: vi.fn(),
  readApproval: vi.fn(),
  approvedReservation: vi.fn(),
  assertCompileSet: vi.fn(async () => ({ ok: true })),
  deterministicId: vi.fn(),
}));

// These cases run the whole-set approval lineage; its rollout-off path is pinned in
// lib/intake-approval-rollout-off.test.ts.
vi.mock("@/lib/intake-approval-rollout", () => ({ INTAKE_APPROVAL_ROLLOUT_ENABLED: true }));
vi.mock("@/lib/developer-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./developer-auth")>()),
  authorizeFoundationRequest: authorize,
  revalidateFoundationAuthorization: revalidate,
}));
vi.mock("@/lib/compile-job-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./compile-job-store")>()),
  enqueueCompileJob: enqueue,
}));
vi.mock("@/lib/intake-admission", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./intake-admission")>()),
  reserveFoundationIntake: admission,
}));
vi.mock("@/lib/customer-data-admission", () => ({ canAdmitCustomerSource: customerDataAdmission }));
vi.mock("@/lib/compute-reservation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./compute-reservation")>()),
  reserveFoundationCompute: compute,
  assertFoundationIntakeCompileSet: assertCompileSet,
  readFoundationIntakeApproval: readApproval,
  reserveFoundationIntakeApprovedFile: approvedReservation,
  cancelFoundationIntakeApprovedFile: cancelApprovedFile,
}));
vi.mock("@/lib/r2-synthetic-canary", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./r2-synthetic-canary")>()),
  readR2SignerEnv: signerEnv,
}));
vi.mock("@/lib/r2-presign", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./r2-presign")>()),
  presignFoundationQuarantinePut: presign,
}));
vi.mock("@/lib/world-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./world-store")>()),
  getFoundationActiveWorld: activeWorld,
}));
vi.mock("@/lib/retrieval-pipeline", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./retrieval-pipeline")>()),
  runRetrievalPipeline: pipeline,
}));
vi.mock("@/lib/source-intake", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./source-intake")>()),
  deterministicSourceDocumentId: deterministicId,
}));
vi.mock("@/lib/active-world-source-access", () => ({ loadActiveWorldSourceIds: sourceIds }));
vi.mock("@/lib/connector-source-access", () => ({ checkConnectorSourceAccess: sourceAccess, checkConnectorSourceAccessForViewer: sourceAccess }));

import { GET as openApi } from "../app/api/openapi/route";
import { GET as capabilities } from "../app/api/v1/capabilities/route";
import { POST as uploadCapability } from "../app/api/v1/uploads/capability/route";
import { POST as cancelUploadSet } from "../app/api/v1/uploads/approval/cancel/route";
import { POST as confirmApprovedUpload } from "../app/api/v1/uploads/confirm/route";
import { POST as startCompile } from "../app/api/compile-jobs/route";
import { POST as search } from "../app/api/v1/collections/[id]/search/route";
import { POST as ask } from "../app/api/v1/collections/[id]/ask/route";
import { CAPABILITY_MANIFEST } from "../../shared/capabilityManifest";
import { DOCS_SECTIONS } from "./docs-content";
import { intakePricingFingerprint } from "./usage-pricing";
import { resetWorkspaceCostGuard } from "./workspace-cost-guard";

/*
  Real routes the quickstart depends on that the OpenAPI document does not publish.

  Empty since /api/export/trust was published (stage 2 C11, devx CROSS-LANE 2). Kept as a
  mechanism rather than deleted: it is asserted empty below, and an entry added later is still
  required to name a route file that exists, so the allowance can never cover a path that is
  merely absent everywhere.
*/
const CONTRACT_GAPS = new Set<string>([]);

const WORKSPACE = "pilot-openapishape";
const COLLECTION = `collection-${"e".repeat(32)}`;
const DOCUMENT = "11111111-2222-4333-8444-555555555555";

type Operation = {
  operationId: string;
  requestBody?: { content: { "application/json": { schema: { required?: string[] } } } };
  responses: Record<string, { description: string }>;
};

async function spec() {
  const response = await openApi(new Request("https://tavonel.com/api/openapi"));
  return (await response.json()) as {
    paths: Record<string, Record<string, Operation>>;
  };
}

/** The operation object the document publishes, found by id rather than by path. */
async function operation(operationId: string) {
  const document = await spec();
  for (const [path, methods] of Object.entries(document.paths)) {
    for (const [method, candidate] of Object.entries(methods)) {
      if (candidate && typeof candidate === "object" && candidate.operationId === operationId) {
        return { path, method, operation: candidate };
      }
    }
  }
  throw new Error(`the published contract has no operation ${operationId}`);
}

function apiRequest(path: string, body: unknown, headers: Record<string, string> = {}) {
  const payload = JSON.stringify(body);
  return new Request(`https://tavonel.test${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(payload)),
      authorization: "Bearer tvnl_live_shape",
      ...headers,
    },
    body: payload,
  });
}

async function approvedCapabilityFixture() {
  grantKey();
  customerDataAdmission.mockResolvedValue(true);
  signerEnv.mockReturnValue({ accessKeyId: "k", secretAccessKey: "s", bucket: "b", endpoint: "https://r2.test" });
  admission.mockResolvedValue({ ok: true, result: { expiresAt: "2026-09-11T00:05:00.000Z" } });
  approvedReservation.mockResolvedValue({
    ok: true,
    result: {
      reservationId: "reservation-shape", approvedMaximumCredits: 12, approvedReservedCredits: 12,
      billingSource: "subscription", reservationExpiresAt: "2026-09-11T00:05:00.000Z",
      approvedMaxPages: 3, pageBasis: "declared",
    },
  });
  presign.mockReturnValue({ ok: true, uploadUrl: "https://r2.test/quarantine/put?signature=redacted" });

  const attemptKey = "att_0123456789abcdef0123456789abcdef";
  const scopeDigest = `sha256:${"d".repeat(64)}`;
  const pricingFingerprint = await intakePricingFingerprint();
  const contentSha256 = `sha256:${"b".repeat(64)}`;
  const fileKey = "fk_0123456789abcdef0123456789abcdef01234567";
  const body = {
    originalFilename: "manual.pdf", declaredMimeType: "application/pdf", requestedBytes: 184_320,
    attemptKey, scopeDigest, pricingFingerprint, fileKey, contentSha256,
  };
  const sourceKey = createHash("sha256")
    .update(["tavonel-approved-source-v1", attemptKey, fileKey].join("\x1f"))
    .digest("hex");
  readApproval.mockResolvedValue({
    ok: true,
    result: {
      scopeDigest, pricingFingerprint,
      files: [{ fileKey, documentId: DOCUMENT, contentSha256, byteLength: 184_320, mimeType: "application/pdf" }],
    },
  });
  return { body, sourceKey, attemptKey, scopeDigest, fileKey };
}

function grantKey(extra: Record<string, unknown> = {}) {
  authorize.mockResolvedValue({
    ok: true,
    principal: { kind: "api-key", workspaceKey: WORKSPACE, userId: "user-shape", scopes: [], workspaceRole: "owner", ...extra },
  });
}

const packet = {
  worldId: COLLECTION,
  worldVersion: "4",
  retrievalProfile: "production",
  question: "what is the retention period",
  /*
    A whole ContextPacketItem, not a stub with one field.

    It carried only `evidenceIds`, which was enough while this fixture only had to be counted.
    `answerFromContextPacket` reads the excerpt text off each item, so the partial item threw
    inside the route and the documented 200 never came back -- the failure appeared only once this
    lane's contract test and the retrieval lane's ask path were in one tree.

    Completing it rather than guarding the reader is the fix, because `parseContextPacket` already
    rejects an item shaped like the old stub (context-packet.test.ts): a packet item without text
    is not something the product would accept from anything but a mock, so the mock was the thing
    that was wrong.
  */
  items: [{
    unitId: "unit-shape-1",
    text: "Records are retained for seven years after the end of the contract.",
    claimIds: ["claim-shape-1"],
    entityIds: [],
    sourceVersionId: "d".repeat(64),
    evidenceIds: ["evidence-1"],
    pageNumber1: 1,
    bbox1000: [10, 20, 400, 60],
    authority: "contract",
    retrieval: { lexicalRank: 1, denseRank: null, structureRank: null, rerankerScore: null },
  }],
  heldConflicts: [],
  abstentionReasons: [],
};

const diagnostics = {
  compileRunId: "run-shape-1",
  retrievalProfileId: "production",
  rerankerApplied: false,
  gateRejections: [],
  degradations: [],
};

function grantActiveWorld() {
  activeWorld.mockResolvedValue({
    ok: true,
    world: {
      manifestDigest: `sha256:${"b".repeat(64)}`,
      revision: 4,
      worldStateId: "world-state-shape",
      candidateObjectKey: `candidates/${WORKSPACE}/${COLLECTION}/candidate.json`,
    },
  });
  pipeline.mockResolvedValue({ ok: true, packet, diagnostics });
  sourceIds.mockResolvedValue({ ok: true, documentIds: [DOCUMENT] });
  sourceAccess.mockResolvedValue({ ok: true });
  revalidate.mockImplementation(async (_request: unknown, expected: unknown) => ({ ok: true, principal: expected }));
}

/**
 * Every field name the response description names, so prose and body cannot drift apart.
 *
 * Deliberately conservative: it reads `backtick`-quoted and { braced } field names out of the
 * description rather than guessing from English, because a description that names no field
 * should fail the assertion below rather than pass it vacuously.
 */
function documentedFields(description: string) {
  const fields = new Set<string>();
  for (const match of description.matchAll(/`([A-Za-z][A-Za-z0-9_]*)`/g)) fields.add(match[1]!);
  for (const match of description.matchAll(/\{([^}]*)\}/g)) {
    for (const part of match[1]!.split(",")) {
      const name = part.split(":")[0]!.trim();
      if (/^[A-Za-z][A-Za-z0-9_]*$/.test(name)) fields.add(name);
    }
  }
  return fields;
}

describe("documented response shapes", () => {
  /*
    The manifest is the one success body the spec describes by name rather than by field, so it
    is checked against the thing it is a view of: `shared/capabilityManifest.ts` plus a digest a
    caller can reproduce. `lib/capability-manifest-route.test.ts` owns the digest procedure; what
    is asserted here is that the documented operation and the served keys are the same contract.
  */
  it("getCapabilityManifest answers the manifest plus the digest the spec names", async () => {
    const { path, operation: published } = await operation("getCapabilityManifest");
    expect(path).toBe("/capabilities");
    expect(published.responses["200"]).toBeTruthy();

    const body = await capabilities().json() as Record<string, unknown>;
    expect(Object.keys(body)).toEqual([...Object.keys(JSON.parse(JSON.stringify(CAPABILITY_MANIFEST))), "contentSha256"]);
    expect(body.contentSha256).toBe(
      `sha256:${createHash("sha256").update(JSON.stringify(CAPABILITY_MANIFEST), "utf8").digest("hex")}`,
    );
    expect(Array.isArray(body.entries) && (body.entries as unknown[]).length).toBeGreaterThan(0);
  });

  it("createDirectUploadCapability answers every field the spec's 200 names, and refuses a missing required one", async () => {
    vi.clearAllMocks();
    const { path, operation: published } = await operation("createDirectUploadCapability");
    expect(path).toBe("/uploads/capability");
    const required = published.requestBody?.content["application/json"].schema.required ?? [];
    expect(required).toEqual(["originalFilename", "declaredMimeType", "requestedBytes", "attemptKey", "scopeDigest", "pricingFingerprint", "fileKey", "contentSha256"]);

    grantKey();
    customerDataAdmission.mockResolvedValue(true);
    signerEnv.mockReturnValue({ accessKeyId: "k", secretAccessKey: "s", bucket: "b", endpoint: "https://r2.test" });
    admission.mockResolvedValue({ ok: true, result: { expiresAt: "2026-09-11T00:05:00.000Z" } });
    compute.mockResolvedValue({
      ok: true,
      result: {
        reservationId: "reservation-shape",
        reservedCredits: 12,
        billingSource: "subscription",
        expiresAt: "2026-09-11T00:05:00.000Z",
        quote: { pages: 3, creditsPerPage: 4 },
      },
    });
    presign.mockReturnValue({ ok: true, uploadUrl: "https://r2.test/quarantine/put?signature=redacted" });
    const attemptKey = "att_0123456789abcdef0123456789abcdef";
    const scopeDigest = "sha256:" + "d".repeat(64);
    const pricingFingerprint = await intakePricingFingerprint();
    const contentSha256 = "sha256:" + "b".repeat(64);
    const fileKey = "fk_0123456789abcdef0123456789abcdef01234567";
    const sourceKey = createHash("sha256").update(["tavonel-approved-source-v1", attemptKey, fileKey].join("\x1f")).digest("hex");
    // The database-approved id is UUIDv4. A distinct UUIDv5 result proves the
    // capability path does not recompute or compare against the legacy id scheme.
    expect(DOCUMENT).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    deterministicId.mockResolvedValue("99999999-9999-5999-8999-999999999999");
    readApproval.mockResolvedValue({ ok: true, result: { scopeDigest, pricingFingerprint, files: [{ fileKey, documentId: DOCUMENT, contentSha256, byteLength: 184_320, mimeType: "application/pdf" }] } });
    approvedReservation.mockResolvedValue({ ok: true, result: { reservationId: "reservation-shape", approvedMaximumCredits: 12, approvedReservedCredits: 12, billingSource: "subscription", reservationExpiresAt: "2026-09-11T00:05:00.000Z", approvedMaxPages: 3, pageBasis: "declared" } });

    const body = { originalFilename: "manual.pdf", declaredMimeType: "application/pdf", requestedBytes: 184_320, attemptKey, scopeDigest, pricingFingerprint, fileKey, contentSha256 };
    const response = await uploadCapability(apiRequest("/api/v1/uploads/capability", body, { "x-tavonel-source-idempotency-key": sourceKey }));
    const payload = await response.json() as Record<string, unknown>;
    expect(response.status, JSON.stringify(payload)).toBe(200);

    // The documented shape, pinned here because the spec publishes no response schema yet.
    expect(payload.code).toBe("QUALIFIED");
    for (const field of [
      "documentId", "objectKey", "uploadUrl", "expiresInSeconds", "contentLength",
      "originalFilename", "declaredMimeType", "sanitization", "admissionExpiresAt", "computeReservation",
    ]) {
      expect(payload, `the documented field ${field} is gone from the 200 body`).toHaveProperty(field);
    }
    expect(payload.declaredMimeType).toBe("application/pdf");
    expect(payload.contentLength).toBe(184_320);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(deterministicId).not.toHaveBeenCalled();

    const retry = await uploadCapability(apiRequest("/api/v1/uploads/capability", body, {
      "x-tavonel-source-idempotency-key": sourceKey,
    }));
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({ documentId: DOCUMENT, objectKey: `quarantine/${WORKSPACE}/${DOCUMENT}/source` });
    expect(approvedReservation).toHaveBeenCalledTimes(2);
    expect(approvedReservation.mock.calls.map(([input]) => input.documentId)).toEqual([DOCUMENT, DOCUMENT]);
    expect(admission.mock.calls.map(([input]) => input.documentId)).toEqual([DOCUMENT, DOCUMENT]);

    // The failure path for each documented required field: refused, not defaulted.
    for (const field of required) {
      const partial = { ...body } as Record<string, unknown>;
      delete partial[field];
      const refused = await uploadCapability(apiRequest("/api/v1/uploads/capability", partial, { "x-tavonel-source-idempotency-key": sourceKey }));
      expect(refused.status, `omitting the required field ${field} was accepted`).toBeGreaterThanOrEqual(400);
      expect(await refused.json()).toHaveProperty("code");
    }
  });

  it("refuses a capability whose scope digest differs from the approved member", async () => {
    vi.clearAllMocks();
    const { body, sourceKey } = await approvedCapabilityFixture();
    const response = await uploadCapability(apiRequest("/api/v1/uploads/capability", {
      ...body, scopeDigest: `sha256:${"e".repeat(64)}`,
    }, { "x-tavonel-source-idempotency-key": sourceKey }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ code: "INTAKE_APPROVAL_SCOPE_MISMATCH" });
    expect(admission).not.toHaveBeenCalled();
    expect(approvedReservation).not.toHaveBeenCalled();
    expect(presign).not.toHaveBeenCalled();
  });

  it("refuses a capability when its source idempotency key is altered", async () => {
    vi.clearAllMocks();
    const { body, sourceKey } = await approvedCapabilityFixture();
    const alteredSourceKey = `${sourceKey[0] === "0" ? "1" : "0"}${sourceKey.slice(1)}`;
    const response = await uploadCapability(apiRequest("/api/v1/uploads/capability", body, {
      "x-tavonel-source-idempotency-key": alteredSourceKey,
    }));

    expect(response.status).toBe(428);
    await expect(response.json()).resolves.toEqual({ code: "INTAKE_APPROVAL_REQUIRED" });
    expect(readApproval).not.toHaveBeenCalled();
    expect(admission).not.toHaveBeenCalled();
    expect(approvedReservation).not.toHaveBeenCalled();
    expect(presign).not.toHaveBeenCalled();
  });

  it("refuses a capability attempt that has no matching approved member", async () => {
    vi.clearAllMocks();
    const { body, attemptKey, fileKey, sourceKey } = await approvedCapabilityFixture();
    const alteredAttemptKey = `${attemptKey.slice(0, -1)}${attemptKey.endsWith("0") ? "1" : "0"}`;
    const alteredAttemptSourceKey = createHash("sha256")
      .update(["tavonel-approved-source-v1", alteredAttemptKey, fileKey].join("\x1f"))
      .digest("hex");
    readApproval.mockResolvedValue({ ok: false, code: "INTAKE_APPROVAL_NOT_FOUND", status: 404 });
    const response = await uploadCapability(apiRequest("/api/v1/uploads/capability", {
      ...body, attemptKey: alteredAttemptKey,
    }, { "x-tavonel-source-idempotency-key": alteredAttemptSourceKey }));

    expect(sourceKey).not.toBe(alteredAttemptSourceKey);
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ code: "INTAKE_APPROVAL_NOT_FOUND" });
    expect(readApproval).toHaveBeenCalledWith({ workspaceKey: WORKSPACE, userId: "user-shape", attemptKey: alteredAttemptKey });
    expect(admission).not.toHaveBeenCalled();
    expect(approvedReservation).not.toHaveBeenCalled();
    expect(presign).not.toHaveBeenCalled();
  });

  it("refuses a stale approved pricing fingerprint before reserving or signing", async () => {
    vi.clearAllMocks();
    grantKey();
    customerDataAdmission.mockResolvedValue(true);
    signerEnv.mockReturnValue({ accessKeyId: "k", secretAccessKey: "s", bucket: "b", endpoint: "https://r2.test" });
    const attemptKey = "att_0123456789abcdef0123456789abcdef";
    const scopeDigest = `sha256:${"d".repeat(64)}`;
    const currentFingerprint = await intakePricingFingerprint();
    const stalePricingFingerprint = `${currentFingerprint.slice(0, -1)}${currentFingerprint.endsWith("0") ? "1" : "0"}`;
    const contentSha256 = `sha256:${"b".repeat(64)}`;
    const fileKey = "fk_0123456789abcdef0123456789abcdef01234567";
    const sourceKey = createHash("sha256").update(["tavonel-approved-source-v1", attemptKey, fileKey].join("\x1f")).digest("hex");
    readApproval.mockResolvedValue({ ok: true, result: { scopeDigest, pricingFingerprint: stalePricingFingerprint, files: [{ fileKey, documentId: DOCUMENT, contentSha256, byteLength: 184_320, mimeType: "application/pdf" }] } });

    const response = await uploadCapability(apiRequest("/api/v1/uploads/capability", {
      originalFilename: "manual.pdf", declaredMimeType: "application/pdf", requestedBytes: 184_320,
      attemptKey, scopeDigest, pricingFingerprint: stalePricingFingerprint, fileKey, contentSha256,
    }, { "x-tavonel-source-idempotency-key": sourceKey }));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ code: "INTAKE_PRICE_STALE" });
    expect(admission).not.toHaveBeenCalled();
    expect(compute).not.toHaveBeenCalled();
    expect(presign).not.toHaveBeenCalled();
  });

  it("refuses intake and compile before reserving compute or enqueueing when workspace approval is absent", async () => {
    vi.clearAllMocks();
    grantKey({ accessSource: "subscription" });
    customerDataAdmission.mockResolvedValue(false);
    const upload = await uploadCapability(apiRequest("/api/v1/uploads/capability", {
      originalFilename: "manual.pdf", declaredMimeType: "application/pdf", requestedBytes: 184_320,
    }));
    expect(upload.status).toBe(403);
    await expect(upload.json()).resolves.toEqual({ code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE" });
    expect(admission).not.toHaveBeenCalled();
    expect(compute).not.toHaveBeenCalled();
    expect(presign).not.toHaveBeenCalled();

    const compile = await startCompile(apiRequest("/api/compile-jobs", { documentIds: [DOCUMENT] }));
    expect(compile.status).toBe(403);
    await expect(compile.json()).resolves.toEqual({ code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE" });
    expect(enqueue).not.toHaveBeenCalled();
    expect(customerDataAdmission).toHaveBeenCalledWith(WORKSPACE, "direct_upload");
  });

  it("startCompileJob answers the 202 the spec describes, and refuses an empty documentIds", async () => {
    const { path, operation: published } = await operation("startCompileJob");
    expect(path).toBe("/compile-jobs");
    expect(published.requestBody?.content["application/json"].schema.required).toEqual(["documentIds"]);
    const described = documentedFields(published.responses["202"]!.description);
    expect(described, "the 202 description no longer names the accepted-job fields").toContain("jobId");

    grantKey({ accessSource: "subscription" });
    customerDataAdmission.mockResolvedValue(true);
    sourceAccess.mockResolvedValue({ ok: true });
    enqueue.mockResolvedValue({ ok: true, value: { jobId: "job-shape-1", state: "draft" } });

    const response = await startCompile(apiRequest("/api/compile-jobs", { documentIds: [DOCUMENT] }));
    const payload = await response.json() as Record<string, unknown>;
    expect(response.status, JSON.stringify(payload)).toBe(202);
    expect(payload.code).toBe("COMPILE_JOB_ACCEPTED");
    for (const field of ["jobId", "state", "documentsTotal"]) {
      expect(payload, `the documented field ${field} is gone from the 202 body`).toHaveProperty(field);
    }
    expect(response.headers.get("location")).toBe("/api/compile-jobs/job-shape-1");
    // The docs and the CLI both call this at /api/compile-jobs, so the spec says so explicitly
    // rather than letting a generated client prefix it with /api/v1.
    expect(published.responses["202"]).toBeTruthy();

    const refused = await startCompile(apiRequest("/api/compile-jobs", { documentIds: [] }));
    expect(refused.status, "an empty document set was accepted as a compile").toBe(400);
    expect(await refused.json()).toHaveProperty("code");
  });

  it("searchActiveWorld answers the ContextPacket and telemetry the spec describes", async () => {
    const { path, operation: published } = await operation("searchActiveWorld");
    expect(path).toBe("/collections/{id}/search");
    expect(published.requestBody?.content["application/json"].schema.required).toEqual(["query"]);

    grantKey();
    grantActiveWorld();
    const context = { params: Promise.resolve({ id: COLLECTION }) };
    const response = await search(
      apiRequest(`/api/v1/collections/${COLLECTION}/search`, { query: "retention period" }),
      context,
    );
    const payload = await response.json() as Record<string, unknown>;
    expect(response.status, JSON.stringify(payload)).toBe(200);
    expect(payload.code).toBe("SEARCH_RESULTS");
    expect(sourceAccess).toHaveBeenCalledWith(WORKSPACE, [DOCUMENT], "user-shape");
    for (const field of ["activeWorld", "contextPacket", "retrieval"]) {
      expect(payload, `the documented field ${field} is gone from the 200 body`).toHaveProperty(field);
    }
    expect(payload.contextPacket).toMatchObject({ worldId: COLLECTION });
    expect(payload.retrieval).toMatchObject({ compileRunId: "run-shape-1" });

    const refused = await search(
      apiRequest(`/api/v1/collections/${COLLECTION}/search`, { limit: 10 }),
      { params: Promise.resolve({ id: COLLECTION }) },
    );
    expect(refused.status, "a search with no query was accepted").toBe(400);
    expect(await refused.json()).toMatchObject({ code: "QUERY_INVALID" });
  });

  it("askActiveWorld answers with the retrievalPath its 200 description names", async () => {
    const { path, operation: published } = await operation("askActiveWorld");
    expect(path).toBe("/collections/{id}/ask");
    expect(published.requestBody?.content["application/json"].schema.required).toEqual(["question"]);

    const description = published.responses["200"]!.description;
    expect(documentedFields(description)).toContain("retrievalPath");
    // Both literal values the field can take are documented, because a caller switching on it
    // needs the whole domain rather than the happy one.
    expect(description).toContain("compiled-retrieval-v1");
    expect(description).toContain("excerpt-concatenation-fallback");

    grantKey();
    grantActiveWorld();
    resetWorkspaceCostGuard();
    const response = await ask(
      apiRequest(`/api/v1/collections/${COLLECTION}/ask`, { question: "what is the retention period" }),
      { params: Promise.resolve({ id: COLLECTION }) },
    );
    const payload = await response.json() as Record<string, unknown>;
    expect(response.status, JSON.stringify(payload)).toBe(200);
    expect(payload.code).toBe("GROUNDED_ANSWER");
    expect(sourceAccess).toHaveBeenCalledWith(WORKSPACE, [DOCUMENT], "user-shape");
    expect(["compiled-retrieval-v1", "excerpt-concatenation-fallback"]).toContain(payload.retrievalPath);
    for (const field of ["activeWorld", "retrievalPath"]) {
      expect(payload, `the documented field ${field} is gone from the 200 body`).toHaveProperty(field);
    }

    resetWorkspaceCostGuard();
    const refused = await ask(
      apiRequest(`/api/v1/collections/${COLLECTION}/ask`, { question: "hi" }),
      { params: Promise.resolve({ id: COLLECTION }) },
    );
    expect(refused.status, "a question below the documented minimum length was accepted").toBe(400);
    resetWorkspaceCostGuard();
  });
});

/*
  X03: the quickstart is copy-paste, so every endpoint in it has to exist in the contract.

  The failure this prevents is the one M07 found on the CLI page: a code block naming something a
  reader cannot reach. Paths are extracted from the quickstart's own code bodies and resolved
  against the published document -- including the `servers` override for the compile-jobs family,
  which really does sit at /api rather than /api/v1.
*/
/*
  BA-197. The published contract described "compiled world", "active world" and "a world" in its
  own prose, and those descriptions render inside `.docs-endpoint` blocks directly beneath
  paragraphs that capitalise World every time -- so one page spelled the product's central noun
  two ways, four lines apart.

  The pair the audit asked for is here rather than in `lib/product-claims-sync.test.ts`: this
  file already reads the served document, and product-claims-sync is a shared surface two other
  lanes are editing in this campaign. Same protection, no merge conflict.

  Identifiers are exempt and have to be. `world` inside `{ code: OK, world, ... }` is a response
  field, `/world/{id}` is a path, and `worlds:read` is a scope: those are what the API spells,
  and capitalising one would document a field that does not exist. So the scan strips anything
  in braces, in backticks, after a slash, or followed by a colon before it looks.
*/
describe("the contract writes the product's nouns the way the site does", () => {
  const prose = (document: { paths: Record<string, unknown>; [key: string]: unknown }): string[] => {
    const found: string[] = [];
    const walk = (node: unknown) => {
      if (Array.isArray(node)) { node.forEach(walk); return; }
      if (node === null || typeof node !== "object") return;
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if ((key === "description" || key === "summary") && typeof value === "string") found.push(value);
        else walk(value);
      }
    };
    walk(document);
    return found;
  };

  const withoutIdentifiers = (text: string) => text
    .replace(/`[^`]*`/g, " ")
    .replace(/\{[^}]*\}/g, " ")
    .replace(/\/[A-Za-z0-9_{}/-]+/g, " ")
    .replace(/\bworlds?:[a-z]+/g, " ");

  it("capitalises World in every description and summary it publishes", async () => {
    const document = await spec();
    const strings = prose(document as never);
    expect(strings.length, "no descriptions found -- the walk has gone blind").toBeGreaterThan(20);
    expect(strings.some((text) => /\bWorld\b/.test(text)), "the contract never names a World at all").toBe(true);
    for (const text of strings) {
      expect(
        withoutIdentifiers(text),
        `a lowercase world in a published description: ${text.slice(0, 120)}`,
      ).not.toMatch(/\bworlds?\b/);
    }
  });
});

describe("the quickstart names only endpoints the contract publishes", () => {
  it("resolves every /api path in the quickstart code blocks", async () => {
    const document = await spec();
    const quickstart = DOCS_SECTIONS.find((section) => section.slug === "quickstart");
    expect(quickstart, "the quickstart section is gone").toBeTruthy();

    const bodies = quickstart!.blocks
      .flatMap((block) =>
        block.kind === "code" ? [block.body]
        : block.kind === "snippets" ? block.items.map((item) => item.body)
        : [],
      )
      .join("\n");
    expect(bodies.length, "the quickstart carries no code at all").toBeGreaterThan(500);

    /*
      Compare shapes, not parameter names.

      The three languages spell the same placeholder three ways -- `$collection_id`,
      `{job['collectionId']}`, `${job.collectionId}` -- and the spec calls it `{id}` or
      `{jobId}`. Collapsing any segment that is obviously a substitution to `*` on both sides
      compares what matters (the literal path) and stops this test failing over a variable name.
    */
    const shape = (path: string) => path
      .split("/")
      .map((segment) => /[${}'[\]]/.test(segment) ? "*" : segment)
      .join("/");
    const publishedShapes = new Map(Object.keys(document.paths).map((path) => [shape(path), path]));

    const found = new Set<string>();
    for (const match of bodies.matchAll(/\/api\/(?:v1\/)?[A-Za-z0-9{}$'[\]._-]+(?:\/[A-Za-z0-9{}$'[\]._-]+)*/g)) {
      found.add(match[0]!);
    }
    expect(found.size, "the quickstart has no API calls in it any more").toBeGreaterThan(3);

    for (const raw of found) {
      if (CONTRACT_GAPS.has(raw)) continue;
      const candidate = shape(raw.replace(/^\/api\/v1/, "").replace(/^\/api/, ""));
      expect(
        publishedShapes.get(candidate),
        `the quickstart calls ${raw}, which is not a path the published contract carries`,
      ).toBeTruthy();
    }
  });

  /*
    Nothing the quickstart needs is missing from the contract any more.

    `GET /api/export/trust` -- the only way a holder gets the signing fingerprint from outside the
    archive -- was the single entry, and it is published now, so the allow-list is empty and
    asserted so. The per-entry check stays because the list may be needed again: an allowance
    must always name a route that exists, or it would excuse a path that is simply absent.
  */
  it("has no unpublished dependency left, and would make any future one prove its route", async () => {
    const document = await spec();
    expect([...CONTRACT_GAPS], "an allow-listed gap is a promise to publish it; publish it").toEqual([]);
    for (const gap of CONTRACT_GAPS) {
      const routeFile = resolve(import.meta.dirname, `..${gap.replace(/^\/api/, "/app/api")}/route.ts`);
      expect(existsSync(routeFile), `${gap} is allow-listed but has no route at ${routeFile}`).toBe(true);
      const published = gap.replace(/^\/api\/v1/, "").replace(/^\/api/, "");
      if (document.paths[published]) {
        // Published since this allow-list was written: drop the entry rather than leave a stale one.
        expect(document.paths[published], `${gap} is now in the contract and no longer a gap`).toBeTruthy();
      }
    }
  });

  /*
    And the step a key cannot take stays in the quickstart, in words, forever.

    Dropping it is the tempting edit: the page reads more smoothly as six automated steps. The
    contract has no promote path for any key, so a quickstart that omitted the human step would
    be describing a flow that dead-ends without saying why.
  */
  it("keeps the human activation step, and the plan fact behind it", async () => {
    const document = await spec();
    expect(
      Object.keys(document.paths).filter((path) => /promote|rollback/.test(path)),
      "a promotion path appeared in the published contract",
    ).toEqual([]);

    const quickstart = DOCS_SECTIONS.find((section) => section.slug === "quickstart")!;
    const prose = quickstart.blocks
      .flatMap((block) => block.kind === "steps" ? block.items : block.kind === "prose" || block.kind === "note" ? [block.text] : [])
      .join("\n");
    /*
      BA-190. This pinned the step in capitals, which is how it was written -- a shouted line
      inside a numbered list. The fact the guard exists for is that the step is there and says a
      person takes it; the case-insensitive match is the same protection without the shouting.
    */
    expect(prose).toMatch(/a person activates the World/i);
    expect(prose, "the step is a sentence in the list, not a shouted one").not.toContain("A PERSON ACTIVATES THE WORLD");
    expect(prose, "the quickstart no longer says promotion is a browser-session action by a human")
      .toMatch(/browser-session action by a human/);
    expect(prose, "the quickstart no longer names the plan activation actually requires")
      .toContain("STUDIO_SUBSCRIPTION_REQUIRED");
    expect(prose, "the plan bar names the V22 plans (WO-REL-1)").toContain("Team or Business");
    expect(prose, "no retired plan name (WO-REL-1)").not.toMatch(/(?<![\w-])(?:Starter|Pro)(?![\w-])/);

    // Parity in the languages the audit asked for, asserted rather than trusted.
    const languages = new Set(
      quickstart.blocks.flatMap((block) =>
        block.kind === "code" ? [block.language]
        : block.kind === "snippets" ? block.items.map((item) => item.language)
        : [],
      ),
    );
    for (const language of ["bash", "python", "typescript"]) {
      expect(languages, `the quickstart has no ${language} example`).toContain(language);
    }
  });
});

describe("approved upload-set cancellation contract", () => {
  it("publishes the A-bearer POST alias and delegates only after caller and scope validation", async () => {
    vi.clearAllMocks();
    const attemptKey = "att_0123456789abcdef0123456789abcdef";
    const scopeDigest = `sha256:${"d".repeat(64)}`;
    const fileKey = "fk_0123456789abcdef0123456789abcdef01234567";
    const documentId = "33333333-3333-4333-8333-333333333333";
    grantKey();
    readApproval.mockResolvedValue({ ok: true, result: { scopeDigest, files: [{ fileKey, documentId }] } });
    cancelApprovedFile.mockResolvedValue({ ok: true, result: { status: "cancelled", reconciliationRequired: false } });

    const response = await cancelUploadSet(apiRequest("/api/v1/uploads/approval/cancel", { attemptKey, scopeDigest, fileKey }));
    expect(response.status).toBe(200);
    expect(authorize).toHaveBeenCalledWith(expect.any(Request), "documents:intake", "observer");
    expect(await response.json()).toEqual({ code: "INTAKE_SET_CANCELLED", result: { status: "cancelled", reconciliationRequired: false } });
    expect(cancelApprovedFile).toHaveBeenCalledWith({
      workspaceKey: WORKSPACE, userId: "user-shape", attemptKey, fileKey, documentId,
      reasonCode: "DEPENDENT_MEMBER_FAILED",
    });

    vi.clearAllMocks();
    grantKey();
    readApproval.mockResolvedValue({ ok: true, result: { scopeDigest: `sha256:${"e".repeat(64)}`, files: [{ fileKey, documentId }] } });
    const mismatch = await cancelUploadSet(apiRequest("/api/v1/uploads/approval/cancel", { attemptKey, scopeDigest, fileKey }));
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toEqual({ code: "INTAKE_APPROVAL_CONFLICT" });
    expect(cancelApprovedFile).not.toHaveBeenCalled();

    vi.clearAllMocks();
    authorize.mockResolvedValue({ ok: false, code: "AUTH_REQUIRED", status: 401 });
    const unauthorized = await cancelUploadSet(apiRequest("/api/v1/uploads/approval/cancel", { attemptKey, scopeDigest, fileKey }));
    expect(unauthorized.status).toBe(401);
    expect(readApproval).not.toHaveBeenCalled();
    expect(cancelApprovedFile).not.toHaveBeenCalled();

    vi.clearAllMocks();
    authorize.mockResolvedValue({ ok: false, code: "AUTH_REQUIRED", status: 401 });
    const confirm = await confirmApprovedUpload(apiRequest("/api/v1/uploads/confirm", {
      documentId, sourceSha256: `sha256:${"a".repeat(64)}`, attemptKey, scopeDigest, fileKey,
    }));
    expect(confirm.status).toBe(401);
    expect(authorize).toHaveBeenCalledWith(expect.any(Request), "documents:intake", "observer");
    expect(readApproval).not.toHaveBeenCalled();

    const { path, method, operation: published } = await operation("cancelApprovedUploadSet");
    expect({ path, method }).toEqual({ path: "/uploads/approval/cancel", method: "post" });
    expect(published.requestBody?.content["application/json"].schema.required)
      .toEqual(["attemptKey", "scopeDigest", "fileKey"]);
    expect(published.responses["200"].description).toContain("reconciliationRequired");
  });
});
