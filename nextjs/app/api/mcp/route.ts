import { randomUUID } from "node:crypto";
import { NextResponse, after } from "next/server";
import { recordServerFunnel } from "@/lib/funnel-events";
import { TOOLS, assertReadOnly, createClient, createServer } from "@/public/developer/tavonel-mcp.mjs";
import {
  REMOTE_MCP_PROTOCOL_VERSIONS,
  bearerChallenge,
  checkBearer,
  cohortRefusalStatus,
  recordRemoteMcpSli,
  remoteMcpCohortRefusal,
  remoteMcpToolLabel,
  toolFailureCode,
  remoteMcpCanonicalToolsEnabled,
  recordRemoteMcpAudit,
  remoteMcpAuditOutcome,
  remoteMcpEnabled,
  remoteMcpListAuthRequired,
  remoteMcpOutputSchemasEnabled,
  remoteMcpStage2ToolsEnabled,
  remoteMcpToolScope,
  remoteMcpSealingKey,
  requestOrigin,
} from "@/lib/remote-mcp";
import { createCanonicalFacade } from "@/lib/remote-mcp-facade";
import { createStage2Facade, withBridgeOutputSchemas } from "@/lib/remote-mcp-stages";
import { recordMcpToolCall } from "@/lib/operations-alert-triggers";
import { recordFirstMcpAnswerTiming } from "@/lib/operations-e2e-timing";
import { withinRemoteMcpDispatch } from "@/lib/remote-mcp-dispatch";
import { GET as listSources } from "../v1/documents/route";
import { GET as listWorlds } from "../v1/collections/route";
import { GET as getWorld } from "../v1/world/[id]/route";
import { GET as getLens } from "../v1/world/[id]/[lens]/route";
import { POST as searchWorld } from "../v1/collections/[id]/search/route";
import { POST as askWorld } from "../v1/collections/[id]/ask/route";
import { GET as downloadPackage } from "../v1/collections/[id]/download/route";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/*
  POST /api/mcp -- the remote MCP endpoint (G11, contract stage). See lib/remote-mcp.ts.

  The bridge's own server answers every message; this file is the transport around it. The
  bridge refuses to start with a write tool in its table, and so does this route.
*/
assertReadOnly(TOOLS);

const NO_STORE = { "Cache-Control": "no-store" };
const MAX_BODY = 65_536;
const params = <T,>(value: T) => ({ params: Promise.resolve(value) });

/**
 * The bridge's HTTP client, pointed at the route handlers in this process instead of the network.
 *
 * Closed set: exactly the seven requests the bridge's table makes. Anything else is refused, so
 * the dispatcher is a second read-only gate behind `assertReadOnly`.
 *
 * Runs inside the remote MCP dispatch context, the only place a `tvnl_mcp_` token authenticates
 * (review R1 M1). A handler that throws is a 500 with a constant code and a request id, never the
 * exception's text: the text would otherwise reach the client's model as a tool result (R1 M2).
 */
async function dispatch(url: string, init: RequestInit): Promise<Response> {
  try {
    return await withinRemoteMcpDispatch(() => route(url, init));
  } catch (error) {
    const requestId = randomUUID();
    console.error(JSON.stringify({ event: "remote_mcp_dispatch_threw", requestId, error: error instanceof Error ? error.name : "unknown" }));
    return NextResponse.json({ code: "REMOTE_MCP_INTERNAL_ERROR", requestId }, { status: 500, headers: NO_STORE });
  }
}

async function route(url: string, init: RequestInit): Promise<Response> {
  const { pathname } = new URL(url);
  const request = new Request(url, init);
  const method = request.method;
  let match: RegExpExecArray | null;
  if (method === "GET" && pathname === "/api/v1/documents") return listSources(request);
  if (method === "GET" && pathname === "/api/v1/collections") return listWorlds(request);
  if (method === "GET" && (match = /^\/api\/v1\/world\/([^/]+)$/.exec(pathname))) return getWorld(request, params({ id: match[1]! }));
  if (method === "GET" && (match = /^\/api\/v1\/world\/([^/]+)\/(objects|relations|evidence)$/.exec(pathname))) {
    return getLens(request, params({ id: match[1]!, lens: match[2]! }));
  }
  if (method === "POST" && (match = /^\/api\/v1\/collections\/([^/]+)\/search$/.exec(pathname))) return searchWorld(request, params({ id: match[1]! }));
  if (method === "POST" && (match = /^\/api\/v1\/collections\/([^/]+)\/ask$/.exec(pathname))) return askWorld(request, params({ id: match[1]! }));
  if (method === "GET" && (match = /^\/api\/v1\/collections\/([^/]+)\/download$/.exec(pathname))) return downloadPackage(request, params({ id: match[1]! }));
  return NextResponse.json({ code: "REMOTE_MCP_REQUEST_REFUSED" }, { status: 500 });
}

