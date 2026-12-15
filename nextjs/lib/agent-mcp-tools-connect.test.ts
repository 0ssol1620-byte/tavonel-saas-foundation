import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
  WO-CN-09: the agent connect tools (lib/agent-mcp-tools-connect.ts) and the four workflow tools L-5 keeps
  (lib/agent-mcp-tools-workflow.ts), driven through POST /api/agent-mcp and through the tool table.

  The stores are fakes that answer as lib/source-grants.ts and lib/ingest-plans.ts do. Every WRITE function of those libraries
  is a spy that must never be called: these tools read, or say where a person acts.
*/

const WS = "pilot-a";
const OTHER_WS = "pilot-b";
const PERSON = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
const GRANT = "9a9a9a9a-9a9a-4a9a-8a9a-9a9a9a9a9a9a";
const G1 = "11111111-1111-4111-8111-111111111111";
const G2 = "22222222-2222-4222-8222-222222222222";
const G_REVOKED = "33333333-3333-4333-8333-333333333333";
const G_OTHER = "44444444-4444-4444-8444-444444444444";
const P1 = "a1111111-1111-4111-8111-111111111111";
const P2 = "a2222222-2222-4222-8222-222222222222";
const P_EXPIRED = "a3333333-3333-4333-8333-333333333333";
const P_OTHER = "a4444444-4444-4444-8444-444444444444";
const P_ABSENT = "a5555555-5555-4555-8555-555555555555";
const DOC_OK = "0a000000-0000-4000-8000-000000000010";
const DOC_HIDDEN = "0a000000-0000-4000-8000-000000000011";
const JOB_RUNNING = `cjob-${"1".repeat(32)}`;
const JOB_DONE = `cjob-${"2".repeat(32)}`;
const JOB_HIDDEN = `cjob-${"3".repeat(32)}`;
const JOB_ABSENT = `cjob-${"4".repeat(32)}`;
const DIGEST = `sha256:${"d".repeat(64)}`;
const FINGERPRINT = "pricing-fingerprint-secret-value";
const TOKEN = `tvnl_agt_${"p".repeat(12)}_${"s".repeat(43)}`;

const mocks = vi.hoisted(() => ({
  listSourceGrants: vi.fn(), revokeSourceGrant: vi.fn(), revokeAllSourceGrants: vi.fn(), decideDeviceLogin: vi.fn(),
  listIngestPlans: vi.fn(), readIngestPlan: vi.fn(), createIngestPlan: vi.fn(), issueIngestQuote: vi.fn(), approveIngestPlan: vi.fn(),
  withdrawIngestPlansOfGrant: vi.fn(), allowance: vi.fn(),
  listWorkspaceCompileJobs: vi.fn(), readCompileJob: vi.fn(), advanceCompileJob: vi.fn(),
  access: vi.fn(), listProposalsPage: vi.fn(), listActiveWorlds: vi.fn(), authorize: vi.fn(), persistAudit: vi.fn(),
}));

vi.mock("@/lib/source-grants", async (original) => ({
  ...(await original<Record<string, unknown>>()), listSourceGrants: mocks.listSourceGrants, revokeSourceGrant: mocks.revokeSourceGrant,
  revokeAllSourceGrants: mocks.revokeAllSourceGrants, decideDeviceLogin: mocks.decideDeviceLogin,
}));
vi.mock("@/lib/ingest-plans", async (original) => {
  const real = await original<Record<string, unknown> & { DEFAULT_DEPS: Record<string, unknown> }>();
  return {
    ...real, listIngestPlans: mocks.listIngestPlans, readIngestPlan: mocks.readIngestPlan, createIngestPlan: mocks.createIngestPlan,
    issueIngestQuote: mocks.issueIngestQuote, approveIngestPlan: mocks.approveIngestPlan, withdrawIngestPlansOfGrant: mocks.withdrawIngestPlansOfGrant,
    DEFAULT_DEPS: { ...real.DEFAULT_DEPS, allowance: mocks.allowance },
  };
});
vi.mock("@/lib/compile-job-store", async (original) => ({
  ...(await original<Record<string, unknown>>()), listWorkspaceCompileJobs: mocks.listWorkspaceCompileJobs, readCompileJob: mocks.readCompileJob,
  advanceCompileJob: mocks.advanceCompileJob,
}));
vi.mock("@/lib/connector-source-access", () => ({ checkConnectorSourceAccessForViewer: mocks.access, checkConnectorSourceAccess: mocks.access }));
vi.mock("@/lib/change-proposals", async (original) => ({ ...(await original<Record<string, unknown>>()), listProposalsPage: mocks.listProposalsPage }));
vi.mock("@/lib/agent-proposal-view", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  toAgentProposalView: (row: { proposal_id: string; state: string; expires_at: string }) => ({
    proposalId: row.proposal_id, actionType: "compile_plan", state: row.state, preview: null, evidenceIds: [], expiresAt: row.expires_at, confirmUrl: `/workspace/changes?p=${row.proposal_id}`,
  }),
}));
vi.mock("@/lib/world-store", async (original) => ({ ...(await original<Record<string, unknown>>()), listFoundationActiveWorlds: mocks.listActiveWorlds }));
vi.mock("@/lib/developer-auth", async (original) => ({ ...(await original<Record<string, unknown>>()), authorizeAgentRequest: mocks.authorize }));
vi.mock("@/lib/remote-mcp-audit-store", async (original) => ({ ...(await original<Record<string, unknown>>()), persistRemoteMcpAudit: mocks.persistAudit }));

