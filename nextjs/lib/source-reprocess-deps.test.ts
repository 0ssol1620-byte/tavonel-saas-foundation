import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
  W-E2E-11, the real readers and the one writer behind the decision. Each one is the existing function the Compile button and the source
  routes already call; what is asserted is that this module calls them in the Compile button's order, passes their refusals through with the
  status the button gives them, and never reaches the enqueue past one.
*/

const m = vi.hoisted(() => ({
  documents: vi.fn(), intakeSet: vi.fn(), enqueue: vi.fn(), jobs: vi.fn(), access: vi.fn(), admit: vi.fn(), deletion: vi.fn(), hold: vi.fn(),
  scope: vi.fn(), trial: vi.fn(), viewer: vi.fn(),
}));
vi.mock("./agent-mcp-tools", () => ({ workspaceDocuments: m.documents }));
vi.mock("./compute-reservation", () => ({ assertFoundationIntakeCompileSet: m.intakeSet }));
vi.mock("./compile-job-store", async (original) => ({ ...(await original<Record<string, unknown>>()), enqueueCompileJob: m.enqueue, listWorkspaceCompileJobs: m.jobs }));
vi.mock("./connector-source-access", () => ({ checkConnectorSourceAccessForViewer: m.access }));
vi.mock("./connector-oauth", () => ({ googleDriveViewerLinkEnabled: m.viewer }));
vi.mock("./customer-data-admission", () => ({ canAdmitCustomerSource: m.admit }));
vi.mock("./customer-source-lifecycle", () => ({ readCustomerSourceDeletionStatus: m.deletion, readSourceLegalHoldState: m.hold }));
vi.mock("./customer-source-scope", () => ({ readCustomerSourceScope: m.scope }));
vi.mock("./self-service-trial", () => ({ checkTrialCompileCapacity: m.trial }));

import { compileRerunIdempotencyKey } from "./compile-job-store";
import { COMPILE_MAX_DOCUMENTS } from "./compile-limits";
import { realReprocessDeps } from "./source-reprocess-deps";

const WS = "pilot-depstest01";
const USER = "77777777-7777-4777-8777-777777777777";
const id = (n: number) => `00000000-0000-4000-8000-${n.toString().padStart(12, "0")}`;
const JOB = `cjob-${"1".repeat(32)}`;
const authorized = async () => ({ ok: true as const });
const deps = () => realReprocessDeps(authorized);
const input = (over: Record<string, unknown> = {}) => ({ workspaceKey: WS, userId: USER, documentIds: [id(1), id(2)], followsJobId: JOB, trial: false, ...over });

beforeEach(() => {
  vi.resetAllMocks();
  m.intakeSet.mockResolvedValue({ ok: true });
  m.admit.mockResolvedValue(true);
  m.trial.mockResolvedValue({ ok: true, allowed: true });
  m.viewer.mockReturnValue(false);
});
afterEach(() => vi.unstubAllEnvs());

describe("the readers", () => {
  it("lists the workspace's documents through list_documents' own reader and nothing it did not return", async () => {
    m.documents.mockResolvedValue({ ok: true, documents: [{ documentId: id(1), state: "ocr_ready", addedAt: "2026-12-05T10:00:00.000Z" }] });
    expect(await deps().listDocuments(WS)).toEqual({ ok: true, documents: [{ documentId: id(1), state: "ocr_ready", addedAt: "2026-12-05T10:00:00.000Z" }] });
    expect(m.documents).toHaveBeenCalledWith(WS);
    m.documents.mockResolvedValue({ ok: false, ok_: 0, code: "UNAVAILABLE" });
    expect(await deps().listDocuments(WS)).toEqual({ ok: false });
  });
  it.each([
    [{ ok: true }, "ok"],
    [{ ok: false, code: "CONNECTOR_SOURCE_ACCESS_DENIED" }, "denied"],
    [{ ok: false, code: "CONNECTOR_SOURCE_ACCESS_UNAVAILABLE" }, "unavailable"],
  ])("maps the viewer chokepoint's %j to %s, asking it for this viewer", async (answer, expected) => {
    m.access.mockResolvedValue(answer);
    expect(await deps().access(WS, [id(1)], USER)).toBe(expected);
    expect(m.access).toHaveBeenCalledWith(WS, [id(1)], USER);
  });
  it.each([
    [{ ok: true, status: null }, "none"], [{ ok: true, status: { deletionId: "d" } }, "pending"], [{ ok: false, code: "CUSTOMER_SOURCE_DELETE_STORE_FAILED" }, "unavailable"],
  ])("maps the deletion ledger's %j to %s", async (answer, expected) => {
    m.deletion.mockResolvedValue(answer);
    expect(await deps().deletion(WS, id(1))).toBe(expected);
    expect(m.deletion).toHaveBeenCalledWith(WS, id(1));
  });
  it("reads the legal hold the lifecycle route reads", async () => {
    m.hold.mockResolvedValue("active");
    expect(await deps().legalHold(WS)).toBe("active");
    expect(m.hold).toHaveBeenCalledWith(WS);
  });
  it("reads the newest 50 runs, and a store that cannot answer is not an empty list", async () => {
    m.jobs.mockResolvedValue({ ok: true, value: [{ jobId: JOB }] });
    expect(await deps().runs(WS)).toEqual({ ok: true, runs: [{ jobId: JOB }] });
    expect(m.jobs).toHaveBeenCalledWith(WS, 50);
    m.jobs.mockResolvedValue({ ok: false, code: "COMPILE_JOB_STORE_READ_FAILED" });
    expect(await deps().runs(WS)).toEqual({ ok: false });
  });
  it("carries the request's own revalidation through unchanged", async () => {
    const refused = async () => ({ ok: false as const, code: "AUTH_REQUIRED", status: 401 });
    expect(await realReprocessDeps(refused).stillAuthorized()).toEqual({ ok: false, code: "AUTH_REQUIRED", status: 401 });
  });
});