/**
 * WO-MCP-STAGES: the same machine code the HTTP API puts in `{ code }`, as `error.data.code`. The message of a
 * refusal is already that constant code; the two standard JSON-RPC texts get one too.
 */
const ERROR_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
const errorCode = (message: string) =>
  ERROR_CODE.test(message) ? message : message === "Parse error" ? "PARSE_ERROR" : message === "Invalid Request" ? "INVALID_REQUEST" : "REQUEST_REFUSED";

function rpcError(status: number, id: unknown, code: number, message: string, headers: Record<string, string> = {}) {
  return NextResponse.json({ jsonrpc: "2.0", id: id ?? null, error: { code, message, data: { code: errorCode(message) } } }, { status, headers: { ...NO_STORE, ...headers } });
}

/*
  Telemetry (W1-A1): one SLI line per POST (status and duration; the 5xx ratio's denominator is
  every POST, see summarizeRemoteMcpSli), and for tools/call the funnel pair mcp_tool_called (the
  call was answered with a result, an error result included: attempts, not successes) and
  mcp_tool_failed (the call was refused or the tool's result is an error), each carrying only the
  tool's name from the closed table and the refusal's constant code.

  A failed tool travels inside a 200 JSON-RPC result, so the SLI also carries the worst status of
  the /api/v1 routes the call reached (`reached`, the same record W1-A3 reads): a route's 5xx --
  a thrown handler, an unreadable body -- counts as a 5xx whatever the result text says.
*/
type Seen = { method: string | null; tool: string | null; reached: { pathname: string; status: number }[]; workspaceKey: string | null; tokenExpired: boolean };
const worstReached = (seen: Seen) => (seen.reached.length === 0 ? null : Math.max(...seen.reached.map((entry) => entry.status)));

export async function POST(request: Request) {
  if (!remoteMcpEnabled()) return new NextResponse(null, { status: 404 });
  const started = performance.now();
  const seen: Seen = { method: null, tool: null, reached: [], workspaceKey: null, tokenExpired: false };
  const requestId = randomUUID();
  let response: Response;
  try {
    response = await answer(request, seen);
  } catch (error) {
    recordRemoteMcpSli({ method: seen.method, tool: seen.tool, status: 500, upstreamStatus: worstReached(seen), durationMs: performance.now() - started });
    recordRemoteMcpAudit({ requestId, method: seen.method, tool: seen.tool, status: 500, outcome: "upstream_error", code: null, workspaceKey: seen.workspaceKey });
    throw error;
  }
  const durationMs = performance.now() - started;
  await audit(requestId, seen, response);
  if (seen.method !== "tools/call") {
    recordRemoteMcpSli({ method: seen.method, tool: seen.tool, status: response.status, durationMs });
  } else {
    const tool = remoteMcpToolLabel(seen.tool);
    const body = await response.clone().json().catch(() => null) as
      { error?: { message?: unknown }; result?: { isError?: unknown; content?: Array<{ text?: unknown }> } } | null;
    recordRemoteMcpSli({ method: seen.method, tool: seen.tool, status: response.status, upstreamStatus: worstReached(seen), durationMs });
    if (response.status === 200 && body?.result) recordServerFunnel("mcp_tool_called", { tool });
    const failure = response.status !== 200
      ? toolFailureCode(body?.error?.message)
      : body?.result?.isError === true ? toolFailureCode(body.result.content?.[0]?.text) : null;
    if (failure) recordServerFunnel("mcp_tool_failed", { tool, code: failure });
  }
  return response;
}

/** One audit line per POST, read from the response the client gets: the status, the refusal's constant code or the failed tool's text. Never content. */
async function audit(requestId: string, seen: Seen, response: Response) {
  const body = await response.clone().json().catch(() => null) as
    { error?: { data?: { code?: unknown } }; result?: { isError?: unknown; content?: Array<{ text?: unknown }> } } | null;
  const rpcCode = typeof body?.error?.data?.code === "string" ? body.error.data.code : null;
  const toolFailed = body?.result?.isError === true;
  const toolText = toolFailed ? body?.result?.content?.[0]?.text : undefined;
  recordRemoteMcpAudit({
    requestId, method: seen.method, tool: seen.tool, status: response.status,
    outcome: remoteMcpAuditOutcome({ status: response.status, rpcCode, tokenExpired: seen.tokenExpired, toolFailed, toolText }),
    code: rpcCode ?? (toolFailed ? toolFailureCode(toolText) : null),
    workspaceKey: seen.workspaceKey,
  });
}

