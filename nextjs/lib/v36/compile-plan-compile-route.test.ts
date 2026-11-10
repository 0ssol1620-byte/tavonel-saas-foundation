import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { requireSession, readPlan, bindPlan, enqueue, driveViewer, memberScope, intake, admit, sourceAccess, trialCapacity, sourceScope } = vi.hoisted(() => ({
  requireSession: vi.fn(), readPlan: vi.fn(), bindPlan: vi.fn(), enqueue: vi.fn(), driveViewer: vi.fn(), memberScope: vi.fn(),
  intake: vi.fn(), admit: vi.fn(), sourceAccess: vi.fn(), trialCapacity: vi.fn(), sourceScope: vi.fn(),
}));

vi.mock("@/lib/developer-auth", () => ({ requireFoundationSession: requireSession }));
vi.mock("@/lib/member-source-scope", () => ({ memberSourcesRefusal: memberScope }));
vi.mock("@/lib/v36/compile-plan-store", () => ({ readCompilePlan: readPlan, bindCompilePlanJob: bindPlan }));
vi.mock("@/lib/compile-job-store", () => ({
  enqueueCompileJob: enqueue, compileIdempotencyKey: (workspaceKey: string, ids: string[]) => `${workspaceKey}:${ids.join(",")}`,
}));
vi.mock("@/lib/compute-reservation", () => ({ assertFoundationIntakeCompileSet: intake }));
vi.mock("@/lib/customer-data-admission", () => ({ canAdmitCustomerSource: admit }));
vi.mock("@/lib/connector-source-access", () => ({ checkConnectorSourceAccessForViewer: sourceAccess }));
vi.mock("@/lib/self-service-trial", () => ({ checkTrialCompileCapacity: trialCapacity }));
vi.mock("@/lib/customer-source-scope", () => ({ readCustomerSourceScope: sourceScope }));
vi.mock("@/lib/connector-oauth", () => ({ googleDriveViewerLinkEnabled: driveViewer }));

import { compilePlanDigest, createCompilePlan, type CompilePlan } from "@/lib/v36/compile-plan";
import { PLAN_APPROVAL_RECEIPT_SCHEMA, signPlanApproval } from "@/lib/v36/compile-plan-receipt";
import { POST } from "@/app/api/v1/compile-plans/[digest]/compile/route";

/*
  request_compile: the body is the narrow request (digest, receipt, idempotency key), the plan row decides
  single use, and the receipt is the only thing that turns an approval into a job.
*/

const WORKSPACE = "pilot-969dc192daa24119";
const USER = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
const A = "11111111-1111-4111-8111-111111111111";
const JOB = `cjob-${"a".repeat(32)}`;
const SECRET = "test-plan-approval-secret-0123456789abcdef";
const NOW = Date.parse("2026-12-08T09:05:00.000Z");

function planOf(): CompilePlan {
  const built = createCompilePlan({
    workspaceKey: WORKSPACE, collectionId: "collection-cccc", documentIds: [A],
    scopeHandle: "scope-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", snapshotId: "snap-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    policyEpoch: "p7", routes: [{ routeId: "route-a", provider: "provider-a", region: "kr" }],
    costInterval: { currency: "USD", minUnits: 5, maxUnits: 5 }, budgetCap: { currency: "USD", units: 100 },
    expiresAt: "2026-12-08T09:15:00.000Z", nonce: "0123456789abcdef0123456789abcdef", createdAt: "2026-12-08T09:00:00.000Z",
  });
  if (!built.ok) throw new Error("fixture plan refused");
  return built.plan;
}

const plan = planOf();
const digest = compilePlanDigest(plan);

function receiptFor(planDigest = digest) {
  const receipt = signPlanApproval(SECRET, {
    schemaVersion: PLAN_APPROVAL_RECEIPT_SCHEMA, planDigest, workspaceKey: WORKSPACE, principalRef: USER,
    approvedAt: "2026-12-08T09:03:00.000Z", expiresAt: "2026-12-08T09:15:00.000Z", nonce: "ffffffffffffffffffffffffffffffff",
  });
  if (receipt === null) throw new Error("fixture receipt refused");
  return receipt;
}

const call = (body: unknown, planDigest = digest) => POST(new Request(`https://tavonel.test/api/v1/compile-plans/${planDigest}/compile`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
}), { params: Promise.resolve({ digest: planDigest }) });

const BODY = { plan_digest: digest, approval_receipt: receiptFor(), idempotency_key: "compile-request-0001" };

const row = (state: "preflighted" | "approved" | "requested", jobId: string | null = null) => ({
  workspaceKey: WORKSPACE, planDigest: digest, plan, state, collectionId: "collection-cccc",
  jobId, approvedAt: state === "preflighted" ? null : "2026-12-08T09:03:00.000Z", approvedByUserId: USER,
  expiresAt: plan.expiresAt, createdAt: plan.createdAt,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  process.env.TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED = "true";
  process.env.TAVONEL_PLAN_APPROVAL_SECRET = SECRET;
  process.env.TAVONEL_POLICY_EPOCH = "p7";
  memberScope.mockResolvedValue(null);
  intake.mockResolvedValue({ ok: true });
  admit.mockResolvedValue(true);
  sourceAccess.mockResolvedValue({ ok: true });
  trialCapacity.mockResolvedValue({ ok: true, allowed: true });
  requireSession.mockResolvedValue({ ok: true, principal: {
    kind: "session", workspaceKey: WORKSPACE, userId: USER, scopes: [], authorizationRevision: 4, workspaceRole: "owner",
  } });
  readPlan.mockResolvedValue({ ok: true, value: row("approved") });
  enqueue.mockResolvedValue({ ok: true, value: { jobId: JOB, state: "queued", created: true } });
  bindPlan.mockResolvedValue({ ok: true, value: row("requested", JOB) });
  driveViewer.mockReturnValue(false);
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED;
  delete process.env.TAVONEL_PLAN_APPROVAL_SECRET;
  delete process.env.TAVONEL_POLICY_EPOCH;
  delete process.env.TAVONEL_CUSTOMER_DATA_GATE_VERSION;
  vi.clearAllMocks();
});