const registry = await import("./agent-mcp-registry");
const tools = await import("./agent-mcp-tools");
const connect = await import("./agent-mcp-tools-connect");
const workflow = await import("./agent-mcp-tools-workflow");
const guard = await import("./agent-mcp-tools-guard");
const limits = await import("./remote-mcp-limits");
const { POST } = await import("@/app/api/agent-mcp/route");

// ---- fixtures ---------------------------------------------------------------------------------------------------------------

const grant = (grantId: string, extra: Record<string, unknown> = {}) => ({
  grantId, deviceLabel: "Studio PC", actions: ["scan"], routePolicy: "cloud_allowed", shareWithAgent: "aggregates", autoApprovePlans: false,
  validUntil: "2027-03-01T00:00:00.000Z", envelope: { maxFiles: 100, maxTotalBytes: 1_000_000, maxCredits: 500, maxCreditsPerPlan: 200 },
  used: { files: 30, totalBytes: 10, credits: 120 }, createdAt: "2026-12-01T00:00:00.000Z", revokedAt: null, lastUsedAt: "2026-12-05T00:00:00.000Z", live: true, ...extra,
});
const summary = (planId: string, grantId: string, state: string, extra: Record<string, unknown> = {}) => ({
  planId, grantId, deviceLabel: "Studio PC", state, expired: false, itemCount: 12, cloudItemCount: 5, quoted: true,
  createdAt: "2026-12-05T00:00:00.000Z", expiresAt: "2026-12-06T00:00:00.000Z", approvedAt: null, ...extra,
});
const slice = (items: number) => ({ items, pages: items * 4, credits: items * 16, usdCents: items * 99, itemIds: ["item-secret-1"] });
const stored = (planId: string, grantId: string, state: string, extra: Record<string, unknown> = {}) => ({
  planId, grantId, state, expired: false, plan: { items: [{ id: "item-secret-1", route: "cloud_native" }], localEngineInstalled: false }, manifestDigest: DIGEST,
  itemCount: 12, cloudItemCount: 5, order: "smaller_first", consents: null, issuedDigest: DIGEST, issuedAtMs: 1, pricingFingerprint: FINGERPRINT,
  quote: {
    schema: "q", quotedAt: "2026-12-05T00:00:00.000Z", expiresAt: "2026-12-05T00:15:00.000Z", pricingFingerprint: FINGERPRINT, digest: DIGEST,
    totals: { cloudItems: 5, pages: 40, credits: { estimate: 120, max: 180 }, usdCents: { estimate: 1500, max: 2200 } },
    fit: { coveredNow: slice(3), needsMore: slice(2), limitedBy: "pages", withinAllowance: false, withinEnvelope: true, allowanceCreditsLeft: 90 },
    consent: { required: ["cloud_native"], missing: ["cloud_native"] }, refused: [{ itemId: "item-secret-1", code: "ROUTE_NOT_AVAILABLE" }], summary: ["x"],
  },
  approval: state === "approved" ? { approvedItemIds: ["i-1", "i-2", "i-3"], heldItemCount: 2 } : null, approvedFiles: 3, approvedBytes: 4096, approvedCredits: 48,
  createdAt: "2026-12-05T00:00:00.000Z", expiresAt: "2026-12-06T00:00:00.000Z", approvedAt: state === "approved" ? "2026-12-05T01:00:00.000Z" : null,
  grant: { live: true, routePolicy: "cloud_allowed", actions: ["upload_for_processing"], maxFiles: 100, usedFiles: 30, maxCredits: 500, maxCreditsPerPlan: 200, usedCredits: 120, shareWithAgent: "aggregates" },
  ...extra,
});
const job = (jobId: string, state: string, documentIds: string[], blocked = 0) => ({
  jobId, workspaceKey: WS, state, collectionId: `collection-${"c".repeat(32)}`, documentsTotal: 2, documentsReady: 1, documentIds,
  blocked: Array.from({ length: blocked }, (_, i) => ({ documentId: DOC_OK, kind: "k", reason: `r${i}` })), blockedResolution: null,
});

let unreadable: Set<string>;
let grantsDown: boolean;
let plansDown: boolean;
let plansThrow: boolean;
let readDown: boolean;

const FLAGS_ALL = {
  TAVONEL_AGENT_PROPOSALS_ENABLED: "true", TAVONEL_AGENT_PROPOSALS_COHORT: WS,
  TAVONEL_CONNECT_BRIDGE_ENABLED: "true", TAVONEL_CONNECT_PLAN_ENABLED: "true", TAVONEL_CONNECT_COHORT: WS,
  TAVONEL_CONNECT_AGENT_TOOLS_ENABLED: "true", TAVONEL_AGENT_WORKFLOW_TOOLS_ENABLED: "true",
};
const setFlags = (flags: Record<string, string>) => { for (const [name, value] of Object.entries(flags)) vi.stubEnv(name, value); };

const principal = { kind: "agent", workspaceKey: WS, userId: PERSON, keyId: "k", grantId: GRANT, scopes: ["agent:read", "agent:propose"], authorizationRevision: 3, workspaceRole: "owner" } as const;