async function answer(request: Request, seen: Seen) {
  const origin = requestOrigin(request);
  // Streamable HTTP: servers MUST validate Origin. Server-side clients send none.
  const from = request.headers.get("origin");
  if (from !== null && from !== origin) return rpcError(403, null, -32000, "MCP_ORIGIN_REFUSED");
  const version = request.headers.get("mcp-protocol-version");
  if (version !== null && !REMOTE_MCP_PROTOCOL_VERSIONS.includes(version)) return rpcError(400, null, -32600, "MCP_PROTOCOL_VERSION_UNSUPPORTED");

  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_BODY) return rpcError(413, null, -32600, "REQUEST_TOO_LARGE");
  const text = await request.text();
  if (text.length > MAX_BODY) return rpcError(413, null, -32600, "REQUEST_TOO_LARGE");
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return rpcError(400, null, -32700, "Parse error");
  }
  // 2025-06-18 removed JSON-RPC batching from the transport; one message per POST.
  if (!message || typeof message !== "object" || Array.isArray(message) || (message as { jsonrpc?: unknown }).jsonrpc !== "2.0") {
    return rpcError(400, null, -32600, "Invalid Request");
  }
  const { id, method, params: rpcParams } = message as { id?: unknown; method?: unknown; params?: { name?: unknown } };
  seen.method = typeof method === "string" ? method : null;
  seen.tool = typeof rpcParams?.name === "string" ? rpcParams.name : null;

  const bearer = await checkBearer(request.headers.get("authorization"));
  if (bearer.kind === "principal") seen.workspaceKey = bearer.workspaceKey;
  if (bearer.kind === "rejected") {
    seen.tokenExpired = /expired/.test(bearer.description);
    return rpcError(401, id, -32001, "AUTH_INVALID", {
      "WWW-Authenticate": bearerChallenge(origin, { error: "invalid_token", description: bearer.description }),
    });
  }
  // A1.0: a token is only as good as its workspace's place in the processing cohort, re-read on
  // every call, so removing a workspace from the cohort stops its live tokens at once.
  if (bearer.kind === "principal") {
    const cohort = remoteMcpCohortRefusal(bearer.workspaceKey);
    if (cohort) return rpcError(cohortRefusalStatus(cohort), id, -32001, cohort);
  }
  // A notification or a response: accepted, nothing to answer.
  if (typeof method !== "string" || id === undefined || id === null) return new NextResponse(null, { status: 202 });

  const canonical = remoteMcpCanonicalToolsEnabled();
  const stage2 = remoteMcpStage2ToolsEnabled();
  if (method === "tools/list" && bearer.kind === "anonymous" && remoteMcpListAuthRequired()) {
    return rpcError(401, id, -32001, "AUTH_REQUIRED", { "WWW-Authenticate": bearerChallenge(origin) });
  }
  if (method === "tools/call") {
    if (bearer.kind === "anonymous") return rpcError(401, id, -32001, "AUTH_REQUIRED", { "WWW-Authenticate": bearerChallenge(origin) });
    const name = typeof rpcParams?.name === "string" ? rpcParams.name : undefined;
    const scope = name === undefined ? undefined : remoteMcpToolScope(name, canonical, stage2);
    if (scope && !bearer.scopes.includes(scope)) {
      return rpcError(403, id, -32001, "API_SCOPE_REQUIRED", {
        "WWW-Authenticate": bearerChallenge(origin, { error: "insufficient_scope", description: `This tool needs ${scope}.`, scope }),
      });
    }
  }

  // W1-A3 telemetry runs after the response, so the alert webhook and the timing reads never sit in
  // the tool call's latency. Each of them carries its own 5 s timeout and never throws.
  const later = (task: () => Promise<unknown>) => {
    // ponytail: outside a request scope (unit tests) after() throws; the task then just starts now.
    try { after(task); } catch { void task().catch(() => undefined); }
  };
  const tracked = async (url: string, init: RequestInit) => {
    const response = await dispatch(url, init);
    seen.reached.push({ pathname: new URL(url).pathname, status: response.status });
    return response;
  };
  const call = createClient({ baseUrl: origin, apiKey: bearer.kind === "principal" ? bearer.token : "", fetcher: tracked as typeof fetch });
  const bridge = createServer({ call });
  // WO-D19-1: flag off, the bridge answers alone and the facade is never built.
  const principal = bearer.kind === "principal" ? { workspaceKey: bearer.workspaceKey, authorizationRevision: bearer.authorizationRevision } : null;
  const canonicalHandle = canonical
    ? createCanonicalFacade({ handle: bridge, call, origin, principal, key: remoteMcpSealingKey() })
    : bridge;
  // WO-MCP-STAGES: each layer is built only while its own flag is exactly "true"; both off, the handler is the one above.
  const staged = stage2 ? createStage2Facade({ handle: canonicalHandle, call, principal, key: remoteMcpSealingKey() }) : canonicalHandle;
  const handle = remoteMcpOutputSchemasEnabled() ? withBridgeOutputSchemas(staged) : staged;
  let answered: unknown;
  try {
    answered = await handle(message);
  } catch (error) {
    if (method === "tools/call") later(() => recordMcpToolCall(true));
    throw error;
  }
  if (method === "tools/call") {
    // W1-A3 reads the same dispatched-route record as the SLI (`seen.reached`): one definition of a 5xx.
    const failed = (worstReached(seen) ?? 0) >= 500;
    later(() => recordMcpToolCall(failed));
    const firstAnswer = seen.reached.map((entry) => ({ ...entry, world: /^\/api\/v1\/collections\/([^/]+)\/(?:ask|search)$/.exec(entry.pathname)?.[1] }))
      .find((entry) => entry.world && entry.status >= 200 && entry.status < 300);
    if (firstAnswer?.world && bearer.kind === "principal") {
      const { workspaceKey } = bearer, world = firstAnswer.world;
      later(() => recordFirstMcpAnswerTiming(workspaceKey, world));
    }
  }
  if (method === "tools/list" && bearer.kind === "principal") answered = listedFor(answered, bearer.scopes, canonical, stage2);
  return NextResponse.json(withErrorCode(constantToolErrors(method === "initialize" ? negotiated(answered, rpcParams) : answered)), { headers: NO_STORE });
}

