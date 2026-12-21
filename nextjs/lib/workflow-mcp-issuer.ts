import { NextResponse } from "next/server";
import { registerClient, requestOrigin, type AuthorizationParameters } from "./remote-mcp";
import { workflowMcpEnabled, workflowScopesFor } from "./workflow-mcp";
import { WORKFLOW_RATE_CLASSES, bucketOf } from "./workflow-mcp-ratelimit";
import {
  answerWorkflowAuthorization, answerWorkflowRevocation, answerWorkflowToken, workflowIssuer, workflowResourceMetadata, type WorkflowAuthDeps,
} from "./workflow-mcp-oauth";
import { getWorkflowMcpRuntime } from "./workflow-mcp-runtime";

/*
  W35-03b R1/R2: the Workflow Control MCP's OWN OAuth 2.1 issuer (RFC 8414 with a path issuer: <origin>/api/mcp-workflow).
  It is a separate authorization server from the read-only MCP's, so no route of the read-only issuer is edited:

    - the issuer identifier is its own, the discovery documents are its own (the path-suffixed well-known forms, RFC 9728 / RFC 8414),
      and RFC 9207 `iss` on every redirect names it
    - the sealing key is derived (workflow-mcp-runtime.ts): a client, code or token of the read-only issuer does not open here
    - authorization code + PKCE S256 only, exact redirect-URI match, 120 s one-use codes, 900 s tokens bound to the resource
      (RFC 8707), NO refresh token (decision in DESIGN_NOTES: a person reconnects every 15 minutes; a refresh credential would
      outlive the membership epoch check and double the revocation surface), RFC 7009 revocation
    - the consent screen is /approvals/connect (a first-party page); this module is the server half of it

  Every handler is answered only while TAVONEL_WORKFLOW_MCP_ENABLED is exactly "true"; otherwise a bare 404, as for a route that
  does not exist, for every method. A wrong method with the flag on is 405 with Allow, never a CORS answer.
*/

const NO_STORE = { "Cache-Control": "no-store" };
const notFound = () => new NextResponse(null, { status: 404 });
const PARAMETERS = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"] as const;

/** Every method but `allow`: 404 with the flag off, 405 + Allow with it on. The same handler serves OPTIONS (no preflight is ever answered affirmatively). */
export const methodGuard = (allow: "GET" | "POST") => () =>
  workflowMcpEnabled() ? new NextResponse(null, { status: 405, headers: { Allow: allow, ...NO_STORE } }) : notFound();

type Ready = { origin: string; key: Buffer; deps: WorkflowAuthDeps };
function ready(request: Request): Ready | Response {
  const state = getWorkflowMcpRuntime();
  if ("unavailable" in state) {
    try { console.error(JSON.stringify({ event: "workflow_mcp_unavailable", reason: state.unavailable })); } catch { /* telemetry never breaks an answer */ }
    return NextResponse.json({ error: "temporarily_unavailable", error_description: "WORKFLOW_MCP_NOT_CONFIGURED" }, { status: 503, headers: NO_STORE });
  }
  return { origin: requestOrigin(request), key: state.key, deps: state.auth };
}

/** The request body as text, or the refusal. The cap is checked on the bytes read, not only on a header. */
async function boundedText(request: Request, cap: number): Promise<{ ok: true; text: string } | { ok: false; response: Response }> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > cap) return { ok: false, response: NextResponse.json({ error: "invalid_request", code: "REQUEST_TOO_LARGE" }, { status: 413, headers: NO_STORE }) };
  const text = await request.text();
  if (text.length > cap) return { ok: false, response: NextResponse.json({ error: "invalid_request", code: "REQUEST_TOO_LARGE" }, { status: 413, headers: NO_STORE }) };
  return { ok: true, text };
}

const unavailable = () => NextResponse.json({ error: "temporarily_unavailable", error_description: "UNAVAILABLE" }, { status: 503, headers: NO_STORE });