describe("request_compile", () => {
  it("enqueues the plan's documents once and binds the job to the approved row", async () => {
    const response = await call(BODY);
    expect(response.status).toBe(202);
    const body = await response.json() as Record<string, unknown>;
    expect(body.job_id).toBe(JOB);
    expect(body.document_count).toBe(1);
    expect(enqueue).toHaveBeenCalledWith(expect.objectContaining({ workspaceKey: WORKSPACE, documentIds: [A] }));
    expect(bindPlan).toHaveBeenCalledWith(expect.objectContaining({ planDigest: digest, jobId: JOB }));
  });

  it("refuses a body that restates the scope, the documents, the budget or the revision", async () => {
    for (const extra of [{ scope_handle: "scope-1" }, { documentIds: [A] }, { budget_limit: { currency: "USD", units: 1 } }, { expected_revision: 3 }]) {
      const response = await call({ ...BODY, ...extra });
      expect(response.status).toBe(400);
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses a receipt cut for another plan digest", async () => {
    const response = await call({ ...BODY, approval_receipt: receiptFor(`sha256:${"b".repeat(64)}`) });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ ok: false, code: "INVALID_SIGNATURE" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses a request whose plan row is not approved yet", async () => {
    readPlan.mockResolvedValue({ ok: true, value: row("preflighted") });
    const response = await call(BODY);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, code: "CONFLICT" });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("answers the job already bound to a requested row instead of starting a second one", async () => {
    readPlan.mockResolvedValue({ ok: true, value: row("requested", JOB) });
    const response = await call(BODY);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, job_id: JOB, created: false });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("reports the job it started when the row lost the bind race", async () => {
    bindPlan.mockResolvedValue({ ok: false, code: "PLAN_CONFLICT" });
    const response = await call(BODY);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, code: "CONFLICT", job_id: JOB });
  });

  const asTrial = () => requireSession.mockResolvedValue({ ok: true, principal: {
    kind: "session", workspaceKey: WORKSPACE, userId: USER, scopes: [], authorizationRevision: 4, workspaceRole: "owner", accessSource: "trial",
  } });

  it.each(["TRIAL_WORLD_LIMIT_REACHED", "TRIAL_COMPILE_ATTEMPTS_EXHAUSTED"])(
    "does not let an approved plan pass the trial cap (%s)", async (code) => {
      asTrial();
      trialCapacity.mockResolvedValue({ ok: true, allowed: false, code });
      const response = await call(BODY);
      expect(response.status).toBe(402);
      expect(await response.json()).toMatchObject({ ok: false, code });
      expect(trialCapacity).toHaveBeenCalledWith(WORKSPACE, USER, `${WORKSPACE}:${A}`);
      expect(enqueue).not.toHaveBeenCalled();
      expect(bindPlan).not.toHaveBeenCalled();
    });

  it("starts nothing for a trial whose capacity cannot be read", async () => {
    asTrial();
    trialCapacity.mockResolvedValue({ ok: false, code: "TRIAL_COMPILE_CHECK_FAILED" });
    expect((await call(BODY)).status).toBe(503);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("applies the direct submission's source checks to an approved plan", async () => {
    const cases = [
      { arrange: () => intake.mockResolvedValueOnce({ ok: false, code: "INTAKE_PRICE_STALE", status: 409 }), status: 409, code: "INTAKE_PRICE_STALE" },
      { arrange: () => admit.mockResolvedValueOnce(false), status: 403, code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE" },
      { arrange: () => sourceAccess.mockResolvedValueOnce({ ok: false, code: "CONNECTOR_SOURCE_ACCESS_DENIED" }), status: 403, code: "CONNECTOR_SOURCE_ACCESS_DENIED" },
    ];
    for (const { arrange, status, code } of cases) {
      arrange();
      const response = await call(BODY);
      expect(response.status).toBe(status);
      expect(await response.json()).toMatchObject({ ok: false, code });
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("names the documents of an approved plan whose origin is unproven, with a 409 and nothing queued", async () => {
    process.env.TAVONEL_CUSTOMER_DATA_GATE_VERSION = "v2";
    sourceScope.mockResolvedValue({ ok: false, code: "CUSTOMER_SOURCE_ORIGIN_UNPROVEN", documentIds: [A] });
    const response = await call(BODY);
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ ok: false, code: "CUSTOMER_SOURCE_ORIGIN_UNPROVEN", documentIds: [A] });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses a plan whose policy epoch has moved", async () => {
    process.env.TAVONEL_POLICY_EPOCH = "p8";
    const response = await call(BODY);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, code: "STALE_PLAN" });
    expect(enqueue).not.toHaveBeenCalled();
  });
});
