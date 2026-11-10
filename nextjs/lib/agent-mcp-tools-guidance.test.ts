import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compileCollectionCandidate, type CollectionOcrInput } from "./collection-compiler";
import { qualifiedDocumentInputs } from "../../shared/qualifiedDocumentInputs";

/*
  MCP audit 2026-12-11: get_upload_instructions and get_review_status (lib/agent-mcp-tools-workflow.ts), behind
  TAVONEL_AGENT_WORKFLOW_TOOLS_ENABLED. Handler-level, through callAgentTool, plus one pass through POST /api/agent-mcp for
  tools/list and the scope check. The review tool runs the real gate (review-clearance-store over a fake PostgREST), so what is
  pinned is the promote route's own verdict: a clean candidate opens, a reviewable contradiction stays open for a person, a defect
  closes for good, and a decision store that cannot be read is UNAVAILABLE and never an empty list. Every write near the gate is a
  spy that must stay unused: neither tool records, proposes or activates anything.
*/

type Row = Record<string, unknown>;
const WS = "pilot-a";
const PERSON = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
const GRANT = "9a9a9a9a-9a9a-4a9a-8a9a-9a9a9a9a9a9a";
const FLAGS = { TAVONEL_AGENT_PROPOSALS_ENABLED: "true", TAVONEL_AGENT_PROPOSALS_COHORT: WS, TAVONEL_AGENT_WORKFLOW_TOOLS_ENABLED: "true" };
const CONTRADICTION = "CONTRADICTION_CANDIDATE:claim-a:claim-b";
const OCR = "OCR_TIMEOUT_OR_NETWORK:doc-one";
const NOTE = "Compared both pages; the table repeats the sentence.";

const mocks = vi.hoisted(() => ({
  access: vi.fn(), admits: vi.fn(), getCandidate: vi.fn(), authorize: vi.fn(), active: vi.fn(),
  // Everything that could write near the gate: never called.
  createProposal: vi.fn(), createProposalBatch: vi.fn(), promote: vi.fn(), putObject: vi.fn(),
  db: { configured: true, readFails: false, candidates: [] as Row[], clearances: [] as Row[], jobs: [] as Row[], calls: [] as string[] },
}));

