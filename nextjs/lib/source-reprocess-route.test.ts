import { beforeEach, describe, expect, it, vi } from "vitest";

/*
  W-E2E-11, the route. The decisions are lib/source-reprocess.test.ts's; this proves what the route adds around them: off is a
  404 before any credential is read, the credential is a person's, the approval is in the request, the body is closed, and the
  answer carries nothing but codes and counts.
*/

const { authorize, revalidate, audit, deps, enqueue, preflight } = vi.hoisted(() => ({
  authorize: vi.fn(), revalidate: vi.fn(), audit: vi.fn(), deps: vi.fn(), enqueue: vi.fn(), preflight: vi.fn(),
}));
vi.mock("@/lib/developer-auth", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/developer-auth")>()),
  authorizeFoundationRequest: authorize,
  revalidateFoundationAuthorization: revalidate,
}));
vi.mock("@/lib/enterprise-store", () => ({ appendServiceAuditEvent: audit }));
vi.mock("@/lib/source-reprocess-deps", () => ({ realReprocessDeps: deps }));

import { GET, POST } from "../app/api/documents/[id]/reprocess/route";
import type { ReprocessDeps, RunView } from "./source-reprocess";

const WS = "pilot-routetest01";
const USER = "77777777-7777-4777-8777-777777777777";
const DOC = "00000000-0000-4000-8000-000000000001";
const JOB = `cjob-${"1".repeat(32)}`;
const session = { kind: "session", workspaceKey: WS, userId: USER, workspaceRole: "member", authorizationRevision: 4, accessSource: "paid", scopes: [], keyId: null };
const url = `https://tavonel.test/api/documents/${DOC}/reprocess`;
const context = (id = DOC) => ({ params: Promise.resolve({ id }) });
const post = (body: unknown, headers: Record<string, string> = {}) => new Request(url, {
  method: "POST", headers: { "content-type": "application/json", authorization: "Bearer session", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body),
});
const get = () => new Request(url, { headers: { authorization: "Bearer session" } });
const run = (over: Partial<RunView> = {}): RunView => ({ jobId: JOB, state: "ready", documentIds: [DOC], corpusId: null, compilationMode: "document_batch", ...over });

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("TAVONEL_SOURCE_REPROCESS_ENABLED", "true");
  authorize.mockResolvedValue({ ok: true, principal: session });
  revalidate.mockResolvedValue({ ok: true });
  audit.mockResolvedValue({ ok: true, eventId: "e" });
  enqueue.mockResolvedValue({ ok: true, jobId: `cjob-${"9".repeat(32)}`, state: "preflight", created: true });
  preflight.mockResolvedValue({ ok: true });
  let runs: RunView[] = [run()];
  const fake = (stillAuthorized: ReprocessDeps["stillAuthorized"]): ReprocessDeps => ({
    listDocuments: async () => ({ ok: true, documents: [{ documentId: DOC, state: "ocr_ready" }] }),
    access: async () => "ok", deletion: async () => "none", legalHold: async () => "inactive",
    runs: async () => ({ ok: true, runs }), stillAuthorized, preflight, enqueue,
  });
  deps.mockImplementation(fake);
  (globalThis as { __setRuns?: (next: RunView[]) => void }).__setRuns = (next) => { runs = next; };
});
const setRuns = (next: RunView[]) => (globalThis as unknown as { __setRuns: (next: RunView[]) => void }).__setRuns(next);