describe("the pre-spend checks, in the Compile button's order", () => {
  it("passes a set the button would accept, having asked the approval lineage, the customer-data gate and nothing about a trial", async () => {
    expect(await deps().preflight(input())).toEqual({ ok: true });
    expect(m.intakeSet).toHaveBeenCalledWith({ workspaceKey: WS, userId: USER, documentIds: [id(1), id(2)] });
    expect(m.admit).toHaveBeenCalledWith(WS, "direct_upload");
    expect(m.trial).not.toHaveBeenCalled();
    expect(m.scope).not.toHaveBeenCalled();
  });
  it("refuses a set too large to run again as one job before it asks anyone anything", async () => {
    const big = Array.from({ length: COMPILE_MAX_DOCUMENTS + 1 }, (_, n) => id(n + 1));
    expect(await deps().preflight(input({ documentIds: big }))).toEqual({ ok: false, code: "SOURCE_REPROCESS_CORPUS_RUN", status: 409 });
    expect(m.intakeSet).not.toHaveBeenCalled();
    expect(m.admit).not.toHaveBeenCalled();
  });
  it("passes the approval lineage's refusal and status through and stops there", async () => {
    m.intakeSet.mockResolvedValue({ ok: false, code: "INTAKE_PRICE_STALE", status: 409 });
    expect(await deps().preflight(input({ trial: true }))).toEqual({ ok: false, code: "INTAKE_PRICE_STALE", status: 409 });
    expect(m.admit).not.toHaveBeenCalled();
    expect(m.trial).not.toHaveBeenCalled();
  });
  it("refuses a workspace whose customer-data gate is closed", async () => {
    m.admit.mockResolvedValue(false);
    expect(await deps().preflight(input())).toEqual({ ok: false, code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE", status: 403 });
  });
  it("reads the sources' scope when the v2 gate is on, and admits by that scope; a scope that cannot be read is a 503", async () => {
    vi.stubEnv("TAVONEL_CUSTOMER_DATA_GATE_VERSION", "v2");
    m.scope.mockResolvedValue({ ok: true, scope: "connector" });
    expect(await deps().preflight(input())).toEqual({ ok: true });
    expect(m.scope).toHaveBeenCalledWith(WS, [id(1), id(2)]);
    expect(m.admit).toHaveBeenCalledWith(WS, "connector");
    m.scope.mockResolvedValue({ ok: false, code: "CUSTOMER_SOURCE_SCOPE_UNAVAILABLE" });
    expect(await deps().preflight(input())).toEqual({ ok: false, code: "CUSTOMER_SOURCE_SCOPE_UNAVAILABLE", status: 503 });
  });
  it("asks the trial's capacity under the re-run's own key, and refuses an evaluation that has used its World with a 402", async () => {
    await deps().preflight(input({ trial: true }));
    expect(m.trial).toHaveBeenCalledWith(WS, USER, compileRerunIdempotencyKey(WS, [id(1), id(2)], JOB));
    m.trial.mockResolvedValue({ ok: true, allowed: false, code: "TRIAL_WORLD_LIMIT_REACHED" });
    expect(await deps().preflight(input({ trial: true }))).toEqual({ ok: false, code: "TRIAL_WORLD_LIMIT_REACHED", status: 402 });
    m.trial.mockResolvedValue({ ok: false, code: "TRIAL_STORE_NOT_CONFIGURED" });
    expect(await deps().preflight(input({ trial: true }))).toEqual({ ok: false, code: "TRIAL_STORE_NOT_CONFIGURED", status: 503 });
  });
});

describe("the one writer", () => {
  const call = { workspaceKey: WS, userId: USER, authorizationRevision: 5, documentIds: [id(1), id(2)], followsJobId: JOB };
  it("enqueues once, as the person, at their authorization epoch, following the settled run", async () => {
    m.enqueue.mockResolvedValue({ ok: true, value: { jobId: `cjob-${"9".repeat(32)}`, state: "preflight", created: true } });
    expect(await deps().enqueue(call)).toEqual({ ok: true, jobId: `cjob-${"9".repeat(32)}`, state: "preflight", created: true });
    expect(m.enqueue).toHaveBeenCalledTimes(1);
    expect(m.enqueue).toHaveBeenCalledWith({
      workspaceKey: WS, createdByUserId: USER, documentIds: [id(1), id(2)], rerunOfJobId: JOB, authorizationRevision: 5, connectorViewerEnabled: false,
    });
  });
  it.each([
    ["COMPILE_JOB_SCOPE_INVALID", 400], ["COMPILE_JOB_SLOT_CONFLICT", 409], ["COMPILE_JOB_WORKSPACE_LIMIT_REACHED", 429],
    ["COMPILE_JOB_STORE_WRITE_FAILED", 503], ["COMPILE_JOB_STORE_NOT_CONFIGURED", 503],
  ])("answers the store's %s with the status the Compile button gives it, %d", async (code, status) => {
    m.enqueue.mockResolvedValue({ ok: false, code });
    expect(await deps().enqueue(call)).toEqual({ ok: false, code, status });
  });
});
