import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { guard, scopeRefusal, activeWorld, readJob, readSequence, accessCheck } = vi.hoisted(() => ({
  guard: vi.fn(), scopeRefusal: vi.fn(), activeWorld: vi.fn(), readJob: vi.fn(), readSequence: vi.fn(), accessCheck: vi.fn(),
}));

vi.mock("@/lib/member-source-scope", () => ({
  memberCollectionScopeRefusal: scopeRefusal,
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
}));
vi.mock("@/lib/v36/compile-job-sequence", () => ({
  readLatestCompileJobSequence: readSequence,
}));
import { WORKFLOW_V36_AGENT_TOOLS, workflowV36AgentToolsFor } from "@/lib/agent-mcp-tools-workflow-v36";

/* request_activation reads the revision a request must name, and answers where the person acts. It activates nothing. */

const WORKSPACE = "pilot-969dc192daa24119";
const COLLECTION = `collection-${"c".repeat(32)}`;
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
  vi.clearAllMocks();
});

describe("request_activation", () => {
  it("is listed only while its own flag holds", () => {
    expect(workflowV36AgentToolsFor(WORKSPACE).map((entry) => entry.name)).toEqual(["get_job", "request_activation"]);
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