/** POST /api/mcp-workflow/oauth/register: RFC 7591, stateless (a sealed client id), public clients only. Grants nothing. */
export async function handleRegister(request: Request): Promise<Response> {
  if (!workflowMcpEnabled()) return notFound();
  try {
    const r = ready(request);
    if (r instanceof Response) return r;
    const body = await boundedText(request, 8_192);
    if (!body.ok) return NextResponse.json({ error: "invalid_client_metadata", error_description: "The registration is too large." }, { status: 400, headers: NO_STORE });
    let parsed: unknown;
    try { parsed = JSON.parse(body.text); } catch { return NextResponse.json({ error: "invalid_client_metadata", error_description: "The registration is not JSON." }, { status: 400, headers: NO_STORE }); }
    // Nobody is identified here, so the budget is the whole server's and nothing is written to the append-only audit table: the count lives in the rate windows.
    if (r.deps.limiter) {
      const { limit, windowSeconds } = WORKFLOW_RATE_CLASSES.register;
      const verdict = await r.deps.limiter.consume(bucketOf(["register"]), limit, windowSeconds);
      if (!verdict.allowed) return NextResponse.json({ error: "temporarily_unavailable", error_description: "RATE_LIMITED" }, { status: 429, headers: { ...NO_STORE, "Retry-After": String(Math.max(1, verdict.retryAfterSeconds)) } });
    }
    const result = registerClient(parsed, r.key, r.deps.now(), {});
    if (!result.ok) return NextResponse.json({ error: result.error, error_description: result.error_description }, { status: 400, headers: NO_STORE });
    // This issuer has no refresh grant, whatever the read-only issuer's flag says.
    return NextResponse.json({ ...result.registration, grant_types: ["authorization_code"] }, { status: 201, headers: NO_STORE });
  } catch {
    return unavailable();
  }
}

/** POST /api/mcp-workflow/oauth/authorize: the server half of /approvals/connect (describe and deny take no credential; approve needs the session). */
export async function handleAuthorize(request: Request): Promise<Response> {
  if (!workflowMcpEnabled()) return notFound();
  try {
    const r = ready(request);
    if (r instanceof Response) return r;
    const body = await boundedText(request, 16_384);
    if (!body.ok) return body.response;
    let parsed: { decision?: unknown; allowRequest?: unknown; request?: Record<string, unknown> };
    try { parsed = JSON.parse(body.text); } catch { return NextResponse.json({ code: "INVALID_JSON" }, { status: 400, headers: NO_STORE }); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return NextResponse.json({ code: "INVALID_JSON" }, { status: 400, headers: NO_STORE });
    const parameters: AuthorizationParameters = {};
    for (const name of PARAMETERS) {
      const value = parsed.request?.[name];
      if (typeof value === "string") parameters[name] = value;
    }
    return await answerWorkflowAuthorization(request, parsed, parameters, r.key, r.origin, r.deps);
  } catch {
    return NextResponse.json({ code: "WORKFLOW_MCP_UNAVAILABLE" }, { status: 503, headers: NO_STORE });
  }
}

async function formOf(request: Request): Promise<{ ok: true; form: URLSearchParams } | { ok: false; response: Response }> {
  const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  const bad = (description: string) => ({ ok: false as const, response: NextResponse.json({ error: "invalid_request", error_description: description }, { status: 400, headers: { ...NO_STORE, Pragma: "no-cache" } }) });
  if (type !== "application/x-www-form-urlencoded") return bad("The body must be application/x-www-form-urlencoded.");
  const body = await boundedText(request, 16_384);
  if (!body.ok) return bad("The request is too large.");
  return { ok: true, form: new URLSearchParams(body.text) };
}

/** POST /api/mcp-workflow/oauth/token: authorization_code + PKCE only. */
export async function handleToken(request: Request): Promise<Response> {
  if (!workflowMcpEnabled()) return notFound();
  try {
    const r = ready(request);
    if (r instanceof Response) return r;
    const form = await formOf(request);
    if (!form.ok) return form.response;
    return await answerWorkflowToken(form.form, r.key, r.origin, r.deps);
  } catch {
    return unavailable();
  }
}

/** POST /api/mcp-workflow/oauth/revoke: RFC 7009. */
export async function handleRevoke(request: Request): Promise<Response> {
  if (!workflowMcpEnabled()) return notFound();
  try {
    const r = ready(request);
    if (r instanceof Response) return r;
    const form = await formOf(request);
    if (!form.ok) return form.response;
    return await answerWorkflowRevocation(form.form, r.key, r.origin, r.deps);
  } catch {
    return unavailable();
  }
}

/** RFC 8414 document of the workflow issuer. Public; names no secret. */
export function workflowAuthorizationServerMetadata(origin: string) {
  const issuer = workflowIssuer(origin);
  return {
    issuer,
    authorization_endpoint: `${origin}/approvals/connect`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    revocation_endpoint: `${issuer}/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...workflowScopesFor()],
    authorization_response_iss_parameter_supported: true,
  };
}

export function handleAuthorizationServerMetadata(request: Request): Response {
  if (!workflowMcpEnabled()) return notFound();
  return NextResponse.json(workflowAuthorizationServerMetadata(requestOrigin(request)), { headers: NO_STORE });
}

/** RFC 9728: the same document at the path-suffixed well-known URL and at /api/mcp-workflow/metadata. */
export function handleProtectedResourceMetadata(request: Request): Response {
  if (!workflowMcpEnabled()) return notFound();
  return NextResponse.json(workflowResourceMetadata(requestOrigin(request)), { headers: NO_STORE });
}
