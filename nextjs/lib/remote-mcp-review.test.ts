import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compileCollectionCandidate, type CollectionOcrInput } from "./collection-compiler";

/*
  get_review (lib/remote-mcp-review.ts) through the real /api/mcp route and the real gate (review-clearance-store over a fake PostgREST).
  The verdict itself is pinned by agent-mcp-tools-guidance.test.ts, which runs the same lib/review-status.ts; here: the flag, the scope,
  tenancy, the World grant, the outputSchema, and that the read writes nothing.
*/

type Row = Record<string, unknown>;
type Json = Record<string, unknown>;
const WS = "pilot-a";
const OTHER = "pilot-b";
const ORIGIN = "https://tavonel.test";
const PERSON = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
const CONTRADICTION = "CONTRADICTION_CANDIDATE:claim-a:claim-b";
const OCR = "OCR_TIMEOUT_OR_NETWORK:doc-one";
const NOTE = "Compared both pages; the table repeats the sentence.";

const mocks = vi.hoisted(() => ({
  access: vi.fn(), admits: vi.fn(), getCandidate: vi.fn(), authenticateKey: vi.fn(), active: vi.fn(), promote: vi.fn(), putObject: vi.fn(),
  db: { readFails: false, candidates: [] as Row[], clearances: [] as Row[], calls: [] as string[] },
}));
const workspaceOf = vi.hoisted(() => (request: Request) => (request.headers.get("authorization") ?? "").includes("_b") ? "pilot-b" : "pilot-a");

vi.mock("@/lib/operations-alert-triggers", async (original) => ({ ...(await original<Record<string, unknown>>()), recordMcpToolCall: vi.fn(async () => null) }));
vi.mock("@/lib/developer-store", async (original) => ({ ...(await original<Record<string, unknown>>()), authenticateDeveloperApiKey: mocks.authenticateKey }));
vi.mock("@/lib/developer-auth", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  authorizeFoundationRequest: async (request: Request) => ({ ok: true, principal: { workspaceKey: workspaceOf(request), userId: PERSON, workspaceRole: "owner" } }),
}));
vi.mock("@/lib/connector-source-access", () => ({ checkConnectorSourceAccessForViewer: mocks.access, checkConnectorSourceAccess: mocks.access }));
vi.mock("@/lib/derived-data-admission", async (original) => ({ ...(await original<Record<string, unknown>>()), admitsDerivedCustomerData: mocks.admits }));
vi.mock("@/lib/r2-objects", async (original) => ({
  ...(await original<Record<string, unknown>>()), getWorkspaceCollectionCandidate: mocks.getCandidate, putWorkspaceCollectionCandidate: mocks.putObject,
}));
vi.mock("@/lib/r2-synthetic-canary", async (original) => ({ ...(await original<Record<string, unknown>>()), readR2SignerEnv: () => ({ bucket: "tavonel-foundation" }) }));
vi.mock("@/lib/world-store", async (original) => ({
  ...(await original<Record<string, unknown>>()), getFoundationActiveWorld: mocks.active, promoteFoundationCandidate: mocks.promote,
}));
vi.mock("@/lib/supabase-admin", () => ({
  readSupabaseAdminConfig: () => ({ url: "https://db.test", key: "k" }),
  supabaseAdminRequest: async (_config: unknown, path: string, init?: { method?: string; body?: string }) => {
    mocks.db.calls.push(`${init?.method ?? "GET"} ${path}`);
    const [table, queryString = ""] = path.replace("/rest/v1/", "").split("?");
    const query = new URLSearchParams(queryString);
    if (table === "rpc/list_collection_candidates") {
      const args = JSON.parse(init!.body!) as { p_workspace_key: string };
      return Response.json(args.p_workspace_key === WS ? mocks.db.candidates : []);
    }
    if (table === "foundation_review_clearances" && (init?.method ?? "GET") === "GET") {
      if (mocks.db.readFails) return new Response("{}", { status: 500 });
      return Response.json(mocks.db.clearances.filter((row) => row.manifest_digest === query.get("manifest_digest")?.replace(/^eq\./, "")));
    }
    if (table === "foundation_compile_jobs") return Response.json([]);
    return new Response("{}", { status: 500 });
  },
}));

import { POST as mcp } from "../app/api/mcp/route";
import { remoteMcpToolScope } from "./remote-mcp";
import { resetRemoteMcpLimits } from "./remote-mcp-limits";
import { REVIEW_TOOL_DEFINITION } from "./remote-mcp-review";
import { guardWorldDispatch } from "./remote-mcp-world-grants";

