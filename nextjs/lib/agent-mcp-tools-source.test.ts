import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReprocessDeps, RunView } from "./source-reprocess";

/*
  W-E2E-7: get_source_status and the three source requests (request_reprocess_source, request_recover_source, request_cleanup_source) in
  lib/agent-mcp-tools-workflow.ts, driven through POST /api/agent-mcp. The listing readers are fakes over one in-memory workspace
  (the same four readers lib/agent-mcp-tools.test.ts fakes for list_documents). Every write the product has near a source is a spy
  that must never be called: these tools read, or say where a person acts.
*/

const WS = "pilot-a";
const PERSON = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
const GRANT = "9a9a9a9a-9a9a-4a9a-8a9a-9a9a9a9a9a9a";
const doc = (n: number) => `0a000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const D_SANITIZED = doc(1);
const D_READY = doc(2);
const D_REVIEW = doc(3);
const D_REFUSED = doc(4);
const D_STORED = doc(5);
const D_HIDDEN = doc(6); // listed, but this person may not read it
const D_DELETED = doc(7); // tombstoned
const D_ABSENT = doc(8); // never uploaded here (another workspace's id looks exactly like this)
const TOKEN = `tvnl_agt_${"p".repeat(12)}_${"s".repeat(43)}`;
const REPROCESS_ON = { TAVONEL_SOURCE_REPROCESS_ENABLED: "true" };
const FLAGS = { TAVONEL_AGENT_PROPOSALS_ENABLED: "true", TAVONEL_AGENT_PROPOSALS_COHORT: WS, TAVONEL_AGENT_WORKFLOW_TOOLS_ENABLED: "true" };
const SOURCE_FOUR = ["get_source_status", "request_reprocess_source", "request_recover_source", "request_cleanup_source"];
const REQUESTS = [["request_reprocess_source", "reprocess"], ["request_recover_source", "recover"], ["request_cleanup_source", "cleanup"]] as const;

const mocks = vi.hoisted(() => ({
  hold: vi.fn(), deletionStatus: vi.fn(), authorize: vi.fn(), access: vi.fn(), persistAudit: vi.fn(), listObjects: vi.fn(), tombstoned: vi.fn(), quarantine: vi.fn(), listJobs: vi.fn(),
  // Everything that could write near a source: never called.
  requestDeletion: vi.fn(), createProposal: vi.fn(), createProposalBatch: vi.fn(), advanceCompileJob: vi.fn(), putObject: vi.fn(),
}));

vi.mock("@/lib/connector-source-access", () => ({ checkConnectorSourceAccessForViewer: mocks.access, checkConnectorSourceAccess: mocks.access }));
vi.mock("@/lib/developer-auth", async (original) => ({ ...(await original<Record<string, unknown>>()), authorizeAgentRequest: mocks.authorize }));
vi.mock("@/lib/remote-mcp-audit-store", async (original) => ({ ...(await original<Record<string, unknown>>()), persistRemoteMcpAudit: mocks.persistAudit }));
vi.mock("@/lib/r2-objects", async (original) => ({ ...(await original<Record<string, unknown>>()), listImmutableWorkspaceObjects: mocks.listObjects }));
vi.mock("@/lib/r2-synthetic-canary", async (original) => ({
  ...(await original<Record<string, unknown>>()), readR2SignerEnv: () => ({ bucket: "b" }), listFoundationQuarantineRejects: mocks.quarantine,
}));
vi.mock("@/lib/customer-source-lifecycle", async (original) => ({
  ...(await original<Record<string, unknown>>()), readTombstonedUploadDocumentIds: mocks.tombstoned, requestCustomerSourceDeletion: mocks.requestDeletion,
  readSourceLegalHoldState: mocks.hold, readCustomerSourceDeletionStatus: mocks.deletionStatus,
}));
vi.mock("@/lib/change-proposals", async (original) => ({
  ...(await original<Record<string, unknown>>()), createProposal: mocks.createProposal, createProposalBatch: mocks.createProposalBatch,
}));
vi.mock("@/lib/compile-job-store", async (original) => ({ ...(await original<Record<string, unknown>>()), advanceCompileJob: mocks.advanceCompileJob, listWorkspaceCompileJobs: mocks.listJobs }));

const registry = await import("./agent-mcp-registry");
const tools = await import("./agent-mcp-tools");
const workflow = await import("./agent-mcp-tools-workflow");
const { startSourceReprocess } = await import("./source-reprocess");
const guard = await import("./agent-mcp-tools-guard");
const limits = await import("./remote-mcp-limits");
const { POST } = await import("@/app/api/agent-mcp/route");

const principal = { kind: "agent", workspaceKey: WS, userId: PERSON, keyId: "k", grantId: GRANT, scopes: ["agent:read", "agent:propose"], authorizationRevision: 3, workspaceRole: "owner" } as const;

const obj = (id: string, file: string) => ({ key: `immutable/${WS}/${WS}/${id}/${"a".repeat(64)}/${file}`, size: 10, lastModified: "2026-12-05T10:00:00.000Z" });

const job = (documentId: string, state: string, n = 1, over: Record<string, unknown> = {}) => ({ jobId: `cjob-${n.toString(16).padStart(32, "0")}`, workspaceKey: WS, documentIds: [documentId], state, corpusId: null, compilationMode: "document_batch", ...over });
let jobs: unknown[];
let jobsDown: boolean;
let unreadable: Set<string>;
let listingDown: "no" | "refused" | "throws";
let accessDown: boolean;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.hold.mockResolvedValue("inactive");
  mocks.deletionStatus.mockResolvedValue({ ok: true, status: null });
  limits.resetRemoteMcpLimits();
  unreadable = new Set([D_HIDDEN]);
  jobs = [job(D_READY, "ready")];
  jobsDown = false;
  mocks.listJobs.mockImplementation(async () => (jobsDown ? { ok: false, code: "COMPILE_JOB_STORE_READ_FAILED" } : { ok: true, value: jobs }));
  listingDown = "no";
  accessDown = false;
  mocks.authorize.mockImplementation(async () => ({ ok: true, principal }));
  mocks.persistAudit.mockResolvedValue({ ok: true, stored: "event" });
  mocks.listObjects.mockImplementation(async () => {
    if (listingDown === "throws") throw new TypeError("bucket exploded secret=hunter2");
    if (listingDown === "refused") return { ok: false, code: "R2_LIST_FAILED" };
    return { ok: true, objects: [
      obj(D_SANITIZED, "sanitized.pdf"),
      obj(D_READY, "sanitized.pdf"), obj(D_READY, "ocr.json"),
      obj(D_REVIEW, "sanitized.pdf"), obj(D_REVIEW, "ocr-review.json"),
      obj(D_HIDDEN, "sanitized.pdf"),
      obj(D_DELETED, "sanitized.pdf"),
    ] };
  });
  mocks.tombstoned.mockResolvedValue({ ok: true, ids: new Set([D_DELETED]) });
  mocks.quarantine.mockResolvedValue({ ok: true, documentIds: [D_REFUSED], storedDocumentIds: [D_STORED], truncated: false });
  mocks.access.mockImplementation(async (_ws: string, ids: string[]) => {
    if (accessDown) return { ok: false, code: "CONNECTOR_SOURCE_ACCESS_UNAVAILABLE" };
    return ids.some((id) => unreadable.has(id)) ? { ok: false, code: "CONNECTOR_SOURCE_ACCESS_DENIED" } : { ok: true };
  });
});
afterEach(() => vi.unstubAllEnvs());

const setFlags = (flags: Record<string, string>) => { for (const [name, value] of Object.entries(flags)) vi.stubEnv(name, value); };
const WRITES = () => [mocks.requestDeletion, mocks.createProposal, mocks.createProposalBatch, mocks.advanceCompileJob, mocks.putObject];
const expectNoWrites = () => { for (const spy of WRITES()) expect(spy).not.toHaveBeenCalled(); };

async function rpc(body: Record<string, unknown>) {
  const response = await POST(new Request("https://tavonel.test/api/agent-mcp", {
    method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
  }));
  return { status: response.status, text: await response.text() };
}
async function callTool(name: string, args?: unknown) {
  const answered = await rpc({ method: "tools/call", params: { name, arguments: args } });
  const body = JSON.parse(answered.text) as { result?: { content: { text: string }[]; isError?: boolean }; error?: { message: string } };
  const text = body.result?.content[0]?.text;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a parsed tool answer is read by path in the assertions
  return { raw: answered.text, error: body.error?.message, code: body.result?.isError ? text : undefined, output: body.result && !body.result.isError ? JSON.parse(text!) as Record<string, any> : undefined };
}
const listed = async () => (JSON.parse((await rpc({ method: "tools/list" })).text) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);

// ---- the flag ------------------------------------------------------------------------------------------------------------------

describe("flag off: the four tools do not exist", () => {
  it("are not in tools/list, and tools/list is the nine", async () => {
    setFlags({ TAVONEL_AGENT_PROPOSALS_ENABLED: "true", TAVONEL_AGENT_PROPOSALS_COHORT: WS });
    expect(await listed()).toHaveLength(9);
    for (const name of SOURCE_FOUR) expect(await listed()).not.toContain(name);
    expect(registry.agentToolsFor(WS)).toBe(tools.AGENT_MCP_TOOLS);
  });

  it.each(SOURCE_FOUR)("%s is refused exactly as a name that never existed, and reads nothing", async (name) => {
    setFlags({ TAVONEL_AGENT_PROPOSALS_ENABLED: "true", TAVONEL_AGENT_PROPOSALS_COHORT: WS });
    const added = await callTool(name, { documentId: D_SANITIZED });
    const never = await callTool("no_such_tool_at_all", { documentId: D_SANITIZED });
    expect(added.error).toBe("Unknown tool");
    expect(added.raw).toBe(never.raw);
    expect(mocks.listObjects).not.toHaveBeenCalled();
    expectNoWrites();
  });

  it.each(["TRUE", "1", "yes", "", " true"])("a flag set to %j is off", async (value) => {
    setFlags({ ...FLAGS, TAVONEL_AGENT_WORKFLOW_TOOLS_ENABLED: value });
    for (const name of SOURCE_FOUR) expect(await listed()).not.toContain(name);
    expect((await callTool("get_source_status", { documentId: D_SANITIZED })).error).toBe("Unknown tool");
  });

  it("a tool listed while the flag held is refused once it is off (the handler re-checks)", async () => {
    setFlags(FLAGS);
    const tool = registry.agentToolFor("request_cleanup_source", WS)!;
    expect(tool).not.toBeNull();
    vi.stubEnv("TAVONEL_AGENT_WORKFLOW_TOOLS_ENABLED", "false");
    const result = await tools.callAgentTool(tool, { principal, request: new Request("https://tavonel.test") }, { documentId: D_SANITIZED });
    expect(result).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(mocks.listObjects).not.toHaveBeenCalled();
  });
});

describe("flag on", () => {
  beforeEach(() => setFlags(FLAGS));

  it("lists the four after the nine and the workflow tools; each schema is closed and read-only", async () => {
    const names = await listed();
    expect(names.slice(0, 9)).toEqual(tools.AGENT_MCP_TOOLS.map((t) => t.name));
    // The two guidance reads (get_upload_instructions, get_review_status) follow them in the same table.
    expect(names.slice(-6, -2)).toEqual(SOURCE_FOUR);
    expect(names.slice(-2)).toEqual(["get_upload_instructions", "get_review_status"]);
    const answered = JSON.parse((await rpc({ method: "tools/list" })).text).result.tools as { name: string; inputSchema: { additionalProperties: boolean; required: string[] }; annotations: unknown }[];
    for (const added of answered.filter((t) => SOURCE_FOUR.includes(t.name))) {
      expect(added.inputSchema.additionalProperties, added.name).toBe(false);
      expect(added.inputSchema.required, added.name).toEqual(["documentId"]);
      expect(added.annotations, added.name).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    }
    expect(() => tools.assertAgentToolTable(registry.agentToolsFor(WS))).not.toThrow();
  });

  it("each has its own rate limit, and nothing here is a tool that decides or spends", () => {
    for (const name of SOURCE_FOUR) expect(Number.isInteger(guard.AGENT_ADDED_TOOL_LIMITS[name]), name).toBe(true);
    const names = registry.agentToolsFor(WS).map((t) => t.name);
    for (const banned of ["reprocess_source", "recover_source", "cleanup_source", "delete_source", "remove_source", "run_ocr", "retry_ocr", "approve_reprocess"]) expect(names).not.toContain(banned);
    expect(workflow.WORKFLOW_AGENT_TOOLS.filter((t) => SOURCE_FOUR.includes(t.name)).map((t) => t.mode)).toEqual(["read", "read", "read", "read"]);
  });

  beforeEach(() => setFlags(REPROCESS_ON));

  // [state, document, fits reprocess, fits recover, fits cleanup]. Only a read source with a settled last run fits re-running or recovering;
  // the person's route accepts exactly these (lib/source-reprocess.ts reprocessFit), and a source the app cannot read again is replaced.
  const STATES = [
    ["sanitized", D_SANITIZED, false, false, true],
    ["ocr_ready", D_READY, true, false, true],
    ["operator_review", D_REVIEW, false, false, true],
    ["refused", D_REFUSED, false, false, true],
    ["stored", D_STORED, false, false, true],
  ] as const;

  it.each(STATES)("get_source_status of a %s source says the state, its last run and which request fits", async (state, id, reprocess, recover, cleanup) => {
    const { output } = await callTool("get_source_status", { documentId: id });
    expect(output).toEqual({
      documentId: id, state, addedAt: id === D_REFUSED || id === D_STORED ? null : "2026-12-05T10:00:00.000Z", lastRun: id === D_READY ? "ready" : "none",
      canRequest: { reprocess, recover, cleanup }, links: { sources: `/workspace/sources?source=${id}` },
    });
    expectNoWrites();
  });

  // The loop the person closes in the app, read here: what the last run is decides what fits, and a run that has started fits nothing until it settles.
  it.each([
    ["ready", true, false], ["failed", false, true], ["cancelled", false, true],
    ["preflight", false, false], ["reading", false, false], ["structuring", false, false], ["review_required", false, false],
  ] as const)("a read source whose last run is %s fits reprocess=%s recover=%s", async (runState, reprocess, recover) => {
    jobs = [job(D_READY, runState)];
    const { output } = await callTool("get_source_status", { documentId: D_READY });
    expect([output!.lastRun, output!.canRequest]).toEqual([runState, { reprocess, recover, cleanup: true }]);
    for (const [name, request, fit] of [["request_reprocess_source", "reprocess", reprocess], ["request_recover_source", "recover", recover]] as const) {
      expect((await callTool(name, { documentId: D_READY })).output, name).toEqual({ documentId: D_READY, request, state: "ocr_ready", eligible: fit, performed: false, requiresPerson: true, where: `/workspace/sources?source=${D_READY}` });
    }
  });

  it("shows the result after the person acts: the newest run decides, not an older one", async () => {
    jobs = [job(D_READY, "failed", 2), job(D_READY, "ready", 1)];
    expect((await callTool("get_source_status", { documentId: D_READY })).output!.lastRun).toBe("failed");
    jobs = [job(D_READY, "reading", 3), ...jobs];
    expect((await callTool("get_source_status", { documentId: D_READY })).output!.lastRun).toBe("reading");
    jobs = [job(D_READY, "ready", 4), ...jobs];
    const after = (await callTool("get_source_status", { documentId: D_READY })).output!;
    expect([after.lastRun, after.canRequest]).toEqual(["ready", { reprocess: true, recover: false, cleanup: true }]);
  });

  it("a run that names other sources only is not this source's run", async () => {
    jobs = [job(D_STORED, "failed"), job(D_READY, "ready", 2)];
    expect((await callTool("get_source_status", { documentId: D_READY })).output!.lastRun).toBe("ready");
  });

  it("with the person's route off, nothing fits re-running or recovering, whatever the last run was", async () => {
    vi.stubEnv("TAVONEL_SOURCE_REPROCESS_ENABLED", "false");
    for (const runState of ["ready", "failed"]) {
      jobs = [job(D_READY, runState)];
      expect((await callTool("get_source_status", { documentId: D_READY })).output!.canRequest).toEqual({ reprocess: false, recover: false, cleanup: true });
    }
  });

  it("a run list that cannot be read is the not-found answer, never a guess", async () => {
    jobsDown = true;
    expect((await callTool("get_source_status", { documentId: D_READY })).code).toBe("NOT_FOUND");
  });

  it.each(REQUESTS)("%s answers performed:false and where the person does it, in every state, and writes nothing", async (name, request) => {
    for (const [state, id, ...fit] of STATES) {
      const { output } = await callTool(name, { documentId: id });
      const eligible = fit[["reprocess", "recover", "cleanup"].indexOf(request)];
      // The whole answer, so a new field (a score, a route, a price) fails here.
      expect(output, `${name} ${state}`).toEqual({ documentId: id, request, state, eligible, performed: false, requiresPerson: true, where: `/workspace/sources?source=${id}` });
    }
    expectNoWrites();
  });

  it("no answer carries route features, scores, thresholds, prices or prompts", async () => {
    const text = JSON.stringify([await callTool("get_source_status", { documentId: D_REVIEW }), ...(await Promise.all(REQUESTS.map(([name]) => callTool(name, { documentId: D_REVIEW }))))]);
    for (const word of ["score", "threshold", "route", "confidence", "prompt", "cost", "price", "credit", "model", "bucket", "immutable/"]) expect(text.toLowerCase(), word).not.toContain(word);
  });
});

// ---- the failure paths ----------------------------------------------------------------------------------------------------------

describe("an id that is not this person's, or is gone, is one answer", () => {
  beforeEach(() => setFlags(FLAGS));

  const NOT_FOUND = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "NOT_FOUND" }], isError: true } });

  it.each(SOURCE_FOUR)("%s: another workspace's id, a deleted source, an unreadable one and a store that cannot answer are byte-identical", async (name) => {
    const absent = await callTool(name, { documentId: D_ABSENT });
    expect(absent.raw).toBe(NOT_FOUND);
    expect((await callTool(name, { documentId: D_DELETED })).raw).toBe(NOT_FOUND);
    expect((await callTool(name, { documentId: D_HIDDEN })).raw).toBe(NOT_FOUND);
    accessDown = true;
    expect((await callTool(name, { documentId: D_SANITIZED })).raw).toBe(NOT_FOUND);
    accessDown = false;
    for (const down of ["refused", "throws"] as const) {
      listingDown = down;
      const answered = await callTool(name, { documentId: D_SANITIZED });
      expect(answered.raw, `${name} listing ${down}`).toBe(NOT_FOUND);
      expect(answered.raw).not.toContain("hunter2");
    }
    expectNoWrites();
  });

  it("a quarantine listing cut short answers the not-found answer, never a source shown from a partial list", async () => {
    mocks.quarantine.mockResolvedValue({ ok: true, documentIds: [], storedDocumentIds: [], truncated: true });
    expect((await callTool("get_source_status", { documentId: D_SANITIZED })).raw).toBe(NOT_FOUND);
  });

  it("a deleted source is not found even though its objects are still listed (a tombstone wins)", async () => {
    expect((await callTool("request_cleanup_source", { documentId: D_DELETED })).code).toBe("NOT_FOUND");
    expect((await callTool("request_cleanup_source", { documentId: D_SANITIZED })).output!.eligible).toBe(true);
  });

  it("a person who may not read the source is not told it exists, and its access is asked for that document alone", async () => {
    await callTool("request_reprocess_source", { documentId: D_HIDDEN });
    expect(mocks.access).toHaveBeenCalledWith(WS, [D_HIDDEN], PERSON);
  });

  it.each([
    [undefined], [{}], [{ documentId: "not-a-uuid" }], [{ documentId: D_SANITIZED.toUpperCase() }], [{ documentId: 7 }],
    [{ documentId: D_SANITIZED, workspaceKey: "pilot-b" }], [{ documentId: D_SANITIZED, force: true }], [{ documentId: [D_SANITIZED] }], [[D_SANITIZED]],
  ])("%j is INPUT_INVALID and reads nothing", async (args) => {
    for (const name of SOURCE_FOUR) expect((await callTool(name, args)).code, name).toBe("INPUT_INVALID");
    expect(mocks.listObjects).not.toHaveBeenCalled();
  });
});

// ---- parity with the person's route ----------------------------------------------------------------------------------------------
/*
  W-E2E-11 review r1 B1. What the agent says is eligible must be exactly what the person's route (startSourceReprocess) starts. Each scenario sets
  the facts both read (the listing, the runs, the hold, the deletion, the viewer's access), and the answers are compared one against the other.
*/
describe("agent eligibility equals the person's route, refusal by refusal", () => {
  beforeEach(() => { setFlags(FLAGS); setFlags(REPROCESS_ON); });

  const who = { workspaceKey: WS, userId: PERSON, authorizationRevision: 3, trial: false };
  const routeDeps = (): ReprocessDeps => ({
    listDocuments: async (workspaceKey) => { const listed = await tools.workspaceDocuments(workspaceKey); return listed.ok ? { ok: true, documents: listed.documents } : { ok: false }; },
    access: async (workspaceKey, ids, userId) => { const checked = await mocks.access(workspaceKey, [...ids], userId) as { ok: boolean; code?: string }; return checked.ok ? "ok" : checked.code === "CONNECTOR_SOURCE_ACCESS_DENIED" ? "denied" : "unavailable"; },
    deletion: async (workspaceKey, id) => { const status = await mocks.deletionStatus(workspaceKey, id) as { ok: boolean; status: unknown }; return !status.ok ? "unavailable" : status.status ? "pending" : "none"; },
    stillAuthorized: async () => ({ ok: true }),
    legalHold: async (workspaceKey) => mocks.hold(workspaceKey) as Promise<"inactive" | "active" | "unknown">,
    runs: async () => ({ ok: true, runs: jobs as RunView[] }),
    preflight: async () => ({ ok: true }),
    enqueue: async () => ({ ok: true, jobId: "cjob-x", state: "preflight", created: true }),
  });

  // [reason, route code it is refused with (null = eligible), document, setup]
  const SCENARIOS: [string, string | null, string, () => void][] = [
    ["a settled run, nothing in the way (reprocess)", null, D_READY, () => undefined],
    ["a failed run (recover)", null, D_READY, () => { jobs = [job(D_READY, "failed")]; }],
    ["a cancelled run (recover)", null, D_READY, () => { jobs = [job(D_READY, "cancelled")]; }],
    ["a corpus part", "SOURCE_REPROCESS_CORPUS_RUN", D_READY, () => { jobs = [job(D_READY, "ready", 1, { corpusId: "corpus-1" })]; }],
    ["a failed corpus part", "SOURCE_REPROCESS_CORPUS_RUN", D_READY, () => { jobs = [job(D_READY, "failed", 1, { corpusId: "corpus-1" })]; }],
    ["a global collection", "SOURCE_REPROCESS_CORPUS_RUN", D_READY, () => { jobs = [job(D_READY, "ready", 1, { compilationMode: "global_collection" })]; }],
    ["an active legal hold", "SOURCE_REPROCESS_LEGAL_HOLD", D_READY, () => mocks.hold.mockResolvedValue("active")],
    ["a hold that cannot be read", "SOURCE_REPROCESS_HOLD_UNKNOWN", D_READY, () => mocks.hold.mockResolvedValue("unknown")],
    ["a deletion in flight", "SOURCE_REPROCESS_DELETION_PENDING", D_READY, () => mocks.deletionStatus.mockResolvedValue({ ok: true, status: { deletionId: "d" } })],
    ["a deletion state that cannot be read", "SOURCE_REPROCESS_UNAVAILABLE", D_READY, () => mocks.deletionStatus.mockResolvedValue({ ok: false, code: "X" })],
    ["a run that also covers a source the person may not read", "SOURCE_REPROCESS_SET_NOT_PERMITTED", D_READY, () => { jobs = [job(D_READY, "ready", 1, { documentIds: [D_READY, D_HIDDEN] })]; }],
    ["a run still going", "SOURCE_REPROCESS_RUN_IN_FLIGHT", D_READY, () => { jobs = [job(D_READY, "reading")]; }],
    ["no run yet", "SOURCE_REPROCESS_NO_PRIOR_RUN", D_READY, () => { jobs = []; }],
    ["a source that is not read yet", "SOURCE_REPROCESS_NOT_READ_YET", D_SANITIZED, () => { jobs = [job(D_SANITIZED, "ready")]; }],
    ["a source held for review", "SOURCE_REPROCESS_REPLACE_REQUIRED", D_REVIEW, () => { jobs = [job(D_REVIEW, "failed")]; }],
    ["a refused source", "SOURCE_REPROCESS_REPLACE_REQUIRED", D_REFUSED, () => { jobs = [job(D_REFUSED, "failed")]; }],
  ];

  it.each(SCENARIOS)("%s", async (_reason, code, id, setup) => {
    setup();
    for (const [name, action] of [["request_reprocess_source", "reprocess"], ["request_recover_source", "recover"]] as const) {
      const route = await startSourceReprocess(routeDeps(), who, id, action);
      const agent = (await callTool(name, { documentId: id })).output!.eligible;
      expect(agent, `${name}: the route says ${route.ok ? "yes" : route.code}`).toBe(route.ok);
      if (code === null) continue;
      expect(route.ok ? null : route.code === "SOURCE_REPROCESS_ACTION_NOT_FITTING" ? code : route.code, name).toBe(code);
    }
    // get_source_status says the same as the two requests.
    const status = (await callTool("get_source_status", { documentId: id })).output!;
    const asked = [(await callTool("request_reprocess_source", { documentId: id })).output!.eligible, (await callTool("request_recover_source", { documentId: id })).output!.eligible];
    expect([status.canRequest.reprocess, status.canRequest.recover]).toEqual(asked);
  });

  it("the table reaches every refusal the route can give before it spends, and at least one open act of each kind", () => {
    const codes = new Set(SCENARIOS.map(([, code]) => code));
    for (const code of ["SOURCE_REPROCESS_CORPUS_RUN", "SOURCE_REPROCESS_LEGAL_HOLD", "SOURCE_REPROCESS_HOLD_UNKNOWN", "SOURCE_REPROCESS_DELETION_PENDING", "SOURCE_REPROCESS_UNAVAILABLE", "SOURCE_REPROCESS_SET_NOT_PERMITTED",
      "SOURCE_REPROCESS_RUN_IN_FLIGHT", "SOURCE_REPROCESS_NO_PRIOR_RUN", "SOURCE_REPROCESS_NOT_READ_YET", "SOURCE_REPROCESS_REPLACE_REQUIRED", null]) expect(codes.has(code), String(code)).toBe(true);
  });

  it("cleanup is not offered under a legal hold or for a source being removed, and is offered otherwise", async () => {
    expect((await callTool("request_cleanup_source", { documentId: D_READY })).output!.eligible).toBe(true);
    mocks.hold.mockResolvedValue("active");
    expect((await callTool("request_cleanup_source", { documentId: D_READY })).output!.eligible).toBe(false);
    expect((await callTool("get_source_status", { documentId: D_READY })).output!.canRequest).toEqual({ reprocess: false, recover: false, cleanup: false });
    mocks.hold.mockResolvedValue("inactive");
    mocks.deletionStatus.mockResolvedValue({ ok: true, status: { deletionId: "d" } });
    expect((await callTool("request_cleanup_source", { documentId: D_READY })).output!.eligible).toBe(false);
  });

  it("a hold or deletion read that throws or fails is never read as clear: nothing is offered", async () => {
    mocks.hold.mockRejectedValue(new Error("rpc down"));
    expect((await callTool("get_source_status", { documentId: D_READY })).output!.canRequest).toEqual({ reprocess: false, recover: false, cleanup: false });
    mocks.hold.mockResolvedValue("inactive");
    mocks.deletionStatus.mockRejectedValue(new Error("rpc down"));
    expect((await callTool("get_source_status", { documentId: D_READY })).output!.canRequest).toEqual({ reprocess: false, recover: false, cleanup: false });
  });

  it("no write: the hold and deletion are read, nothing is started", async () => {
    await callTool("request_reprocess_source", { documentId: D_READY });
    expect(mocks.hold).toHaveBeenCalled();
    expectNoWrites();
  });
});

describe("rate limit and audit", () => {
  beforeEach(() => setFlags(FLAGS));

  it("refuses with RATE_LIMITED at the tool's limit when the limiter is on, and the refused call reads nothing", async () => {
    setFlags({ TAVONEL_REMOTE_MCP_TOOL_LIMITS: "true" });
    const limit = guard.AGENT_ADDED_TOOL_LIMITS.request_recover_source!;
    const answers: (string | undefined)[] = [];
    for (let i = 0; i < limit + 1; i += 1) answers.push((await callTool("request_recover_source", { documentId: D_STORED })).code);
    expect(answers.slice(0, -1).every((code) => code === undefined)).toBe(true);
    expect(answers.at(-1)).toBe("RATE_LIMITED");
    expect(mocks.listObjects).toHaveBeenCalledTimes(limit);
  });

  it("with the audit table on, one row per call holds the tool and the outcome, never the id", async () => {
    setFlags({ TAVONEL_REMOTE_MCP_AUDIT_TABLE: "true" });
    await callTool("request_cleanup_source", { documentId: D_SANITIZED });
    await callTool("request_cleanup_source", { documentId: D_ABSENT });
    await callTool("request_cleanup_source", { documentId: "bad" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const inputs = mocks.persistAudit.mock.calls.map(([input]) => input as { record: Record<string, unknown> });
    expect(inputs.map((i) => [i.record.tool, i.record.outcome, i.record.code])).toEqual([
      ["request_cleanup_source", "ok", null], ["request_cleanup_source", "not_found", "NOT_FOUND"], ["request_cleanup_source", "invalid_request", "INPUT_INVALID"],
    ]);
    const text = JSON.stringify(inputs);
    /*
      A leaked id appears as a JSON string value, so "bad" is checked quoted. Bare, a random
      requestId or document id that happens to contain those three hex characters fails the
      assertion for a record that carries no id at all -- the flake this test hit on 2026-12-10.
    */
    for (const secret of [D_SANITIZED, D_ABSENT, `"bad"`, PERSON, GRANT, TOKEN]) expect(text, secret).not.toContain(secret);
  });
});

describe("the source requests cannot write (source test)", () => {
  it("the workflow module names no writer and no network call", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const source = readFileSync(resolve(import.meta.dirname, "agent-mcp-tools-workflow.ts"), "utf8");
    const WRITERS = ["requestCustomerSourceDeletion", "createProposal", "createProposalBatch", "advanceCompileJob", "decideProposal", "putWorkspace", "supabaseAdminRequest", "fetch\\(", "enqueue", "startOcr", "recoverDocument"];
    for (const writer of WRITERS) expect(source, writer).not.toMatch(new RegExp(`\\b${writer}`));
  });
});
