import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CompileJob, CompileJobResult, CompileState } from "./compile-job-store";
import type { runCollectionCompile } from "./collection-compile-run";
import type { authorizeCompileJobSourceAccess } from "./compile-job-authority";
import type { listImmutableWorkspaceObjects } from "./r2-objects";

/*
  What the worker must never do on its own.

  Every case here is a decision that belongs to the customer or to another worker, and the
  failure mode in each is the same shape: the compile appears to succeed while quietly having
  done something nobody asked for. A World missing four documents nobody was told about; two
  compiles of one submission; a cancelled job that finished anyway.
*/

// Typed as the store's own result so a case can hand the worker a refusal as well as a success.
const advance = vi.fn(async (_input?: { jobId?: string }): Promise<CompileJobResult<{ state: CompileState; changed: boolean }>> => ({
  ok: true as const,
  value: { state: "reading" as CompileState, changed: true },
}));
const runCompile = vi.fn<(...args: Parameters<typeof runCollectionCompile>) => Promise<unknown>>();
const listObjects = vi.fn<(...args: Parameters<typeof listImmutableWorkspaceObjects>) => Promise<unknown>>();
const jobAuthority = vi.fn<(...args: Parameters<typeof authorizeCompileJobSourceAccess>) => Promise<unknown>>(async () => ({ ok: true }));
const authorityEnabled = vi.fn(() => false);
type SourceClassificationInput = { workspaceKey: string; documentIds: readonly string[] };
const classifySources = vi.fn<(...args: [SourceClassificationInput]) => Promise<{ ok: true; scope: "direct_upload" | "connector" } | { ok: false; code: string }>>(async () => ({ ok: true, scope: "direct_upload" }));
const group = vi.fn();
const countDeferrals = vi.fn(async (): Promise<CompileJobResult<number>> => ({ ok: true, value: 0 }));
const recordDeferral = vi.fn(
  async (_input: { attempt: number }): Promise<CompileJobResult<{ recorded: true }>> =>
    ({ ok: true, value: { recorded: true } }),
);
const recordSizeLimit = vi.fn(
  async (_input: { reason: string; sizeLimit: Record<string, unknown> }): Promise<CompileJobResult<{ recorded: true }>> =>
    ({ ok: true, value: { recorded: true } }),
);
const recordCoreReason = vi.fn(
  async (_input: { code: string; coreReason: { class: string; chars: number; sha256: string } }): Promise<CompileJobResult<{ recorded: true }>> =>
    ({ ok: true, value: { recorded: true } }),
);

const stallJobs = vi.fn(async (): Promise<CompileJobResult<CompileJob[]>> => ({ ok: true, value: [] }));
const openJobs = vi.fn(async (): Promise<CompileJobResult<CompileJob[]>> => ({ ok: true, value: [] }));
const claimLease = vi.fn(async (_input: { job: CompileJob }): Promise<CompileJobResult<{ claimed: boolean }>> =>
  ({ ok: true, value: { claimed: true } }));

vi.mock("./compile-job-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./compile-job-store")>();
  return {
    ...actual,
    advanceCompileJob: advance,
    claimCompileJobLease: claimLease,
    readOpenCompileJobs: openJobs,
    readStallBlockedCompileJobs: stallJobs,
    countCompileJobDeferrals: countDeferrals,
    recordCompileJobDeferral: recordDeferral,
    recordCompileJobSizeLimit: recordSizeLimit,
    recordCompileJobCoreReason: recordCoreReason,
  };
});
vi.mock("./collection-compile-run", () => ({
  runCollectionCompile: (...args: Parameters<typeof runCollectionCompile>) => runCompile(...args),
  isCompileWaitingOnReading: (code: string) => code === "OCR_NOT_READY" || code === "SOURCE_VERSION_CHANGED" || code === "OCR_RESULT_UNREADABLE",
}));
vi.mock("./r2-objects", () => ({ listImmutableWorkspaceObjects: (...args: Parameters<typeof listImmutableWorkspaceObjects>) => listObjects(...args) }));
vi.mock("./compile-job-authority", () => ({ authorizeCompileJobSourceAccess: (...args: Parameters<typeof authorizeCompileJobSourceAccess>) => jobAuthority(...args), classifyCompileJobSources: (input: SourceClassificationInput) => classifySources(input), compileJobAuthorityEnabled: () => authorityEnabled() }));
vi.mock("./r2-synthetic-canary", () => ({ readR2SignerEnv: () => ({ bucket: "test" }) }));
vi.mock("./immutable-keys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./immutable-keys")>();
  return { ...actual, groupImmutableDocuments: (...args: unknown[]) => group(...args) };
});

/*
  Imported after the mocks are built, and that is not a style choice: a value import of a module
  `vi.mock` replaces is evaluated together with the hoisted factory, before the `const`s the
  factory closes over exist, and the file fails to load at all. The two lists read here are the
  real ones -- the factory spreads the actual module -- so reading them late is what makes them
  readable.
*/
const { immutableWorkspacePrefix } = await import("./immutable-keys");
const { recheckStalledCompileJobs, runCompileJobBatch, runCompileJobTurn, DIGEST_MIGRATION_NOT_APPLIED, COMPILE_BATCH_SCAN_WINDOW, interleaveByWorkspace, MAX_RELEASE_GATE_DEFERRALS } =
  await import("./compile-job-worker");
const { RESTING_COMPILE_STATES, SCHEDULER_EXCLUDED_STATES } = await import("./compile-job-store");
const { CORE_CLIENT_TIMEOUT_MS } = await import("./execution-budget");

const DOCUMENT = (id: string, state: "ocr_ready" | "sanitized" | "operator_review") => ({
  documentId: id,
  versionKey: "a".repeat(32),
  sanitizedKey: `k/${id}/sanitized.pdf`,
  sanitizedSize: 10,
  ocrJsonKey: state === "ocr_ready" ? `k/${id}/ocr.json` : null,
  ocrJsonSize: state === "ocr_ready" ? 10 : null,
  hasOcrJson: state === "ocr_ready",
  cdrReceiptKey: null,
  ocrReviewKey: state === "operator_review" ? `k/${id}/ocr-review.json` : null,
  processingState: state,
});

function job(overrides: Partial<CompileJob> = {}): CompileJob {
  const now = new Date().toISOString();
  return {
    jobId: "cjob-00000000000000000000000000000001",
    workspaceKey: "pilot-alpha",
    createdByUserId: "00000000-0000-4000-8000-000000000001",
    authorizationRevision: 1,
    documentIds: ["doc-a", "doc-b"],
    state: "reading",
    collectionId: null,
    errorCode: null,
    corpusId: null,
    batchIndex: null,
    batchCount: null,
    blocked: [],
    blockedResolution: null,
    documentsTotal: 2,
    documentsReady: 0,
    createdAt: now,
    updatedAt: now,
    settledAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  advance.mockReset().mockResolvedValue({
    ok: true as const,
    value: { state: "reading" as CompileState, changed: true },
  });
  runCompile.mockReset();
  claimLease.mockReset().mockResolvedValue({ ok: true, value: { claimed: true } });
  listObjects.mockReset();
  jobAuthority.mockReset().mockResolvedValue({ ok: true });
  authorityEnabled.mockReset().mockReturnValue(false);
  classifySources.mockReset().mockResolvedValue({ ok: true, scope: "direct_upload" });
  group.mockReset();
  countDeferrals.mockReset();
  recordDeferral.mockReset();
  openJobs.mockReset();
  openJobs.mockResolvedValue({ ok: true, value: [] });
  listObjects.mockResolvedValue({ ok: true, objects: [] });
  countDeferrals.mockResolvedValue({ ok: true, value: 0 });
  recordDeferral.mockResolvedValue({ ok: true, value: { recorded: true } });
  recordSizeLimit.mockReset().mockResolvedValue({ ok: true, value: { recorded: true } });
  recordCoreReason.mockReset().mockResolvedValue({ ok: true, value: { recorded: true } });
});