vi.mock("@/lib/connector-source-access", () => ({ checkConnectorSourceAccessForViewer: mocks.access, checkConnectorSourceAccess: mocks.access }));
vi.mock("@/lib/derived-data-admission", () => ({ admitsDerivedCustomerData: mocks.admits,
  derivedCustomerDataRefusal: async (...args: unknown[]) => (await (mocks.admits as (...a: unknown[]) => unknown)(...args)) ? null : { code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE" as const, status: 403 as const } }));
vi.mock("@/lib/developer-auth", async (original) => ({ ...(await original<Record<string, unknown>>()), authorizeAgentRequest: mocks.authorize }));
vi.mock("@/lib/r2-objects", async (original) => ({
  ...(await original<Record<string, unknown>>()), getWorkspaceCollectionCandidate: mocks.getCandidate, putWorkspaceCollectionCandidate: mocks.putObject,
}));
vi.mock("@/lib/r2-synthetic-canary", async (original) => ({
  ...(await original<Record<string, unknown>>()), readR2SignerEnv: () => ({ bucket: "tavonel-foundation" }),
}));
vi.mock("@/lib/world-store", async (original) => ({
  ...(await original<Record<string, unknown>>()), getFoundationActiveWorld: mocks.active, promoteFoundationCandidate: mocks.promote,
}));
vi.mock("@/lib/change-proposals", async (original) => ({
  ...(await original<Record<string, unknown>>()), createProposal: mocks.createProposal, createProposalBatch: mocks.createProposalBatch,
}));
vi.mock("@/lib/supabase-admin", () => ({
  readSupabaseAdminConfig: () => (mocks.db.configured ? { url: "https://db.test", key: "k" } : null),
  supabaseAdminRequest: async (_config: unknown, path: string, init?: { method?: string; body?: string }) => {
    mocks.db.calls.push(`${init?.method ?? "GET"} ${path}`);
    const [table, queryString = ""] = path.replace("/rest/v1/", "").split("?");
    const query = new URLSearchParams(queryString);
    if (table === "rpc/list_collection_candidates") return Response.json(mocks.db.candidates);
    if (table === "foundation_review_clearances" && (init?.method ?? "GET") === "GET") {
      if (mocks.db.readFails) return new Response("{}", { status: 500 });
      const eq = (key: string) => query.get(key)?.replace(/^eq\./, "");
      return Response.json(mocks.db.clearances.filter((row) => row.manifest_digest === eq("manifest_digest")));
    }
    if (table === "foundation_compile_jobs") return Response.json(mocks.db.jobs);
    throw new Error(`unexpected supabase path ${path}`);
  },
}));

const registry = await import("./agent-mcp-registry");
const tools = await import("./agent-mcp-tools");
const workflow = await import("./agent-mcp-tools-workflow");
const { POST } = await import("@/app/api/agent-mcp/route");
const { FOUNDATION_INTAKE_MAX_BYTES, FOUNDATION_TRIAL_INTAKE_MAX_BYTES, PROCESSING_CEILING } = await import("./r2-presign");
const { MAX_FILES } = await import("./archive-expand");

const principal = { kind: "agent", workspaceKey: WS, userId: PERSON, keyId: "k", grantId: GRANT, scopes: ["agent:read", "agent:propose"], authorizationRevision: 3, workspaceRole: "owner" } as const;
const context = { principal, request: new Request("https://tavonel.test/api/agent-mcp", { method: "POST" }) };

function ocrInput(documentId: string, versionKey: string, text: string): CollectionOcrInput {
  const sanitizedKey = `immutable/${WS}/${WS}/${documentId}/${versionKey}/sanitized.pdf`;
  return {
    documentId, versionKey, sanitizedKey, ocrJsonKey: sanitizedKey.replace("sanitized.pdf", "ocr.json"), pageCount: 1, text,
    inputSha256: `sha256:${versionKey}`, sourceImmutableKey: sanitizedKey,
    regions: [{ regionId: `${documentId}-p1-b1`, pageIndex0: 0, pageNumber1: 1, order: 0, blockType: "paragraph", text, bbox1000: [80, 120, 920, 320], confidence: 0.99, authority: "contractual" }],
  };
}
const compiled = compileCollectionCandidate([ocrInput("doc-one", "a".repeat(64), "Quarterly revenue increased after the reviewed policy change.")]);
const clean = {
  ...compiled,
  coreExecution: { status: "completed", runtime: "tavonel-python-core-v2", worldStateId: "world-state-1",
    receipt: { requestId: "core-proof", outputSha256: compiled.manifestDigest, candidatePromotion: false, equivalence: "not_run", totalArtifacts: 8, rebuiltArtifacts: 8, workAvoidedArtifacts: 0 } },
};
const COLLECTION = compiled.collectionId;
const DIGEST = compiled.manifestDigest;
const OLDER = `sha256:${"9".repeat(64)}`;
const DOC = "0a000000-0000-4000-8000-00000000000a";

/** The same package held back for `reasons`: lifecycle, both statuses and the validation report say so together. */
function heldFor(reasons: string[]) {
  const report = `${JSON.stringify({ status: "review_required", reviewReasons: reasons }, null, 2)}\n`;
  return {
    ...clean, lifecycle: "review_required", reviewReasons: reasons,
    package: { ...clean.package, files: clean.package.files.map((file) => file.path === "validation/report.json"
      ? { ...file, content: report, sizeBytes: Buffer.byteLength(report, "utf8"), sha256: `sha256:${createHash("sha256").update(report, "utf8").digest("hex")}` } : file) },
    validation: { ...clean.validation, status: "review_required", reviewReasons: reasons },
    coreExecution: { ...clean.coreExecution, status: "review_required" },
  };
}
const decision = (reasonKey: string): Row => ({ manifest_digest: DIGEST, reason_key: reasonKey, note: NOTE, actor_user_id: PERSON, created_at: "2026-12-10T01:00:00.000Z" });

const tool = (name: string) => registry.agentToolFor(name, WS)!;
async function call(name: string, args?: unknown) {
  return tools.callAgentTool(tool(name), context, args);
}
async function review(args: Record<string, unknown> = { collectionId: COLLECTION }) {
  const result = await call("get_review_status", args);
  if (!result.ok) throw new Error(`get_review_status refused ${result.code}`);
  return result.output as Record<string, unknown> & { activation: { open: boolean; code: string }; reasons: Row[] };
}
const setFlags = (flags: Record<string, string>) => { for (const [name, value] of Object.entries(flags)) vi.stubEnv(name, value); };

beforeEach(() => {
  vi.clearAllMocks();
  setFlags(FLAGS);
  mocks.db.configured = true;
  mocks.db.readFails = false;
  mocks.db.candidates = [
    { manifestDigest: DIGEST, registeredAt: "2026-12-10T00:00:00Z", documentIds: [DOC] },
    { manifestDigest: OLDER, registeredAt: "2026-12-01T00:00:00Z", documentIds: [DOC] },
  ];
  mocks.db.clearances = [];
  mocks.db.jobs = [];
  mocks.db.calls = [];
  mocks.access.mockResolvedValue({ ok: true });
  mocks.admits.mockResolvedValue(true);
  mocks.getCandidate.mockResolvedValue({ ok: true, json: clean });
  mocks.active.mockResolvedValue({ ok: false, code: "ACTIVE_WORLD_NOT_FOUND" });
  mocks.authorize.mockResolvedValue({ ok: true, principal });
});
afterEach(() => vi.unstubAllEnvs());

const nothingWritten = () => {
  for (const spy of [mocks.createProposal, mocks.createProposalBatch, mocks.promote, mocks.putObject]) expect(spy).not.toHaveBeenCalled();
  expect(mocks.db.calls.filter((entry) => !entry.startsWith("GET ") && !entry.startsWith("POST /rest/v1/rpc/list_collection_candidates"))).toEqual([]);
};

describe("the two tools are registered like every other read tool", () => {
  it("are read-only, agent:read, listed after the source tools, and valid in the capability manifest", () => {
    const all = registry.agentToolsFor(WS);
    for (const name of ["get_upload_instructions", "get_review_status"]) {
      const found = all.find((entry) => entry.name === name)!;
      expect(found.mode, name).toBe("read");
      expect(found.scope, name).toBe("agent:read");
      expect(found.annotations, name).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
      expect(found.inputSchema.additionalProperties, name).toBe(false);
      expect(found.proposalActionType, name).toBeUndefined();
    }
    expect(all.slice(-2).map((entry) => entry.name)).toEqual(["get_upload_instructions", "get_review_status"]);
    expect(() => tools.assertAgentToolTable(all)).not.toThrow();
  });

  it("do not exist while the workflow flag is off: not listed, and a listed handler re-checks", async () => {
    vi.stubEnv("TAVONEL_AGENT_WORKFLOW_TOOLS_ENABLED", "false");
    expect(registry.agentToolsFor(WS).map((entry) => entry.name)).not.toContain("get_review_status");
    expect(registry.agentToolFor("get_upload_instructions", WS)).toBeNull();
    const held = workflow.WORKFLOW_AGENT_TOOLS.find((entry) => entry.name === "get_review_status")!;
    expect(await tools.callAgentTool(held, context, { collectionId: COLLECTION })).toEqual({ ok: false, code: "NOT_FOUND" });
    expect(mocks.db.calls).toEqual([]);
  });

  it("answer through tools/list and tools/call on the route, and a read-only credential reaches them (scope agent:read)", async () => {
    const post = (body: Record<string, unknown>) => POST(new Request("https://tavonel.test/api/agent-mcp", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer tvnl_agt_${"p".repeat(12)}_${"s".repeat(43)}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
    }));
    mocks.authorize.mockResolvedValue({ ok: true, principal: { ...principal, scopes: ["agent:read"] } });
    const listed = await (await post({ method: "tools/list" })).json() as { result: { tools: { name: string }[] } };
    expect(listed.result.tools.map((entry) => entry.name)).toEqual(expect.arrayContaining(["get_upload_instructions", "get_review_status"]));
    const answered = await (await post({ method: "tools/call", params: { name: "get_upload_instructions", arguments: {} } })).json() as { result: { isError?: boolean; content: { text: string }[] } };
    expect(answered.result.isError).toBeUndefined();
    expect(JSON.parse(answered.result.content[0]!.text).where).toBe("/workspace/sources");
  });
});

describe("get_upload_instructions", () => {
  it("says where a person uploads, that only a person can, and how the file is found afterwards", async () => {
    const result = await call("get_upload_instructions", {});
    expect(result.ok).toBe(true);
    const output = (result as { output: Record<string, any> }).output; // eslint-disable-line @typescript-eslint/no-explicit-any -- an answer is read by path
    expect(output.where).toBe(tools.LINKS.addFiles);
    expect(output).toMatchObject({ performed: false, requiresPerson: true });
    expect(output.humanOnly.length).toBeGreaterThan(0);
    expect(output.identify.tool).toBe("list_documents");
    expect(tools.agentTool(output.identify.tool)).not.toBeNull();
    expect(output.identify.how).toMatch(/not stored on the server/);
    nothingWritten();
  });

  it("reads its formats and limits from the intake modules, never from a number of its own", async () => {
    const output = ((await call("get_upload_instructions", {})) as { output: Record<string, any> }).output; // eslint-disable-line @typescript-eslint/no-explicit-any -- an answer is read by path
    expect(output.accepts).toEqual(Object.entries(qualifiedDocumentInputs).map(([mime, extensions]) => ({ mime, extensions: [...extensions] })));
    expect(output.accepts.flatMap((entry: { extensions: string[] }) => entry.extensions)).toContain(".pdf");
    expect(output.limits).toEqual({
      maxBytesPerFile: FOUNDATION_INTAKE_MAX_BYTES, maxBytesPerFileFreeEvaluation: FOUNDATION_TRIAL_INTAKE_MAX_BYTES,
      maxPagesPerFile: PROCESSING_CEILING.maxSourcePages, pagesAreCheckedAfterTheFileIsRead: true,
    });
    expect(output.archives.maxFilesPerArchive).toBe(MAX_FILES);
  });

  it("moves with the constants: another ceiling in the intake module is another number in the answer (mutant: restate the number)", async () => {
    vi.resetModules();
    vi.doMock("./r2-presign", async (original) => ({ ...(await original<Record<string, unknown>>()), FOUNDATION_INTAKE_MAX_BYTES: 12_345, FOUNDATION_TRIAL_INTAKE_MAX_BYTES: 678 }));
    try {
      const moved = await import("./agent-mcp-registry");
      const handler = moved.agentToolFor("get_upload_instructions", WS)!;
      const answer = await (await import("./agent-mcp-tools")).callAgentTool(handler, context, {});
      expect((answer as { output: { limits: Record<string, unknown> } }).output.limits).toMatchObject({ maxBytesPerFile: 12_345, maxBytesPerFileFreeEvaluation: 678 });
    } finally {
      vi.doUnmock("./r2-presign");
      vi.resetModules();
    }
  });

  it("takes no arguments", async () => {
    expect(await call("get_upload_instructions", { path: "/tmp/file.pdf" })).toEqual({ ok: false, code: "INPUT_INVALID" });
  });
});

describe("get_review_status: the gate's verdict, read and never moved", () => {
  it("a clean candidate opens the gate, with nothing to decide and no decision read", async () => {
    const output = await review();
    expect(output).toMatchObject({
      collectionId: COLLECTION, manifestDigest: DIGEST, state: "candidate — not active", lifecycle: "candidate",
      reasons: [], decisionsRead: true, remaining: [], defects: [], securityBlocked: false, activation: { open: true, code: "OPEN" },
    });
    expect(output.where).toBe(`/workspace/review?collection=${COLLECTION}&manifest=${encodeURIComponent(DIGEST)}`);
    expect(mocks.db.calls.some((entry) => entry.includes("foundation_review_clearances"))).toBe(false);
    nothingWritten();
  });

  it("a reviewable contradiction with no decision leaves the gate open for a person, with the reason remaining", async () => {
    mocks.getCandidate.mockResolvedValue({ ok: true, json: heldFor([CONTRADICTION]) });
    const output = await review();
    expect(output.activation).toEqual({ open: false, code: "WORLD_CANDIDATE_REVIEW_OPEN" });
    expect(output.lifecycle).toBe("review_required");
    expect(output.remaining).toEqual([CONTRADICTION]);
    expect(output.defects).toEqual([]);
    expect(output.reasons).toEqual([{ reasonKey: CONTRADICTION, reasonCode: "CONTRADICTION_CANDIDATE", class: "reviewable", cleared: null }]);
    expect(output.nextStep).toMatch(/8 to 500 characters/);
    nothingWritten();
  });

  it("a recorded decision on this digest clears its reason and opens the gate; a decision on another digest does not, and no person is named", async () => {
    mocks.getCandidate.mockResolvedValue({ ok: true, json: heldFor([CONTRADICTION]) });
    mocks.db.clearances = [decision(CONTRADICTION)];
    const cleared = await review();
    expect(cleared.activation).toEqual({ open: true, code: "OPEN" });
    expect(cleared.remaining).toEqual([]);
    expect(cleared.reasons[0]!.cleared).toEqual({ note: NOTE, clearedAt: "2026-12-10T01:00:00.000Z" });
    expect(JSON.stringify(cleared)).not.toContain(PERSON);
    mocks.db.clearances = [{ ...decision(CONTRADICTION), manifest_digest: OLDER }];
    expect((await review()).activation.code).toBe("WORLD_CANDIDATE_REVIEW_OPEN");
  });

  it("a defect closes the gate for good: its code is reported, the decisions are not even read, and a contradiction beside it cannot open it", async () => {
    mocks.getCandidate.mockResolvedValue({ ok: true, json: heldFor([OCR, CONTRADICTION]) });
    mocks.db.clearances = [decision(CONTRADICTION)];
    const output = await review();
    expect(output.activation).toEqual({ open: false, code: "WORLD_CANDIDATE_REVIEW_DEFECT" });
    expect(output.defects).toEqual(["OCR_TIMEOUT_OR_NETWORK"]);
    expect(output.remaining).toEqual([]);
    expect(output.reasons.map((reason) => reason.class)).toEqual(["defect", "reviewable"]);
    expect(output.nextStep).toMatch(/No decision opens/);
    expect(mocks.db.calls.some((entry) => entry.includes("foundation_review_clearances"))).toBe(false);
  });

  it("a security blocker that still stands on the compile job is a defect with no reason string", async () => {
    mocks.getCandidate.mockResolvedValue({ ok: true, json: heldFor([CONTRADICTION]) });
    mocks.db.clearances = [decision(CONTRADICTION)];
    mocks.db.jobs = [{ blocked: [{ kind: "security" }], blocked_resolution: null }];
    const output = await review();
    expect(output.activation.code).toBe("WORLD_CANDIDATE_REVIEW_DEFECT");
    expect(output.securityBlocked).toBe(true);
    expect(output.defects).toEqual([]);
  });

  it("a decision store that cannot be read is UNAVAILABLE as the gate says it, and no empty list of decisions is assumed", async () => {
    mocks.getCandidate.mockResolvedValue({ ok: true, json: heldFor([CONTRADICTION]) });
    mocks.db.clearances = [decision(CONTRADICTION)];
    mocks.db.readFails = true;
    const output = await review();
    expect(output.activation).toEqual({ open: false, code: "WORLD_CANDIDATE_REVIEW_UNAVAILABLE" });
    expect(output.decisionsRead).toBe(false);
    expect(output.remaining).toBeNull();
    expect(output.reasons).toEqual([{ reasonKey: CONTRADICTION, reasonCode: "CONTRADICTION_CANDIDATE", class: "reviewable", cleared: null }]);
    expect(output.nextStep).toMatch(/none is assumed/);
  });

  it("reads the newest readable candidate by default, a named one by digest, and says active only for the active pointer", async () => {
    mocks.getCandidate.mockImplementation(async (_env: unknown, _ws: string, key: string) => ({ ok: true, json: key.includes(DIGEST.slice(7)) ? clean : { ...clean, manifestDigest: OLDER } }));
    expect((await review()).manifestDigest).toBe(DIGEST);
    mocks.active.mockResolvedValue({ ok: true, world: { collectionId: COLLECTION, manifestDigest: DIGEST, revision: 2 } });
    expect((await review({ collectionId: COLLECTION, manifestDigest: DIGEST })).state).toBe("active");
    // The older candidate's stored artifact names its own digest, so asking for it by digest reads that artifact.
    mocks.getCandidate.mockImplementation(async () => ({ ok: true, json: { ...clean, manifestDigest: OLDER } }));
    const older = await review({ collectionId: COLLECTION, manifestDigest: OLDER });
    expect(older.manifestDigest).toBe(OLDER);
    expect(older.state).toBe("candidate — not active");
  });

  it("answers as list_candidates does when it cannot see the candidate: NOT_FOUND for an unknown, unreadable or not-admitted one; UNAVAILABLE for a reader that fails", async () => {
    expect(await call("get_review_status", { collectionId: COLLECTION, manifestDigest: `sha256:${"7".repeat(64)}` })).toEqual({ ok: false, code: "NOT_FOUND" });
    mocks.access.mockResolvedValue({ ok: false, code: "CONNECTOR_SOURCE_ACCESS_DENIED" });
    expect(await call("get_review_status", { collectionId: COLLECTION })).toEqual({ ok: false, code: "NOT_FOUND" });
    mocks.access.mockResolvedValue({ ok: true });
    mocks.admits.mockResolvedValue(false);
    expect(await call("get_review_status", { collectionId: COLLECTION })).toEqual({ ok: false, code: "NOT_FOUND" });
    mocks.admits.mockResolvedValue(true);
    mocks.getCandidate.mockResolvedValue({ ok: false, code: "GET_FAILED_500" });
    expect(await call("get_review_status", { collectionId: COLLECTION })).toEqual({ ok: false, code: "UNAVAILABLE" });
    mocks.getCandidate.mockRejectedValue(new Error("bucket exploded secret=hunter2"));
    expect(await call("get_review_status", { collectionId: COLLECTION })).toEqual({ ok: false, code: "UNAVAILABLE" });
    mocks.getCandidate.mockResolvedValue({ ok: true, json: clean });
    mocks.active.mockResolvedValue({ ok: false, code: "ACTIVE_WORLD_READ_FAILED" });
    expect(await call("get_review_status", { collectionId: COLLECTION })).toEqual({ ok: false, code: "UNAVAILABLE" });
  });

  it("refuses unknown keys and malformed ids before reading anything", async () => {
    for (const args of [{}, { collectionId: "nope" }, { collectionId: COLLECTION, manifestDigest: "sha256:abc" }, { collectionId: COLLECTION, note: "cleared" }, { collectionId: COLLECTION, reasonKey: CONTRADICTION }]) {
      expect(await call("get_review_status", args)).toEqual({ ok: false, code: "INPUT_INVALID" });
    }
    expect(mocks.db.calls).toEqual([]);
  });
});
