import { NextResponse } from "next/server";
import { findRemoteMcpKeyByToken, listRecentRemoteMcpKeys, revokeDeveloperApiKey } from "@/lib/developer-store";
import {
  REMOTE_MCP_REFRESH_TTL_SECONDS,
  clientTag,
  codeIdMarker,
  openRefreshForRevocation,
  remoteMcpCorsHeaders,
  remoteMcpEnabled,
  remoteMcpRevocationEnabled,
  remoteMcpSealingKey,
} from "@/lib/remote-mcp";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };
const enabled = () => remoteMcpEnabled() && remoteMcpRevocationEnabled();
// RFC 7009 §2.2: the same empty 200 whether something was revoked or the token meant nothing here.
const done = () => new NextResponse(null, { status: 200, headers: NO_STORE });
// §2.2.1: a 503 tells the client the token may still be live and to try again.
const retry = (code: string) => NextResponse.json({ error: "temporarily_unavailable", error_description: code }, { status: 503, headers: { ...NO_STORE, "Retry-After": "5" } });

/*
  POST /api/mcp/oauth/revoke -- RFC 7009 for the remote MCP, behind TAVONEL_REMOTE_MCP_REVOCATION_ENABLED (off by default).

  A refresh token ends every unrevoked key of the family it belongs to (the keys rotated from one consent); an access token
  ends its own key, and with it the refresh token bound to that key. Public client: the caller names its client_id and only
  that client's tokens are touched. Not gated by cohort or plan: ending access is always allowed.
*/
export async function POST(request: Request) {
  const response = await revoke(request);
  for (const [name, value] of Object.entries(remoteMcpCorsHeaders("oauth"))) response.headers.set(name, value);
  return response;
}

export function OPTIONS() {
  if (!enabled()) return new NextResponse(null, { status: 404 });
  return new NextResponse(null, { status: 204, headers: { Allow: "POST, OPTIONS", ...remoteMcpCorsHeaders("oauth") } });
}

async function revoke(request: Request): Promise<Response> {
  if (!enabled()) return new NextResponse(null, { status: 404 });
  const key = remoteMcpSealingKey();
  if (!key) return retry("REMOTE_MCP_NOT_CONFIGURED");
  const invalid = (error_description: string) => NextResponse.json({ error: "invalid_request", error_description }, { status: 400, headers: NO_STORE });
  if (!(request.headers.get("content-type") ?? "").startsWith("application/x-www-form-urlencoded")) return invalid("The revocation request must be application/x-www-form-urlencoded.");
  const text = await request.text();
  if (text.length > 16_384) return invalid("The revocation request is too large.");
  const form = new URLSearchParams(text);
  const token = form.get("token") ?? "";
  const clientId = form.get("client_id") ?? "";
  if (!token || !clientId) return invalid("token and client_id are required.");
  const ofThisClient = (name: string) => name.slice(0, name.lastIndexOf(" #") + 1).endsWith(` ~${clientTag(clientId)} `);

  if (token.startsWith("tvnl_mcp_")) {
    const found = await findRemoteMcpKeyByToken(token);
    if (!found.ok) return retry(found.code);
    if (!found.key || !ofThisClient(found.key.name)) return done();
    return end(found.key.workspaceKey, found.key.userId, found.key.authorizationRevision, [found.key.keyId]);
  }

  const grant = openRefreshForRevocation(token, clientId, key);
  if (!grant) return done();
  const marker = codeIdMarker(grant.codeId);
  const since = new Date(Date.now() - REMOTE_MCP_REFRESH_TTL_SECONDS * 1000).toISOString();
  const family = await listRecentRemoteMcpKeys(grant.workspaceKey, grant.userId, since, { nameLike: `*${marker.trim()}`, unrevokedOnly: true });
  if (!family.ok) return retry(family.code);
  return end(grant.workspaceKey, grant.userId, grant.authorizationRevision,
    family.keys.filter((entry) => !entry.revokedAt && entry.name.endsWith(marker) && ofThisClient(entry.name)).map((entry) => entry.keyId));
}

async function end(workspaceKey: string, userId: string, authorizationRevision: number, keyIds: string[]): Promise<Response> {
  let failed = "";
  for (const keyId of keyIds) {
    const ended = await revokeDeveloperApiKey(workspaceKey, userId, authorizationRevision, keyId);
    // A changed authorization revision already refuses these keys and their refresh. A key that vanished between the read and
    // this write may have been rotated by a refresh, so its successor needs another pass: it is a failure here.
    if (!ended.ok && ended.code !== "AUTHORIZATION_CHANGED_RETRY") failed = ended.code;
  }
  if (failed) console.error(JSON.stringify({ event: "mcp_revocation_incomplete", code: failed }));
  return failed ? retry(failed) : done();
}