describe("the durable compile worker", () => {
  it("preserves a legacy direct-upload job with no actor revision when the mode is off", async () => {
    group.mockReturnValue([]);
    const turn = await runCompileJobTurn(job({ createdByUserId: null, authorizationRevision: null }));
    expect(turn.note).toBe("waiting");
    expect(listObjects).toHaveBeenCalled();
    expect(jobAuthority).not.toHaveBeenCalled();
    expect(classifySources).toHaveBeenCalledWith({ workspaceKey: "pilot-alpha", documentIds: ["doc-a", "doc-b"] });
  });

  it("retries source-classification outages while keeping the job unread", async () => {
    classifySources.mockResolvedValueOnce({ ok: false, code: "COMPILE_JOB_AUTHORITY_UNAVAILABLE" });
    group.mockReturnValue([]);
    const queued = job({ createdByUserId: null, authorizationRevision: null });
    const first = await runCompileJobTurn(queued);
    expect(first).toMatchObject({ note: "waiting", state: queued.state });
    expect(listObjects).not.toHaveBeenCalled();
    expect(recordDeferral).toHaveBeenCalledWith(expect.objectContaining({
      reason: "COMPILE_SOURCE_AUTHORITY_UNAVAILABLE", attempt: 1,
    }));
    const second = await runCompileJobTurn(queued);
    expect(second.note).toBe("waiting");
    expect(listObjects).toHaveBeenCalledTimes(1);
  });

  it("denies connector jobs in default-off mode without falling back to their creator", async () => {
    classifySources.mockResolvedValueOnce({ ok: true, scope: "connector" });
    const turn = await runCompileJobTurn(job());
    expect(turn).toMatchObject({ note: "failed", state: "failed" });
    expect(listObjects).not.toHaveBeenCalled();
    expect(jobAuthority).not.toHaveBeenCalled();
    expect(advance).toHaveBeenCalledWith(expect.objectContaining({ errorCode: "COMPILE_SOURCE_AUTHORITY_DISABLED" }));
  });

  it("W1-A3: pages the operations receiver when a job settles failed, naming the job and its code", async () => {
    const { resetOperationsAlertDelivery } = await import("./operations-p0");
    resetOperationsAlertDelivery();
    vi.stubEnv("OPERATIONS_ALERT_WEBHOOK_URL", "https://hooks.example.test/T/B/X");
    const post = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", post);
    try {
      classifySources.mockResolvedValueOnce({ ok: true, scope: "connector" });
      const turn = await runCompileJobTurn(job());
      expect(turn).toMatchObject({ note: "failed", errorCode: "COMPILE_SOURCE_AUTHORITY_DISABLED" });
      expect(post).toHaveBeenCalledTimes(1);
      const body = JSON.parse(String((post.mock.calls[0] as unknown as [string, RequestInit])[1].body));
      expect(body.summary).toContain("cjob-00000000000000000000000000000001");
      expect(body.summary).toContain("COMPILE_SOURCE_AUTHORITY_DISABLED");
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("W1-A3: pages nothing when the store refuses the failed write -- the dead letter is paged once it is durable", async () => {
    const { resetOperationsAlertDelivery } = await import("./operations-p0");
    resetOperationsAlertDelivery();
    vi.stubEnv("OPERATIONS_ALERT_WEBHOOK_URL", "https://hooks.example.test/T/B/X");
    const post = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", post);
    try {
      classifySources.mockResolvedValueOnce({ ok: true, scope: "connector" });
      advance.mockResolvedValueOnce({ ok: false, code: "COMPILE_JOB_STORE_WRITE_FAILED" } as never);
      const turn = await runCompileJobTurn(job());
      expect(turn).toMatchObject({ note: "waiting", retryable: true });
      expect(post).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("W1-A3: pages a document that never arrived once, on the turn that first blocks it", async () => {
    const { resetOperationsAlertDelivery } = await import("./operations-p0");
    resetOperationsAlertDelivery();
    vi.stubEnv("OPERATIONS_ALERT_WEBHOOK_URL", "https://hooks.example.test/T/B/X");
    const post = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", post);
    try {
      group.mockReturnValue([]);
      const stale = job({ createdAt: new Date(Date.now() - 20 * 60_000).toISOString() });
      const turn = await runCompileJobTurn(stale);
      expect(turn.blocked.map((entry) => entry.reason)).toEqual(["DOCUMENT_NEVER_ARRIVED", "DOCUMENT_NEVER_ARRIVED"]);
      expect(post).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String((post.mock.calls[0] as unknown as [string, RequestInit])[1].body)).summary)
        .toContain("2 document(s) never arrived");
      await runCompileJobTurn({ ...stale, blocked: turn.blocked });
      expect(post).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("fails legacy jobs before listing any workspace objects when the mode is enabled", async () => {
    authorityEnabled.mockReturnValue(true);
    const turn = await runCompileJobTurn(job({ createdByUserId: null, authorizationRevision: null }));
    expect(turn).toMatchObject({ note: "failed", state: "failed" });
    expect(listObjects).not.toHaveBeenCalled();
    expect(advance).toHaveBeenCalledWith(expect.objectContaining({ errorCode: "COMPILE_SOURCE_AUTHORITY_MISSING" }));
  });

  it("retries an authority-store outage, then authorizes the same job after recovery", async () => {
    authorityEnabled.mockReturnValue(true);
    jobAuthority.mockResolvedValueOnce({ ok: false, code: "COMPILE_JOB_AUTHORITY_UNAVAILABLE" })
      .mockResolvedValueOnce({ ok: true });
    group.mockReturnValue([]);
    const queued = job();
    const first = await runCompileJobTurn(queued);
    expect(first).toMatchObject({ note: "waiting", state: queued.state });
    expect(listObjects).not.toHaveBeenCalled();
    expect(recordDeferral).toHaveBeenCalledWith(expect.objectContaining({
      job: queued, reason: "COMPILE_SOURCE_AUTHORITY_UNAVAILABLE", attempt: 1,
    }));

    const second = await runCompileJobTurn(queued);
    expect(second.note).toBe("waiting");
    expect((jobAuthority.mock.calls as Array<[{ jobId: string }]>).map(([input]) => input.jobId)).toEqual([queued.jobId, queued.jobId]);
    expect(listObjects).toHaveBeenCalledTimes(1);
  });

  it("attempts the queue timestamp update when deferral-event recording fails", async () => {
    classifySources.mockResolvedValueOnce({ ok: false, code: "COMPILE_JOB_AUTHORITY_UNAVAILABLE" });
    recordDeferral.mockResolvedValueOnce({ ok: false, code: "COMPILE_JOB_STORE_WRITE_FAILED" });
    const turn = await runCompileJobTurn(job());
    expect(turn).toMatchObject({ note: "waiting", retryable: true });
    expect(recordDeferral).toHaveBeenCalledTimes(1);
    expect(advance).toHaveBeenCalledWith(expect.objectContaining({ state: "reading" }));
    expect(listObjects).not.toHaveBeenCalled();
  });

  it("checks a failed queue timestamp update and reports no persisted backoff", async () => {
    authorityEnabled.mockReturnValue(true);
    jobAuthority.mockResolvedValueOnce({ ok: false, code: "COMPILE_JOB_AUTHORITY_UNAVAILABLE" });
    advance.mockResolvedValueOnce({ ok: false, code: "COMPILE_JOB_STORE_WRITE_FAILED" });
    const turn = await runCompileJobTurn(job());
    expect(turn).toMatchObject({ note: "waiting", retryable: true });
    expect(recordDeferral).toHaveBeenCalledTimes(1);
    expect(advance).toHaveBeenCalledTimes(1);
    expect(listObjects).not.toHaveBeenCalled();
  });

  it("settles only after bounded authority-unavailable retries are exhausted", async () => {
    authorityEnabled.mockReturnValue(true);
    jobAuthority.mockResolvedValue({ ok: false, code: "COMPILE_JOB_AUTHORITY_UNAVAILABLE" });
    let deferrals = 0;
    countDeferrals.mockImplementation(async () => ({ ok: true, value: deferrals }));
    recordDeferral.mockImplementation(async (input) => {
      deferrals = input.attempt;
      return { ok: true, value: { recorded: true } };
    });
    let turn: Awaited<ReturnType<typeof runCompileJobTurn>> | undefined;
    for (let index = 0; index < 11; index += 1) turn = await runCompileJobTurn(job());
    expect(turn).toMatchObject({ note: "failed", state: "failed" });
    expect(recordDeferral).toHaveBeenCalledTimes(10);
    expect(listObjects).not.toHaveBeenCalled();
    expect(advance).toHaveBeenCalledWith(expect.objectContaining({
      state: "failed", errorCode: "COMPILE_SOURCE_AUTHORITY_UNAVAILABLE",
    }));
  });

  it("fails closed when the job-keyed authorization check denies", async () => {
    authorityEnabled.mockReturnValue(true);
    jobAuthority.mockResolvedValueOnce({ ok: false, code: "COMPILE_JOB_AUTHORITY_DENIED" });
    const turn = await runCompileJobTurn(job());
    expect(turn).toMatchObject({ note: "failed", state: "failed" });
    expect(listObjects).not.toHaveBeenCalled();
    expect(advance).toHaveBeenCalledWith(expect.objectContaining({ errorCode: "COMPILE_SOURCE_AUTHORITY_REVOKED" }));
    expect(countDeferrals).not.toHaveBeenCalled();
    expect(recordDeferral).not.toHaveBeenCalled();
  });
  it("keeps a revoked job blocked and retryable if terminal settlement cannot be written", async () => {
    authorityEnabled.mockReturnValue(true);
    jobAuthority.mockResolvedValueOnce({ ok: false, code: "COMPILE_JOB_AUTHORITY_DENIED" });
    advance.mockResolvedValueOnce({ ok: false, code: "COMPILE_JOB_STORE_WRITE_FAILED" });
    const turn = await runCompileJobTurn(job());
    expect(turn).toMatchObject({ note: "waiting", retryable: true });
    expect(listObjects).not.toHaveBeenCalled();
    expect(countDeferrals).not.toHaveBeenCalled();
    expect(recordDeferral).not.toHaveBeenCalled();
  });

  it("waits rather than compiling a partial set", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "sanitized")]);
    const turn = await runCompileJobTurn(job());
    expect(turn.note).toBe("waiting");
    expect(turn.documentsReady).toBe(1);
    expect(runCompile).not.toHaveBeenCalled();
  });

  it("stops on a blocker and refuses to decide for the customer", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "operator_review")]);
    const turn = await runCompileJobTurn(job());
    expect(turn.note).toBe("blocked");
    expect(turn.blocked).toEqual([{ documentId: "doc-b", kind: "input", reason: "READING_NEEDS_OPERATOR_REVIEW" }]);
    // The one document that read cleanly is NOT compiled. Someone has to say so first.
    expect(runCompile).not.toHaveBeenCalled();
  });

  it("F1: puts an operator-review blocker straight back after retry_eligible cleared it, because nothing reads it again", async () => {
    // retry_eligible (0038:393-410) empties `blocked` and leaves the resolution null. The review
    // result is immutable, so the next turn classifies the same file the same way. The panel
    // therefore does not offer Retry for this reason (compile-job-panel.test.ts).
    group.mockReturnValue([DOCUMENT("doc-a", "operator_review")]);
    const turn = await runCompileJobTurn(job({ documentIds: ["doc-a"], documentsTotal: 1, blocked: [], blockedResolution: null }));
    expect(turn.note).toBe("blocked");
    expect(turn.blocked).toEqual([{ documentId: "doc-a", kind: "input", reason: "READING_NEEDS_OPERATOR_REVIEW" }]);
    expect(runCompile).not.toHaveBeenCalled();
  });

  it("compiles only what read cleanly once the customer has said to continue", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "operator_review")]);
    runCompile.mockResolvedValue({
      ok: true,
      status: 200,
      payload: { collectionId: "collection-" + "b".repeat(32), lifecycle: "candidate" },
    });
    const turn = await runCompileJobTurn(job({
      blocked: [{ documentId: "doc-b", kind: "input", reason: "READING_NEEDS_OPERATOR_REVIEW" }],
      blockedResolution: "continue",
    }));
    expect(turn.note).toBe("compiled");
    expect(turn.state).toBe("ready");
    expect(runCompile).toHaveBeenCalledWith("pilot-alpha", ["doc-a"], undefined, "cjob-00000000000000000000000000000001",
      { userId: "00000000-0000-4000-8000-000000000001", provenance: "durable_job", authorizationRevision: 1 }, undefined,
      // The blockers reach the compile for the router shadow only (WO-RTR-GAPS-1); the compile does not read them.
      [{ documentId: "doc-b", kind: "input", reason: "READING_NEEDS_OPERATOR_REVIEW" }]);
  });

    it("blocks the job on the defective document instead of failing the whole batch", async () => {
      group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
      runCompile.mockResolvedValue({ ok: false, status: 422, code: "COMPILE_DOCUMENT_DEFECTS",
        payload: { defects: [{ documentId: "doc-b", code: "OCR_BINDING_INVALID" }] } });
      const turn = await runCompileJobTurn(job());
      expect(turn.note).toBe("blocked");
      expect(turn.state).toBe("structuring");
      expect(turn.blocked).toEqual([{ documentId: "doc-b", kind: "input", reason: "OCR_BINDING_INVALID" }]);
      expect(turn.documentsReady).toBe(1);
      expect(recordSizeLimit).not.toHaveBeenCalled();
      expect(advance).toHaveBeenCalledWith(expect.objectContaining({
        state: "structuring",
        documentsReady: 1,
        blocked: [{ documentId: "doc-b", kind: "input", reason: "OCR_BINDING_INVALID" }],
      }));
      expect(advance).not.toHaveBeenCalledWith(expect.objectContaining({ state: "failed" }));
    });

    it("records the size event for a size defect before blocking on it", async () => {
      group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
      const sizeLimit = { object: "compile-input", bytes: 25 * 1024 * 1024, bound: 24 * 1024 * 1024, documentId: "doc-b" };
      runCompile.mockResolvedValue({ ok: false, status: 422, code: "COMPILE_DOCUMENT_DEFECTS",
        payload: { defects: [{ documentId: "doc-b", code: "JSON_TOO_LARGE", sizeLimit }] } });
      const turn = await runCompileJobTurn(job());
      expect(turn.note).toBe("blocked");
      expect(turn.blocked).toEqual([{ documentId: "doc-b", kind: "input", reason: "JSON_TOO_LARGE" }]);
      expect(recordSizeLimit).toHaveBeenCalledWith(expect.objectContaining({ reason: "JSON_TOO_LARGE", sizeLimit, state: "structuring" }));
      expect(recordSizeLimit.mock.invocationCallOrder[0]).toBeLessThan(advance.mock.invocationCallOrder.at(-1)!);
      expect(advance).not.toHaveBeenCalledWith(expect.objectContaining({ state: "failed" }));
    });

  it("names the object and its bytes in a job event before failing on JSON_TOO_LARGE", async () => {
    // cjob-1e8b7a0e (2026-11-04) failed with only the code; nothing said what was too large.
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    const sizeLimit = { object: "candidate-world.json", bytes: 32 * 1024 * 1024 + 1, bound: 32 * 1024 * 1024 };
    runCompile.mockResolvedValue({ ok: false, status: 503, code: "JSON_TOO_LARGE", payload: { sizeLimit } });
    const turn = await runCompileJobTurn(job());
    expect(turn.note).toBe("failed");
    expect(recordSizeLimit).toHaveBeenCalledWith(expect.objectContaining({ reason: "JSON_TOO_LARGE", sizeLimit, state: "structuring" }));
    expect(advance).toHaveBeenLastCalledWith(expect.objectContaining({ state: "failed", errorCode: "JSON_TOO_LARGE" }));
    expect(recordSizeLimit.mock.invocationCallOrder[0]).toBeLessThan(advance.mock.invocationCallOrder.at(-1)!);
  });

  it("records what is kept of Core's refusal reason before failing a 422, logs only class, length and hash, and does not retry", async () => {
    // 2026-12-15 02:05Z: cand-050 source 57db9378 was refused and the reason was dropped.
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const coreReason = { class: "unreadable turtle line", chars: 95, sha256: "0123456789ab" };
    runCompile.mockResolvedValue({ ok: false, status: 503, code: "CORE_COMPILE_REJECTED", payload: {}, coreReason });
    const turn = await runCompileJobTurn(job());
    expect(turn.note).toBe("failed");
    expect(recordCoreReason).toHaveBeenCalledWith(expect.objectContaining({ code: "CORE_COMPILE_REJECTED", coreReason, state: "structuring" }));
    expect(recordCoreReason.mock.invocationCallOrder[0]).toBeLessThan(advance.mock.invocationCallOrder.at(-1)!);
    expect(advance).toHaveBeenLastCalledWith(expect.objectContaining({ state: "failed", errorCode: "CORE_COMPILE_REJECTED" }));
    expect(recordDeferral).not.toHaveBeenCalled();
    expect(warned).toHaveBeenCalledOnce();
    expect(JSON.parse(String(warned.mock.calls[0]![0]))).toEqual({ event: "core_compile_refused", jobId: job().jobId,
      code: "CORE_COMPILE_REJECTED", reasonClass: "unreadable turtle line", reasonChars: 95, reasonSha256: "0123456789ab" });
    warned.mockRestore();
  });

  it("logs the enumerated token, never Core's text, when the digest carries one", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    const coreReason = { class: "validation error for CanonicalKnowledgeModel", chars: 284, sha256: "e16d1dc279b0", token: "GRAPH_OBJECT_IDS_NOT_UNIQUE" as const };
    runCompile.mockResolvedValue({ ok: false, status: 503, code: "CORE_COMPILE_REJECTED", payload: {}, coreReason });
    await runCompileJobTurn(job());
    expect(recordCoreReason).toHaveBeenCalledWith(expect.objectContaining({ coreReason }));
    expect(JSON.parse(String(warned.mock.calls[0]![0]))).toEqual({ event: "core_compile_refused", jobId: job().jobId, code: "CORE_COMPILE_REJECTED",
      reasonClass: "validation error for CanonicalKnowledgeModel", reasonChars: 284, reasonSha256: "e16d1dc279b0", reasonToken: "GRAPH_OBJECT_IDS_NOT_UNIQUE" });
    warned.mockRestore();
  });

  it("still settles failed when the reason row cannot be written", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    recordCoreReason.mockResolvedValue({ ok: false, code: "COMPILE_JOB_STORE_WRITE_FAILED" });
    runCompile.mockResolvedValue({ ok: false, status: 503, code: "CORE_COMPILE_REJECTED", payload: {},
      coreReason: { class: "unclassified", chars: 12, sha256: "ab".repeat(6) } });
    expect((await runCompileJobTurn(job())).note).toBe("failed");
    expect(advance).toHaveBeenLastCalledWith(expect.objectContaining({ state: "failed", errorCode: "CORE_COMPILE_REJECTED" }));
    warned.mockRestore();
  });

  it("writes no reason event and no log line when Core gave none", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    runCompile.mockResolvedValue({ ok: false, status: 503, code: "CORE_COMPILE_REJECTED", payload: {} });
    const turn = await runCompileJobTurn(job());
    expect(turn.note).toBe("failed");
    expect(recordCoreReason).not.toHaveBeenCalled();
    expect(warned).not.toHaveBeenCalled();
    expect(advance).toHaveBeenLastCalledWith(expect.objectContaining({ state: "failed", errorCode: "CORE_COMPILE_REJECTED" }));
    warned.mockRestore();
  });

  it("defers a Core timeout for a later turn instead of failing the job, and writes no size event", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    runCompile.mockResolvedValue({ ok: false, status: 503, code: "CORE_V2_TIMEOUT", payload: {} });
    const turn = await runCompileJobTurn(job());
    expect(turn.note).toBe("waiting");
    expect(recordSizeLimit).not.toHaveBeenCalled();
    expect(recordDeferral).toHaveBeenCalledWith(expect.objectContaining({
      reason: "COMPILE_CORE_RETRY", attempt: 1, code: "CORE_V2_TIMEOUT",
    }));
    expect(advance).toHaveBeenLastCalledWith(expect.objectContaining({ state: "structuring" }));
    expect(advance).not.toHaveBeenCalledWith(expect.objectContaining({ state: "failed" }));
  });

  it("retries a transient Core failure, then compiles on the next turn", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    runCompile
      .mockResolvedValueOnce({ ok: false, status: 503, code: "CORE_V2_TIMEOUT", payload: {} })
      .mockResolvedValue({
        ok: true,
        status: 200,
        payload: { collectionId: "collection-" + "b".repeat(32), lifecycle: "candidate" },
      });
    const first = await runCompileJobTurn(job());
    expect(first.note).toBe("waiting");
    expect(recordDeferral).toHaveBeenCalledWith(expect.objectContaining({
      reason: "COMPILE_CORE_RETRY", attempt: 1, code: "CORE_V2_TIMEOUT",
    }));
    const second = await runCompileJobTurn(job());
    expect(second.note).toBe("compiled");
    expect(runCompile).toHaveBeenCalledTimes(2);
  });

  it("shares one retry bound across transient codes and settles with the code that ended the last attempt", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    let deferrals = 2;
    countDeferrals.mockImplementation(async () => ({ ok: true, value: deferrals }));
    recordDeferral.mockImplementation(async (input) => {
      deferrals = input.attempt;
      return { ok: true, value: { recorded: true } };
    });
    runCompile.mockResolvedValue({ ok: false, status: 503, code: "CORE_V2_UNAVAILABLE", payload: {} });
    const third = await runCompileJobTurn(job());
    expect(third.note).toBe("waiting");
    expect(recordDeferral).toHaveBeenCalledWith(expect.objectContaining({
      reason: "COMPILE_CORE_RETRY", attempt: 3, code: "CORE_V2_UNAVAILABLE",
    }));
    runCompile.mockResolvedValue({ ok: false, status: 503, code: "PUT_FAILED", payload: {} });
    const fourth = await runCompileJobTurn(job());
    expect(fourth.note).toBe("failed");
    expect(recordDeferral).toHaveBeenCalledTimes(1);
    expect(advance).toHaveBeenLastCalledWith(expect.objectContaining({ state: "failed", errorCode: "PUT_FAILED" }));
  });

  it("does not retry a deterministic Core rejection or a 4xx answer", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    runCompile.mockResolvedValue({ ok: false, status: 422, code: "CORE_V2_REJECTED", payload: {} });
    const rejected = await runCompileJobTurn(job());
    expect(rejected.note).toBe("failed");
    expect(countDeferrals).not.toHaveBeenCalled();
    expect(recordDeferral).not.toHaveBeenCalled();
    expect(advance).toHaveBeenLastCalledWith(expect.objectContaining({ state: "failed", errorCode: "CORE_V2_REJECTED" }));

    runCompile.mockResolvedValue({ ok: false, status: 400, code: "CORE_V2_HTTP_400", payload: {} });
    const badRequest = await runCompileJobTurn(job());
    expect(badRequest.note).toBe("failed");
    expect(countDeferrals).not.toHaveBeenCalled();
    expect(recordDeferral).not.toHaveBeenCalled();
    expect(advance).toHaveBeenLastCalledWith(expect.objectContaining({ state: "failed", errorCode: "CORE_V2_HTTP_400" }));
  });

  it("retries a 5xx Core answer under the same bound", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    runCompile.mockResolvedValue({ ok: false, status: 503, code: "CORE_V2_HTTP_503", payload: {} });
    const turn = await runCompileJobTurn(job());
    expect(turn.note).toBe("waiting");
    expect(recordDeferral).toHaveBeenCalledWith(expect.objectContaining({
      reason: "COMPILE_CORE_RETRY", attempt: 1, code: "CORE_V2_HTTP_503",
    }));
    expect(advance).not.toHaveBeenCalledWith(expect.objectContaining({ state: "failed" }));
  });

  it("does not retry an expired blocked decision automatically -- that retry is the customer's to ask for", async () => {
    // G5: the decision expired after seven days, so the whole set failed -- including the
    // documents that read cleanly. The worker settles it; the manual endpoint retries only
    // the ready subset, which is a decision about the customer's documents, not the worker's.
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    runCompile.mockResolvedValue({ ok: false, status: 409, code: "BLOCKED_DECISION_EXPIRED", payload: {} });
    const turn = await runCompileJobTurn(job());
    expect(turn.note).toBe("failed");
    expect(countDeferrals).not.toHaveBeenCalled();
    expect(recordDeferral).not.toHaveBeenCalled();
    expect(advance).toHaveBeenLastCalledWith(expect.objectContaining({ state: "failed", errorCode: "BLOCKED_DECISION_EXPIRED" }));
  });

  it("records the digest of the artifact it produced, on whichever advance lands", async () => {
    /*
      `candidateAwaitingActivation` was computable only from versions the workspace had already
      promoted, plus the candidate the current request happened to have loaded -- so a compiled
      World waiting for approval could read as "nothing is waiting". The digest is the one value
      that identifies that artifact, and this is the only place that knows it.

      Both settling advances carry it because either can be the one that lands: a redelivery
      whose building_world advance is refused for moving backwards would otherwise settle with
      no record of what it built. The RPC coalesces, so writing it twice writes it once.
    */
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    const manifestDigest = `sha256:${"c".repeat(64)}`;
    runCompile.mockResolvedValue({
      ok: true,
      status: 200,
      payload: { collectionId: "collection-" + "b".repeat(32), manifestDigest, lifecycle: "candidate" },
    });

    const turn = await runCompileJobTurn(job());
    expect(turn.note).toBe("compiled");

    const calls = advance.mock.calls as unknown as Array<[{ state: CompileState; candidateManifestDigest?: string }]>;
    // The lease into `structuring` is the compare-and-set, not an advance; it carries no digest.
    expect(claimLease).toHaveBeenCalledOnce();
    expect(calls.map(([input]) => [input.state, input.candidateManifestDigest ?? null])).toEqual([
      ["building_world", manifestDigest],
      ["ready", manifestDigest],
    ]);
  });

  it("keeps advancing, loudly, against a database the digest migration has not reached", async () => {
    /*
      Deploy order, from the wrong side of it.

      Release order for 2026-09-11 is migrations first, then deploy. If it is reversed, the
      function in the database still takes eight arguments and every advance this worker makes
      answers PGRST202 -- so the failure is not a missing column, it is the whole compile queue
      stopping. The fallback sends the call the deployed function does have, once, and logs the
      stable message an operator greps for. What must not happen is either half alone: a silent
      fallback that hides an unapplied migration, or a stall that hides behind a retry loop.
    */
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    const manifestDigest = `sha256:${"c".repeat(64)}`;
    runCompile.mockResolvedValue({
      ok: true,
      status: 200,
      payload: { collectionId: "collection-" + "b".repeat(32), manifestDigest, lifecycle: "candidate" },
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    // Call 1 is the building_world advance that carries the digest, and it is the one the old
    // function cannot resolve. (The lease is the compare-and-set, not an advance.)
    advance.mockResolvedValueOnce({ ok: false, code: "COMPILE_JOB_RPC_UNDEFINED" });

    const turn = await runCompileJobTurn(job());

    expect(turn.note, "the queue keeps moving").toBe("compiled");
    expect(logged).toHaveBeenCalledWith(
      DIGEST_MIGRATION_NOT_APPLIED,
      expect.objectContaining({ state: "building_world" }),
    );
    const calls = advance.mock.calls as unknown as Array<[{ state: CompileState; candidateManifestDigest?: string }]>;
    expect(calls.map(([input]) => [input.state, input.candidateManifestDigest ?? "omitted"])).toEqual([
      ["building_world", manifestDigest],
      // The retry names no digest at all, which is what makes it the eight-argument call.
      ["building_world", "omitted"],
      ["ready", manifestDigest],
    ]);
    expect(calls[1][0], "the retry omits the argument rather than nulling it")
      .not.toHaveProperty("candidateManifestDigest", null);
    // Once, not in a loop: a second PGRST202 is a different problem.
    expect(logged).toHaveBeenCalledTimes(1);
    logged.mockRestore();
  });

  it("does not compile twice when two workers pick up the same job", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    // The lease is a compare-and-set on the row as read: the loser's PATCH matches nothing.
    claimLease.mockResolvedValueOnce({ ok: true, value: { claimed: false } });
    const turn = await runCompileJobTurn(job());
    expect(turn.note).toBe("skipped");
    expect(runCompile).not.toHaveBeenCalled();
  });

  it("takes over a stale lease only by compare-and-set, and a runner that loses the race never calls Core", async () => {
    // cjob-157f2f23: after the 5-minute lease went stale, every runner passed a bare clock check
    // and Core ran twice (two coreRequestIds, one coreOutputSha256). The winner's Core call
    // times out, so its turn defers under the retry lane rather than settling failed; the race
    // assertion is that Core ran once, whichever note the winner carries.
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    const stale = job({ state: "structuring", updatedAt: new Date(Date.now() - 6 * 60_000).toISOString() });
    runCompile.mockResolvedValue({ ok: false, status: 503, code: "CORE_V2_TIMEOUT", payload: {} });
    claimLease.mockResolvedValueOnce({ ok: true, value: { claimed: true } })
      .mockResolvedValueOnce({ ok: true, value: { claimed: false } });

    const [first, second] = await Promise.all([runCompileJobTurn(stale), runCompileJobTurn(stale)]);

    expect([first.note, second.note].sort()).toEqual(["skipped", "waiting"]);
    expect(runCompile).toHaveBeenCalledTimes(1);
    // Both CAS on the same token: the row as they read it.
    expect(claimLease.mock.calls.map(([input]) => input.job.updatedAt)).toEqual([stale.updatedAt, stale.updatedAt]);
  });

  it("does not touch a live lease", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    const turn = await runCompileJobTurn(job({ state: "structuring", updatedAt: new Date(Date.now() - 60_000).toISOString() }));
    expect(turn.note).toBe("skipped");
    expect(claimLease).not.toHaveBeenCalled();
    expect(runCompile).not.toHaveBeenCalled();
  });

  it("skips, and compiles nothing, when the lease store cannot answer", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    claimLease.mockResolvedValueOnce({ ok: false, code: "COMPILE_JOB_STORE_WRITE_FAILED" });
    expect((await runCompileJobTurn(job())).note).toBe("skipped");
    expect(runCompile).not.toHaveBeenCalled();
  });

  it("leaves a review package alone instead of recompiling it every minute", async () => {
    const turn = await runCompileJobTurn(job({ state: "review_required" }));
    expect(turn.note).toBe("resting");
    expect(listObjects).not.toHaveBeenCalled();
  });

  it("gives a waiting job its turn even behind a batch of parked reviews", async () => {
    /*
      The starvation, end to end. Five review packages are the oldest open rows and the batch is
      five wide, so before the scheduler stopped asking for them the sixth job -- somebody's
      compile, waiting -- was never reached at all. Here they are handed over anyway, to assert
      the worker spends none of the batch on them and still advances the one job that can move.
    */
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "sanitized")]);
    const fresh = "cjob-" + "b".repeat(32);
    openJobs.mockResolvedValue({
      ok: true,
      value: [
        ...Array.from({ length: 5 }, () => job({ state: "review_required" })),
        job({ jobId: fresh }),
      ],
    });

    const turns = await runCompileJobBatch(5);

    expect(openJobs).toHaveBeenCalledWith(COMPILE_BATCH_SCAN_WINDOW);
    expect(turns.map((turn) => turn.note)).toEqual(["resting", "resting", "resting", "resting", "resting", "waiting"]);
    expect(advance).toHaveBeenCalledWith(expect.objectContaining({ jobId: fresh }));
    expect(listObjects).toHaveBeenCalledTimes(1);
  });

  it("claims only while a whole Core call fits the tick, and gives Core what is left minus the settlement reserve", async () => {
    // REVIEW-PR192-R1 MINOR-10/11: the boundary, and the budget handed to the compile.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.parse("2026-11-05T09:00:00.000Z"));
      group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
      runCompile.mockResolvedValue({ ok: false, status: 503, code: "CORE_V2_TIMEOUT", payload: {} });

      // One millisecond short of a whole Core call is refused; exactly one is claimed.
      const refused = await runCompileJobTurn(job(), Date.now() + CORE_CLIENT_TIMEOUT_MS - 1);
      expect(refused).toMatchObject({ note: "skipped", outOfTime: true });
      expect(claimLease).not.toHaveBeenCalled();

      const deadline = Date.now() + CORE_CLIENT_TIMEOUT_MS;
      const allowed = await runCompileJobTurn(job(), deadline);
      expect(allowed).toMatchObject({ note: "waiting", claimed: true });
      expect(claimLease).toHaveBeenCalledOnce();
      // The compile receives the tick deadline; collection-compile-run subtracts the reserve.
      expect(runCompile.mock.calls[0]?.[5]).toBe(deadline);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not claim a second compile the tick cannot finish, and stops the batch there", async () => {
    // REVIEW-PR192-R1 MAJOR-1: J1's compile ends ~45 s into the 60 s tick; claiming J2 then would
    // leave a dead lease for 5 minutes and pay Core twice.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const t0 = Date.parse("2026-11-05T09:00:00.000Z");
      vi.setSystemTime(t0);
      group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
      const second = "cjob-" + "c".repeat(32);
      const third = "cjob-" + "d".repeat(32);
      openJobs.mockResolvedValue({ ok: true, value: [job(), job({ jobId: second }), job({ jobId: third })] });
      runCompile.mockImplementation(async () => {
        vi.setSystemTime(t0 + 45_000);
        return { ok: true, status: 200, payload: { collectionId: "collection-" + "b".repeat(32), lifecycle: "candidate" } };
      });

      const turns = await runCompileJobBatch(5);

      expect(turns.map((turn) => [turn.jobId, turn.note, turn.claimed ?? false, turn.outOfTime ?? false])).toEqual([
        [job().jobId, "compiled", true, false],
        [second, "skipped", false, true],
      ]);
      expect(runCompile).toHaveBeenCalledTimes(1);
      expect(claimLease).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("scans past five authority-store failures to reach a healthy later job", async () => {
    const blockedJobs = Array.from({ length: 5 }, (_, index) => job({
      jobId: `cjob-${String(index + 1).padStart(32, "0")}`,
      documentIds: [`blocked-${index}-a`, `blocked-${index}-b`],
    }));
    const healthyId = `cjob-${"f".repeat(32)}`;
    openJobs.mockResolvedValue({ ok: true, value: [...blockedJobs, job({ jobId: healthyId,
      documentIds: ["healthy-a", "healthy-b"] })] });
    classifySources.mockImplementation(async ({ documentIds }) =>
      documentIds[0].startsWith("blocked-")
        ? { ok: false, code: "COMPILE_JOB_AUTHORITY_UNAVAILABLE" }
        : { ok: true, scope: "direct_upload" });
    recordDeferral.mockResolvedValue({ ok: false, code: "COMPILE_JOB_STORE_WRITE_FAILED" });
    advance.mockImplementation(async (input) => input?.jobId === healthyId
      ? { ok: true, value: { state: "reading", changed: true } }
      : { ok: false, code: "COMPILE_JOB_STORE_WRITE_FAILED" });
    group.mockReturnValue([DOCUMENT("healthy-a", "sanitized"), DOCUMENT("healthy-b", "sanitized")]);

    const turns = await runCompileJobBatch(5);

    expect(openJobs).toHaveBeenCalledWith(COMPILE_BATCH_SCAN_WINDOW);
    expect(turns).toHaveLength(6);
    expect(turns.slice(0, 5).every((turn) => turn.retryable)).toBe(true);
    expect(turns[5]).toMatchObject({ jobId: healthyId });
    expect(listObjects).toHaveBeenCalledTimes(1);
    expect(runCompile).not.toHaveBeenCalled();
  });

  it("spends none of the batch on jobs waiting for the customer's blocker decision (D0)", async () => {
    /*
      D0, 2026-11-08: five jobs waiting on a customer answer each took a "blocked" turn that
      wrote nothing, used the five-wide budget, and the sixth job never got a turn. The store
      no longer hands those out; this is the batch-side guard, so six are handed over anyway.
    */
    const waiting = (index: number) => job({
      jobId: `cjob-${String(index + 1).padStart(32, "0")}`,
      documentIds: [`wait-${index}`],
      blocked: [{ documentId: `wait-${index}`, kind: "input", reason: "READING_NEEDS_OPERATOR_REVIEW" }],
    });
    const fresh = "cjob-" + "e".repeat(32);
    group.mockReturnValue([DOCUMENT("doc-a", "sanitized"), DOCUMENT("doc-b", "sanitized")]);
    openJobs.mockResolvedValue({ ok: true, value: [...Array.from({ length: 6 }, (_, index) => waiting(index)),
      job({ jobId: fresh })] });

    const turns = await runCompileJobBatch(5);

    expect(turns.map((turn) => turn.note)).toEqual([...Array(6).fill("blocked"), "waiting"]);
    expect(turns[6]).toMatchObject({ jobId: fresh });
    // Unchanged blockers are not rewritten; only the fresh job advanced.
    expect(advance).toHaveBeenCalledTimes(1);
    expect(advance).toHaveBeenCalledWith(expect.objectContaining({ jobId: fresh }));
  });

  it("still counts real work against the budget after skipping blocked turns", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "sanitized"), DOCUMENT("doc-b", "sanitized")]);
    openJobs.mockResolvedValue({ ok: true, value: Array.from({ length: 8 }, (_, index) =>
      job({ jobId: `cjob-${String(index + 1).padStart(32, "0")}` })) });

    const turns = await runCompileJobBatch(5);

    expect(turns.map((turn) => turn.note)).toEqual(Array(5).fill("waiting"));
  });

  it("takes one job per workspace per round, so 22 jobs from one workspace cannot hold the batch (GA gap 3)", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "sanitized"), DOCUMENT("doc-b", "sanitized")]);
    const id = (n: number) => `cjob-${String(n).padStart(32, "0")}`;
    // Oldest first, as the store returns them: the busy workspace's 22, then two others' one each.
    const busy = Array.from({ length: 22 }, (_, index) => job({ jobId: id(index + 1), workspaceKey: "pilot-busy" }));
    const quiet = job({ jobId: id(30), workspaceKey: "pilot-quiet" });
    const late = job({ jobId: id(31), workspaceKey: "pilot-late" });
    openJobs.mockResolvedValue({ ok: true, value: [...busy, quiet, late] });

    const turns = await runCompileJobBatch(5);

    expect(openJobs).toHaveBeenCalledWith(COMPILE_BATCH_SCAN_WINDOW);
    expect(turns.map((turn) => turn.jobId)).toEqual([id(1), id(30), id(31), id(2), id(3)]);
    expect(turns.map((turn) => turn.note)).toEqual(Array(5).fill("waiting"));
  });

  it("keeps the turn bound at twice the work limit however wide the window is", async () => {
    openJobs.mockResolvedValue({ ok: true, value: Array.from({ length: 40 }, (_, index) =>
      job({ jobId: `cjob-${String(index + 1).padStart(32, "0")}`, workspaceKey: `pilot-w${index}`, state: "review_required" })) });

    const turns = await runCompileJobBatch(5);

    // Every turn rests, so none counts as work; the bound stops the batch, not the window.
    expect(turns.map((turn) => turn.note)).toEqual(Array(10).fill("resting"));
  });

  it("orders by each workspace's oldest job and keeps each workspace's own order", () => {
    const [a1, b1, a2, a3, c1] = [["a1", "a"], ["b1", "b"], ["a2", "a"], ["a3", "a"], ["c1", "c"]]
      .map(([jobId, workspaceKey]) => job({ jobId, workspaceKey }));
    expect(interleaveByWorkspace([a1!, b1!, a2!, a3!, c1!]).map((entry) => entry.jobId)).toEqual(["a1", "b1", "c1", "a2", "a3"]);
    expect(interleaveByWorkspace([])).toEqual([]);
  });

  it("reports an unreadable queue instead of looking idle", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      openJobs.mockResolvedValue({ ok: false, code: "COMPILE_JOB_STORE_READ_FAILED" });

      const turns = await runCompileJobBatch(5);

      expect(turns).toEqual([]);
      expect(error).toHaveBeenCalledWith(JSON.stringify({ event: "compile_batch_read_failed",
        code: "COMPILE_JOB_STORE_READ_FAILED" }));
    } finally {
      error.mockRestore();
    }
  });

  it("rests on every state the scheduler refuses to hand out", async () => {
    /*
      The two halves of the starvation fix are one list. A state this worker cannot move must be
      one the scheduler skips, or it holds a slot in the open-job window for ever; a state the
      scheduler skips must be one this worker declines, because the events route nudges this
      function directly for any job that is not terminal.
    */
    for (const state of RESTING_COMPILE_STATES) {
      expect(SCHEDULER_EXCLUDED_STATES).toContain(state);
      listObjects.mockClear();
      const turn = await runCompileJobTurn(job({ state }));
      expect(turn.note).toBe("resting");
      expect(listObjects).not.toHaveBeenCalled();
    }
  });

  it("settles as failed when nothing in the batch could be read", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "operator_review"), DOCUMENT("doc-b", "operator_review")]);
    const turn = await runCompileJobTurn(job({
      blocked: [
        { documentId: "doc-a", kind: "input", reason: "READING_NEEDS_OPERATOR_REVIEW" },
        { documentId: "doc-b", kind: "input", reason: "READING_NEEDS_OPERATOR_REVIEW" },
      ],
      blockedResolution: "continue",
    }));
    expect(turn.note).toBe("failed");
    expect(advance).toHaveBeenCalledWith(expect.objectContaining({ state: "failed", errorCode: "NO_DOCUMENT_COULD_BE_READ" }));
  });

  it("keeps waiting when the compiler disagrees with the listing", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    runCompile.mockResolvedValue({ ok: false, status: 409, code: "OCR_NOT_READY", payload: {} });
    const turn = await runCompileJobTurn(job());
    expect(turn.note).toBe("waiting");
    expect(advance).not.toHaveBeenCalledWith(expect.objectContaining({ state: "failed" }));
  });

  it("retries when the current source version changes during compilation", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    runCompile.mockResolvedValue({ ok: false, status: 409, code: "SOURCE_VERSION_CHANGED", payload: {} });
    const turn = await runCompileJobTurn(job());
    expect(turn.note).toBe("waiting");
    expect(advance).not.toHaveBeenCalledWith(expect.objectContaining({ state: "failed" }));
    expect(recordDeferral).toHaveBeenCalled();
  });

  it("gives up on a document that never arrived, rather than waiting forever", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready")]);
    const stale = new Date(Date.now() - 30 * 60 * 1_000).toISOString();
    const turn = await runCompileJobTurn(job({ createdAt: stale, updatedAt: stale }));
    expect(turn.note).toBe("blocked");
    expect(turn.blocked).toEqual([{ documentId: "doc-b", kind: "input", reason: "DOCUMENT_NEVER_ARRIVED" }]);
  });
});