beforeEach(() => {
  vi.clearAllMocks();
  limits.resetRemoteMcpLimits();
  unreadable = new Set();
  grantsDown = false; plansDown = false; plansThrow = false; readDown = false;
  mocks.authorize.mockImplementation(async () => ({ ok: true, principal }));
  mocks.persistAudit.mockResolvedValue({ ok: true, stored: "event" });
  mocks.listSourceGrants.mockImplementation(async (ws: string, user: string) => {
    if (grantsDown) return { ok: false, code: "UNAVAILABLE" };
    return ws === WS && user === PERSON
      ? { ok: true, truncated: false, grants: [grant(G1), grant(G2, { deviceLabel: "Laptop", shareWithAgent: "names" }), grant(G_REVOKED, { live: false, revokedAt: "2026-12-04T00:00:00.000Z" })] }
      : { ok: true, truncated: false, grants: [] };
  });
  mocks.listIngestPlans.mockImplementation(async () => {
    if (plansThrow) throw new TypeError("store exploded password=hunter2");
    if (plansDown) return { ok: false, code: "UNAVAILABLE", status: 503 };
    return { ok: true, truncated: false, plans: [
      summary(P1, G1, "proposed"), summary(P2, G1, "approved", { approvedAt: "2026-12-05T01:00:00.000Z" }),
      summary(P_EXPIRED, G2, "draft", { expired: true, quoted: false }), summary(P_OTHER, G_OTHER, "proposed"),
    ] };
  });
  mocks.readIngestPlan.mockImplementation(async (_ws: string, planId: string) => {
    if (readDown) return { ok: false, code: "UNAVAILABLE", status: 503 };
    if (planId === P1) return { ok: true, plan: stored(P1, G1, "proposed") };
    if (planId === P2) return { ok: true, plan: stored(P2, G1, "approved") };
    if (planId === P_OTHER) return { ok: true, plan: stored(P_OTHER, G_OTHER, "proposed") };
    return { ok: false, code: "NOT_FOUND", status: 404 };
  });
  mocks.allowance.mockResolvedValue({ ok: true, pagesLeft: 42, revision: "revision-secret" });
  mocks.access.mockImplementation(async (_ws: string, ids: string[]) => (ids.some((id) => unreadable.has(id)) ? { ok: false, code: "CONNECTOR_SOURCE_ACCESS_DENIED" } : { ok: true }));
  mocks.listWorkspaceCompileJobs.mockImplementation(async () => ({ ok: true, value: [
    job(JOB_RUNNING, "extracting", [DOC_OK], 1), job(JOB_DONE, "ready", [DOC_OK]), job(JOB_HIDDEN, "extracting", [DOC_HIDDEN], 3),
  ] }));
  mocks.readCompileJob.mockImplementation(async (_ws: string, jobId: string) => {
    const found = [job(JOB_RUNNING, "extracting", [DOC_OK], 1), job(JOB_DONE, "ready", [DOC_OK]), job(JOB_HIDDEN, "extracting", [DOC_HIDDEN])].find((j) => j.jobId === jobId);
    return found ? { ok: true, value: found } : { ok: false, code: "COMPILE_JOB_NOT_FOUND" };
  });
  mocks.listActiveWorlds.mockResolvedValue({ ok: true, worlds: [{ collectionId: `collection-${"c".repeat(32)}`, manifestDigest: DIGEST, revision: 2 }] });
  const future = new Date(Date.now() + 3_600_000).toISOString();
  mocks.listProposalsPage.mockResolvedValue({ ok: true, nextCursor: null, rows: [
    { proposal_id: "b1111111-1111-4111-8111-111111111111", state: "proposed", expires_at: future, agent_grant_id: GRANT },
    { proposal_id: "b2222222-2222-4222-8222-222222222222", state: "executed", expires_at: future, agent_grant_id: GRANT },
    { proposal_id: "b3333333-3333-4333-8333-333333333333", state: "proposed", expires_at: "2020-01-01T00:00:00.000Z", agent_grant_id: GRANT },
    { proposal_id: "b4444444-4444-4444-8444-444444444444", state: "proposed", expires_at: future, agent_grant_id: "other-grant" },
  ] });
});
afterEach(() => vi.unstubAllEnvs());

const WRITES = () => [mocks.revokeSourceGrant, mocks.revokeAllSourceGrants, mocks.decideDeviceLogin, mocks.createIngestPlan, mocks.issueIngestQuote,
  mocks.approveIngestPlan, mocks.withdrawIngestPlansOfGrant, mocks.advanceCompileJob];
const expectNoWrites = () => { for (const spy of WRITES()) expect(spy).not.toHaveBeenCalled(); };

async function rpc(body: Record<string, unknown>) {
  const text = JSON.stringify({ jsonrpc: "2.0", id: 1, ...body });
  const response = await POST(new Request("https://tavonel.test/api/agent-mcp", { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: text }));
  return { status: response.status, text: await response.text() };
}
async function callTool(name: string, args?: unknown) {
  const answered = await rpc({ method: "tools/call", params: { name, arguments: args } });
  const body = JSON.parse(answered.text) as { result?: { content: { text: string }[]; isError?: boolean }; error?: { message: string } };
  const text = body.result?.content[0]?.text;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a parsed tool answer is read by path in the assertions
  return { raw: answered.text, error: body.error?.message, isError: body.result?.isError === true, code: body.result?.isError ? text : undefined, output: body.result && !body.result.isError ? JSON.parse(text!) as Record<string, any> : undefined };
}
const listed = async () => (JSON.parse((await rpc({ method: "tools/list" })).text) as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name);

const BASE_NINE = ["get_workflow_status", "get_proposal", "get_compile_job", "list_candidates", "get_candidate_objects", "list_documents", "propose_compile", "propose_library_labels", "propose_label_correction"];
const CONNECT_FIVE = ["get_connect_status", "list_ingest_plans", "get_ingest_plan", "get_ingest_progress", "get_allowance"];
const WORKFLOW_FOUR = ["get_pending_decisions", "get_knowledge_status", "request_disconnect", "cancel_compile"];
// W-E2E-7: same flag, flag alone (lib/agent-mcp-tools-source.test.ts drives them).
const SOURCE_FOUR = ["get_source_status", "request_reprocess_source", "request_recover_source", "request_cleanup_source"];
// MCP audit 2026-12-11: two more reads behind the same workflow flag, listed after the four.
const GUIDANCE_TWO = ["get_upload_instructions", "get_review_status"];

