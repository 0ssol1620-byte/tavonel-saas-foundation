import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
  propose_worlds through the real /api/mcp route, and POST /api/approvals/proposal through the real session check and the
  real source list route, with their stores mocked. The compile store here is a map with the one property the real table
  has: a (workspace, document set) pair holds one job.
*/
const hoisted = vi.hoisted(() => ({
  role: "owner",
  accessSource: "paid",
  userId: "user-owner",
  workspaceKey: "pilot-alpha",
  revision: 4,
  scopes: ["ask:read", "collections:read", "documents:read", "worlds:read"] as string[],
  sizes: new Map<string, number>(),
  jobs: new Map<string, string>(),
  refuseAdmission: null as string | null,
  failEnqueueAfter: Infinity,
}));
const mocks = vi.hoisted(() => ({ authenticateKey: vi.fn(), enqueue: vi.fn(), admit: vi.fn() }));

vi.mock("@/lib/operations-alert-triggers", async (original) => ({ ...(await original<typeof import("./operations-alert-triggers")>()), recordMcpToolCall: vi.fn(async () => null) }));
vi.mock("@/lib/funnel-events", async (original) => ({ ...(await original<typeof import("./funnel-events")>()), recordServerFunnel: vi.fn() }));
vi.mock("@/lib/developer-store", async (original) => ({ ...(await original<typeof import("./developer-store")>()), authenticateDeveloperApiKey: mocks.authenticateKey }));
vi.mock("@/lib/developer-auth", async (original) => ({
  ...(await original<typeof import("./developer-auth")>()),
  // The source list's own check. `requireFoundationSession` stays the real one.
  authorizeFoundationRequest: async (request: Request, scope: string) => {
    if (!request.headers.get("authorization")) return { ok: false, code: "AUTH_REQUIRED", status: 401 };
    if (!hoisted.scopes.includes(scope)) return { ok: false, code: "API_SCOPE_REQUIRED", status: 403 };
    return { ok: true, principal: { workspaceKey: hoisted.workspaceKey, userId: hoisted.userId, workspaceRole: hoisted.role, scopes: hoisted.scopes, authorizationRevision: hoisted.revision } };
  },
  revalidateFoundationAuthorization: async () => ({ ok: true }),
}));
// A browser session is the one bearer Supabase knows. A TAVONEL key is not one.
vi.mock("@/lib/foundation-pilot", async (original) => ({
  ...(await original<typeof import("./foundation-pilot")>()),
  getRequestUser: async (request: Request) => (request.headers.get("authorization") === "Bearer session" ? { id: hoisted.userId } : null),
}));
vi.mock("@/lib/acting-workspace", async (original) => ({
  ...(await original<typeof import("./acting-workspace")>()),
  resolveActingWorkspace: async () => ({ ok: true, membership: { workspaceId: hoisted.workspaceKey } }),
}));
vi.mock("@/lib/workspace-membership", async (original) => ({
  ...(await original<typeof import("./workspace-membership")>()),
  getWorkspaceMembership: async () => ({ ok: true, membership: { state: "active", role: hoisted.role, authorizationRevision: hoisted.revision } }),
}));
vi.mock("@/lib/self-service-trial", async (original) => ({
  ...(await original<typeof import("./self-service-trial")>()),
  authorizeFoundationSessionProduct: async () => ({ ok: true, access: { source: hoisted.accessSource } }),
}));
vi.mock("@/lib/r2-synthetic-canary", async (original) => ({
  ...(await original<typeof import("./r2-synthetic-canary")>()),
  readR2SignerEnv: () => ({}),
  listFoundationQuarantineRejects: async () => ({ ok: true, documentIds: [], storedDocumentIds: ["doc-stored"], truncated: false }),
}));
vi.mock("@/lib/r2-objects", async (original) => ({
  ...(await original<typeof import("./r2-objects")>()),
  listImmutableWorkspaceObjects: async () => ({
    ok: true,
    objects: [...hoisted.sizes].map(([id, size]) =>
      ({ key: `immutable/pilot-alpha/pilot-alpha/${id}/${"a".repeat(64)}/sanitized.pdf`, size, lastModified: "2026-12-01T00:00:00Z" })),
  }),
  getWorkspaceOcrReviewJson: async () => ({ ok: false }),
}));
vi.mock("@/lib/customer-source-lifecycle", async (original) => ({
  ...(await original<typeof import("./customer-source-lifecycle")>()),
  readTombstonedUploadDocumentIds: async () => ({ ok: true, ids: new Set() }),
}));
vi.mock("@/lib/connector-source-access", async (original) => ({ ...(await original<typeof import("./connector-source-access")>()), checkConnectorSourceAccessForViewer: async () => ({ ok: true }) }));
vi.mock("@/lib/member-source-scope", async (original) => ({
  ...(await original<typeof import("./member-source-scope")>()),
  filterMemberReadableDocumentIds: async (_viewer: unknown, ids: readonly string[]) => ({ ok: true, documentIds: new Set(ids) }),
}));
vi.mock("@/lib/compile-admission", () => ({ admitCompile: mocks.admit }));
vi.mock("@/lib/compile-job-store", async (original) => ({ ...(await original<typeof import("./compile-job-store")>()), enqueueCompileJob: mocks.enqueue }));