describe("a reading that stalls, or finishes late", () => {
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  const object = (documentId: string, minutes: number) => ({
    key: `${immutableWorkspacePrefix("pilot-alpha")}${documentId}/${"a".repeat(32)}/sanitized.pdf`,
    size: 10,
    lastModified: ago(minutes),
  });
  const stalledBlocker = { documentId: "doc-b", kind: "input" as const, reason: "READING_DID_NOT_FINISH" };

  it("does not call an old job stalled while its documents are still being written", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "sanitized")]);
    listObjects.mockResolvedValue({ ok: true, objects: [object("doc-a", 2)] });
    const turn = await runCompileJobTurn(job({ createdAt: ago(60) }));
    expect(turn.note).toBe("waiting");
    expect(turn.blocked).toEqual([]);
  });

  it("blocks once nothing has been written for this job within the stall window", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "sanitized")]);
    listObjects.mockResolvedValue({ ok: true, objects: [object("doc-b", 20), object("another-doc", 1)] });
    const turn = await runCompileJobTurn(job({ createdAt: ago(60) }));
    expect(turn.note).toBe("blocked");
    expect(turn.blocked).toEqual([stalledBlocker]);
  });

  it("withdraws the blocker when the document has since become ready, and compiles", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    runCompile.mockResolvedValue({ ok: false, code: "OCR_NOT_READY", status: 409, payload: {} });
    const turn = await runCompileJobTurn(job({ createdAt: ago(60), blocked: [stalledBlocker] }));
    expect(turn.blocked).toEqual([]);
    expect(claimLease).toHaveBeenCalledWith(expect.objectContaining({ documentsReady: 2, blocked: [] }));
    expect(runCompile).toHaveBeenCalledTimes(1);
  });

  it("keeps the blocker for a document the customer asked to remove", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    runCompile.mockResolvedValue({ ok: false, code: "OCR_NOT_READY", status: 409, payload: {} });
    const turn = await runCompileJobTurn(job({ blocked: [stalledBlocker], blockedResolution: "remove_blocked" }));
    expect(turn.blocked).toEqual([stalledBlocker]);
  });

  it("rechecks stall-blocked jobs, which the batch never sees", async () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "sanitized")]);
    stallJobs.mockResolvedValueOnce({ ok: true, value: [job({ createdAt: ago(60), blocked: [stalledBlocker] })] });
    const turns = await recheckStalledCompileJobs(Date.now() + 60_000);
    expect(turns.map((turn) => turn.note)).toEqual(["blocked"]);
    // Nothing new: nothing written, so the expiry clock does not move.
    expect(advance).toHaveBeenCalledTimes(1);
  });
});

