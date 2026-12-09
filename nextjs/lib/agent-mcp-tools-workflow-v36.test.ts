import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  guard, scopeRefusal, sourcesRefusal, activeWorld, readJob, readSequence, accessCheck,
  insertPlan, readPlan, bindPlan, enqueueJob,
} = vi.hoisted(() => ({
  guard: vi.fn(), scopeRefusal: vi.fn(), sourcesRefusal: vi.fn(), activeWorld: vi.fn(), readJob: vi.fn(), readSequence: vi.fn(),
  accessCheck: vi.fn(), insertPlan: vi.fn(), readPlan: vi.fn(), bindPlan: vi.fn(), enqueueJob: vi.fn(),
}));

vi.mock("@/lib/member-source-scope", () => ({
  memberCollectionScopeRefusal: scopeRefusal,
  memberSourcesRefusal: sourcesRefusal,
  SCOPE_DENIED: { code: "MEMBER_SOURCE_SCOPE_DENIED", status: 403 },
}));
vi.mock("@/lib/world-store", async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>), getFoundationActiveWorld: activeWorld,
}));
vi.mock("@/lib/agent-mcp-tools-guard", () => ({
  guarded: (_name: string, _available: (workspaceKey: string) => boolean, handler: unknown) => { guard(); return handler; },
}));
vi.mock("@/lib/connector-source-access", () => ({ checkConnectorSourceAccessForViewer: accessCheck }));
vi.mock("@/lib/compile-job-store", async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  readCompileJob: readJob, isRestingCompileState: (state: string) => state === "review_required",
  enqueueCompileJob: enqueueJob,
}));
vi.mock("@/lib/connector-oauth", () => ({ googleDriveViewerLinkEnabled: () => false }));
vi.mock("@/lib/v36/compile-plan-store", () => ({
  readCompilePlan: readPlan, insertCompilePlan: insertPlan, bindCompilePlanJob: bindPlan,
}));
vi.mock("@/lib/v36/compile-job-sequence", () => ({
  readLatestCompileJobSequence: readSequence,
}));
import { WORKFLOW_V36_AGENT_TOOLS, workflowV36AgentToolsFor } from "@/lib/agent-mcp-tools-workflow-v36";
import { compilePlanDigest, createCompilePlan } from "@/lib/v36/compile-plan";
import { PLAN_APPROVAL_RECEIPT_SCHEMA, signPlanApproval } from "@/lib/v36/compile-plan-receipt";

/* request_activation reads the revision a request must name, and answers where the person acts. It activates nothing. */

const WORKSPACE = "pilot-969dc192daa24119";
const COLLECTION = `collection-${"c".repeat(32)}`;
const DOC_A = "11111111-1111-4111-8111-111111111111";
const DOC_B = "22222222-2222-4222-8222-222222222222";
const CARD = JSON.stringify([{ routeId: "r-standard", provider: "gpu-a", region: "kr-1", currency: "USD", unitsPerDocument: 5 }]);
const SECRET = "s".repeat(40);
const PRINCIPAL = {
  kind: "agent" as const, workspaceKey: WORKSPACE, userId: "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a",
  keyId: "key-1", grantId: "grant-1", scopes: [] as const, authorizationRevision: 2, workspaceRole: "owner" as const,
};
const context = { principal: PRINCIPAL, request: new Request("https://tavonel.test/api/agent-mcp", { method: "POST" }) };
const activation = WORKFLOW_V36_AGENT_TOOLS.find((entry) => entry.name === "request_activation")!;
const getJobTool = WORKFLOW_V36_AGENT_TOOLS.find((entry) => entry.name === "get_job")!;
const call = (args: unknown) => activation.handler(context, args);

const JOB = `cjob-${"a".repeat(32)}`;

