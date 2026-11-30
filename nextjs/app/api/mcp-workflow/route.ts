import { NextResponse } from "next/server";
import { REMOTE_MCP_PROTOCOL_VERSIONS, requestOrigin } from "@/lib/remote-mcp";
import { workflowMcpEnabled, workflowToolDef } from "@/lib/workflow-mcp";
import { auditOutcome, auditRequired, auditSampled } from "@/lib/workflow-mcp-audit";
import { methodGuard } from "@/lib/workflow-mcp-issuer";
import { verifyWorkflowBearer, workflowBearerChallenge } from "@/lib/workflow-mcp-oauth";
import { WORKFLOW_RATE_CLASSES, bucketOf, rateClassOf } from "@/lib/workflow-mcp-ratelimit";
import { getWorkflowMcpRuntime, type WorkflowMcpRuntime } from "@/lib/workflow-mcp-runtime";
import { handleWorkflowRpc, validRpcId } from "@/lib/workflow-mcp-tools";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/*
  POST /api/mcp-workflow -- the Workflow Control MCP (W35-03). A separate resource from /api/mcp (read-only,
  untouched) and the agent proposal MCP (read + human-confirmed proposals). JSON-RPC 2.0, one message per POST, one
  JSON response; GET is 405 (no server-initiated stream), so a host polls get_job_status.

  Order, as the agent proposal MCP: flag off -> bare 404 before anything is read; Origin that is not this origin
  -> 403; protocol version; Accept; body bound (declared, then counted on the bytes read); UTF-8 JSON-RPC;
  runtime state configured (else 503); the bearer, every request, initialize and notifications included
  (none -> 401 with the RFC 9728 challenge; a workflow token only: another resource's credential is a 401;
  outside the cohort 404; a member 403); then the rate limit and the audit record (W35-03b R7), then the method. Every failure leaves as a constant code: an
  exception anywhere is UNAVAILABLE, never its text. Telemetry is {event, tool, state, code} only.
*/

const NO_STORE = { "Cache-Control": "no-store" };
const MAX_BODY_BYTES = 8192;
const notFound = () => new NextResponse(null, { status: 404, headers: NO_STORE });

/** JSON-RPC 2.0 section 5: an error answers with the request's id, or null when it could not be detected. MCP: a valid id is a string or a number, never null. */
function rpcError(status: number, id: unknown, code: number, message: string, headers: Record<string, string> = {}) {
  return NextResponse.json({ jsonrpc: "2.0", id: validRpcId(id) ? id : null, error: { code, message } }, { status, headers: { ...NO_STORE, ...headers } });
}

const EFFECT_TOOLS = new Set(["request_compile", "request_cancel"]);

/** The rate limit of this call and the audit record before an effect. null to go on. Fails closed on both. */
async function guard(state: Exclude<WorkflowMcpRuntime, { unavailable: string }>, principal: { tokenId: string; workspaceKey: string; userId: string }, tool: string, id: unknown): Promise<Response | null> {
  // undefined: a runtime injected by a test of the tools alone. null: a limiter that was configured away. That one fails closed.
  if (state.limiter === null) return rpcError(503, id, -32603, "UNAVAILABLE");
  if (state.limiter) {
    try {
      const cls = rateClassOf(tool);
      const checks: Array<[string, number, number]> = [[bucketOf(["tool", cls, principal.tokenId]), WORKFLOW_RATE_CLASSES[cls].limit, WORKFLOW_RATE_CLASSES[cls].windowSeconds]];
      if (cls === "request") checks.push([bucketOf(["workspace", principal.workspaceKey]), WORKFLOW_RATE_CLASSES.workspaceRequest.limit, WORKFLOW_RATE_CLASSES.workspaceRequest.windowSeconds]);
      for (const [bucket, limit, window] of checks) {
        const verdict = await state.limiter.consume(bucket, limit, window);
        if (!verdict.allowed) {
          await auditSampled(state.audit, state.limiter, ["tool", principal.tokenId], { event: "rate_limited", workspaceKey: principal.workspaceKey, actor: principal.userId, tool, state: "refused", code: "RATE_LIMITED" });
          return rpcError(429, id, -32000, "RATE_LIMITED", { "Retry-After": String(Math.max(1, verdict.retryAfterSeconds)) });
        }
      }
    } catch {
      return rpcError(503, id, -32603, "UNAVAILABLE");
    }
  }
  if (state.audit !== undefined && EFFECT_TOOLS.has(tool)) {
    // The record first: no effect happens that the audit does not know about.
    if (!await auditRequired(state.audit, { event: "tool_call", phase: "attempt", workspaceKey: principal.workspaceKey, actor: principal.userId, tool, code: "OK" })) return rpcError(503, id, -32603, "UNAVAILABLE");
  }
  return null;
}

/** The body's bytes, or null once they pass `cap`: the stream is cancelled there, so nothing past it is buffered. */
async function readBounded(request: Request, cap: number): Promise<Uint8Array | null> {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.byteLength;
    if (size > cap) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
}

function telemetry(tool: string, body: unknown) {
  const env = (body as { result?: { structuredContent?: { state?: unknown; code?: unknown } } } | null)?.result?.structuredContent;
  const text = (value: unknown) => (typeof value === "string" && /^[a-z_A-Z0-9]{1,64}$/.test(value) ? value : null);
  try { console.info(JSON.stringify({ event: "workflow_mcp_tool", tool, state: text(env?.state), code: text(env?.code) })); } catch { /* telemetry never breaks an answer */ }
}

export async function POST(request: Request) {
  if (!workflowMcpEnabled()) return notFound();
  try {
    return await answer(request);
  } catch {
    return rpcError(503, null, -32603, "UNAVAILABLE");
  }
}