// ---- the flags ---------------------------------------------------------------------------------------------------------------

describe("with every added flag off the surface is what it was", () => {
  it("tools/list is the nine, byte for byte the legacy list, and the table object is the same one", async () => {
    setFlags({ TAVONEL_AGENT_PROPOSALS_ENABLED: "true", TAVONEL_AGENT_PROPOSALS_COHORT: WS });
    expect(registry.agentToolsFor(WS)).toBe(tools.AGENT_MCP_TOOLS);
    const answered = await rpc({ method: "tools/list" });
    expect(answered.text).toBe(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: tools.agentToolList() } }));
    expect(await listed()).toEqual(BASE_NINE);
  });

  it.each([...CONNECT_FIVE, ...WORKFLOW_FOUR, ...SOURCE_FOUR, ...GUIDANCE_TWO])("%s answers exactly as a name that never existed (-32602 Unknown tool)", async (name) => {
    setFlags({ TAVONEL_AGENT_PROPOSALS_ENABLED: "true", TAVONEL_AGENT_PROPOSALS_COHORT: WS });
    const added = await callTool(name);
    const never = await callTool("no_such_tool_at_all");
    expect(added.raw).toBe(never.raw);
    expect(added.error).toBe("Unknown tool");
    expect(mocks.listSourceGrants).not.toHaveBeenCalled();
  });

  it.each(["TRUE", "1", "yes", "", " true"])("a flag set to %j is off", async (value) => {
    setFlags({ ...FLAGS_ALL, TAVONEL_CONNECT_AGENT_TOOLS_ENABLED: value, TAVONEL_AGENT_WORKFLOW_TOOLS_ENABLED: value });
    expect(await listed()).toEqual(BASE_NINE);
    expect(connect.connectAgentToolsEnabled()).toBe(false);
    expect(workflow.agentWorkflowToolsEnabled()).toBe(false);
  });

  it("the connect flag alone, without the Connect plan stage, adds nothing", async () => {
    setFlags({ TAVONEL_AGENT_PROPOSALS_ENABLED: "true", TAVONEL_AGENT_PROPOSALS_COHORT: WS, TAVONEL_CONNECT_AGENT_TOOLS_ENABLED: "true", TAVONEL_CONNECT_COHORT: WS });
    expect(await listed()).toEqual(BASE_NINE);
    setFlags({ TAVONEL_CONNECT_BRIDGE_ENABLED: "true" });
    expect(await listed()).toEqual(BASE_NINE);
  });

  it("a workspace outside the Connect cohort has none of the connect tools, and a malformed cohort admits nobody", async () => {
    setFlags({ ...FLAGS_ALL, TAVONEL_CONNECT_COHORT: OTHER_WS });
    expect(await listed()).toEqual([...BASE_NINE, "get_pending_decisions", "get_knowledge_status", "cancel_compile", ...SOURCE_FOUR, ...GUIDANCE_TWO]);
    setFlags({ TAVONEL_CONNECT_COHORT: "*" });
    expect(await listed()).toEqual([...BASE_NINE, "get_pending_decisions", "get_knowledge_status", "cancel_compile", ...SOURCE_FOUR, ...GUIDANCE_TWO]);
    expect((await callTool("get_connect_status")).error).toBe("Unknown tool");
  });
});

describe("with the flags on", () => {
  it("lists the nine unchanged first, then the five, then the four; every schema is closed and every tool is read-only", async () => {
    setFlags(FLAGS_ALL);
    const names = await listed();
    expect(names).toEqual([...BASE_NINE, ...CONNECT_FIVE, ...WORKFLOW_FOUR, ...SOURCE_FOUR, ...GUIDANCE_TWO]);
    const answered = JSON.parse((await rpc({ method: "tools/list" })).text).result.tools as { name: string; inputSchema: Record<string, unknown>; annotations: Record<string, unknown> }[];
    expect(JSON.stringify(answered.slice(0, 9))).toBe(JSON.stringify(tools.agentToolList()));
    for (const added of answered.slice(9)) {
      expect(added.inputSchema.additionalProperties, added.name).toBe(false);
      expect(added.annotations, added.name).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    }
  });

  it("the whole table is a valid capability manifest: reads only, scope agent:read, no duplicate name", () => {
    setFlags(FLAGS_ALL);
    const all = registry.agentToolsFor(WS);
    expect(all).toHaveLength(24);
    expect(() => tools.assertAgentToolTable(all)).not.toThrow();
    for (const added of all.slice(9)) { expect(added.mode).toBe("read"); expect(added.scope).toBe("agent:read"); expect(added.proposalActionType).toBeUndefined(); }
    expect(new Set(all.map((t) => t.name)).size).toBe(24);
    // Nothing that decides, starts a build or spends is a tool: AN05.2 and L-5.
    for (const banned of ["start_knowledge_build", "approve_plan", "approve_ingest_plan", "confirm", "activate", "revoke_grant", "disconnect_this_computer", "request_processing_approval"]) {
      expect(all.map((t) => t.name)).not.toContain(banned);
    }
  });

  it("request_disconnect needs the Connect bridge stage and cohort; the other three need the workflow flag alone", async () => {
    setFlags({ TAVONEL_AGENT_PROPOSALS_ENABLED: "true", TAVONEL_AGENT_PROPOSALS_COHORT: WS, TAVONEL_AGENT_WORKFLOW_TOOLS_ENABLED: "true" });
    expect(await listed()).toEqual([...BASE_NINE, "get_pending_decisions", "get_knowledge_status", "cancel_compile", ...SOURCE_FOUR, ...GUIDANCE_TWO]);
    setFlags({ TAVONEL_CONNECT_BRIDGE_ENABLED: "true", TAVONEL_CONNECT_COHORT: WS });
    expect(await listed()).toEqual([...BASE_NINE, ...WORKFLOW_FOUR, ...SOURCE_FOUR, ...GUIDANCE_TWO]);
  });

  it("a tool that was listed, called after the stage ended, is refused as an unknown id (handler re-checks)", async () => {
    setFlags(FLAGS_ALL);
    const tool = registry.agentToolFor("get_connect_status", WS)!;
    vi.stubEnv("TAVONEL_CONNECT_AGENT_TOOLS_ENABLED", "false");
    const result = await tools.callAgentTool(tool, { principal, request: new Request("https://tavonel.test") }, {});
    expect(result).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(mocks.listSourceGrants).not.toHaveBeenCalled();
  });
});