describe("the flag is off", () => {
  it.each([undefined, "", "TRUE", "1", "yes", " true", "true "])("answers an empty 404 for %j, before any credential is read, for both methods", async (value) => {
    if (value === undefined) vi.unstubAllEnvs(); else vi.stubEnv("TAVONEL_SOURCE_REPROCESS_ENABLED", value);
    for (const response of [await GET(get(), context()), await POST(post({ action: "reprocess", approve: true }), context())]) {
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("");
    }
    expect(authorize).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
  it("is the same answer as an id that does not exist when it is on and the flag is off for a stranger: nothing about the source", async () => {
    vi.stubEnv("TAVONEL_SOURCE_REPROCESS_ENABLED", "false");
    const response = await POST(post({ action: "reprocess", approve: true }), context("not-an-id"));
    expect([response.status, await response.text()]).toEqual([404, ""]);
  });
});

describe("whose act it is", () => {
  it("refuses a request with no credential, whatever the origin and content type, for want of the credential", async () => {
    authorize.mockResolvedValue({ ok: false, code: "AUTH_REQUIRED", status: 401 });
    for (const headers of <Record<string, string>[]>[
      { origin: "https://attacker.test", "content-type": "application/json" },
      { "content-type": "application/json" },
      { origin: "https://tavonel.com.attacker.test", "content-type": "application/json" },
      { origin: "https://attacker.test", "content-type": "text/plain;charset=UTF-8" },
      { origin: "https://attacker.test", "content-type": "multipart/form-data; boundary=x" },
    ]) {
      const response = await POST(new Request(url, { method: "POST", headers, body: JSON.stringify({ action: "reprocess", approve: true }) }), context());
      expect([response.status, await response.json()]).toEqual([401, { code: "AUTH_REQUIRED" }]);
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
    }
    expect(enqueue).not.toHaveBeenCalled();
  });
  it("refuses an API key: only a signed-in person starts it, so an agent that holds a key cannot", async () => {
    authorize.mockResolvedValue({ ok: true, principal: { ...session, kind: "api-key", keyId: "k" } });
    for (const response of [await POST(post({ action: "reprocess", approve: true }), context()), await GET(get(), context())]) {
      expect([response.status, await response.json()]).toEqual([403, { code: "SOURCE_REPROCESS_SESSION_REQUIRED" }]);
    }
    expect(enqueue).not.toHaveBeenCalled();
  });
  it("asks for the compile scope and the observer plan, as the Compile button does", async () => {
    await POST(post({ action: "reprocess", approve: true }), context());
    expect(authorize).toHaveBeenCalledWith(expect.any(Request), "collections:compile", "observer");
  });
});

describe("the request", () => {
  it.each([
    ["no approval", { action: "reprocess" }, "SOURCE_REPROCESS_APPROVAL_REQUIRED"],
    ["approve false", { action: "reprocess", approve: false }, "SOURCE_REPROCESS_APPROVAL_REQUIRED"],
    ["approve as a string", { action: "reprocess", approve: "true" }, "SOURCE_REPROCESS_APPROVAL_REQUIRED"],
    ["approve as 1", { action: "recover", approve: 1 }, "SOURCE_REPROCESS_APPROVAL_REQUIRED"],
    ["no action", { approve: true }, "SOURCE_REPROCESS_INPUT_INVALID"],
    ["an unknown action", { action: "delete", approve: true }, "SOURCE_REPROCESS_INPUT_INVALID"],
    ["an extra key (a workspace the caller would like to name)", { action: "reprocess", approve: true, workspaceKey: "pilot-other" }, "SOURCE_REPROCESS_INPUT_INVALID"],
    ["an extra key (a document set)", { action: "reprocess", approve: true, documentIds: [DOC] }, "SOURCE_REPROCESS_INPUT_INVALID"],
    ["an array", [{ action: "reprocess", approve: true }], "SOURCE_REPROCESS_INPUT_INVALID"],
    ["null", null, "SOURCE_REPROCESS_INPUT_INVALID"],
    ["not JSON", "{nope", "SOURCE_REPROCESS_INPUT_INVALID"],
  ])("refuses %s with 400 and starts nothing", async (_name, body, code) => {
    const response = await POST(post(body as never), context());
    expect([response.status, await response.json()]).toEqual([400, { code }]);
    expect(enqueue).not.toHaveBeenCalled();
    expect(preflight).not.toHaveBeenCalled();
  });
  it("refuses a body that is not declared JSON (a form post) with 415", async () => {
    const response = await POST(post({ action: "reprocess", approve: true }, { "content-type": "text/plain" }), context());
    expect(response.status).toBe(415);
    expect(enqueue).not.toHaveBeenCalled();
  });
  it("refuses an oversized body", async () => {
    const response = await POST(post(JSON.stringify({ action: "reprocess", approve: true, pad: "x".repeat(2_000) })), context());
    expect(response.status).toBe(413);
  });
  it.each(["x", "../../etc", "00000000-0000-4000-8000-00000000000g", `${DOC}/x`])("refuses the id %j before reading anything", async (id) => {
    const response = await POST(post({ action: "reprocess", approve: true }), context(id));
    expect(response.status).toBe(400);
    expect(authorize).not.toHaveBeenCalled();
  });
});

describe("the act", () => {
  it("starts one job, answers 202 with the job and counts only, and records who asked", async () => {
    const response = await POST(post({ action: "reprocess", approve: true }), context());
    expect(response.status).toBe(202);
    expect(response.headers.get("location")).toBe(`/api/compile-jobs/cjob-${"9".repeat(32)}`);
    expect(await response.json()).toEqual({
      code: "SOURCE_REPROCESS_STARTED", documentId: DOC, action: "reprocess", jobId: `cjob-${"9".repeat(32)}`, state: "preflight", sources: 1, auditRecorded: true,
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      workspaceKey: WS, action: "source.reprocess_requested", targetType: "document", targetId: `${DOC}:cjob-${"9".repeat(32)}`, outcome: "succeeded",
      details: { requestedByUserId: USER, action: "reprocess", jobId: `cjob-${"9".repeat(32)}`, sources: 1 },
    }));
  });
  it("answers 200 and ALREADY_STARTED for the same approval acted on twice, with the same job", async () => {
    enqueue.mockResolvedValueOnce({ ok: true, jobId: JOB, state: "reading", created: false });
    const response = await POST(post({ action: "reprocess", approve: true }), context());
    expect(response.status).toBe(200);
    expect((await response.json()).code).toBe("SOURCE_REPROCESS_ALREADY_STARTED");
  });
  it("revalidates the person's authority before the spend, and a revoked one starts nothing", async () => {
    revalidate.mockResolvedValue({ ok: false, code: "WORKSPACE_ACCESS_REVOKED", status: 403 });
    const response = await POST(post({ action: "reprocess", approve: true }), context());
    expect([response.status, await response.json()]).toEqual([403, { code: "WORKSPACE_ACCESS_REVOKED" }]);
    expect(revalidate).toHaveBeenCalledTimes(1);
    expect(preflight).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });
  it("still answers the job when only the audit store is down, and says the audit was not recorded", async () => {
    audit.mockResolvedValue({ ok: false, code: "ENTERPRISE_STORE_UNAVAILABLE" });
    const response = await POST(post({ action: "reprocess", approve: true }), context());
    expect(response.status).toBe(202);
    expect((await response.json()).auditRecorded).toBe(false);
  });
  it("carries a refusal's code and nothing else (no state of the run, no plan numbers, no cost)", async () => {
    setRuns([run({ state: "reading" })]);
    const response = await POST(post({ action: "reprocess", approve: true }), context());
    expect([response.status, await response.json()]).toEqual([409, { code: "SOURCE_REPROCESS_RUN_IN_FLIGHT" }]);
    expect(audit).not.toHaveBeenCalled();
  });
  it("lets recover act on a failed run and refuses reprocess of it", async () => {
    setRuns([run({ state: "failed" })]);
    expect((await POST(post({ action: "reprocess", approve: true }), context())).status).toBe(409);
    expect(enqueue).not.toHaveBeenCalled();
    expect((await POST(post({ action: "recover", approve: true }), context())).status).toBe(202);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});

describe("the plan (GET)", () => {
  it("answers the plan and starts nothing", async () => {
    const response = await GET(get(), context());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ code: "OK", plan: { documentId: DOC, state: "ocr_ready", lastRun: "ready", sources: 1, actions: { reprocess: true, recover: false } } });
    expect(enqueue).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
  it("is never cached", async () => {
    expect((await GET(get(), context())).headers.get("cache-control")).toBe("no-store");
  });
});