/**
 * WO-MCP-LIST-AUTH: a token sees only the tools its scopes can call; a name in neither scope table
 * is dropped (fail closed). The list depends on the scopes alone, never on the workspace, so it
 * names no customer object. With no token the list is the static one, the same for every caller.
 */
function listedFor(answered: unknown, scopes: readonly string[], canonical: boolean, stage2: boolean) {
  const reply = answered as { result?: { tools?: Array<{ name?: unknown }> } } | null;
  if (!reply?.result?.tools) return answered;
  const tools = reply.result.tools.filter((tool) => {
    const scope = typeof tool.name === "string" ? remoteMcpToolScope(tool.name, canonical, stage2) : undefined;
    return scope !== undefined && scopes.includes(scope);
  });
  return { ...reply, result: { ...reply.result, tools } };
}

/**
 * initialize: echo the client's requested revision when this server supports it, else answer the
 * newest supported one (the client then decides whether to continue). The bridge's constant is
 * only its own newest; the stdio bridge file is untouched.
 */
function negotiated(answered: unknown, rpcParams: unknown) {
  const asked = (rpcParams as { protocolVersion?: unknown } | undefined)?.protocolVersion;
  const protocolVersion = typeof asked === "string" && REMOTE_MCP_PROTOCOL_VERSIONS.includes(asked) ? asked : REMOTE_MCP_PROTOCOL_VERSIONS[0];
  const reply = answered as { result?: object } | null;
  return reply?.result ? { ...reply, result: { ...reply.result, protocolVersion } } : answered;
}

/**
 * A tool error result leaves this server as the bridge's constant code (`API_ERROR_500: ...`,
 * `INPUT_INVALID: ...`), or as REMOTE_MCP_INTERNAL_ERROR when the text is anything else -- an
 * exception's own message from inside the bridge, which may quote data or code (R1 M2).
 */
function constantToolErrors(answered: unknown) {
  const result = (answered as { result?: { isError?: unknown; content?: Array<{ type?: unknown; text?: unknown }> } } | null)?.result;
  if (result?.isError !== true) return answered;
  const text = result.content?.[0]?.text;
  if (typeof text === "string" && /^[A-Z][A-Z0-9_]{2,}(?::|$)/.test(text)) return answered;
  console.error(JSON.stringify({ event: "remote_mcp_tool_error_redacted" }));
  return { ...(answered as object), result: { ...result, content: [{ type: "text", text: "REMOTE_MCP_INTERNAL_ERROR" }] } };
}

/** The bridge's own JSON-RPC errors (an unknown method) get the same `error.data.code` the route's refusals carry; the message is unchanged. */
function withErrorCode(answered: unknown) {
  const error = (answered as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  if (!error || typeof error !== "object" || (error as { data?: unknown }).data !== undefined) return answered;
  return { ...(answered as object), error: { ...error, data: { code: error.code === -32601 ? "METHOD_NOT_FOUND" : "REQUEST_REFUSED" } } };
}

/* The JSON response form only: no server-initiated SSE stream (Streamable HTTP allows 405). */
export function GET() {
  if (!remoteMcpEnabled()) return new NextResponse(null, { status: 404 });
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } });
}