// ---- the five connect tools -------------------------------------------------------------------------------------------------

describe("get_connect_status", () => {
  beforeEach(() => setFlags(FLAGS_ALL));

  it("counts this person's computers and plans with their denominators, and no label at the aggregates level", async () => {
    const { output } = await callTool("get_connect_status", {});
    expect(Object.keys(output!).sort()).toEqual(["computers", "links", "plans"]);
    expect(output!.computers).toMatchObject({ total: 3, live: 2, shown: 3, truncated: false });
    const [first, second, revoked] = output!.computers.items;
    expect(Object.keys(first).sort()).toEqual(["creditsLeft", "creditsPerPlanMax", "filesLeft", "grantId", "label", "lastUsedAt", "live", "routePolicy", "shareWithAgent", "validUntil"]);
    expect(first).toMatchObject({ grantId: G1, label: null, filesLeft: 70, creditsLeft: 380, creditsPerPlanMax: 200, live: true });
    expect(second.label).toBe("Laptop");
    expect(revoked.live).toBe(false);
    // P_OTHER belongs to another person's computer: not counted. P_EXPIRED is a draft past its end: expired.
    expect(output!.plans.total).toBe(3);
    expect(output!.plans.waitingForYou).toBe(1);
    expect(output!.plans.byState).toMatchObject({ proposed: 1, approved: 1, expired: 1, draft: 0 });
    expect(Object.values(output!.plans.byState as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(output!.plans.total);
    expect(JSON.stringify(output)).not.toContain("Studio PC");
    expectNoWrites();
  });

  it("an arguments object with any key is INPUT_INVALID; a store that cannot answer is UNAVAILABLE, with no exception text", async () => {
    expect((await callTool("get_connect_status", { planId: P1 })).code).toBe("INPUT_INVALID");
    grantsDown = true;
    expect((await callTool("get_connect_status", {})).code).toBe("UNAVAILABLE");
    grantsDown = false; plansThrow = true;
    const thrown = await callTool("get_connect_status", {});
    expect(thrown.code).toBe("UNAVAILABLE");
    expect(thrown.raw).not.toContain("hunter2");
    expectNoWrites();
  });

  it("states a cut list as cut", async () => {
    mocks.listSourceGrants.mockResolvedValue({ ok: true, truncated: true, grants: [grant(G1)] });
    mocks.listIngestPlans.mockResolvedValue({ ok: true, truncated: true, plans: [summary(P1, G1, "proposed")] });
    const { output } = await callTool("get_connect_status", {});
    expect(output!.computers.truncated).toBe(true);
    expect(output!.plans.truncated).toBe(true);
  });
});

describe("list_ingest_plans", () => {
  beforeEach(() => setFlags(FLAGS_ALL));

  it("lists this person's plans as a closed view, with total, shown and truncated; nothing of the stored row", async () => {
    const { output } = await callTool("list_ingest_plans", {});
    expect(Object.keys(output!).sort()).toEqual(["plans", "shown", "total", "truncated"]);
    expect(output).toMatchObject({ total: 3, shown: 3, truncated: false });
    expect(output!.plans.map((p: { planId: string }) => p.planId)).toEqual([P1, P2, P_EXPIRED]);
    expect(Object.keys(output!.plans[0]).sort()).toEqual(["approvedAt", "cloudItemCount", "createdAt", "expiresAt", "grantId", "itemCount", "planId", "quoted", "state"]);
    expect(output!.plans[2].state).toBe("expired");
    expect(JSON.stringify(output)).not.toContain("Studio PC");
    expect(JSON.stringify(output)).not.toContain(P_OTHER);
    expectNoWrites();
  });

  it("cuts a long list at the page and says so", async () => {
    mocks.listIngestPlans.mockResolvedValue({ ok: true, truncated: false, plans: Array.from({ length: 60 }, (_, i) => summary(`a${String(i).padStart(7, "0")}-1111-4111-8111-111111111111`, G1, "proposed")) });
    const { output } = await callTool("list_ingest_plans", {});
    expect(output).toMatchObject({ total: 60, shown: connect.CONNECT_AGENT_PAGE.plans, truncated: true });
    expect(output!.plans).toHaveLength(connect.CONNECT_AGENT_PAGE.plans);
  });

  it("refuses an argument, and an unknown plan state counts as other so the counts still sum", async () => {
    expect((await callTool("list_ingest_plans", { state: "proposed" })).code).toBe("INPUT_INVALID");
    mocks.listIngestPlans.mockResolvedValue({ ok: true, truncated: false, plans: [summary(P1, G1, "futurestate")] });
    expect((await callTool("get_connect_status", {})).output!.plans.byState.other).toBe(1);
  });
});

describe("get_ingest_plan and get_ingest_progress", () => {
  beforeEach(() => setFlags(FLAGS_ALL));

  it("shows the quote in pages and credits and what still needs the person, and never a digest, fingerprint, money or item id", async () => {
    const { output, raw } = await callTool("get_ingest_plan", { planId: P1 });
    expect(Object.keys(output!).sort()).toEqual(["approved", "cloudItemCount", "createdAt", "expiresAt", "grantId", "itemCount", "order", "planId", "quote", "state"]);
    expect(output!.quote).toEqual({
      quotedAt: "2026-12-05T00:00:00.000Z", expiresAt: "2026-12-05T00:15:00.000Z", cloudItems: 5, pages: 40, credits: { estimate: 120, max: 180 },
      coveredNow: { items: 3, pages: 12, credits: 48 }, needsMore: { items: 2, pages: 8, credits: 32 }, limitedBy: "pages", withinAllowance: false, withinEnvelope: true,
      consentMissing: ["cloud_native"],
    });
    for (const secret of [DIGEST, FINGERPRINT, "usdCents", "item-secret-1", "itemIds", "Studio PC", "issuedDigest", "manifestDigest"]) expect(raw, secret).not.toContain(secret);
    expectNoWrites();
  });

  it("an approved plan says how many items were approved and how many are held", async () => {
    const { output } = await callTool("get_ingest_plan", { planId: P2 });
    expect(output!.approved).toEqual({ items: 3, held: 2, approvedAt: "2026-12-05T01:00:00.000Z" });
    expect(output!.state).toBe("approved");
  });

  it("progress records no transfer as zero: nothing is recorded yet, and it says so", async () => {
    const { output, raw } = await callTool("get_ingest_progress", { planId: P2 });
    expect(Object.keys(output!).sort()).toEqual(["approvedSpend", "computerLive", "envelope", "items", "planId", "state", "transfer"]);
    expect(output).toMatchObject({
      planId: P2, state: "approved", computerLive: true, transfer: { recorded: false, itemsSent: null },
      items: { inPlan: 12, cloud: 5, approved: 3, held: 2 }, approvedSpend: { files: 3, bytes: 4096, credits: 48 },
      envelope: { filesLeft: 70, creditsLeft: 380, creditsPerPlanMax: 200 },
    });
    expect(raw).not.toContain(DIGEST);
    expectNoWrites();
  });

  it("another person's plan, an absent plan, and a store that cannot answer are one answer, to the byte", async () => {
    const others = await callTool("get_ingest_plan", { planId: P_OTHER });
    const absent = await callTool("get_ingest_plan", { planId: P_ABSENT });
    readDown = true;
    const down = await callTool("get_ingest_plan", { planId: P1 });
    readDown = false; grantsDown = true;
    const grantsFail = await callTool("get_ingest_plan", { planId: P1 });
    expect(others.code).toBe("NOT_FOUND");
    expect(new Set([others.raw, absent.raw, down.raw, grantsFail.raw]).size).toBe(1);
    for (const name of ["get_ingest_progress"]) {
      grantsDown = false; readDown = false;
      const a = await callTool(name, { planId: P_OTHER });
      const b = await callTool(name, { planId: P_ABSENT });
      expect(a.raw).toBe(b.raw);
    }
  });

  it("a malformed id or extra key is INPUT_INVALID before any read", async () => {
    for (const args of [{ planId: "nope" }, { planId: P1.toUpperCase() }, {}, { planId: P1, extra: 1 }, undefined]) {
      expect((await callTool("get_ingest_plan", args)).code).toBe("INPUT_INVALID");
      expect((await callTool("get_ingest_progress", args)).code).toBe("INPUT_INVALID");
    }
    expect(mocks.readIngestPlan).not.toHaveBeenCalled();
  });

  it("a quote of an unexpected shape yields nulls, not an exception", async () => {
    mocks.readIngestPlan.mockResolvedValue({ ok: true, plan: stored(P1, G1, "proposed", { quote: { totals: "x", fit: [] } }) });
    const { output } = await callTool("get_ingest_plan", { planId: P1 });
    expect(output!.quote).toMatchObject({ pages: null, cloudItems: null, coveredNow: null, limitedBy: null, consentMissing: [] });
  });
});

describe("get_allowance", () => {
  beforeEach(() => setFlags(FLAGS_ALL));

  it("answers pages left as a display bound, and what each live computer may still send; no revision, no price", async () => {
    const { output, raw } = await callTool("get_allowance", {});
    expect(output).toEqual({
      pagesLeft: 42, basis: "standard_page_price_display_bound",
      computers: { live: 2, shown: 2, truncated: false, envelopes: [
        { grantId: G1, filesLeft: 70, creditsLeft: 380, creditsPerPlanMax: 200 }, { grantId: G2, filesLeft: 70, creditsLeft: 380, creditsPerPlanMax: 200 },
      ] },
      links: { upgrade: "/billing" },
    });
    expect(raw).not.toContain("revision-secret");
    expect(mocks.allowance).toHaveBeenCalledWith(WS, PERSON);
    expectNoWrites();
  });

  it("an allowance that cannot be read is UNAVAILABLE, never a zero", async () => {
    mocks.allowance.mockResolvedValue({ ok: false, code: "UNAVAILABLE", status: 503 });
    expect((await callTool("get_allowance", {})).code).toBe("UNAVAILABLE");
    mocks.allowance.mockRejectedValue(new Error("boom password=hunter2"));
    const thrown = await callTool("get_allowance", {});
    expect(thrown.code).toBe("UNAVAILABLE");
    expect(thrown.raw).not.toContain("hunter2");
  });
});

// ---- the four workflow tools ------------------------------------------------------------------------------------------------

describe("get_pending_decisions", () => {
  beforeEach(() => setFlags(FLAGS_ALL));

  it("lists this connection's open, unexpired proposals and this person's plans waiting for approval", async () => {
    const { output } = await callTool("get_pending_decisions", {});
    expect(Object.keys(output!).sort()).toEqual(["links", "plans", "proposals"]);
    expect(output!.proposals).toMatchObject({ open: 1, shown: 1, truncated: false });
    expect(output!.proposals.items[0].proposalId).toBe("b1111111-1111-4111-8111-111111111111");
    expect(output!.plans).toEqual({ available: true, waiting: 1, ids: [P1], truncated: false });
    expectNoWrites();
  });

  it("without the Connect plan stage the plans part says it is not available, not zero", async () => {
    setFlags({ TAVONEL_CONNECT_PLAN_ENABLED: "false" });
    const { output } = await callTool("get_pending_decisions", {});
    expect(output!.plans).toEqual({ available: false, waiting: null, ids: [], truncated: false });
    expect(mocks.listIngestPlans).not.toHaveBeenCalled();
  });

  it("a proposal store or plan store that cannot answer is UNAVAILABLE", async () => {
    mocks.listProposalsPage.mockResolvedValue({ ok: false, code: "UNAVAILABLE", status: 503 });
    expect((await callTool("get_pending_decisions", {})).code).toBe("UNAVAILABLE");
    mocks.listProposalsPage.mockResolvedValue({ ok: true, rows: [], nextCursor: null });
    plansDown = true;
    expect((await callTool("get_pending_decisions", {})).code).toBe("UNAVAILABLE");
  });
});

describe("get_knowledge_status", () => {
  beforeEach(() => setFlags(FLAGS_ALL));

  it("counts only the jobs this person can read; a job on a document they cannot read is neither counted nor hinted", async () => {
    unreadable = new Set([DOC_HIDDEN]);
    const { output, raw } = await callTool("get_knowledge_status", {});
    expect(output!.worlds).toMatchObject({ active: 1, truncated: false });
    expect(output!.jobs).toEqual({ counted: 2, truncated: false, running: 1, waitingForYou: 0, settled: 1, withBlockers: 1 });
    expect(raw).not.toContain(JOB_HIDDEN);
    unreadable = new Set();
    expect((await callTool("get_knowledge_status", {})).output!.jobs.counted).toBe(3);
  });

  it("an access check or a store that cannot answer is UNAVAILABLE", async () => {
    mocks.access.mockResolvedValue({ ok: false, code: "CONNECTOR_SOURCE_ACCESS_UNAVAILABLE" });
    expect((await callTool("get_knowledge_status", {})).code).toBe("UNAVAILABLE");
    mocks.access.mockResolvedValue({ ok: true });
    mocks.listActiveWorlds.mockResolvedValue({ ok: false, code: "X" });
    expect((await callTool("get_knowledge_status", {})).code).toBe("UNAVAILABLE");
  });
});

describe("request_disconnect and cancel_compile are requests, never acts", () => {
  beforeEach(() => setFlags(FLAGS_ALL));

  it("request_disconnect names the place and disconnects nothing", async () => {
    const { output } = await callTool("request_disconnect", { grantId: G1 });
    expect(output).toEqual({ grantId: G1, performed: false, requiresPerson: true, where: "/workspace/connections" });
    expectNoWrites();
  });

  it("an ended computer, another person's, an absent id and an unreadable store are one answer", async () => {
    const ended = await callTool("request_disconnect", { grantId: G_REVOKED });
    const other = await callTool("request_disconnect", { grantId: G_OTHER });
    grantsDown = true;
    const down = await callTool("request_disconnect", { grantId: G1 });
    expect(ended.code).toBe("NOT_FOUND");
    expect(new Set([ended.raw, other.raw, down.raw]).size).toBe(1);
    expect((await callTool("request_disconnect", { grantId: "x" })).code).toBe("INPUT_INVALID");
    expectNoWrites();
  });

  it("cancel_compile says whether a job can still be cancelled, and cancels nothing", async () => {
    const running = await callTool("cancel_compile", { jobId: JOB_RUNNING });
    expect(running.output).toEqual({ jobId: JOB_RUNNING, state: "extracting", cancellable: true, performed: false, requiresPerson: true, where: "/workspace/sources" });
    expect((await callTool("cancel_compile", { jobId: JOB_DONE })).output).toMatchObject({ state: "ready", cancellable: false, performed: false });
    expectNoWrites();
  });

  it("an unreadable job, an absent job and a store that cannot answer are one answer", async () => {
    unreadable = new Set([DOC_HIDDEN]);
    const hidden = await callTool("cancel_compile", { jobId: JOB_HIDDEN });
    const absent = await callTool("cancel_compile", { jobId: JOB_ABSENT });
    mocks.readCompileJob.mockRejectedValue(new Error("exploded password=hunter2"));
    const thrown = await callTool("cancel_compile", { jobId: JOB_RUNNING });
    expect(hidden.code).toBe("NOT_FOUND");
    expect(new Set([hidden.raw, absent.raw, thrown.raw]).size).toBe(1);
    expect(thrown.raw).not.toContain("hunter2");
    expect((await callTool("cancel_compile", { jobId: "job-1" })).code).toBe("INPUT_INVALID");
    expectNoWrites();
  });
});

// ---- the limiter and the audit (MCP-3H) -------------------------------------------------------------------------------------

describe("rate limit and audit through the MCP-3H paths", () => {
  beforeEach(() => setFlags(FLAGS_ALL));

  it("the limiter does nothing while TAVONEL_REMOTE_MCP_TOOL_LIMITS is off, and refuses with RATE_LIMITED at the tool's limit when on", async () => {
    for (let i = 0; i < guard.AGENT_ADDED_TOOL_LIMITS.request_disconnect! + 2; i += 1) expect((await callTool("request_disconnect", { grantId: G1 })).code).toBeUndefined();
    limits.resetRemoteMcpLimits();
    mocks.listSourceGrants.mockClear();
    setFlags({ TAVONEL_REMOTE_MCP_TOOL_LIMITS: "true" });
    const answers: (string | undefined)[] = [];
    for (let i = 0; i < guard.AGENT_ADDED_TOOL_LIMITS.request_disconnect! + 1; i += 1) answers.push((await callTool("request_disconnect", { grantId: G1 })).code);
    expect(answers.slice(0, -1).every((code) => code === undefined)).toBe(true);
    expect(answers.at(-1)).toBe("RATE_LIMITED");
    // The refused call read nothing.
    expect(mocks.listSourceGrants).toHaveBeenCalledTimes(guard.AGENT_ADDED_TOOL_LIMITS.request_disconnect!);
  });

  it("every added tool has its own limit, a positive whole number", () => {
    // W36-11 adds four tools of its own (get_job, request_activation, preflight_compile, request_compile) behind their
    // own flag, and the ontology pair (ask_ontology_question, list_ontology_questions); each has a limit too.
    const names = [...CONNECT_FIVE, ...WORKFLOW_FOUR, ...SOURCE_FOUR, ...GUIDANCE_TWO, "get_job", "request_activation", "preflight_compile", "request_compile", "ask_ontology_question", "list_ontology_questions"];
    expect(Object.keys(guard.AGENT_ADDED_TOOL_LIMITS).sort()).toEqual([...names].sort());
    for (const value of Object.values(guard.AGENT_ADDED_TOOL_LIMITS)) expect(Number.isInteger(value) && value > 0).toBe(true);
    expect(Object.isFrozen(guard.AGENT_ADDED_TOOL_LIMITS)).toBe(true);
  });

  it("writes no audit row while TAVONEL_REMOTE_MCP_AUDIT_TABLE is off", async () => {
    await callTool("get_allowance", {});
    await Promise.resolve();
    expect(mocks.persistAudit).not.toHaveBeenCalled();
  });

  it("with it on, one row per call: the tool's name, the outcome and the constant code; no argument, id or result", async () => {
    setFlags({ TAVONEL_REMOTE_MCP_AUDIT_TABLE: "true" });
    await callTool("request_disconnect", { grantId: G1 });
    await callTool("request_disconnect", { grantId: G_OTHER });
    await callTool("request_disconnect", { grantId: "bad" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const inputs = mocks.persistAudit.mock.calls.map(([input]) => input as { record: Record<string, unknown>; workspaceKey: string });
    // INPUT_INVALID is refused before the guard's handler body but inside it: still a row.
    expect(inputs.map((i) => [i.record.tool, i.record.outcome, i.record.code])).toEqual([
      ["request_disconnect", "ok", null], ["request_disconnect", "not_found", "NOT_FOUND"], ["request_disconnect", "invalid_request", "INPUT_INVALID"],
    ]);
    for (const input of inputs) {
      expect(input.workspaceKey).toBe(WS);
      expect(input.record).toMatchObject({ audit: "tavonel.remote_mcp_audit.v1", method: "tools/call", status: 200 });
      const text = JSON.stringify(input);
      // Quoted, for the reason `agent-mcp-tools-source.test.ts` states: a random id containing
      // those three hex characters is not a leaked id.
      for (const secret of [G1, G_OTHER, `"bad"`, PERSON, GRANT, TOKEN]) expect(text, secret).not.toContain(secret);
    }
  });

  it("a failing audit store never fails or delays the call", async () => {
    setFlags({ TAVONEL_REMOTE_MCP_AUDIT_TABLE: "true" });
    mocks.persistAudit.mockRejectedValue(new Error("store down"));
    expect((await callTool("get_allowance", {})).output!.pagesLeft).toBe(42);
  });
});

// ---- the other direction: nothing leaks across the flag ------------------------------------------------------------------

describe("an unreadable or foreign id answers the same bytes through the route as through the table", () => {
  it("get_ingest_plan of another workspace's person: the answer holds no plan", async () => {
    setFlags(FLAGS_ALL);
    const answer = await callTool("get_ingest_plan", { planId: P_OTHER });
    expect(answer.raw).toBe(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "NOT_FOUND" }], isError: true } }));
  });

  it("a member (not owner or admin) is refused before any added tool, as for every tool", async () => {
    setFlags(FLAGS_ALL);
    mocks.authorize.mockResolvedValue({ ok: true, principal: { ...principal, workspaceRole: "member" } });
    const answered = await rpc({ method: "tools/call", params: { name: "get_connect_status", arguments: {} } });
    expect(answered.status).toBe(403);
    expect(mocks.listSourceGrants).not.toHaveBeenCalled();
  });
});

describe("the added modules cannot write (source test)", () => {
  it("import no write function of the stores they read, and no proposal creator", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const WRITERS = ["revokeSourceGrant", "revokeAllSourceGrants", "decideDeviceLogin", "startDeviceLogin", "createIngestPlan", "issueIngestQuote", "approveIngestPlan",
      "withdrawIngestPlansOfGrant", "withdrawAllIngestPlans", "advanceCompileJob", "createProposal", "createProposalBatch", "decideProposal"];
    for (const file of ["lib/agent-mcp-tools-connect.ts", "lib/agent-mcp-tools-workflow.ts", "lib/agent-mcp-registry.ts"]) {
      const source = readFileSync(resolve(import.meta.dirname, "..", file), "utf8");
      for (const writer of WRITERS) expect(source, `${file} names ${writer}`).not.toMatch(new RegExp(`\b${writer}\b`));
    }
  });
});
