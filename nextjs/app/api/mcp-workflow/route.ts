import { NextResponse } from "next/server";
import { REMOTE_MCP_PROTOCOL_VERSIONS, requestOrigin } from "@/lib/remote-mcp";
import { workflowMcpEnabled, workflowToolDef } from "@/lib/workflow-mcp";
import { verifyWorkflowBearer, workflowBearerChallenge } from "@/lib/workflow-mcp-oauth";
import { getWorkflowMcpRuntime } from "@/lib/workflow-mcp-runtime";
import { handleWorkflowRpc } from "@/lib/workflow-mcp-tools";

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
  outside the cohort 404; a member 403); then the method. Every failure leaves as a constant code: an
  exception anywhere is UNAVAILABLE, never its text. Telemetry is {event, tool, state, code} only.
*/

const NO_STORE = { "Cache-Control": "no-store" };
const MAX_BODY_BYTES = 8192;
const notFound = () => new NextResponse(null, { status: 404, headers: NO_STORE });

function rpcError(status: number, id: unknown, code: number, message: string, headers: Record<string, string> = {}) {
  return NextResponse.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, { status, headers: { ...NO_STORE, ...headers } });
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
  if (!message || typeof message !== "object" || Array.isArray(message) || (message as { jsonrpc?: unknown }).jsonrpc !== "2.0") {
    return rpcError(400, null, -32600, "Invalid Request");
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
  // A notification or a response: accepted, nothing to answer.
  if (typeof method !== "string" || id === undefined || id === null) return new NextResponse(null, { status: 202, headers: NO_STORE });

  const outcome = await handleWorkflowRpc(state.tools, bearer.principal, message);
  if (method === "tools/call") telemetry(workflowToolDef(params?.name)?.name ?? "unknown", outcome.body);
  const headers: Record<string, string> = { ...NO_STORE };
  if (outcome.scopeNeeded) {
    headers["WWW-Authenticate"] = workflowBearerChallenge(origin, { error: "insufficient_scope", description: `This tool needs ${outcome.scopeNeeded}.`, scope: outcome.scopeNeeded });
  }
  return NextResponse.json(outcome.body, { status: outcome.status, headers });
}

/*
  The JSON response form only: no server-initiated stream. With the flag off every method is the same bare 404 as for a route
  that does not exist: Next.js would otherwise answer an unexported method itself (405 with Allow). With it on, a method
  other than POST is 405. OPTIONS is deliberately NOT exported: lib/csrf-shape-matrix.test.ts pins that no route exports an
  OPTIONS handler (so no preflight is ever answered affirmatively), which leaves Next.js's own bodiless 204 with no
  Access-Control-* header for OPTIONS even with the flag off. Closing that needs middleware, outside this lane (receipt limitation).
*/
const notAllowed = () => (workflowMcpEnabled() ? new NextResponse(null, { status: 405, headers: { Allow: "POST", ...NO_STORE } }) : notFound());
export const GET = notAllowed;
export const HEAD = notAllowed;
export const PUT = notAllowed;
export const PATCH = notAllowed;
export const DELETE = notAllowed;
