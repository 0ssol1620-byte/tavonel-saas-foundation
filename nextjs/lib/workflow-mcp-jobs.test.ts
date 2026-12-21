import { beforeEach, describe, expect, it, vi } from "vitest";

/*
  The real job adapter, with the job store and the source gates replaced by mocks. It proves which
  existing interfaces the workflow server calls and with what: nothing here talks to a database.
*/
const mocks = vi.hoisted(() => ({
  enqueueCompileJob: vi.fn(), readCompileJob: vi.fn(), readCompileJobEvents: vi.fn(), advanceCompileJob: vi.fn(),
  assertIntake: vi.fn(), canAdmit: vi.fn(), sourceScope: vi.fn(), sourceAccess: vi.fn(), viewerLink: vi.fn(),
}));
vi.mock("@/lib/compile-job-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./compile-job-store")>()),
  enqueueCompileJob: mocks.enqueueCompileJob, readCompileJob: mocks.readCompileJob,
  readCompileJobEvents: mocks.readCompileJobEvents, advanceCompileJob: mocks.advanceCompileJob,
}));
vi.mock("@/lib/compute-reservation", async (importOriginal) => ({ ...(await importOriginal<typeof import("./compute-reservation")>()), assertFoundationIntakeCompileSet: mocks.assertIntake }));
vi.mock("@/lib/customer-data-admission", async (importOriginal) => ({ ...(await importOriginal<typeof import("./customer-data-admission")>()), canAdmitCustomerSource: mocks.canAdmit }));
vi.mock("@/lib/customer-source-scope", async (importOriginal) => ({ ...(await importOriginal<typeof import("./customer-source-scope")>()), readCustomerSourceScope: mocks.sourceScope }));
vi.mock("@/lib/connector-source-access", async (importOriginal) => ({ ...(await importOriginal<typeof import("./connector-source-access")>()), checkConnectorSourceAccessForViewer: mocks.sourceAccess }));
vi.mock("@/lib/connector-oauth", async (importOriginal) => ({ ...(await importOriginal<typeof import("./connector-oauth")>()), googleDriveViewerLinkEnabled: mocks.viewerLink }));

import { createCompileJobPort } from "./workflow-mcp-jobs";
import { DOC_A, DOC_B, JOB_ID, OTHER_USER, USER, WS, principal } from "./workflow-mcp-testkit";

const job = (over = {}) => ({
  jobId: JOB_ID, workspaceKey: WS, createdByUserId: USER, authorizationRevision: 7, documentIds: [DOC_A, DOC_B], state: "reading",
  collectionId: null, errorCode: null, blocked: [{ documentId: DOC_A, kind: "security", reason: "ENCRYPTED_ARCHIVE" }],
  blockedResolution: null, documentsTotal: 2, documentsReady: 1, corpusId: null, batchIndex: null, batchCount: null,
  createdAt: "2026-11-30T00:00:00.000Z", updatedAt: "2026-11-30T00:01:00.000Z", settledAt: null, ...over,
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.assertIntake.mockResolvedValue({ ok: true });
  mocks.canAdmit.mockResolvedValue(true);
  mocks.sourceScope.mockResolvedValue({ ok: true, scope: "direct_upload" });
  mocks.sourceAccess.mockResolvedValue({ ok: true });
  mocks.viewerLink.mockReturnValue(false);
  mocks.enqueueCompileJob.mockResolvedValue({ ok: true, value: { jobId: JOB_ID, state: "preflight", created: true } });
  mocks.readCompileJob.mockResolvedValue({ ok: true, value: job() });
});