/*
  The loop that had no end.

  Both views of the workspace are derived from a listing, and when they disagree about whether a
  document has been read the worker believes the compiler -- correctly. What it did with that
  answer was the defect: nothing. No state write, so `updated_at` never moved and the job kept
  its slot at the head of the oldest-first window; no record, so the disagreement was invisible;
  no count, so a permanent disagreement was indistinguishable from a listing catching up and the
  job could never reach any terminal state at all.
*/
describe("a compiler that keeps saying the reading is not finished", () => {
  const deferring = () => {
    group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
    runCompile.mockResolvedValue({ ok: false, status: 409, code: "OCR_NOT_READY", payload: {} });
  };

  it("writes the deferral down and moves the job off the head of the queue", async () => {
    deferring();
    // Already holding the lease, so the only write this turn can make is the one being asserted.
    const turn = await runCompileJobTurn(job({ state: "structuring", updatedAt: new Date(0).toISOString() }));

    expect(turn.note).toBe("waiting");
    expect(advance).toHaveBeenCalledTimes(1);
    expect(recordDeferral).toHaveBeenCalledWith(expect.objectContaining({
      job: expect.objectContaining({ jobId: "cjob-00000000000000000000000000000001" }),
      state: "structuring",
      reason: "READING_LISTING_DISAGREEMENT",
      attempt: 1,
    }));
    // The `updated_at` bump. Without it the job is the oldest open row on the next turn too.
    expect(advance).toHaveBeenCalledWith(expect.objectContaining({ state: "structuring" }));
  });

  it("settles rather than deferring for ever", async () => {
    deferring();
    const recorded: number[] = [];
    countDeferrals.mockImplementation(async () => ({ ok: true, value: recorded.length }));
    recordDeferral.mockImplementation(async (input) => {
      recorded.push(input.attempt);
      return { ok: true, value: { recorded: true } };
    });

    let last = await runCompileJobTurn(job());
    let turns = 1;
    while (last.note !== "failed" && turns < 40) {
      last = await runCompileJobTurn(job({ state: "structuring", updatedAt: new Date(0).toISOString() }));
      turns += 1;
    }

    expect(last.note).toBe("failed");
    expect(last.state).toBe("failed");
    expect(advance).toHaveBeenCalledWith(expect.objectContaining({
      state: "failed",
      errorCode: "READING_LISTING_DISAGREEMENT",
    }));
    // Every deferral before the settle is on the ledger, numbered, and each cost one attempt.
    expect(recorded).toEqual(Array.from({ length: 10 }, (_, index) => index + 1));
    expect(runCompile).toHaveBeenCalledTimes(turns);
  });

  it("does not settle a job because the ledger could not be read", async () => {
    // A store that cannot answer is not evidence that the disagreement is permanent.
    deferring();
    countDeferrals.mockResolvedValue({ ok: false, code: "COMPILE_JOB_STORE_READ_FAILED" });
    const turn = await runCompileJobTurn(job());
    expect(turn.note).toBe("waiting");
    expect(advance).not.toHaveBeenCalledWith(expect.objectContaining({ state: "failed" }));
    expect(recordDeferral).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1 }));
  });
});