beforeEach(() => {
  process.env.TAVONEL_AGENT_WORKFLOW_V36_TOOLS_ENABLED = "true";
  process.env.TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED = "true";
  process.env.TAVONEL_PLAN_APPROVAL_SECRET = SECRET;
  process.env.TAVONEL_COMPILE_ROUTE_CARD = CARD;
  scopeRefusal.mockResolvedValue(null);
  accessCheck.mockResolvedValue({ ok: true });
  readJob.mockResolvedValue({ ok: true, value: {
    jobId: JOB, workspaceKey: WORKSPACE, state: "running", collectionId: COLLECTION, documentsTotal: 3, documentsReady: 1,
    documentIds: ["11111111-1111-4111-8111-111111111111"], blocked: [], blockedResolution: null,
  } });
  readSequence.mockResolvedValue({ ok: true, sequence: 42 });
  activeWorld.mockResolvedValue({ ok: true, world: { workspaceKey: WORKSPACE, collectionId: COLLECTION, manifestDigest: `sha256:${"a".repeat(64)}`, revision: 3, updatedAt: "2026-12-08T09:00:00.000Z", candidateObjectKey: "k", worldStateId: "w", coreOutputSha256: `sha256:${"b".repeat(64)}` } });
});

afterEach(() => {
  delete process.env.TAVONEL_AGENT_WORKFLOW_V36_TOOLS_ENABLED;
  delete process.env.TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED;
  delete process.env.TAVONEL_PLAN_APPROVAL_SECRET;
  delete process.env.TAVONEL_COMPILE_ROUTE_CARD;
  vi.clearAllMocks();
});

