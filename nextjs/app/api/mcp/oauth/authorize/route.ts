import { NextResponse } from "next/server";
import { requireFoundationSession } from "@/lib/developer-auth";
import { remoteMcpReadiness } from "@/lib/remote-mcp-readiness";
import { recordServerFunnel } from "@/lib/funnel-events";
import { trialAiAccess } from "@/lib/trial-ai-access";
import { agentOAuthEnabled, answerAgentAuthorization, isAgentResource } from "@/lib/agent-oauth";
import {
  checkAuthorizationRequest,
  cohortRefusalStatus,
  denialRedirect,
  issueAuthorizationCode,
  cimdRetryAfterSeconds,
  cimdSource,
  prefetchCimdClient,
  remoteMcpCohortRefusal,
  remoteMcpEnabled,
  remoteMcpSealingKey,
  requestOrigin,
  type AuthorizationParameters,
} from "@/lib/remote-mcp";
import {
  checkActiveWorlds,
  listWorldChoices,
  parseWorldIds,
  remoteMcpWorldGrantsEnabled,
  worldGrantPurposes,
  worldGrantRetention,
  worldGrantScopes,
  WORLD_GRANT_MAX_DAYS,
  type RemoteMcpWorldChoices,
} from "@/lib/remote-mcp-world-grants";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store" };
const PARAMETERS = ["response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource"] as const;