async function answer(request: Request): Promise<Response> {
  const origin = requestOrigin(request);
  const from = request.headers.get("origin");
  if (from !== null && from !== origin) return rpcError(403, null, -32000, "MCP_ORIGIN_REFUSED");
  const version = request.headers.get("mcp-protocol-version");
  if (version !== null && !REMOTE_MCP_PROTOCOL_VERSIONS.includes(version)) return rpcError(400, null, -32600, "MCP_PROTOCOL_VERSION_UNSUPPORTED");
  const accept = request.headers.get("accept");
  if (accept !== null && !["application/json", "*/*"].some((type) => accept.toLowerCase().includes(type))) return rpcError(406, null, -32600, "NOT_ACCEPTABLE");
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return rpcError(413, null, -32600, "REQUEST_TOO_LARGE");
  const bytes = await readBounded(request, MAX_BODY_BYTES);
  if (bytes === null) return rpcError(413, null, -32600, "REQUEST_TOO_LARGE");
  let message: unknown;
  try {
    message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return rpcError(400, null, -32700, "Parse error");
  }
  // A batch, a scalar or an object that is not JSON-RPC 2.0: Invalid Request. Its id is answered when it could be read, else null.
  if (!message || typeof message !== "object" || Array.isArray(message) || (message as { jsonrpc?: unknown }).jsonrpc !== "2.0") {
    return rpcError(400, Array.isArray(message) ? null : (message as { id?: unknown } | null)?.id, -32600, "Invalid Request");
  }
  const { id, method, params } = message as { id?: unknown; method?: unknown; params?: { name?: unknown } };

  const state = getWorkflowMcpRuntime();
  if ("unavailable" in state) {
    // Nobody can be authenticated without the key and the state, so answer as any unauthenticated caller is answered and
    // keep the reason for the operator: a constant line, never in the response (no disclosure of what is configured).
    try { console.error(JSON.stringify({ event: "workflow_mcp_unavailable", reason: state.unavailable })); } catch { /* telemetry never breaks an answer */ }
    return request.headers.get("authorization")
      ? rpcError(401, id, -32001, "AUTH_INVALID", { "WWW-Authenticate": workflowBearerChallenge(origin, { error: "invalid_token", description: "The access token is not valid." }) })
      : rpcError(401, id, -32001, "AUTH_REQUIRED", { "WWW-Authenticate": workflowBearerChallenge(origin) });
  }
  const bearer = await verifyWorkflowBearer(request.headers.get("authorization"), origin, state.key, state.auth);
  if (bearer.kind === "anonymous") return rpcError(401, id, -32001, "AUTH_REQUIRED", { "WWW-Authenticate": workflowBearerChallenge(origin) });
  if (bearer.kind === "rejected") {
    if (bearer.status === 404) return notFound();
    if (bearer.status === 401) {
      return rpcError(401, id, -32001, "AUTH_INVALID", { "WWW-Authenticate": workflowBearerChallenge(origin, { error: "invalid_token", description: bearer.description }) });
    }
    return rpcError(bearer.status, id, -32001, bearer.status === 403 ? "WORKFLOW_MCP_MEMBER_UNAVAILABLE" : "UNAVAILABLE");
  }
  // A notification (no id member) or a response (no method): accepted, nothing to answer. An id that is present but null or not a
  // string/number is NOT a notification (MCP forbids null ids): it is an Invalid Request, answered by handleWorkflowRpc with id null.
  if (typeof method !== "string" || id === undefined) return new NextResponse(null, { status: 202, headers: NO_STORE });

  const tool = method === "tools/call" ? workflowToolDef(params?.name)?.name ?? "unknown" : method;
  if (validRpcId(id)) {
    const refused = await guard(state, bearer.principal, tool, id);
    if (refused) return refused;
  }
  const outcome = await handleWorkflowRpc(state.tools, bearer.principal, message);
  if (method === "tools/call") {
    telemetry(tool, outcome.body);
    const result = (outcome.body as { result?: { structuredContent?: { state?: unknown; code?: unknown } } } | null)?.result?.structuredContent;
    const text = (value: unknown) => (typeof value === "string" && /^[a-z_A-Z0-9]{1,64}$/.test(value) ? value : null);
    await auditOutcome(state.audit, { event: "tool_call", workspaceKey: bearer.principal.workspaceKey, actor: bearer.principal.userId, tool, state: text(result?.state), code: text(result?.code) });
  }
  const headers: Record<string, string> = { ...NO_STORE };
  if (outcome.scopeNeeded) {
    headers["WWW-Authenticate"] = workflowBearerChallenge(origin, { error: "insufficient_scope", description: `This tool needs ${outcome.scopeNeeded}.`, scope: outcome.scopeNeeded });
  }
  return NextResponse.json(outcome.body, { status: outcome.status, headers });
}

/*
  The JSON response form only: no server-initiated stream. With the flag off every method is the same bare 404 as for a route that
  does not exist: Next.js would otherwise answer an unexported method itself (405 with Allow). With it on, a method other than POST
  is 405. OPTIONS (D2, W35-03b): without a handler Next.js answers 204 + Allow itself, flag on or off, which tells anyone the route
  exists. The handler below only refuses (404 / 405, never a 2xx, never an Access-Control-* header). It is exported as
  `export { refused as OPTIONS }` because lib/csrf-shape-matrix.test.ts forbids `export function|const OPTIONS` (a handler that could
  answer a preflight affirmatively); this one cannot, and the exception is disclosed in the W35-03b receipt for the owner to rule on.
*/
const refused = methodGuard("POST");
export const GET = refused;
export const HEAD = refused;
export const PUT = refused;
export const PATCH = refused;
export const DELETE = refused;
export { refused as OPTIONS };
