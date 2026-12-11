/*
  The retry route's handler test lives here, not next to the route, because the global
  Vitest config discovers lib/** tests and only the one compile-jobs route test by name.
  A test under app/api/compile-jobs/[jobId]/ would never run -- and a config edit to
  discover it would move the pinned vitest.config.ts blob. The handler is imported
  directly, so this still drives the route through its real code.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CompileJob } from "./compile-job-store";

const {
  authorize,
  readJob,
  enqueue,
  scopeRefusal,
} = vi.hoisted(() => ({
  authorize: vi.fn(),
  readJob: vi.fn(),
  enqueue: vi.fn(),
  scopeRefusal: vi.fn(),
}));

vi.mock("@/lib/developer-auth", () => ({ authorizeFoundationRequest: authorize }));
vi.mock("@/lib/compile-job-store", () => ({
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