type Schema = Record<string, unknown>;
const typeOf = (value: unknown) => (value === null ? "null" : Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value);
function violations(schema: Schema, value: unknown, at = "$"): string[] {
  const types = schema.type === undefined ? null : ([] as string[]).concat(schema.type as string | string[]);
  const actual = typeOf(value);
  if (types && !types.some((type) => type === actual || (type === "number" && typeof value === "number"))) return [`${at}: ${actual} is not ${types.join("|")}`];
  const out: string[] = [];
  if ("const" in schema && value !== schema.const) out.push(`${at}: not ${String(schema.const)}`);
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) out.push(`${at}: not in enum`);
  if (typeof value === "string" && typeof schema.pattern === "string" && !new RegExp(schema.pattern).test(value)) out.push(`${at}: pattern`);
  if (typeof value === "string" && typeof schema.maxLength === "number" && value.length > schema.maxLength) out.push(`${at}: too long`);
  if (typeof value === "number" && typeof schema.minimum === "number" && value < schema.minimum) out.push(`${at}: below minimum`);
  if (typeof value === "number" && typeof schema.maximum === "number" && value > schema.maximum) out.push(`${at}: above maximum`);
  if (Array.isArray(value) && typeof schema.minItems === "number" && value.length < schema.minItems) out.push(`${at}: too few items`);
  if (Array.isArray(value) && typeof schema.maxItems === "number" && value.length > schema.maxItems) out.push(`${at}: too many items`);
  if (Array.isArray(value) && schema.items) value.forEach((entry, index) => out.push(...violations(schema.items as Schema, entry, `${at}[${index}]`)));
  if (actual === "object") {
    const record = value as Record<string, unknown>;
    const properties = (schema.properties ?? {}) as Record<string, Schema>;
    for (const key of (schema.required ?? []) as string[]) if (!Object.hasOwn(record, key)) out.push(`${at}.${key}: required`);
    for (const [key, entry] of Object.entries(record)) {
      if (properties[key]) out.push(...violations(properties[key]!, entry, `${at}.${key}`));
      else if (schema.additionalProperties === false) out.push(`${at}.${key}: not allowed`);
    }
  }
  return out;
}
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


const DOC = "0a000000-0000-4000-8000-00000000000a";
const FLAG = "TAVONEL_REMOTE_MCP_REVIEW_STATUS";
const keys: Record<string, { workspaceKey: string; scopes: string[] }> = {
  tvnl_live_a: { workspaceKey: WS, scopes: ["worlds:read"] },
  tvnl_live_b: { workspaceKey: OTHER, scopes: ["worlds:read"] },
  tvnl_live_no_worlds: { workspaceKey: WS, scopes: ["collections:read"] },
};

