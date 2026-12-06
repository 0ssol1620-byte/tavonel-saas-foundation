import { connectBridgeEnabled, connectCohortRefusal } from "./connect/connect-flags";
import type { SourceGrantAction } from "./connect/contracts";
import { readBridgeCredential, type BridgeAuthRow } from "./source-grants";

/*
  WO-CN-05 — who a Bridge call is (design 4.1; threat T-6, T-9). The one place a `tvnl_brg_` credential is accepted: the ingest routes,
  and only them. Every other door already refuses the token form (lib/developer-auth.ts names it API_KEY_AUDIENCE_INVALID before any
  store is asked), and this one refuses every other form, so a Bridge credential and a live, remote-MCP or agent key can never stand in
  for each other.

  In order: flag off or outside the cohort -> 404 NOT_FOUND, the answer a route that does not exist gives; a bearer that is not a
  Bridge credential -> 401; the credential read now (revoked, past its end date, a membership that moved or went away are each a 401/403
  at the very next request, never cached); a per-credential rate bound. The workspace and the person come from the credential's grant,
  never from the request. Plan, product and allowance checks belong to the route that spends (lib/ingest-plans.ts).
*/

export type BridgePrincipal = Readonly<BridgeAuthRow & { kind: "bridge" }>;
export type BridgeAuthFailure = { ok: false; code: string; status: number };

/** Requests per credential per clock minute. In-memory per instance, as the pilot's other bounds are; the envelope is the real spend bound. Start value, uncalibrated. */
export const BRIDGE_REQUESTS_PER_MINUTE = 120;
const windows = new Map<string, { minute: number; count: number }>();
/** ponytail: per-instance map; a table-backed counter if the Bridge goes past a handful of computers. Also pruned so it cannot grow without bound. */
function withinRate(credentialId: string, nowMs: number): boolean {
  const minute = Math.floor(nowMs / 60_000);
  const seen = windows.get(credentialId);
  if (!seen || seen.minute !== minute) {
    if (windows.size > 5_000) windows.clear();
    windows.set(credentialId, { minute, count: 1 });
    return true;
  }
  seen.count += 1;
  return seen.count <= BRIDGE_REQUESTS_PER_MINUTE;
}
/** Test hook: the per-instance windows start empty. */
export const resetBridgeRateWindows = () => windows.clear();

const FOREIGN_FORM = /^tvnl_(?:live|mcp|agt)_/;
const refuse = (code: string, status: number): BridgeAuthFailure => ({ ok: false, code, status });

/** Segments, not the path as one string: a public-copy scan reads a string literal as a claim about an endpoint. */
function onIngestSurface(request: Request): boolean {
  const [, api, version, area] = new URL(request.url).pathname.split("/");
  return api === "api" && version === "v1" && area === "ingest";
}

export async function authorizeBridgeRequest(request: Request, options: { now?: number } = {}): Promise<{ ok: true; principal: BridgePrincipal } | BridgeAuthFailure> {
  if (!connectBridgeEnabled()) return refuse("NOT_FOUND", 404);
  const authorization = request.headers.get("authorization") ?? "";
  const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!bearer) return refuse("AUTH_REQUIRED", 401);
  // A Bridge credential is for the ingest routes alone, whatever route asked.
  if (!onIngestSurface(request)) return refuse("API_KEY_AUDIENCE_INVALID", 401);
  if (FOREIGN_FORM.test(bearer)) return refuse("API_KEY_AUDIENCE_INVALID", 401);
  if (!bearer.startsWith("tvnl_brg_")) return refuse("API_KEY_INVALID", 401);
  const read = await readBridgeCredential(bearer);
  if (!read.ok) return refuse("UNAVAILABLE", 503);
  if (read.row === null) {
    switch (read.reason) {
      case "revoked": return refuse("GRANT_REVOKED", 401);
      case "expired": return refuse("GRANT_EXPIRED", 401);
      case "authorization_changed": return refuse("API_KEY_AUTHORIZATION_REVOKED", 403);
      default: return refuse("API_KEY_INVALID", 401);
    }
  }
  // Outside the cohort reads exactly like the flag being off.
  if (connectCohortRefusal(read.row.workspaceKey) !== null) return refuse("NOT_FOUND", 404);
  if (!withinRate(read.row.credentialId, options.now ?? Date.now())) return refuse("RATE_LIMITED", 429);
  return { ok: true, principal: { kind: "bridge", ...read.row } };
}

/** The grant must carry the action. A refusal is a 403 with the code the person-facing text knows. */
export function requireBridgeAction(principal: BridgePrincipal, action: SourceGrantAction): BridgeAuthFailure | null {
  return principal.actions.includes(action) ? null : refuse(action === "upload_for_processing" ? "ROUTE_POLICY_LOCAL_ONLY" : "READ_NOT_ALLOWED", 403);
}