describe("request_activation", () => {
  it("is listed only while its own flag holds", () => {
    expect(workflowV36AgentToolsFor(WORKSPACE).map((entry) => entry.name))
      .toEqual(["get_job", "request_activation", "preflight_compile", "request_compile"]);
    delete process.env.TAVONEL_AGENT_WORKFLOW_V36_TOOLS_ENABLED;
    expect(workflowV36AgentToolsFor(WORKSPACE)).toEqual([]);
  });

  it("answers the current revision and says a matching request is ready for the person", async () => {
    const result = await call({ collectionId: COLLECTION, expectedRevision: 3 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output).toMatchObject({ collectionId: COLLECTION, expectedRevision: 3, currentRevision: 3, matches: true, performed: false, requiresPerson: true });
    expect(String((result.output as Record<string, unknown>).where)).toContain(COLLECTION);
  });

  it("says a stale revision is stale, without retrying or activating", async () => {
    const result = await call({ collectionId: COLLECTION, expectedRevision: 2 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output).toMatchObject({ matches: false, activation: "stale_request", performed: false });
  });

  it("treats revision 0 as the first activation, and any other missing pointer as unavailable", async () => {
    activeWorld.mockResolvedValue({ ok: false, code: "ACTIVE_WORLD_NOT_FOUND" });
    const first = await call({ collectionId: COLLECTION, expectedRevision: 0 });
    expect(first.ok).toBe(true);
    if (first.ok) expect(first.output).toMatchObject({ currentRevision: 0, matches: true });

    activeWorld.mockResolvedValue({ ok: false, code: "WORLD_STORE_READ_FAILED" });
    expect(await call({ collectionId: COLLECTION, expectedRevision: 0 })).toMatchObject({ ok: false, code: "UNAVAILABLE" });
  });

  it("refuses a negative revision, an extra key and a collection outside the person's scope", async () => {
    expect(await call({ collectionId: COLLECTION, expectedRevision: -1 })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(await call({ collectionId: COLLECTION, expectedRevision: 3, manifestDigest: "x" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    scopeRefusal.mockResolvedValue({ code: "MEMBER_SOURCE_SCOPE_DENIED", status: 403 });
    expect(await call({ collectionId: COLLECTION, expectedRevision: 3 })).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });

  it("does not activate: no write is made by the handler", async () => {
    await call({ collectionId: COLLECTION, expectedRevision: 3 });
    // The only store readers are the scope check and the active pointer; neither writes.
    expect(activeWorld).toHaveBeenCalledWith(WORKSPACE, COLLECTION);
    expect(scopeRefusal).toHaveBeenCalledTimes(1);
  });
});

describe("get_job", () => {
  it("answers the durable sequence the events stream resumes from", async () => {
    const result = await getJobTool.handler(context, { jobId: JOB });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output).toMatchObject({ jobId: JOB, sequence: 42, events: `/api/compile-jobs/${JOB}/events`, documentsTotal: 3 });
  });

  it("is UNAVAILABLE when the ledger cannot be read, rather than a job with no progress", async () => {
    readSequence.mockResolvedValue({ ok: false, code: "UNREADABLE" });
    expect(await getJobTool.handler(context, { jobId: JOB })).toMatchObject({ ok: false, code: "UNAVAILABLE" });
  });

  it("refuses a malformed job id before reading anything", async () => {
    expect(await getJobTool.handler(context, { jobId: "job-1" })).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(readJob).not.toHaveBeenCalled();
  });

  it("answers NOT_FOUND for a job that is not this workspace's", async () => {
    readJob.mockResolvedValue({ ok: false, code: "COMPILE_JOB_NOT_FOUND" });
    expect(await getJobTool.handler(context, { jobId: JOB })).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });
});

/* preflight_compile and request_compile: the two Compile operations, with the plan modules real and the stores mocked. */

const preflightTool = WORKFLOW_V36_AGENT_TOOLS.find((entry) => entry.name === "preflight_compile")!;
const requestTool = WORKFLOW_V36_AGENT_TOOLS.find((entry) => entry.name === "request_compile")!;

function fixturePlan(overrides: Record<string, unknown> = {}) {
  const createdAt = new Date(Date.now() - 60_000).toISOString();
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
  const built = createCompilePlan({
    workspaceKey: WORKSPACE, collectionId: COLLECTION, documentIds: [DOC_B, DOC_A],
    scopeHandle: "scope-1", snapshotId: "snap-1", policyEpoch: "p0",
    routes: [{ routeId: "r-standard", provider: "gpu-a", region: "kr-1" }],
    costInterval: { currency: "USD", minUnits: 10, maxUnits: 10 }, budgetCap: { currency: "USD", units: 100 },
    expiresAt, nonce: "a".repeat(32), createdAt, ...overrides,
  });
  if (!built.ok) throw new Error("fixture plan is not a plan");
  return built.plan;
}

function storedPlan(overrides: Record<string, unknown> = {}) {
  const plan = fixturePlan();
  return {
    workspaceKey: WORKSPACE, planDigest: compilePlanDigest(plan), plan, state: "approved" as const,
    collectionId: COLLECTION, jobId: null, approvedAt: new Date(Date.now() - 30_000).toISOString(),
    approvedByUserId: PRINCIPAL.userId, expiresAt: plan.expiresAt, createdAt: plan.createdAt, ...overrides,
  };
}

function receiptFor(digest: string, overrides: Record<string, unknown> = {}) {
  const signed = signPlanApproval(SECRET, {
    schemaVersion: PLAN_APPROVAL_RECEIPT_SCHEMA, planDigest: digest, workspaceKey: WORKSPACE,
    principalRef: PRINCIPAL.userId, approvedAt: new Date(Date.now() - 30_000).toISOString(),
    expiresAt: new Date(Date.now() + 9 * 60_000).toISOString(), nonce: "b".repeat(32), ...overrides,
  });
  if (signed === null) throw new Error("fixture receipt did not sign");
  return signed;
}

describe("preflight_compile", () => {
  it("cuts a plan with the card's cost interval and names the approval the person still has to give", async () => {
    insertPlan.mockImplementation(async (plan: unknown, digest: string) => ({ ok: true, value: { created: true, record: { plan, planDigest: digest } } }));
    const result = await preflightTool.handler(context, {
      collectionId: COLLECTION, documentIds: [DOC_A, DOC_B], budgetLimit: { currency: "USD", units: 100 },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const output = result.output as Record<string, unknown>;
    expect(output.planDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(output.scopeHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(output.scopeHash).not.toBe(output.planDigest);
    expect(output.costInterval).toEqual({ currency: "USD", minUnits: 10, maxUnits: 10 });
    expect(output.budgetCap).toEqual({ currency: "USD", units: 100 });
    expect(output.eligibleRoutes).toEqual([{ routeId: "r-standard", provider: "gpu-a", region: "kr-1" }]);
    expect(output.requiresPerson).toBe(true);
    expect(String(output.where)).toContain(COLLECTION);
    expect(insertPlan).toHaveBeenCalledTimes(1);
    expect(insertPlan.mock.calls[0]![1]).toBe(output.planDigest);
  });

  it("holds an over-budget plan before a row is written", async () => {
    const result = await preflightTool.handler(context, {
      collectionId: COLLECTION, documentIds: [DOC_A], budgetLimit: { currency: "USD", units: 4 },
    });
    expect(result).toMatchObject({ ok: false, code: "BUDGET_EXCEEDED" });
    expect(insertPlan).not.toHaveBeenCalled();
  });

  it("answers ROUTE_UNAVAILABLE when the deployment has no qualified route, rather than inventing one", async () => {
    delete process.env.TAVONEL_COMPILE_ROUTE_CARD;
    expect(await preflightTool.handler(context, {
      collectionId: COLLECTION, documentIds: [DOC_A], budgetLimit: { currency: "USD", units: 100 },
    })).toMatchObject({ ok: false, code: "ROUTE_UNAVAILABLE" });
  });

  it("refuses a document outside the person's scope as not found, and a store failure as unavailable", async () => {
    sourcesRefusal.mockResolvedValue({ code: "MEMBER_SOURCE_SCOPE_DENIED", status: 403 });
    expect(await preflightTool.handler(context, {
      collectionId: COLLECTION, documentIds: [DOC_A], budgetLimit: { currency: "USD", units: 100 },
    })).toMatchObject({ ok: false, code: "NOT_FOUND" });

    sourcesRefusal.mockResolvedValue(null);
    insertPlan.mockResolvedValue({ ok: false, code: "PLAN_STORE_NOT_CONFIGURED" });
    expect(await preflightTool.handler(context, {
      collectionId: COLLECTION, documentIds: [DOC_A], budgetLimit: { currency: "USD", units: 100 },
    })).toMatchObject({ ok: false, code: "UNAVAILABLE" });
  });

  it("refuses an unknown key, a duplicate document and a budget it cannot read", async () => {
    const ok = { collectionId: COLLECTION, documentIds: [DOC_A], budgetLimit: { currency: "USD", units: 100 } };
    for (const args of [
      { ...ok, scopeHandle: "scope-1" },
      { ...ok, documentIds: [DOC_A, DOC_A] },
      { ...ok, budgetLimit: { currency: "usd", units: 100 } },
      { ...ok, budgetLimit: { currency: "USD", units: 0 } },
      { ...ok, documentIds: [] },
    ]) expect(await preflightTool.handler(context, args)).toMatchObject({ ok: false, code: "INPUT_INVALID" });
    expect(insertPlan).not.toHaveBeenCalled();
  });
});

describe("request_compile", () => {
  it("starts the compile of an approved plan and reports the job", async () => {
    const stored = storedPlan();
    readPlan.mockResolvedValue({ ok: true, value: stored });
    enqueueJob.mockResolvedValue({ ok: true, value: { jobId: JOB, state: "queued", created: true } });
    bindPlan.mockResolvedValue({ ok: true, value: { ...stored, state: "requested", jobId: JOB } });
    const result = await requestTool.handler(context, {
      planDigest: stored.planDigest, approvalReceipt: receiptFor(stored.planDigest), idempotencyKey: "client-key-0001",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output).toMatchObject({ jobId: JOB, planDigest: stored.planDigest, created: true, documentCount: 2 });
    expect(enqueueJob).toHaveBeenCalledWith(expect.objectContaining({
      workspaceKey: WORKSPACE, createdByUserId: PRINCIPAL.userId, documentIds: [DOC_A, DOC_B],
    }));
    expect(bindPlan).toHaveBeenCalledTimes(1);
  });

  it("answers the job a repeated request already started instead of starting a second one", async () => {
    const stored = storedPlan({ state: "requested", jobId: JOB });
    readPlan.mockResolvedValue({ ok: true, value: stored });
    const result = await requestTool.handler(context, {
      planDigest: stored.planDigest, approvalReceipt: receiptFor(stored.planDigest), idempotencyKey: "client-key-0002",
    });
    expect(result).toMatchObject({ ok: true, output: { jobId: JOB, created: false } });
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it("answers a plan the person has not approved yet without starting anything", async () => {
    const stored = storedPlan({ state: "preflighted", approvedAt: null, approvedByUserId: null });
    readPlan.mockResolvedValue({ ok: true, value: stored });
    const result = await requestTool.handler(context, {
      planDigest: stored.planDigest, approvalReceipt: receiptFor(stored.planDigest), idempotencyKey: "client-key-0003",
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output).toMatchObject({ performed: false, requiresPerson: true, state: "preflighted" });
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it("refuses a receipt that was not signed for this person, and says nothing about the plan", async () => {
    const stored = storedPlan();
    readPlan.mockResolvedValue({ ok: true, value: stored });
    expect(await requestTool.handler(context, {
      planDigest: stored.planDigest, approvalReceipt: receiptFor(stored.planDigest, { principalRef: "someone-else" }), idempotencyKey: "client-key-0004",
    })).toMatchObject({ ok: false, code: "INVALID_SIGNATURE" });
    expect(enqueueJob).not.toHaveBeenCalled();
  });

  it("answers STALE_PLAN for a plan that has expired, and UNAVAILABLE when the server holds no signing secret", async () => {
    const expired = fixturePlan({
      createdAt: new Date(Date.now() - 2 * 60 * 60 * 1_000).toISOString(),
      expiresAt: new Date(Date.now() - 60 * 60 * 1_000).toISOString(),
    });
    const digest = compilePlanDigest(expired);
    readPlan.mockResolvedValue({ ok: true, value: storedPlan({ plan: expired, planDigest: digest, expiresAt: expired.expiresAt }) });
    expect(await requestTool.handler(context, {
      planDigest: digest, approvalReceipt: receiptFor(digest), idempotencyKey: "client-key-0005",
    })).toMatchObject({ ok: false, code: "STALE_PLAN" });

    delete process.env.TAVONEL_PLAN_APPROVAL_SECRET;
    expect(await requestTool.handler(context, {
      planDigest: digest, approvalReceipt: receiptFor(digest), idempotencyKey: "client-key-0006",
    })).toMatchObject({ ok: false, code: "UNAVAILABLE" });
  });

  it("answers NOT_FOUND for a plan this workspace does not hold, and INPUT_INVALID for a malformed request", async () => {
    readPlan.mockResolvedValue({ ok: false, code: "PLAN_NOT_FOUND" });
    const digest = `sha256:${"c".repeat(64)}`;
    expect(await requestTool.handler(context, {
      planDigest: digest, approvalReceipt: receiptFor(digest), idempotencyKey: "client-key-0007",
    })).toMatchObject({ ok: false, code: "NOT_FOUND" });

    for (const args of [
      { planDigest: digest, approvalReceipt: "short", idempotencyKey: "client-key-0008" },
      { planDigest: digest, approvalReceipt: receiptFor(digest), idempotencyKey: "client-key-0009", documentIds: [DOC_A] },
      { planDigest: "not-a-digest", approvalReceipt: receiptFor(digest), idempotencyKey: "client-key-0010" },
    ]) expect(await requestTool.handler(context, args)).toMatchObject({ ok: false, code: "INPUT_INVALID" });
  });
});