/*
  F3 (COMPILE-RELIABILITY-20261109 R6). cjob-7de8f7fa took its lease on the first tick after a
  deploy, before that release's row existed, and the fail-closed gate settled it failed for good.
  The gate stays closed; the job now waits for it, a bounded number of times.
*/
describe("a release gate that is not ready yet", () => {
  const ready = () => group.mockReturnValue([DOCUMENT("doc-a", "ocr_ready"), DOCUMENT("doc-b", "ocr_ready")]);
  const gate = (code: string) => ({ ok: false, status: 503, code, payload: {} });
  const ledger = () => {
    const recorded: Array<{ reason: string; attempt: number }> = [];
    countDeferrals.mockImplementation(async () => ({ ok: true, value: recorded.length }));
    recordDeferral.mockImplementation(async (input) => {
      recorded.push(input as unknown as { reason: string; attempt: number });
      return { ok: true, value: { recorded: true } };
    });
    return recorded;
  };

  it("waits through the deploy window and compiles once the release row lands", async () => {
    ready();
    const recorded = ledger();
    runCompile
      .mockResolvedValueOnce(gate("SCOPED_RELEASE_NOT_FOUND"))
      .mockResolvedValueOnce(gate("SCOPED_RELEASE_NOT_FOUND"))
      .mockResolvedValueOnce({ ok: true, status: 200, payload: { collectionId: `collection-${"c".repeat(32)}`, lifecycle: "candidate" } });

    const first = await runCompileJobTurn(job());
    const second = await runCompileJobTurn(job({ state: "structuring", updatedAt: new Date(0).toISOString() }));
    const third = await runCompileJobTurn(job({ state: "structuring", updatedAt: new Date(0).toISOString() }));

    expect([first.note, second.note, third.note]).toEqual(["waiting", "waiting", "compiled"]);
    expect(recorded.map(({ reason, attempt }) => [reason, attempt])).toEqual([
      ["SCOPED_RELEASE_NOT_FOUND", 1], ["SCOPED_RELEASE_NOT_FOUND", 2]]);
    expect(advance).not.toHaveBeenCalledWith(expect.objectContaining({ state: "failed" }));
  });

  it("settles with the gate's own code once the deferrals run out", async () => {
    ready();
    const recorded = ledger();
    runCompile.mockResolvedValue(gate("SCOPED_RELEASE_NOT_FOUND"));

    let last = await runCompileJobTurn(job());
    let turns = 1;
    while (last.note !== "failed" && turns < 40) {
      last = await runCompileJobTurn(job({ state: "structuring", updatedAt: new Date(0).toISOString() }));
      turns += 1;
    }

    expect(last).toMatchObject({ note: "failed", state: "failed", errorCode: "SCOPED_RELEASE_NOT_FOUND" });
    expect(recorded.map(({ attempt }) => attempt)).toEqual(Array.from({ length: MAX_RELEASE_GATE_DEFERRALS }, (_, index) => index + 1));
    expect(turns).toBe(MAX_RELEASE_GATE_DEFERRALS + 1);
  });

  it("defers a gate store that could not be read the same way", async () => {
    ready();
    const recorded = ledger();
    runCompile.mockResolvedValue(gate("SCOPED_GATE_STORE_FAILED"));
    const turn = await runCompileJobTurn(job());
    expect(turn.note).toBe("waiting");
    expect(recorded).toEqual([expect.objectContaining({ reason: "SCOPED_GATE_STORE_FAILED", attempt: 1 })]);
  });

  it("does not settle because the deferral ledger could not be read", async () => {
    ready();
    runCompile.mockResolvedValue(gate("SCOPED_RELEASE_NOT_FOUND"));
    countDeferrals.mockResolvedValue({ ok: false, code: "COMPILE_JOB_STORE_READ_FAILED" });
    const turn = await runCompileJobTurn(job());
    expect(turn.note).toBe("waiting");
    expect(advance).not.toHaveBeenCalledWith(expect.objectContaining({ state: "failed" }));
  });

  it("still settles a refusal that is a verdict, not a window, on the first turn", async () => {
    ready();
    runCompile.mockResolvedValue(gate("SCOPED_RELEASE_REFUSED"));
    const turn = await runCompileJobTurn(job());
    expect(turn).toMatchObject({ note: "failed", errorCode: "SCOPED_RELEASE_REFUSED" });
    expect(recordDeferral).not.toHaveBeenCalled();
  });
});