/*
  POST /api/mcp/oauth/authorize -- the server half of the consent page at /oauth/authorize.

  The browser session is a Supabase bearer held by the page, not a cookie, so the authorization
  endpoint cannot be a plain GET: the page reads the query, asks this route to `describe` it,
  and posts `approve` with the session bearer or `deny` without one. Only `approve` issues a
  code, and only for a session that could create an API key by hand -- the same
  requireFoundationSession check, and the same refusal for a free evaluation.
*/
export async function POST(request: Request) {
  if (!remoteMcpEnabled()) return new NextResponse(null, { status: 404 });
  const key = remoteMcpSealingKey();
  if (!key) return NextResponse.json({ code: "REMOTE_MCP_NOT_CONFIGURED" }, { status: 503, headers: NO_STORE });
  const origin = requestOrigin(request);
  const text = await request.text();
  if (text.length > 16_384) return NextResponse.json({ code: "REQUEST_TOO_LARGE" }, { status: 413, headers: NO_STORE });
  let body: { decision?: unknown; allowPropose?: unknown; worldIds?: unknown; request?: Record<string, unknown> };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    return NextResponse.json({ code: "INVALID_JSON" }, { status: 400, headers: NO_STORE });
  }
  const parameters: AuthorizationParameters = {};
  for (const name of PARAMETERS) {
    const value = body.request?.[name];
    if (typeof value === "string") parameters[name] = value;
  }

  // WO-AGENT-OAUTH-1: the agent resource is a second protected resource of this issuer, answered in lib/agent-oauth.ts.
  // Flag off, it is not this server's resource and the check below refuses it (invalid_target), as before.
  if (agentOAuthEnabled() && isAgentResource(parameters.resource, origin)) return answerAgentAuthorization(request, body, parameters, key, origin);
  // P2: an https client id is read from its metadata document first (a no-op unless TAVONEL_REMOTE_MCP_CIMD_ENABLED).
  const cimdRefusal = await prefetchCimdClient(parameters.client_id, process.env, cimdSource(request));
  // WO-MCP-3H: a lookup the limiter refused is said as such (429, or 503 when the durable limiter could not count), not as an unknown client.
  if (cimdRefusal === "CIMD_RATE_LIMITED" || cimdRefusal === "CIMD_BUSY" || cimdRefusal === "CIMD_LIMITER_UNAVAILABLE") {
    return NextResponse.json({ code: cimdRefusal }, { status: cimdRefusal === "CIMD_LIMITER_UNAVAILABLE" ? 503 : 429, headers: { ...NO_STORE, "Retry-After": String(cimdRetryAfterSeconds(cimdRefusal)) } });
  }
  const checked = checkAuthorizationRequest(parameters, key, origin);
  if (!checked.ok) {
    return checked.redirectTo === null
      ? NextResponse.json({ code: "AUTHORIZATION_REQUEST_INVALID", error: checked.error, description: checked.description }, { status: 400, headers: NO_STORE })
      : NextResponse.json({ code: "AUTHORIZATION_REQUEST_REJECTED", error: checked.error, description: checked.description, redirectTo: checked.redirectTo }, { headers: NO_STORE });
  }
  // WO-MCP-3G: flag on, the page is told it may offer the choice of Worlds; flag off, the answer is byte for byte what it was.
  const worldGrants = remoteMcpWorldGrantsEnabled();
  if (body.decision === "describe") return NextResponse.json({ code: "AUTHORIZATION_REQUEST_VALID", ...checked.view, ...(worldGrants ? { worldGrants: true } : {}) }, { headers: NO_STORE });
  if (body.decision === "deny") return NextResponse.json({ code: "AUTHORIZATION_DENIED", redirectTo: denialRedirect(checked.request, origin) }, { headers: NO_STORE });
  if (body.decision === "precheck") {
    const session = await requireFoundationSession(request, "observer");
    if (!session.ok) return NextResponse.json({ code: session.code }, { status: session.status, headers: NO_STORE });
    return NextResponse.json(await remoteMcpReadiness(session.principal), { headers: NO_STORE });
  }
  if (worldGrants && body.decision === "worlds") {
    // The Worlds the person may pick, read for the signed-in workspace only: a public shape (id, revision, date), never a digest or a source.
    const session = await requireFoundationSession(request, "observer");
    if (!session.ok) return NextResponse.json({ code: session.code }, { status: session.status, headers: NO_STORE });
    const listed = await listWorldChoices(session.principal.workspaceKey);
    if (!listed) return NextResponse.json({ code: "WORLD_GRANT_UNAVAILABLE" }, { status: 503, headers: NO_STORE });
    const scopes = worldGrantScopes(checked.request.scopes);
    const view: RemoteMcpWorldChoices = { ...listed, scopes, purposes: worldGrantPurposes(scopes).sentences, retention: worldGrantRetention(), maxDays: WORLD_GRANT_MAX_DAYS };
    return NextResponse.json({ code: "AUTHORIZATION_WORLDS", ...view }, { headers: NO_STORE });
  }
  if (body.decision !== "approve") return NextResponse.json({ code: "AUTHORIZATION_DECISION_INVALID" }, { status: 400, headers: NO_STORE });

  const auth = await requireFoundationSession(request, "observer");
  if (!auth.ok) return NextResponse.json({ code: auth.code }, { status: auth.status, headers: NO_STORE });
  const trial = await trialAiAccess(auth.principal, "mcp_authorize");
  if (!trial.ok) {
    if (trial.wouldAllow) recordServerFunnel("trial_ai_access_would_allow", { kind: "mcp_authorize" });
    return NextResponse.json({ code: trial.code }, { status: trial.status, headers: NO_STORE });
  }
  // A1.0: the same cohort the token endpoint checks, said here so a person is told before consenting.
  const cohort = remoteMcpCohortRefusal(auth.principal.workspaceKey);
  if (cohort) return NextResponse.json({ code: cohort }, { status: cohortRefusalStatus(cohort), headers: NO_STORE });
  // WO-MCP-3G: a request that names Worlds (flag on only) is checked against this workspace's active Worlds and carries them in the code.
  // One that names none is today's grant, unchanged.
  if (worldGrants && body.worldIds !== undefined) {
    const worldIds = parseWorldIds(body.worldIds);
    if (!worldIds) return NextResponse.json({ code: "WORLD_SELECTION_INVALID" }, { status: 400, headers: NO_STORE });
    const scopes = worldGrantScopes(checked.request.scopes);
    if (scopes.length === 0) return NextResponse.json({ code: "WORLD_GRANT_SCOPE_EMPTY" }, { status: 400, headers: NO_STORE });
    const active = await checkActiveWorlds(auth.principal.workspaceKey, worldIds);
    if (active !== "ok") return NextResponse.json({ code: active === "not_active" ? "WORLD_SELECTION_INVALID" : "WORLD_GRANT_UNAVAILABLE" }, { status: active === "not_active" ? 400 : 503, headers: NO_STORE });
    return NextResponse.json({
      code: "AUTHORIZATION_GRANTED",
      redirectTo: issueAuthorizationCode({ ...checked.request, scopes }, auth.principal, key, origin, Date.now(), worldIds),
    }, { headers: NO_STORE });
  }
  return NextResponse.json({
    code: "AUTHORIZATION_GRANTED",
    redirectTo: issueAuthorizationCode(checked.request, auth.principal, key, origin),
  }, { headers: NO_STORE });
}
