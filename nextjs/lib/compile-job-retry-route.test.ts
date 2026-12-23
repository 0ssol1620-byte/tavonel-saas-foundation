/*
  The retry route's handler test lives here, not next to the route, because the global
  Vitest config discovers lib/** tests and only the one compile-jobs route test by name.
  A test under app/api/compile-jobs/[jobId]/ would never run -- and a config edit to
  discover it would move the pinned vitest.config.ts blob. The handler is imported
  directly, so this still drives the route through its real code.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compileRerunIdempotencyKey, type CompileJob } from "./compile-job-store";

const {
  authorize,
  readJob,
  enqueue,
  scopeRefusal,
  intakeSet,
  sourceAccess,
  admitSource,
  trialCapacity,
} = vi.hoisted(() => ({
  authorize: vi.fn(),
  readJob: vi.fn(),
  enqueue: vi.fn(),
  scopeRefusal: vi.fn(),
  intakeSet: vi.fn(),
  sourceAccess: vi.fn(),
  admitSource: vi.fn(),
  trialCapacity: vi.fn(),
}));

vi.mock("@/lib/developer-auth", () => ({ authorizeFoundationRequest: authorize }));
// The leaves under admitCompile are mocked, not admitCompile: the route's real admission runs.
vi.mock("@/lib/compute-reservation", () => ({ assertFoundationIntakeCompileSet: intakeSet }));
vi.mock("@/lib/connector-source-access", () => ({ checkConnectorSourceAccessForViewer: sourceAccess }));
vi.mock("@/lib/customer-data-admission", () => ({ canAdmitCustomerSource: admitSource }));
vi.mock("@/lib/self-service-trial", () => ({ checkTrialCompileCapacity: trialCapacity }));
vi.mock("@/lib/compile-job-store", async (importOriginal) => ({
  compileIdempotencyKey: (await importOriginal<typeof import("./compile-job-store")>()).compileIdempotencyKey,
  compileRerunIdempotencyKey: (await importOriginal<typeof import("./compile-job-store")>()).compileRerunIdempotencyKey,
  readCompileJob: readJob,
  enqueueCompileJob: enqueue,
  isTerminalCompileState: (state: string) => state === "ready" || state === "failed" || state === "cancelled",
}));
vi.mock("@/lib/member-source-scope", () => ({ memberSourcesRefusal: scopeRefusal }));
vi.mock("@/lib/connector-oauth", () => ({ googleDriveViewerLinkEnabled: () => false }));

import { POST } from "../app/api/compile-jobs/[jobId]/retry/route";

const workspaceKey = "pilot-969dc192daa24119";
const userId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const jobId = "cjob-00000000000000000000000000000001";
const rerunJobId = "cjob-00000000000000000000000000000002";
const documentIds = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
];

function failedJob(overrides: Partial<CompileJob> = {}): CompileJob {
  const now = new Date().toISOString();
  return {
    jobId,
    workspaceKey,
    createdByUserId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    authorizationRevision: 3,
    documentIds,
    state: "failed",
    collectionId: null,
    errorCode: "CORE_V2_TIMEOUT",
    corpusId: null,
    batchIndex: null,
    batchCount: null,
    blocked: [],
    blockedResolution: null,
    documentsTotal: 2,
    documentsReady: 0,
    createdAt: now,
    updatedAt: now,
    settledAt: now,
    ...overrides,
  };
}

function request(contentLength = "0") {
  return new Request(`https://tavonel.test/api/compile-jobs/${jobId}/retry`, {
    method: "POST",
    headers: { "content-type": "application/json", "content-length": contentLength },
  });
}

let current: CompileJob;

beforeEach(() => {
  current = failedJob();
  authorize.mockReset().mockResolvedValue({
    ok: true,
    principal: { kind: "session", workspaceKey, userId, authorizationRevision: 17, workspaceRole: "owner", accessSource: "paid" },
  });
  readJob.mockReset().mockImplementation(async (_workspace: string, id: string) => {
    if (id === jobId) return { ok: true, value: current };
    if (id === rerunJobId) return { ok: true, value: { ...current, jobId: rerunJobId, state: "queued", errorCode: null } };
    return { ok: false, code: "COMPILE_JOB_NOT_FOUND" };
  });
  enqueue.mockReset().mockResolvedValue({ ok: true, value: { jobId: rerunJobId, state: "queued", created: true } });
  scopeRefusal.mockReset().mockResolvedValue(null);
  intakeSet.mockReset().mockResolvedValue({ ok: true });
  sourceAccess.mockReset().mockResolvedValue({ ok: true });
  admitSource.mockReset().mockResolvedValue(true);
  trialCapacity.mockReset().mockResolvedValue({ ok: true, allowed: true });
});

describe("POST /compile-jobs/[jobId]/retry", () => {
  it("retries a failed job with a transient code, under the caller's identity", async () => {
    const response = await POST(request(), { params: Promise.resolve({ jobId }) });
    expect(response.status).toBe(202);
    expect(enqueue).toHaveBeenCalledWith({
      workspaceKey,
      createdByUserId: userId,
      authorizationRevision: 17,
      connectorViewerEnabled: false,
      documentIds,
      rerunOfJobId: jobId,
    });
    const body = await response.json() as { code: string; retriedFrom: string; created: boolean; documentIds: string[]; job: { jobId: string } };
    expect(body.code).toBe("OK");
    expect(body.retriedFrom).toBe(jobId);
    expect(body.created).toBe(true);
    expect(body.documentIds).toEqual(documentIds);
    expect(body.job.jobId).toBe(rerunJobId);
  });

  it("returns the existing rerun when the button is pressed twice", async () => {
    enqueue.mockResolvedValue({ ok: true, value: { jobId: rerunJobId, state: "queued", created: false } });
    const response = await POST(request(), { params: Promise.resolve({ jobId }) });
    expect(response.status).toBe(202);
    expect(enqueue).toHaveBeenCalledTimes(1);
    const body = await response.json() as { created: boolean; job: { jobId: string } };
    expect(body.created).toBe(false);
    expect(body.job.jobId).toBe(rerunJobId);
  });

  it("refuses a job that has not failed", async () => {
    current = failedJob({ state: "structuring", errorCode: null });
    const response = await POST(request(), { params: Promise.resolve({ jobId }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "COMPILE_JOB_NOT_FAILED", state: "structuring" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses a job whose result stands", async () => {
    current = failedJob({ state: "ready", errorCode: null });
    const response = await POST(request(), { params: Promise.resolve({ jobId }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "COMPILE_JOB_ALREADY_SETTLED", state: "ready" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses a failure no retry can change", async () => {
    current = failedJob({ errorCode: "CORE_V2_REJECTED" });
    const response = await POST(request(), { params: Promise.resolve({ jobId }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "COMPILE_JOB_NOT_RETRYABLE", errorCode: "CORE_V2_REJECTED" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("retries only the ready subset when the blocked decision expired", async () => {
    current = failedJob({
      errorCode: "BLOCKED_DECISION_EXPIRED",
      blocked: [{ documentId: documentIds[1]!, kind: "input", reason: "READING_NEEDS_OPERATOR_REVIEW" }],
    });
    const response = await POST(request(), { params: Promise.resolve({ jobId }) });
    expect(response.status).toBe(202);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({
      documentIds: [documentIds[0]],
      rerunOfJobId: jobId,
    }));
    const body = await response.json() as { documentIds: string[] };
    expect(body.documentIds).toEqual([documentIds[0]]);
  });

  it("refuses when the expired decision blocked every document", async () => {
    current = failedJob({
      errorCode: "BLOCKED_DECISION_EXPIRED",
      blocked: documentIds.map((documentId) => ({ documentId, kind: "input" as const, reason: "READING_NEEDS_OPERATOR_REVIEW" })),
    });
    const response = await POST(request(), { params: Promise.resolve({ jobId }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "COMPILE_JOB_NOT_RETRYABLE", errorCode: "BLOCKED_DECISION_EXPIRED" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses a corpus part, whose slot is held by the settled run", async () => {
    current = failedJob({ corpusId: "ccorpus-00000000000000000000000000000001", batchIndex: 0, batchCount: 2 });
    const response = await POST(request(), { params: Promise.resolve({ jobId }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "COMPILE_JOB_NOT_RETRYABLE" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses a global-collection job", async () => {
    current = failedJob({ compilationMode: "global_collection" });
    const response = await POST(request(), { params: Promise.resolve({ jobId }) });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "COMPILE_JOB_NOT_RETRYABLE" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("answers an unknown job as absence", async () => {
    readJob.mockResolvedValueOnce({ ok: false, code: "COMPILE_JOB_NOT_FOUND" });
    const response = await POST(request(), { params: Promise.resolve({ jobId }) });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ code: "COMPILE_JOB_NOT_FOUND" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses a member whose sources do not cover the job", async () => {
    scopeRefusal.mockResolvedValueOnce({ code: "MEMBER_SOURCE_SCOPE_DENIED", status: 403 });
    const response = await POST(request(), { params: Promise.resolve({ jobId }) });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: "MEMBER_SOURCE_SCOPE_DENIED" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses a request that is not metadata", async () => {
    const response = await POST(request("4096"), { params: Promise.resolve({ jobId }) });
    expect(response.status).toBe(415);
    expect(await response.json()).toEqual({ code: "METADATA_ONLY_ENDPOINT" });
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe("retry runs the submission admission checks (a rerun is a new compile)", () => {
  const retry = () => POST(request(), { params: Promise.resolve({ jobId }) });
  const asTrial = () => authorize.mockResolvedValue({
    ok: true,
    principal: { kind: "session", workspaceKey, userId, authorizationRevision: 17, workspaceRole: "owner", accessSource: "trial" },
  });

  it.each(["TRIAL_WORLD_LIMIT_REACHED", "TRIAL_COMPILE_ATTEMPTS_EXHAUSTED"])("trial exhausted (%s): 402, nothing enqueued", async (code) => {
    asTrial();
    trialCapacity.mockResolvedValue({ ok: true, allowed: false, code });
    const response = await retry();
    expect(response.status).toBe(402);
    expect(await response.json()).toEqual({ code });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("asks trial capacity under the rerun's identity, so the failed job's own row cannot answer for it", async () => {
    asTrial();
    expect((await retry()).status).toBe(202);
    expect(trialCapacity).toHaveBeenCalledWith(workspaceKey, userId, compileRerunIdempotencyKey(workspaceKey, documentIds, jobId));
  });

  it("unreadable trial capacity: 503, nothing enqueued", async () => {
    asTrial();
    trialCapacity.mockResolvedValue({ ok: false, code: "TRIAL_COMPILE_CHECK_FAILED" });
    expect((await retry()).status).toBe(503);
    expect(enqueue).not.toHaveBeenCalled();
  });

  // Submission has no balance check of its own; a credit refusal can only arrive from the intake set check.
  it("insufficient credits from the intake check: 402, nothing enqueued", async () => {
    intakeSet.mockResolvedValue({ ok: false, code: "GPU_CREDITS_REQUIRED", status: 402 });
    const response = await retry();
    expect(response.status).toBe(402);
    expect(await response.json()).toEqual({ code: "GPU_CREDITS_REQUIRED" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("processing approval withdrawn: 403, nothing enqueued", async () => {
    admitSource.mockResolvedValue(false);
    const response = await retry();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("connector source no longer accessible: 403, nothing enqueued", async () => {
    sourceAccess.mockResolvedValue({ ok: false, code: "CONNECTOR_SOURCE_ACCESS_DENIED" });
    expect((await retry()).status).toBe(403);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("checks the set that will actually be compiled, and a paid caller is not asked about trial capacity", async () => {
    current = failedJob({
      errorCode: "BLOCKED_DECISION_EXPIRED",
      blocked: [{ documentId: documentIds[1]!, kind: "input", reason: "READING_NEEDS_OPERATOR_REVIEW" }],
    });
    expect((await retry()).status).toBe(202);
    expect(intakeSet).toHaveBeenCalledWith({ workspaceKey, userId, documentIds: [documentIds[0]] });
    expect(sourceAccess).toHaveBeenCalledWith(workspaceKey, [documentIds[0]], userId);
    expect(trialCapacity).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});

describe("retry of a job created from an approved plan (the rerun would sit outside the ledger, with no cap)", () => {
  const retry = () => POST(request(), { params: Promise.resolve({ jobId }) });
  afterEach(() => vi.unstubAllEnvs());

  it("ledger enforced: 409 COMPILE_JOB_APPROVED_PLAN_REQUIRED, nothing enqueued", async () => {
    vi.stubEnv("TAVONEL_COMPILE_LEDGER_MODE", "enforce");
    current = failedJob({ approvedPlan: true });
    const response = await retry();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: "COMPILE_JOB_APPROVED_PLAN_REQUIRED" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("ledger enforced: a web UI job is retried as before", async () => {
    vi.stubEnv("TAVONEL_COMPILE_LEDGER_MODE", "enforce");
    expect((await retry()).status).toBe(202);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("ledger off or shadow: unchanged", async () => {
    for (const value of ["off", "shadow"]) {
      vi.stubEnv("TAVONEL_COMPILE_LEDGER_MODE", value);
      current = failedJob({ approvedPlan: true });
      expect((await retry()).status, value).toBe(202);
    }
  });
});

describe("retry of a cancelled job", () => {
  const retry = () => POST(request(), { params: Promise.resolve({ jobId }) });
  const cancelledAt = (msAgo: number, overrides: Partial<CompileJob> = {}) =>
    failedJob({ state: "cancelled", errorCode: null, settledAt: new Date(Date.now() - msAgo).toISOString(), ...overrides });
  afterEach(() => vi.unstubAllEnvs());

  it("enqueues a rerun of the whole set, following the cancelled job", async () => {
    current = cancelledAt(120_000);
    expect((await retry()).status).toBe(202);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ documentIds, rerunOfJobId: jobId }));
  });

  it.each([0, 59_000])("waits while the stopped run may still be in flight (%i ms after cancel)", async (msAgo) => {
    current = cancelledAt(msAgo);
    const response = await retry();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: "COMPILE_JOB_CANCEL_SETTLING", state: "cancelled" });
    expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("waits when the settle time cannot be read", async () => {
    current = failedJob({ state: "cancelled", errorCode: null, settledAt: null });
    expect((await retry()).status).toBe(409);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([
    { corpusId: "ccorpus-00000000000000000000000000000001", batchIndex: 0, batchCount: 2 },
    { compilationMode: "global_collection" as const },
  ])("still refuses a corpus part or global collection (%o)", async (overrides) => {
    current = cancelledAt(120_000, overrides);
    const response = await retry();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "COMPILE_JOB_NOT_RETRYABLE", state: "cancelled" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("runs the submission admission checks", async () => {
    current = cancelledAt(120_000);
    admitSource.mockResolvedValue(false);
    expect((await retry()).status).toBe(403);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("ledger enforced: a cancelled web UI job is rerun, a cancelled approved-plan job is not", async () => {
    vi.stubEnv("TAVONEL_COMPILE_LEDGER_MODE", "enforce");
    current = cancelledAt(120_000, { approvedPlan: true });
    const response = await retry();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ code: "COMPILE_JOB_APPROVED_PLAN_REQUIRED" });
    expect(enqueue).not.toHaveBeenCalled();
    current = cancelledAt(120_000);
    expect((await retry()).status).toBe(202);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});