describe("source gates (the compile route's own preflight, not a copy of its policy)", () => {
  it("passes when every existing gate passes, calling each with the server-held principal", async () => {
    expect(await createCompileJobPort().checkSources(principal(), [DOC_A, DOC_B])).toEqual({ ok: true });
    expect(mocks.assertIntake).toHaveBeenCalledWith({ workspaceKey: WS, userId: USER, documentIds: [DOC_A, DOC_B] });
    expect(mocks.canAdmit).toHaveBeenCalledWith(WS, "direct_upload");
    expect(mocks.sourceAccess).toHaveBeenCalledWith(WS, [DOC_A, DOC_B], USER);
  });
  it("refuses with the intake gate's code", async () => {
    mocks.assertIntake.mockResolvedValue({ ok: false, code: "INTAKE_APPROVAL_COMPILE_SET_INVALID", status: 400 });
    expect(await createCompileJobPort().checkSources(principal(), [DOC_A])).toEqual({ ok: false, code: "INTAKE_APPROVAL_COMPILE_SET_INVALID", retryable: false });
  });
  it("refuses a workspace that customer data is not enabled for", async () => {
    mocks.canAdmit.mockResolvedValue(false);
    expect(await createCompileJobPort().checkSources(principal(), [DOC_A])).toMatchObject({ ok: false, code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE" });
  });
  it("refuses a denied connector source and marks an unavailable one retryable", async () => {
    mocks.sourceAccess.mockResolvedValue({ ok: false, code: "CONNECTOR_SOURCE_ACCESS_DENIED" });
    expect(await createCompileJobPort().checkSources(principal(), [DOC_A])).toMatchObject({ ok: false, code: "CONNECTOR_SOURCE_ACCESS_DENIED", retryable: false });
    mocks.sourceAccess.mockResolvedValue({ ok: false, code: "CONNECTOR_SOURCE_ACCESS_UNAVAILABLE" });
    expect(await createCompileJobPort().checkSources(principal(), [DOC_A])).toMatchObject({ ok: false, retryable: true });
  });
  it("reads the customer source scope only when the v2 gate is on, as the route does", async () => {
    await createCompileJobPort({ env: {} }).checkSources(principal(), [DOC_A]);
    expect(mocks.sourceScope).not.toHaveBeenCalled();
    mocks.sourceScope.mockResolvedValue({ ok: true, scope: "connector" });
    await createCompileJobPort({ env: { TAVONEL_CUSTOMER_DATA_GATE_VERSION: "v2" } }).checkSources(principal(), [DOC_A]);
    expect(mocks.canAdmit).toHaveBeenLastCalledWith(WS, "connector");
  });
  it("turns a throwing gate into a retryable unavailable answer", async () => {
    mocks.sourceAccess.mockRejectedValue(new Error("boom"));
    expect(await createCompileJobPort().checkSources(principal(), [DOC_A])).toMatchObject({ ok: false, retryable: true });
  });
});

describe("enqueue", () => {
  it("re-checks the sources, then enqueues through the job store interface (mocked here, not a database) with the principal's epoch", async () => {
    const result = await createCompileJobPort().enqueue(principal(), [DOC_B, DOC_A]);
    expect(result).toEqual({ ok: true, jobId: JOB_ID, state: "preflight", created: true });
    expect(mocks.sourceAccess).toHaveBeenCalled();
    expect(mocks.enqueueCompileJob).toHaveBeenCalledWith({ workspaceKey: WS, createdByUserId: USER, authorizationRevision: 7, connectorViewerEnabled: false, documentIds: [DOC_B, DOC_A] });
  });
  it("does not enqueue when a gate refuses", async () => {
    mocks.sourceAccess.mockResolvedValue({ ok: false, code: "CONNECTOR_SOURCE_ACCESS_DENIED" });
    expect(await createCompileJobPort().enqueue(principal(), [DOC_A])).toMatchObject({ ok: false, code: "CONNECTOR_SOURCE_ACCESS_DENIED" });
    expect(mocks.enqueueCompileJob).not.toHaveBeenCalled();
  });
  it.each([
    ["COMPILE_JOB_WORKSPACE_LIMIT_REACHED", true], ["COMPILE_JOB_STORE_WRITE_FAILED", true], ["COMPILE_JOB_STORE_NOT_CONFIGURED", true],
    ["COMPILE_JOB_SLOT_CONFLICT", false], ["COMPILE_JOB_SCOPE_INVALID", false],
  ])("maps the store's %s (retryable %s)", async (code, retryable) => {
    mocks.enqueueCompileJob.mockResolvedValue({ ok: false, code });
    expect(await createCompileJobPort().enqueue(principal(), [DOC_A])).toEqual({ ok: false, code, retryable });
  });
});

describe("read, events and cancel", () => {
  it("reads inside the principal's workspace and hides document ids from the view", async () => {
    const result = await createCompileJobPort().read(principal(), JOB_ID);
    expect(mocks.readCompileJob).toHaveBeenCalledWith(WS, JOB_ID);
    expect(result).toMatchObject({ ok: true, job: { jobId: JOB_ID, state: "reading", documentsTotal: 2, documentsReady: 1, createdByUserId: USER, blocked: [{ kind: "security", reason: "ENCRYPTED_ARCHIVE" }] } });
    expect(JSON.stringify(result)).not.toContain(DOC_A);
  });
  it("maps a missing job and a store failure", async () => {
    mocks.readCompileJob.mockResolvedValue({ ok: false, code: "COMPILE_JOB_NOT_FOUND" });
    expect(await createCompileJobPort().read(principal(), JOB_ID)).toEqual({ ok: false, code: "COMPILE_JOB_NOT_FOUND", retryable: false });
    mocks.readCompileJob.mockResolvedValue({ ok: false, code: "COMPILE_JOB_STORE_READ_FAILED" });
    expect(await createCompileJobPort().read(principal(), JOB_ID)).toEqual({ ok: false, code: "COMPILE_JOB_STORE_READ_FAILED", retryable: true });
  });
  it("lists events after a sequence, as plain views without the event detail", async () => {
    mocks.readCompileJobEvents.mockResolvedValue({ ok: true, value: [{ sequence: 3, jobId: JOB_ID, eventType: "advanced", state: "reading", documentsTotal: 2, documentsReady: 1, errorCode: null, detail: { secret: "x" }, occurredAt: "2026-11-30T00:01:00.000Z" }] });
    const result = await createCompileJobPort().events(principal(), JOB_ID, 2);
    expect(mocks.readCompileJobEvents).toHaveBeenCalledWith(WS, JOB_ID, 2, 50);
    expect(result).toEqual({ ok: true, events: [{ sequence: 3, state: "reading", documentsReady: 1, occurredAt: "2026-11-30T00:01:00.000Z" }] });
  });
  it("cancels by advancing to cancelled, like the route; an already cancelled job is success", async () => {
    mocks.advanceCompileJob.mockResolvedValue({ ok: true, value: { state: "cancelled", changed: true } });
    expect(await createCompileJobPort().cancel(principal(), JOB_ID)).toEqual({ ok: true, state: "cancelled", cancelled: true });
    expect(mocks.advanceCompileJob).toHaveBeenCalledWith({ workspaceKey: WS, jobId: JOB_ID, state: "cancelled" });
    mocks.readCompileJob.mockResolvedValue({ ok: true, value: job({ state: "cancelled" }) });
    mocks.advanceCompileJob.mockClear();
    expect(await createCompileJobPort().cancel(principal(), JOB_ID)).toEqual({ ok: true, state: "cancelled", cancelled: true });
    expect(mocks.advanceCompileJob).not.toHaveBeenCalled();
  });
  it("refuses to cancel a settled job and never calls the store's advance for it", async () => {
    mocks.readCompileJob.mockResolvedValue({ ok: true, value: job({ state: "ready" }) });
    expect(await createCompileJobPort().cancel(principal({ userId: OTHER_USER }), JOB_ID)).toEqual({ ok: false, code: "COMPILE_JOB_ALREADY_SETTLED", retryable: false });
    expect(mocks.advanceCompileJob).not.toHaveBeenCalled();
  });
});