describe("private global collection worker", () => {
  it("leaves a durable global job pending while qualification is disabled", async () => {
    vi.stubEnv("TAVONEL_GLOBAL_COLLECTION_COMPILE", "0");
    const result = await runCompileJobTurn(job({ compilationMode: "global_collection", corpusId: `corpus-${"a".repeat(32)}` }));
    expect(result.note).toBe("skipped");
    expect(runCompile).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });
});


it("compiles every document of a qualified global job into one logical collection", async () => {
  vi.stubEnv("TAVONEL_GLOBAL_COLLECTION_COMPILE", "1");
  vi.stubEnv("TAVONEL_CORE_V2_REVISION_COMPILE", "1");
  vi.stubEnv("TAVONEL_GLOBAL_COLLECTION_CORE_RELEASE_SHA256", `sha256:${"a".repeat(64)}`);
  const ids = Array.from({ length: 13 }, (_, i) => `doc-${i}`);
  group.mockReturnValue(ids.map((id) => DOCUMENT(id, "ocr_ready")));
  runCompile.mockResolvedValue({ ok: true, status: 200, payload: { collectionId: `collection-${"b".repeat(32)}`, lifecycle: "candidate" } });
  const corpusId = `corpus-${"a".repeat(32)}`;
  const turn = await runCompileJobTurn(job({ compilationMode: "global_collection", corpusId,
    batchIndex: 0, batchCount: 1, documentIds: ids, documentsTotal: 13 }));
  expect(turn.note).toBe("compiled");
  expect(runCompile).toHaveBeenCalledWith("pilot-alpha", ids, `global-corpus/${corpusId}`, "cjob-00000000000000000000000000000001",
    { userId: "00000000-0000-4000-8000-000000000001", provenance: "durable_job", authorizationRevision: 1 }, undefined, []);
  vi.unstubAllEnvs();
});

describe("a native text source in a durable job", () => {
  // The listing sets `nativeText` only with NATIVE_TEXT_INPUTS_LIVE on; the worker follows the listing.
  const TEXT = { ...DOCUMENT("doc-a", "sanitized"), sanitizedKey: null, sanitizedSize: null,
    nativeText: { key: "k/doc-a/sanitized.utf8", size: 10 } };

  it("is ready without an OCR result and compiles beside a read PDF", async () => {
    group.mockReturnValue([TEXT, DOCUMENT("doc-b", "ocr_ready")]);
    runCompile.mockResolvedValue({ ok: false, status: 422, code: "COMPILE_DOCUMENT_DEFECTS",
      payload: { defects: [{ documentId: "doc-a", code: "NATIVE_TEXT_SOURCE_UNQUALIFIED" }] } });
    const turn = await runCompileJobTurn(job());
    expect(runCompile).toHaveBeenCalledTimes(1);
    expect(runCompile.mock.calls[0]![1]).toEqual(["doc-a", "doc-b"]);
    expect(turn.blocked).toEqual([expect.objectContaining({ documentId: "doc-a", reason: "NATIVE_TEXT_SOURCE_UNQUALIFIED" })]);
  });
});