import { POST as approval } from "../app/api/approvals/proposal/route";
import { POST as mcp } from "../app/api/mcp/route";
import { issueDiscoveryId } from "./remote-mcp-discover";
import { PROPOSE_TOOL_DEFINITION, createProposeFacade } from "./remote-mcp-propose";
import { remoteMcpSealingKey, remoteMcpToolScope } from "./remote-mcp";
import { PROPOSAL_ID_TTL_MS } from "./world-proposal";
import { parseSourceGroups } from "./world-proposal-sources";

type Json = Record<string, unknown>;
const ORIGIN = "https://tavonel.test";
const GROUPS = [{ label: "Contracts", document_ids: ["doc-a", "doc-b"] }, { label: "Invoices", document_ids: ["doc-c"] }];

async function rpc(method: string, params?: Json) {
  const response = await mcp(new Request(`${ORIGIN}/api/mcp`, {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer tvnl_live_a" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  }));
  return { status: response.status, body: await response.json() as { result?: Json } };
}
const call = async (args: Json = { groups: GROUPS }) =>
  (await rpc("tools/call", { name: "propose_worlds", arguments: args })).body.result as { isError: boolean; content: Array<{ text: string }>; structuredContent?: Json };
const listed = async () => (await rpc("tools/list")).body.result!.tools as Array<{ name: string; annotations?: Json }>;
const issue = async () => {
  const out = (await call()).structuredContent!;
  return { out, token: new URL(out.approval_url as string).hash.slice("#token=".length) };
};

async function approve(fields: Json, headers: Record<string, string> = {}) {
  const response = await approval(new Request(`${ORIGIN}/api/approvals/proposal`, {
    method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, authorization: "Bearer session", ...headers },
    body: JSON.stringify(fields),
  }));
  return { status: response.status, body: response.status === 404 ? {} : await response.json() as Json & { jobs?: Json[] } };
}
const CONSENT = ["no_upload_before_approval", "deny_list_reviewed", "cost_is_advisory", "rights_to_process"];
const go = (token: string, consent: string[] = CONSENT) => approve({ action: "approve", token, consent });

beforeEach(() => {
  Object.assign(hoisted, { role: "owner", accessSource: "paid", userId: "user-owner", workspaceKey: "pilot-alpha", revision: 4, refuseAdmission: null, failEnqueueAfter: Infinity });
  hoisted.scopes = ["ask:read", "collections:read", "documents:read", "worlds:read"];
  hoisted.sizes = new Map([["doc-a", 1000], ["doc-b", 2000], ["doc-c", 3000]]);
  hoisted.jobs = new Map();
  vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_PROPOSE", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "remote-mcp-unit-test-sealing-secret-value");
  vi.stubEnv("TAVONEL_REMOTE_MCP_COHORT", "pilot-alpha");
  mocks.authenticateKey.mockReset().mockImplementation(async () =>
    ({ ok: true, principal: { kind: "api-key", keyId: "key-1", workspaceKey: "pilot-alpha", userId: "user-owner", scopes: hoisted.scopes, authorizationRevision: 4 } }));
  mocks.admit.mockReset().mockImplementation(async () =>
    hoisted.refuseAdmission ? { ok: false, code: hoisted.refuseAdmission, status: 403 } : { ok: true });
  mocks.enqueue.mockReset().mockImplementation(async ({ documentIds }: { documentIds: string[] }) => {
    const set = [...documentIds].sort().join();
    const existing = hoisted.jobs.get(set);
    if (existing) return { ok: true, value: { jobId: existing, state: "preflight", created: false } };
    if (hoisted.jobs.size >= hoisted.failEnqueueAfter) return { ok: false, code: "COMPILE_JOB_WORKSPACE_LIMIT_REACHED" };
    const jobId = `job-${hoisted.jobs.size + 1}`;
    hoisted.jobs.set(set, jobId);
    return { ok: true, value: { jobId, state: "preflight", created: true } };
  });
  vi.spyOn(console, "info").mockImplementation(() => undefined);
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("propose_worlds", () => {
  it("is neither listed nor callable with its flag off", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_PROPOSE", "1");
    expect((await listed()).map((tool) => tool.name)).not.toContain("propose_worlds");
    expect(remoteMcpToolScope("propose_worlds", true, true, true)).toBeUndefined();
    expect((await call()).isError).toBe(true);
  });

  it("is listed as read-only under documents:read", async () => {
    const tool = (await listed()).find((entry) => entry.name === "propose_worlds")!;
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(remoteMcpToolScope("propose_worlds", false)).toBe("documents:read");
    hoisted.scopes = ["worlds:read"];
    expect((await rpc("tools/call", { name: "propose_worlds", arguments: { groups: GROUPS } })).status).toBe(403);
    expect((await listed()).map((entry) => entry.name)).not.toContain("propose_worlds");
  });

  it("answers a draft and a link, compiles nothing, and logs no id or label", async () => {
    const result = await call();
    expect(result.isError).toBe(false);
    const out = result.structuredContent!;
    expect(Object.keys(out).sort()).toEqual([...PROPOSE_TOOL_DEFINITION.outputSchema.required].sort());
    expect(out.status).toBe("NOT_APPROVED_NOTHING_UPLOADED_OR_COMPILED");
    expect(out.approval_url).toContain(`${ORIGIN}/workspace/approvals/proposal#token=${out.proposal_id}~`);
    expect(out.evidence).toEqual({ documents: 3, with_ocr_output: 0, without_ocr_output: 3 });
    // An estimate in pages and credits only: no currency figure reaches the AI host.
    expect(Object.keys(out.cost_range as Json).sort()).toEqual(["high_credits", "high_pages", "label", "low_credits", "low_pages", "uncounted_files"]);
    expect(JSON.stringify(result)).not.toMatch(/usd/i);
    expect((out.worlds as Json[]).map((world) => [world.label, world.document_count, world.total_bytes])).toEqual([["Contracts", 2, 3000], ["Invoices", 1, 3000]]);
    expect(Date.parse(out.expires_at as string) - Date.now()).toBeLessThanOrEqual(PROPOSAL_ID_TTL_MS);
    expect(mocks.enqueue).not.toHaveBeenCalled();
    const line = vi.mocked(console.info).mock.calls.map(([entry]) => String(entry)).find((entry) => entry.includes("remote_mcp_proposal_issued"))!;
    expect(line).toContain('"documents":3');
    expect(line).not.toMatch(/Contracts|doc-a|wpp1|pilot-alpha/);
  });

  it("links a valid discovery id and refuses any other", async () => {
    const binding = { workspaceKey: "pilot-alpha", userId: "user-owner", authorizationRevision: 4 };
    const { discovery_id: mine } = issueDiscoveryId(binding, remoteMcpSealingKey()!);
    expect((await call({ groups: GROUPS, discovery_id: mine })).structuredContent!.discovery_linked).toBe(true);
    const { discovery_id: theirs } = issueDiscoveryId({ ...binding, workspaceKey: "pilot-beta" }, remoteMcpSealingKey()!);
    const { discovery_id: old } = issueDiscoveryId(binding, remoteMcpSealingKey()!, Date.now() - 16 * 60 * 1000);
    for (const discovery_id of [theirs, old, "dsc_forged", 7]) {
      const result = await call({ groups: GROUPS, discovery_id });
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toMatch(/^INVALID_DISCOVERY_ID/);
    }
  });

  it("refuses a source it cannot compile and input it does not take", async () => {
    for (const id of ["doc-elsewhere", "doc-stored"]) {
      const result = await call({ groups: [GROUPS[0]!, { label: "Invoices", document_ids: [id] }] });
      expect(result.content[0]!.text).toMatch(/^SOURCE_NOT_ELIGIBLE/);
    }
    expect((await call({ groups: GROUPS, workspace_id: "pilot-beta" })).content[0]!.text).toMatch(/^INPUT_INVALID/);
    expect((await call({ groups: [GROUPS[0]!] })).content[0]!.text).toMatch(/^INPUT_INVALID/);
    vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "");
    expect((await call()).content[0]!.text).toMatch(/^REMOTE_MCP_NOT_CONFIGURED/);
  });

  it("takes one label per World, no document twice, and no label the proposal would rewrite", () => {
    const two = (label: string, ids = ["doc-c"]) => parseSourceGroups([{ label: "A", document_ids: ["doc-a"] }, { label, document_ids: ids }]);
    expect(two("B")).not.toBeNull();
    for (const label of ["A", " B", "B  C", 'B "quoted"', "B\u202e", "B\u00a0C", "", "x".repeat(81)]) expect(two(label)).toBeNull();
    expect(two("B", ["doc-a"])).toBeNull();
    expect(two("B", [])).toBeNull();
    expect(two("B", Array.from({ length: 13 }, (_, index) => `d-${index}`))).toBeNull();
  });

  it("is withheld from a token limited to Worlds", async () => {
    const send = vi.fn();
    const facade = createProposeFacade({
      handle: async () => ({ jsonrpc: "2.0", id: 1, result: { tools: [] } }), call: send, origin: ORIGIN, key: Buffer.alloc(32, 7),
      principal: { workspaceKey: "pilot-alpha", userId: "u", authorizationRevision: 4, worldLimited: true },
    });
    expect(await facade({ id: 1, method: "tools/list" })).toMatchObject({ result: { tools: [] } });
    const answered = await facade({ id: 1, method: "tools/call", params: { name: "propose_worlds", arguments: { groups: GROUPS } } }) as { result: { content: Array<{ text: string }> } };
    expect(answered.result.content[0]!.text).toMatch(/^ACCESS_DENIED/);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("POST /api/approvals/proposal", () => {
  it("is 404 with the flag off", async () => {
    const { token } = await issue();
    vi.stubEnv("TAVONEL_REMOTE_MCP_PROPOSE", "");
    expect((await go(token)).status).toBe(404);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("takes only a signed-in browser session from its own origin: no MCP token or API key", async () => {
    const { token } = await issue();
    const body = { action: "approve", token, consent: CONSENT };
    for (const authorization of ["Bearer tvnl_mcp_x", "Bearer tvnl_live_a", ""]) {
      expect((await approve(body, { authorization })).body.code).toBe("AUTH_REQUIRED");
    }
    expect((await approve(body, { origin: "https://elsewhere.test" })).body.code).toBe("APPROVAL_ORIGIN_REFUSED");
    expect((await approve(body, { "sec-fetch-site": "cross-site" })).body.code).toBe("APPROVAL_ORIGIN_REFUSED");
    hoisted.role = "member";
    expect((await approve(body)).status).toBe(403);
    hoisted.role = "owner";
    hoisted.accessSource = "trial";
    expect((await approve(body)).body.code).toBe("TRIAL_FEATURE_NOT_INCLUDED");
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("describes without writing, then queues one compile per World, once", async () => {
    const { token } = await issue();
    const described = await approve({ action: "describe", token });
    expect(described.status).toBe(200);
    expect(described.body.groups).toEqual([{ label: "Contracts", documentIds: ["doc-a", "doc-b"] }, { label: "Invoices", documentIds: ["doc-c"] }]);
    expect(mocks.enqueue).not.toHaveBeenCalled();

    const first = await go(token);
    expect(first.status).toBe(202);
    expect(first.body.jobs!.map((job) => [job.world, job.jobId, job.created])).toEqual([["Contracts", "job-1", true], ["Invoices", "job-2", true]]);
    expect(mocks.enqueue.mock.calls[0]![0]).toMatchObject({ workspaceKey: "pilot-alpha", createdByUserId: "user-owner", authorizationRevision: 4 });

    const replay = await go(token);
    expect(replay.status).toBe(409);
    expect(replay.body.code).toBe("PROPOSAL_ALREADY_USED");
    expect(hoisted.jobs.size).toBe(2);
  });

  it("queues only what is missing when it stopped partway", async () => {
    const { token } = await issue();
    hoisted.failEnqueueAfter = 1;
    const partial = await go(token);
    expect([partial.status, partial.body.code, partial.body.jobs!.length]).toEqual([429, "COMPILE_JOB_WORKSPACE_LIMIT_REACHED", 1]);
    hoisted.failEnqueueAfter = Infinity;
    expect((await go(token)).status).toBe(202);
    expect(hoisted.jobs.size).toBe(2);
  });

  it("queues nothing when one World is not admitted", async () => {
    const { token } = await issue();
    mocks.admit.mockImplementation(async ({ documentIds }: { documentIds: string[] }) =>
      documentIds.includes("doc-c") ? { ok: false, code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE", status: 403 } : { ok: true });
    expect((await go(token)).body.code).toBe("CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE");
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("refuses an unchecked line, another person, a moved revision, a changed source, a tampered token and an old one", async () => {
    const { token } = await issue();
    expect((await go(token, CONSENT.slice(1))).body.code).toBe("CONSENT_MISMATCH");
    hoisted.userId = "user-other";
    expect((await go(token)).body.code).toBe("USER_MISMATCH");
    hoisted.userId = "user-owner";
    hoisted.revision = 5;
    expect((await go(token)).body.code).toBe("POLICY_EPOCH_STALE");
    hoisted.revision = 4;
    hoisted.sizes.set("doc-a", 1001);
    expect((await go(token)).body.code).toBe("ITEMS_MISMATCH");
    hoisted.sizes.delete("doc-a");
    expect((await go(token)).body.code).toBe("PROPOSAL_STALE");
    hoisted.sizes.set("doc-a", 1000);

    // Same byte total, so only the digest of the grouping can catch the swap.
    hoisted.sizes.set("doc-d", 1000);
    const swapped = Buffer.from(JSON.stringify([{ label: "Contracts", document_ids: ["doc-b", "doc-d"] }, { label: "Invoices", document_ids: ["doc-c"] }])).toString("base64url");
    expect((await go(`${token.split("~")[0]}~${swapped}`)).body.code).toBe("ITEMS_MISMATCH");
    expect((await go("not-a-token")).body.code).toBe("PROPOSAL_INVALID");

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + PROPOSAL_ID_TTL_MS + 1000);
    const old = await go(token);
    expect([old.status, old.body.code]).toEqual([410, "PROPOSAL_EXPIRED"]);
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
});