async function rpc(method: string, params?: Json, token = "tvnl_live_a") {
  const response = await mcp(new Request(`${ORIGIN}/api/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) }),
  }));
  return { status: response.status, body: await response.json() as { result?: Json; error?: { data?: { code?: string } } } };
}
type ToolResult = { isError: boolean; content: Array<{ text: string }>; structuredContent?: Json };
const call = async (args: Json = { world_id: COLLECTION }, token?: string) => (await rpc("tools/call", { name: "get_review", arguments: args }, token)).body.result as unknown as ToolResult;
const listed = async (token?: string) => (await rpc("tools/list", undefined, token)).body.result!.tools as Array<Json & { name: string }>;
const errorText = (result: ToolResult) => (result.isError ? result.content[0]!.text : "");
async function review(args?: Json): Promise<Json> {
  const result = await call(args);
  expect(errorText(result)).toBe("");
  expect(violations(REVIEW_TOOL_DEFINITION.outputSchema as unknown as Schema, result.structuredContent)).toEqual([]);
  return result.structuredContent!;
}
/** The read only ever reads: GETs, and the one listing RPC. */
function nothingWritten() {
  expect(mocks.db.calls.filter((entry) => !entry.startsWith("GET ") && !entry.startsWith("POST /rest/v1/rpc/list_collection_candidates"))).toEqual([]);
  expect(mocks.promote).not.toHaveBeenCalled();
  expect(mocks.putObject).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "remote-mcp-unit-test-sealing-secret-value");
  vi.stubEnv("TAVONEL_REMOTE_MCP_COHORT", `${WS},${OTHER}`);
  vi.stubEnv(FLAG, "true");
  resetRemoteMcpLimits();
  mocks.db.readFails = false;
  mocks.db.clearances = [];
  mocks.db.calls = [];
  mocks.db.candidates = [{ manifestDigest: DIGEST, registeredAt: "2026-12-10T00:00:00Z", documentIds: [DOC] }];
  mocks.access.mockResolvedValue({ ok: true });
  mocks.admits.mockResolvedValue(true);
  mocks.active.mockResolvedValue({ ok: false, code: "ACTIVE_WORLD_NOT_FOUND" });
  mocks.getCandidate.mockResolvedValue({ ok: true, json: heldFor([CONTRADICTION]) });
  mocks.authenticateKey.mockImplementation(async (token: string) => {
    const key = keys[token];
    return key ? { ok: true, principal: { ...key, keyId: "k", userId: PERSON, authorizationRevision: 1, expiresAt: null, worldLimited: false } } : { ok: false, code: "API_KEY_INVALID" };
  });
});
afterEach(() => vi.unstubAllEnvs());

describe("get_review: flag and scope", () => {
  it("is neither listed nor callable unless the flag is exactly \"true\"", async () => {
    for (const value of ["", "TRUE", "1"]) {
      vi.stubEnv(FLAG, value);
      expect((await listed()).map((tool) => tool.name), value).not.toContain("get_review");
      expect(errorText(await call()), value).toMatch(/^TOOL_NOT_FOUND/);
    }
    expect(remoteMcpToolScope("get_review", true, true, true, {})).toBeUndefined();
    expect(mocks.db.calls).toEqual([]);
  });

  it("is listed read-only with an outputSchema, and needs worlds:read", async () => {
    const entry = (await listed()).find((tool) => tool.name === "get_review")!;
    expect(entry.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(entry.outputSchema).toBeTruthy();
    expect((await listed("tvnl_live_no_worlds")).map((tool) => tool.name)).not.toContain("get_review");
    const refused = await rpc("tools/call", { name: "get_review", arguments: { world_id: COLLECTION } }, "tvnl_live_no_worlds");
    expect([refused.status, refused.body.error?.data?.code]).toEqual([403, "API_SCOPE_REQUIRED"]);
    expect(mocks.db.calls).toEqual([]);
  });

  it("adds no tool that clears, promotes or activates", async () => {
    expect((await listed()).map((tool) => tool.name).filter((name) => /clear|promote|activate|approve|decide|record/.test(name))).toEqual([]);
  });
});

describe("get_review: the gate, read and never moved", () => {
  it("reports an open contradiction with the deep link and the person's next step", async () => {
    const out = await review();
    expect(out).toMatchObject({
      collectionId: COLLECTION, manifestDigest: DIGEST,
      reasons: [{ reasonKey: CONTRADICTION, reasonCode: "CONTRADICTION_CANDIDATE", class: "reviewable", cleared: null }],
      remaining: [CONTRADICTION], defects: [], activation: { open: false, code: "WORLD_CANDIDATE_REVIEW_OPEN" },
    });
    expect(out.nextStep).toMatch(/You cannot record it for them/);
    expect(out.where).toBe(`${ORIGIN}/workspace/review?collection=${COLLECTION}&manifest=${encodeURIComponent(DIGEST)}`);
    nothingWritten();
  });

  it("shows a recorded decision without naming the person, a defect as its code, and unreadable decisions as unknown", async () => {
    mocks.db.clearances = [decision(CONTRADICTION)];
    const cleared = await review({ world_id: COLLECTION, manifest_digest: DIGEST });
    expect(cleared.activation).toEqual({ open: true, code: "OPEN" });
    expect((cleared.reasons as Json[])[0]!.cleared).toEqual({ note: NOTE, clearedAt: "2026-12-10T01:00:00.000Z" });
    expect(JSON.stringify(cleared)).not.toContain(PERSON);

    mocks.getCandidate.mockResolvedValue({ ok: true, json: heldFor([OCR]) });
    expect(await review()).toMatchObject({ defects: ["OCR_TIMEOUT_OR_NETWORK"], activation: { open: false, code: "WORLD_CANDIDATE_REVIEW_DEFECT" } });

    mocks.getCandidate.mockResolvedValue({ ok: true, json: heldFor([CONTRADICTION]) });
    mocks.db.readFails = true;
    expect(await review()).toMatchObject({ decisionsRead: false, remaining: null, activation: { open: false, code: "WORLD_CANDIDATE_REVIEW_UNAVAILABLE" } });
    nothingWritten();
  });

  it("answers another workspace, an unknown digest and an unadmitted source alike, and a failed read as unavailable", async () => {
    const foreign = errorText(await call({ world_id: COLLECTION }, "tvnl_live_b"));
    expect(foreign).toBe("API_ERROR_404: NOT_FOUND");
    expect(errorText(await call({ world_id: COLLECTION, manifest_digest: `sha256:${"7".repeat(64)}` }))).toBe(foreign);
    mocks.admits.mockResolvedValue(false);
    expect(errorText(await call())).toBe(foreign);
    mocks.admits.mockResolvedValue(true);
    mocks.getCandidate.mockRejectedValue(new Error("bucket exploded secret=hunter2"));
    expect(errorText(await call())).toBe("API_ERROR_503: REVIEW_STATUS_UNAVAILABLE");
  });

  it("refuses unknown arguments and malformed ids before reading", async () => {
    for (const args of [{}, { world_id: "nope" }, { world_id: COLLECTION, manifest_digest: "sha256:abc" }, { world_id: COLLECTION, note: "cleared" }]) {
      expect(errorText(await call(args))).toMatch(/^INPUT_INVALID/);
    }
    expect(mocks.db.calls).toEqual([]);
  });

  it("is inside the World grant: a World outside it reaches the route as one that does not exist", async () => {
    const send = vi.fn(async (_url: string, _init: RequestInit) => new Response("{}"));
    const guard = guardWorldDispatch([COLLECTION], send);
    const outside = `collection-${"f".repeat(32)}`;
    await guard(`${ORIGIN}/api/v1/world/${COLLECTION}/review`, { method: "GET" });
    await guard(`${ORIGIN}/api/v1/world/${outside}/review`, { method: "GET" });
    expect(send.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
      `/api/v1/world/${COLLECTION}/review`, `/api/v1/world/collection-${"0".repeat(32)}/review`,
    ]);
  });
});
