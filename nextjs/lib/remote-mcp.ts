import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { DeveloperScope } from "./developer-contracts";
import { REMOTE_MCP_REFRESH_TTL_SECONDS, authenticateDeveloperApiKey, remoteMcpRefreshEnabled } from "./developer-store";
import { cachedCimdClient, parseCimdClientId, remoteMcpCimdEnabled, resolveCimdClient, type CimdFailure } from "./remote-mcp-cimd";
import { checkPublicSurfaceLimit, remoteMcpDurableLimiterEnabled } from "./remote-mcp-limits";
import { parseWorldIds } from "./remote-mcp-world-ids";
import { crossWorldAskEnabled } from "./v2-cross-world-config";
import { worldRouterEnabled } from "./v2-world-router";

export { REMOTE_MCP_REFRESH_TTL_SECONDS, remoteMcpRefreshEnabled };

/*
  G11 REMOTE-MCP (DECISION-REGISTER S6-09, S6-10; SERVICE-DEFINITION §6 D; ENABLEMENT-GAP §4).

  The hosted MCP endpoint, contract stage of the ladder contract -> preview shadow -> canary.
  Everything here sits behind TAVONEL_REMOTE_MCP_ENABLED, which is unset in production, and every
  route that uses it answers 404 until the value is exactly "true".

  What it is, in one paragraph. The tools are the downloadable stdio bridge's own table
  (`public/developer/tavonel-mcp.mjs`), imported rather than copied, so the remote tool list
  cannot drift from the shipped one and inherits `assertReadOnly`. A tool call is dispatched
  in-process to the same /api/v1 route handler the bridge reaches over HTTP, carrying the same
  bearer, so tenant scoping, scopes, rate limits and the Ask concurrency guard are the existing
  ones. The bearer is an ordinary developer API key: the OAuth token endpoint mints a key scoped
  to the reads below and expiring with the token, so revocation, audit and the authorization
  epoch are the existing ones too. No table, no migration.

  Spec followed: MCP 2025-06-18 (Streamable HTTP transport; Authorization: RFC 9728 protected
  resource metadata, RFC 8414 authorization server metadata, RFC 7591 dynamic registration,
  OAuth 2.1 authorization code with PKCE S256, RFC 8707 resource indicators). Only the JSON
  response form of the transport is implemented: no SSE stream, no session id.
*/

type Env = Readonly<Record<string, string | undefined>>;

export function remoteMcpEnabled(env: Env = process.env): boolean {
  return env.TAVONEL_REMOTE_MCP_ENABLED === "true";
}

/** The bridge speaks 2025-06-18; 2025-03-26 is the transport's assumed version when the header is absent. */
export const REMOTE_MCP_PROTOCOL_VERSIONS: readonly string[] = ["2025-06-18", "2025-03-26"];

/**
 * The scope each bridge tool's request needs: the literal its route passes to
 * `authorizeFoundationRequest`. `lib/remote-mcp.test.ts` reads every route file and pins this.
 */
export const REMOTE_MCP_TOOL_SCOPES: Readonly<Record<string, DeveloperScope>> = {
  list_sources: "documents:read",
  list_worlds: "collections:read",
  get_world: "worlds:read",
  search_world: "ask:read",
  ask_world: "ask:read",
  get_object: "worlds:read",
  get_relation: "worlds:read",
  get_evidence: "worlds:read",
  download_package: "collections:download",
};

/**
 * WO-D19-1: the two canonical tools, served only while TAVONEL_REMOTE_MCP_CANONICAL_TOOLS is exactly
 * "true". Kept apart from the table above, which stays equal to the stdio bridge's. Both scopes are
 * already in it, so a token's allowed scopes do not change.
 */
export const REMOTE_MCP_CANONICAL_TOOL_SCOPES: Readonly<Record<string, DeveloperScope>> = { search: "ask:read", fetch: "worlds:read" };
export const remoteMcpCanonicalToolsEnabled = (env: Env = process.env): boolean => env.TAVONEL_REMOTE_MCP_CANONICAL_TOOLS === "true";

/**
 * WO-MCP-STAGES: the stage-2 read tools (lib/remote-mcp-stages.ts), served only while
 * TAVONEL_REMOTE_MCP_STAGE2_TOOLS is exactly "true". Every one reads through GET /api/v1/world/{id},
 * so each needs the scope that route already demands, and a token's allowed scopes do not change.
 */
export const REMOTE_MCP_STAGE2_TOOL_SCOPES: Readonly<Record<string, DeveloperScope>> = {
  get_world_context: "worlds:read",
  get_revision_diff: "worlds:read",
  compare_vintages: "worlds:read",
  explore_graph: "worlds:read",
  query_facts: "worlds:read",
};
export const remoteMcpStage2ToolsEnabled = (env: Env = process.env): boolean => env.TAVONEL_REMOTE_MCP_STAGE2_TOOLS === "true";

/**
 * WO-MCP-3F: the remaining read tools (lib/remote-mcp-stage3.ts), served only while
 * TAVONEL_REMOTE_MCP_STAGE3_TOOLS is exactly "true". Each reads through a route a token's scopes already
 * reach (worlds:read for the World reads, collections:read for the compile-job read), so a token's allowed
 * scopes do not change. The same flag turns on the uniform error surface (`_meta` code, Retry-After
 * forwarding) and `snapshot_id` on search_world; off, none of it exists.
 */
export const REMOTE_MCP_STAGE3_TOOL_SCOPES: Readonly<Record<string, DeveloperScope>> = {
  get_changes: "worlds:read",
  trace_relationship: "worlds:read",
  get_source_span: "worlds:read",
  get_compile_status: "collections:read",
  list_recent_changes: "worlds:read",
  get_knowledge_freshness: "worlds:read",
  explain_answer: "worlds:read",
};
export const remoteMcpStage3ToolsEnabled = (env: Env = process.env): boolean => env.TAVONEL_REMOTE_MCP_STAGE3_TOOLS === "true";
/** WO-MCP-3F: MCP Resources (active-world, compile-status, recent-changes). Exactly "true" turns resources/list, resources/templates/list and resources/read on. */
export const remoteMcpResourcesEnabled = (env: Env = process.env): boolean => env.TAVONEL_REMOTE_MCP_RESOURCES === "true";
/** `serverInfo.version` of /api/mcp: the server card's and the MCP Registry's (a test holds them equal), not the stdio file's channel version. */
export const REMOTE_MCP_SERVER_VERSION = "0.1.5";

/** MCP Apps (lib/remote-mcp-ui.ts): exactly "true" serves the ui://tavonel views, links their tools and adds card data to those results. Any other value is off. */
export const remoteMcpUiEnabled = (env: Env = process.env): boolean => env.TAVONEL_REMOTE_MCP_UI === "true";
/** With the UI flag, exactly "true" also puts the cited page's image in an evidence card (lib/remote-mcp-page-image.ts). Any other value is off. */
export const remoteMcpUiPageImagesEnabled = (env: Env = process.env): boolean => env.TAVONEL_REMOTE_MCP_UI_PAGE_IMAGES === "true";
/** WO-MCP-3H: exactly "true" persists one audit row per /api/mcp POST (lib/remote-mcp-audit-store.ts). The log line is always written. */
export const remoteMcpAuditTableEnabled = (env: Env = process.env): boolean => env.TAVONEL_REMOTE_MCP_AUDIT_TABLE === "true";

/** WO-MCP-STAGES: exactly "true" adds an outputSchema (and the matching structuredContent) to the nine bridge tools. Any other value is off. */
export const remoteMcpOutputSchemasEnabled = (env: Env = process.env): boolean => env.TAVONEL_REMOTE_MCP_OUTPUT_SCHEMAS === "true";
/**
 * WO-E2E-1: exactly "true" appends a page layout (rows and column headings rebuilt from each region's
 * bounding box, lib/table-layout.ts) to search_world, ask_world and fetch results. Any other value is off
 * and the three results are byte-identical to what they were. Read-only: it adds one evidence-lens read to
 * search_world and ask_world, through the route the bridge already uses.
 */
export const remoteMcpTableLayoutEnabled = (env: Env = process.env): boolean => env.TAVONEL_REMOTE_MCP_TABLE_LAYOUT === "true";

/**
 * Exactly "true" spends the old key before a refresh mints its successor, so one refresh token mints at most once even when
 * two requests present it together. Off (the default) a refresh mints first and revokes after, and concurrent presentations can
 * both mint. The cost when on: a mint that fails after the old key is spent ends the connection, and the client consents again.
 */
export const remoteMcpRefreshSingleUseEnabled = (env: Env = process.env): boolean => env.TAVONEL_REMOTE_MCP_REFRESH_SINGLE_USE === "true";
/** Exactly "true" serves POST /api/mcp/oauth/revoke (RFC 7009) and advertises it. Off, the route is 404 and the metadata is unchanged. */
export const remoteMcpRevocationEnabled = (env: Env = process.env): boolean => env.TAVONEL_REMOTE_MCP_REVOCATION_ENABLED === "true";

/**
 * WO-MCP-STAGES: CORS for browser-based MCP clients (an in-browser inspector discovers and registers
 * from a page on another origin). Exactly "true" turns it on; any other value is off and no header
 * is added. Two kinds, the narrowest that works:
 *   metadata  the two .well-known documents (public GETs): any origin may read them.
 *   oauth     registration and token (public-client POSTs, no cookie, no ambient credential): any
 *             origin may call and read the answer, with no credentials mode, so a browser never
 *             attaches a cookie or an Authorization it was not given.
 * /api/mcp itself is NOT opened: its Origin check (a foreign Origin is 403 MCP_ORIGIN_REFUSED) is the
 * transport's DNS-rebinding defence, and both directory hosts connect server to server. The
 * authorization endpoint is a page plus a session-bearer POST of this origin's own page, not a
 * cross-origin API, and gets none.
 */
export const remoteMcpCorsEnabled = (env: Env = process.env): boolean => env.TAVONEL_REMOTE_MCP_CORS === "true";
export function remoteMcpCorsHeaders(kind: "metadata" | "oauth", env: Env = process.env): Record<string, string> {
  if (!remoteMcpCorsEnabled(env)) return {};
  return kind === "metadata"
    ? { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET, OPTIONS", "Access-Control-Allow-Headers": "mcp-protocol-version, content-type", "Access-Control-Max-Age": "600" }
    : { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "content-type", "Access-Control-Max-Age": "600" };
}

/**
 * The scope a listed tool needs, or undefined for a name in no enabled table (a canonical or stage-2
 * name counts only while its flag is on). Own-property lookups only: a client-chosen name such as
 * "constructor" or "__proto__" is inherited from Object.prototype and is not a tool.
 */
/**
 * get_review (lib/remote-mcp-review.ts): one candidate's review and activation gate, served only while TAVONEL_REMOTE_MCP_REVIEW_STATUS
 * is exactly "true". A read under worlds:read; clearing a reason and activating stay a person's acts.
 */
export const remoteMcpReviewToolEnabled = (env: Env = process.env): boolean => env.TAVONEL_REMOTE_MCP_REVIEW_STATUS === "true";

export const remoteMcpToolScope = (name: string, canonical: boolean, stage2 = false, stage3 = false, env: Env = process.env): DeveloperScope | undefined =>
  (name === "discover_sources" && remoteMcpDiscoverEnabled(env) ? "documents:read" : undefined) ??
  (name === "propose_worlds" && remoteMcpProposeEnabled(env) ? "documents:read" : undefined) ??
  remoteMcpV2ToolScope(name, env) ?? (name === "get_review" && remoteMcpReviewToolEnabled(env) ? "worlds:read" : Object.hasOwn(REMOTE_MCP_TOOL_SCOPES, name) ? REMOTE_MCP_TOOL_SCOPES[name]
    : canonical && Object.hasOwn(REMOTE_MCP_CANONICAL_TOOL_SCOPES, name) ? REMOTE_MCP_CANONICAL_TOOL_SCOPES[name]
    : stage2 && Object.hasOwn(REMOTE_MCP_STAGE2_TOOL_SCOPES, name) ? REMOTE_MCP_STAGE2_TOOL_SCOPES[name]
    : stage3 && Object.hasOwn(REMOTE_MCP_STAGE3_TOOL_SCOPES, name) ? REMOTE_MCP_STAGE3_TOOL_SCOPES[name]
    : undefined);

/** discover_sources (lib/remote-mcp-discover.ts): listed and callable only while TAVONEL_REMOTE_MCP_DISCOVER is exactly "true". */
export const remoteMcpDiscoverEnabled = (env: Env = process.env): boolean => env.TAVONEL_REMOTE_MCP_DISCOVER === "true";

/**
 * propose_worlds (lib/remote-mcp-propose.ts) and the approval it links to (POST /api/approvals/proposal and its page): served only
 * while TAVONEL_REMOTE_MCP_PROPOSE is exactly "true". The tool reads; approving is a signed-in person's act.
 */
export const remoteMcpProposeEnabled = (env: Env = process.env): boolean => env.TAVONEL_REMOTE_MCP_PROPOSE === "true";

/** Which of the v2 tools (lib/remote-mcp-v2-tools.ts) this deployment serves: each only while its own flag is exactly "true". */
export const remoteMcpV2ToolFlags = (env: Env = process.env) => ({
  findWorlds: worldRouterEnabled(env as NodeJS.ProcessEnv),
  askAcrossWorlds: crossWorldAskEnabled(env as NodeJS.ProcessEnv),
  listCompileJobs: env.TAVONEL_REMOTE_MCP_COMPILE_JOB_LIST === "true",
});
function remoteMcpV2ToolScope(name: string, env: Env): DeveloperScope | undefined {
  const flags = remoteMcpV2ToolFlags(env);
  if (name === "find_worlds") return flags.findWorlds ? "collections:read" : undefined;
  if (name === "ask_across_worlds") return flags.askAcrossWorlds ? "ask:read" : undefined;
  if (name === "list_compile_jobs") return flags.listCompileJobs ? "collections:read" : undefined;
  return undefined;
}

/**
 * WO-MCP-LIST-AUTH: while exactly "true", tools/list with no bearer is a 401 with the RFC 9728
 * challenge instead of the static definitions. Off by default: the unauthenticated list carries no
 * customer data (see receipts/WO-MCP-LIST-AUTH/NOTES.md) and one host's behaviour on a 401 at
 * tools/list is not yet receipted. Any other value is off.
 */
export const remoteMcpListAuthRequired = (env: Env = process.env): boolean => env.TAVONEL_REMOTE_MCP_LIST_AUTH === "true";

/** The only scopes a remote MCP token may hold. A key holding anything else is refused. */
export const REMOTE_MCP_SCOPES: readonly DeveloperScope[] = [...new Set(Object.values(REMOTE_MCP_TOOL_SCOPES))].sort();

/**
 * W1-A1 canary cohort: TAVONEL_REMOTE_MCP_COHORT, one to REMOTE_MCP_COHORT_MAX exact workspace keys,
 * comma-separated. Every consent, every token issued and every authenticated call passes it, and so
 * does an Ask whose receipt mode is `on` (W1-A5).
 *
 * Its own variable, not the processing cohort's (review R1 M5): setting the processing cohort to a
 * canary of three would also narrow which workspaces may process sources. Unset, empty, malformed
 * or wider than the cap admits nobody -- the canary fails closed. Widening is a reviewed change.
 *
 * General availability (2026-11-09) is the one other value: exactly `all`, alone. It drops the
 * workspace list and nothing else. Consent still needs a signed-in member, the token still needs a
 * paid plan (or a trial, only with TAVONEL_TRIAL_AI_ACCESS_ENABLED and inside its bounds), and every
 * call still passes the /api/v1 route's own plan, scope, rate-limit and tenant checks. `all` beside
 * a workspace key, or any other spelling of it, is still a configuration error.
 */
export const REMOTE_MCP_COHORT_MAX = 3;
export const REMOTE_MCP_COHORT_ALL = "all";
const COHORT_WORKSPACE = /^pilot-[A-Za-z0-9]{1,16}$/;
export type RemoteMcpCohortRefusal = "REMOTE_MCP_COHORT_EXCLUDED" | "REMOTE_MCP_COHORT_CONFIG_INVALID";
export function remoteMcpCohortRefusal(workspaceKey: string, env: Env = process.env): RemoteMcpCohortRefusal | null {
  if (env.TAVONEL_REMOTE_MCP_COHORT === REMOTE_MCP_COHORT_ALL) return COHORT_WORKSPACE.test(workspaceKey) ? null : "REMOTE_MCP_COHORT_EXCLUDED";
  const ids = (env.TAVONEL_REMOTE_MCP_COHORT ?? "").split(",").map((id) => id.trim());
  if (ids.length > REMOTE_MCP_COHORT_MAX || !ids.every((id) => COHORT_WORKSPACE.test(id))) return "REMOTE_MCP_COHORT_CONFIG_INVALID";
  return ids.includes(workspaceKey) ? null : "REMOTE_MCP_COHORT_EXCLUDED";
}
/** Excluded is the caller's answer (403); a cohort that cannot be read is the server's (503). */
export const cohortRefusalStatus = (code: RemoteMcpCohortRefusal) => (code === "REMOTE_MCP_COHORT_EXCLUDED" ? 403 : 503);

export const REMOTE_MCP_CODE_TTL_SECONDS = 120;
export const REMOTE_MCP_TOKEN_TTL_SECONDS = 3600;

const HOST = /^[A-Za-z0-9.-]{1,253}(?::[0-9]{1,5})?$/;

/**
 * The origin the client actually addressed: issuer, resource and redirect `iss` must equal the URL
 * it discovered them from (RFC 8414 §3.3). On Vercel the forwarded host is the routed domain;
 * `next start` reports `localhost` in `request.url` whatever the client used, so the Host header
 * is read first and the URL is the fallback for a request that carries none (unit tests).
 */
export function requestOrigin(request: Request): string {
  const url = new URL(request.url);
  const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host");
  const forwarded = request.headers.get("x-forwarded-proto");
  const scheme = forwarded === "https" || forwarded === "http" ? forwarded : url.protocol.slice(0, -1);
  return host && HOST.test(host) ? `${scheme}://${host}` : url.origin;
}

export function remoteMcpUrls(origin: string) {
  return {
    issuer: origin,
    resource: `${origin}/api/mcp`,
    // RFC 9728 §3.1: the well-known segment goes between the host and the resource's path.
    resourceMetadata: `${origin}/.well-known/oauth-protected-resource/api/mcp`,
    authorization: `${origin}/oauth/authorize`,
    token: `${origin}/api/mcp/oauth/token`,
    registration: `${origin}/api/mcp/oauth/register`,
    revocation: `${origin}/api/mcp/oauth/revoke`,
  };
}

/* --------------------------------------------------------------- public DTOs */

/** RFC 9728 document. Public. */
export type RemoteMcpResourceMetadata = {
  resource: string;
  authorization_servers: string[];
  scopes_supported: DeveloperScope[];
  bearer_methods_supported: ["header"];
  resource_name: string;
};

/** RFC 8414 document. Public. */
export type RemoteMcpAuthorizationServerMetadata = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
  response_types_supported: ["code"];
  grant_types_supported: ["authorization_code"] | ["authorization_code", "refresh_token"];
  code_challenge_methods_supported: ["S256"];
  token_endpoint_auth_methods_supported: ["none"];
  /** offline_access is listed only while the refresh flag is on, the one case where it means anything (P1). */
  scopes_supported: Array<DeveloperScope | "offline_access">;
  authorization_response_iss_parameter_supported: true;
  /** Both only while TAVONEL_REMOTE_MCP_REVOCATION_ENABLED is on. */
  revocation_endpoint?: string;
  revocation_endpoint_auth_methods_supported?: ["none"];
  /** Only while TAVONEL_REMOTE_MCP_CIMD_ENABLED is on (P2). */
  client_id_metadata_document_supported?: true;
};

/** RFC 7591 response. Public: holds only what the client itself sent. */
export type RemoteMcpClientRegistration = {
  client_id: string;
  client_id_issued_at: number;
  client_name: string;
  redirect_uris: string[];
  grant_types: ["authorization_code"] | ["authorization_code", "refresh_token"];
  response_types: ["code"];
  token_endpoint_auth_method: "none";
};

/**
 * CIMD clients only (absent for a sealed client): the host of the client id's metadata URL, shown so the person can compare it with
 * where the token goes. A display, not a verification. Public: a host string and booleans, nothing else.
 */
export type CimdConsentHost = { clientIdHost?: string; hostMismatch?: boolean; localRedirect?: boolean };

/** What the consent screen shows. Public: no workspace, user or key identifier. */
export type RemoteMcpConsentView = {
  client: { name: string; redirectOrigin: string } & CimdConsentHost;
  scopes: DeveloperScope[];
  /** How long the connection lasts, said the way the refresh flag currently makes it true. */
  lifetime: string;
};

/** OAuth 2.1 token response. Public: the token and its lifetime, never the key id behind it. */
export type RemoteMcpTokenResponse = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  scope: string;
  /** Only with TAVONEL_REMOTE_MCP_REFRESH_ENABLED. Sealed; bound to the key behind access_token. */
  refresh_token?: string;
};

export function resourceMetadata(origin: string): RemoteMcpResourceMetadata {
  const urls = remoteMcpUrls(origin);
  return {
    resource: urls.resource,
    authorization_servers: [urls.issuer],
    scopes_supported: [...REMOTE_MCP_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "TAVONEL Compiled World (read-only)",
  };
}

export function authorizationServerMetadata(origin: string, env: Env = process.env): RemoteMcpAuthorizationServerMetadata {
  const urls = remoteMcpUrls(origin);
  return {
    issuer: urls.issuer,
    authorization_endpoint: urls.authorization,
    token_endpoint: urls.token,
    registration_endpoint: urls.registration,
    response_types_supported: ["code"],
    grant_types_supported: remoteMcpRefreshEnabled(env) ? ["authorization_code", "refresh_token"] : ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: remoteMcpRefreshEnabled(env) ? [...REMOTE_MCP_SCOPES, OFFLINE_ACCESS] : [...REMOTE_MCP_SCOPES],
    authorization_response_iss_parameter_supported: true,
    ...(remoteMcpRevocationEnabled(env) ? { revocation_endpoint: urls.revocation, revocation_endpoint_auth_methods_supported: ["none"] as ["none"] } : {}),
    ...(remoteMcpCimdEnabled(env) ? { client_id_metadata_document_supported: true as const } : {}),
  };
}

/* ------------------------------------------------------------ internal claims */

/** Internal. Sealed into the client id; only what the client registered. */
type ClientClaims = { v: 1; n: string; r: string[]; iat: number };

/** Internal. Sealed into the authorization code; never reaches the client in the clear. */
type CodeClaims = {
  v: 1;
  /** sha256 of the client id the code was issued to. */
  c: string;
  r: string;
  ch: string;
  s: DeveloperScope[];
  u: string;
  w: string;
  /** The workspace authorization revision at consent; the key RPC refuses a stale one. */
  a: number;
  exp: number;
  j: string;
  /** WO-MCP-3G: the World ids the person picked, sorted. Absent for a grant that names no World (today's behaviour). */
  wl?: string[];
};

/** Internal. Sealed into the refresh token; `k` is the live key it rotates. */
type RefreshClaims = Omit<CodeClaims, "r" | "ch"> & { k: string };

/* -------------------------------------------------------------------- sealing */

const REFRESH_PREFIX = "tvmcp_refresh_";
const CLIENT_PREFIX = "tvmcp_client_";
const CODE_PREFIX = "tvmcp_code_";
const SEALED = /^[A-Za-z0-9_-]{40,4096}$/;

/** Null when the secret is missing or short: every OAuth route then refuses, never improvises. */
export function remoteMcpSealingKey(env: Env = process.env): Buffer | null {
  const secret = env.TAVONEL_REMOTE_MCP_SIGNING_SECRET?.trim() ?? "";
  return secret.length >= 32 ? createHash("sha256").update(`tavonel-remote-mcp-v1\0${secret}`).digest() : null;
}

// AES-256-GCM, the purpose bound as additional data so a client id can never open as a code.
// WO-AGENT-OAUTH-1: the primitives below are exported, unchanged, for lib/agent-oauth.ts, which seals
// its own purposes ("agent-code") with the same key; a sealed value of one purpose never opens as another.
export function seal(purpose: string, claims: object, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(purpose));
  const body = Buffer.concat([cipher.update(JSON.stringify(claims), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

export function unseal(purpose: string, token: string, key: Buffer): Record<string, unknown> | null {
  if (!SEALED.test(token)) return null;
  try {
    const raw = Buffer.from(token, "base64url");
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(purpose));
    decipher.setAuthTag(raw.subarray(12, 28));
    const value: unknown = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export const sha256 = (value: string) => createHash("sha256").update(value).digest("base64url");

export function sameText(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/* ---------------------------------------------------------------- registration */

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * Cursor's desktop callback, the one private-use-scheme URI admitted. It is compared as a whole string: no
 * other `cursor:` URI, host, path, query or spelling passes, and no other custom scheme does. Its two other
 * callbacks (https://www.cursor.com/agents/mcp/oauth/callback, http://localhost:8787/callback) pass the
 * rule below. Any local app can claim the scheme; PKCE S256 keeps an intercepted code unredeemable.
 */
const CURSOR_REDIRECT_URI = "cursor://anysphere.cursor-mcp/oauth/callback";

/** https, http on a loopback host (RFC 8252 §7.3), or exactly Cursor's callback. No fragment, no userinfo. */
export function acceptableRedirectUri(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 512) return false;
  if (value === CURSOR_REDIRECT_URI) return true;
  let url: URL;
  try { url = new URL(value); } catch { return false; }
  if (url.hash || url.username || url.password) return false;
  return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
}

function clientName(value: unknown): string {
  // Self-asserted by whoever registered it, shown on a consent screen and in the key list.
  const name = typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim() : "";
  return name.slice(0, 48) || "Unnamed MCP client";
}

export function registerClient(
  body: unknown,
  key: Buffer,
  now = Date.now(),
  env: Env = process.env,
): { ok: true; registration: RemoteMcpClientRegistration } | { ok: false; error: string; error_description: string } {
  const input = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : null;
  if (!input) return { ok: false, error: "invalid_client_metadata", error_description: "The registration body is not a JSON object." };
  const uris = input.redirect_uris;
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > 5 || !uris.every(acceptableRedirectUri)) {
    return { ok: false, error: "invalid_redirect_uri", error_description: "One to five redirect URIs, each https, http on a loopback host, or Cursor's callback, with no fragment." };
  }
  if (input.token_endpoint_auth_method !== undefined && input.token_endpoint_auth_method !== "none") {
    return { ok: false, error: "invalid_client_metadata", error_description: "Only public clients (token_endpoint_auth_method none) are registered." };
  }
  if (input.response_types !== undefined && !(Array.isArray(input.response_types) && input.response_types.every((type) => type === "code"))) {
    return { ok: false, error: "invalid_client_metadata", error_description: "Only the code response type is supported." };
  }
  const claims: ClientClaims = { v: 1, n: clientName(input.client_name), r: [...new Set(uris as string[])], iat: Math.floor(now / 1000) };
  return {
    ok: true,
    registration: {
      client_id: `${CLIENT_PREFIX}${seal("client", claims, key)}`,
      client_id_issued_at: claims.iat,
      client_name: claims.n,
      redirect_uris: claims.r,
      // RFC 7591 §3.2.1: the server answers with the values it will actually use.
      grant_types: remoteMcpRefreshEnabled(env) ? ["authorization_code", "refresh_token"] : ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
  };
}

/** Not a scope that is granted: a client asking for it is asking for a refresh token, which the token endpoint issues on the refresh flag alone. */
export const OFFLINE_ACCESS = "offline_access" as const;

/**
 * P3 (RFC 8252 section 7.3): a native client's loopback redirect carries a port chosen at run time, so a
 * registered `http://127.0.0.1/cb` (or with any port) admits `http://127.0.0.1:<any port>/cb`. Scheme,
 * host, path and query still match exactly, `127.0.0.1` never stands in for `localhost`, and every
 * other redirect URI -- https or not -- is an exact match. The requested URI must itself be acceptable.
 */
export function redirectMatches(registered: readonly string[], requested: string): boolean {
  if (!acceptableRedirectUri(requested)) return false;
  if (registered.includes(requested)) return true;
  const want = new URL(requested);
  if (want.protocol !== "http:" || !LOOPBACK.has(want.hostname)) return false;
  return registered.some((entry) => {
    const have = new URL(entry);
    return have.protocol === "http:" && have.hostname === want.hostname && have.pathname === want.pathname && have.search === want.search;
  });
}

/**
 * P2: before the synchronous checks below, fetch (or reuse) the metadata document of an https client
 * id, so openClient can read it from the cache. A no-op for a sealed client id, and for every client id
 * while TAVONEL_REMOTE_MCP_CIMD_ENABLED is off. Returns the refusal code, or null.
 */
/** The caller bucket for the CIMD fetch limiter: a hash of the first forwarded address (the edge sets it), never the address itself. */
/** What a client may be told to wait after a CIMD refusal: the limiter window is a minute, an unavailable limiter is retried sooner. */
export const cimdRetryAfterSeconds = (code: CimdFailure) => (code === "CIMD_LIMITER_UNAVAILABLE" ? 30 : 60);
export const cimdSource = (request: Request) => createHash("sha256").update(`cimd-${(request.headers.get("x-forwarded-for") ?? "").split(",")[0]!.trim()}`).digest("hex").slice(0, 16);

export async function prefetchCimdClient(clientId: unknown, env: Env = process.env, source?: string): Promise<CimdFailure | null> {
  if (!remoteMcpCimdEnabled(env) || parseCimdClientId(clientId) === null) return null;
  // WO-MCP-3H: with the durable limiter on, a document that has to be fetched is counted in the shared store first (a cached one costs nothing).
  // A store that cannot count refuses: this is the one unauthenticated outbound request, so the limiter fails closed.
  if (remoteMcpDurableLimiterEnabled(env) && cachedCimdClient(clientId as string) === null) {
    const verdict = await checkPublicSurfaceLimit({ surface: "cimd", source: source ?? "unknown" }, env);
    if (!verdict.allowed) return verdict.reason === "unavailable" ? "CIMD_LIMITER_UNAVAILABLE" : "CIMD_RATE_LIMITED";
  }
  const resolved = await resolveCimdClient(clientId as string, { acceptable: acceptableRedirectUri, clean: clientName, source });
  return resolved.ok ? null : resolved.code;
}

export function openClient(clientId: unknown, key: Buffer): ClientClaims | null {
  if (typeof clientId === "string" && remoteMcpCimdEnabled() && parseCimdClientId(clientId) !== null) {
    const cimd = cachedCimdClient(clientId);
    return cimd ? { v: 1, n: cimd.name, r: cimd.redirectUris, iat: 0 } : null;
  }
  if (typeof clientId !== "string" || !clientId.startsWith(CLIENT_PREFIX)) return null;
  const claims = unseal("client", clientId.slice(CLIENT_PREFIX.length), key);
  if (!claims || claims.v !== 1 || typeof claims.n !== "string" || !Array.isArray(claims.r) || !claims.r.every(acceptableRedirectUri)) return null;
  return claims as ClientClaims;
}

/* --------------------------------------------------------- authorization step */

export type AuthorizationParameters = Partial<Record<
  "response_type" | "client_id" | "redirect_uri" | "code_challenge" | "code_challenge_method" | "state" | "scope" | "resource",
  string
>>;

type ValidRequest = { clientId: string; client: ClientClaims; redirectUri: string; codeChallenge: string; scopes: DeveloperScope[]; state: string | null };

export type AuthorizationCheck =
  | { ok: true; request: ValidRequest; view: RemoteMcpConsentView }
  /** The client or its redirect URI did not verify: never redirect, say so on the page. */
  | { ok: false; redirectTo: null; error: string; description: string }
  /** The client verified and the request did not: OAuth sends the error back to the client. */
  | { ok: false; redirectTo: string; error: string; description: string };

const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
export const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

export function redirectWith(redirectUri: string, origin: string, params: Record<string, string | null>) {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(params)) if (value !== null) url.searchParams.set(name, value);
  // RFC 9207: name the issuer so a client talking to several servers can tell responses apart.
  url.searchParams.set("iss", remoteMcpUrls(origin).issuer);
  return url.toString();
}

/** What the consent screen names. A custom scheme has the opaque origin "null", so it is shown as scheme and host. */
function redirectOrigin(redirectUri: string) {
  const url = new URL(redirectUri);
  return url.origin === "null" ? `${url.protocol}//${url.host}` : url.origin;
}

const sameResource = (value: string, origin: string) => value.replace(/\/$/, "") === remoteMcpUrls(origin).resource;

/** Flag off: the one-hour sentence, verbatim. Flag on: renewal and the real refresh window, read from the constant the token endpoint uses. */
export function consentLifetime(env: Env = process.env): string {
  if (!remoteMcpRefreshEnabled(env)) return "The token is bound to this workspace and expires after an hour. Revoke it under Workspace › Developers.";
  return `The connection is bound to this workspace. It renews automatically while it is used, lasts up to ${REMOTE_MCP_REFRESH_TTL_SECONDS / 86400} days without use, and can be revoked at any time under Workspace › Developers.`;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

/**
 * Exact hostname comparison. shortcut: no subdomain policy (app.example.com vs api.example.com is a mismatch), an open product
 * decision. A loopback redirect is "local redirect", never a mismatch. An unparseable redirect URI is a mismatch (fail closed).
 */
export function cimdConsentHost(clientId: unknown, redirectUri: string): CimdConsentHost {
  const cimd = parseCimdClientId(clientId);
  if (cimd === null) return {};
  let redirectHost: string;
  try { redirectHost = new URL(redirectUri).hostname; } catch { return { clientIdHost: cimd.host, hostMismatch: true }; }
  if (LOOPBACK_HOSTS.has(redirectHost)) return { clientIdHost: cimd.host, localRedirect: true };
  return redirectHost === cimd.hostname ? { clientIdHost: cimd.host } : { clientIdHost: cimd.host, hostMismatch: true };
}

export function checkAuthorizationRequest(params: AuthorizationParameters, key: Buffer, origin: string, env: Env = process.env): AuthorizationCheck {
  const client = openClient(params.client_id, key);
  if (!client) return { ok: false, redirectTo: null, error: "invalid_client", description: "This client is not registered with this server." };
  const redirectUri = params.redirect_uri ?? "";
  if (!redirectMatches(client.r, redirectUri)) {
    return { ok: false, redirectTo: null, error: "invalid_request", description: "The redirect URI is not one this client registered." };
  }
  const state = typeof params.state === "string" && params.state.length > 0 ? params.state : null;
  // NB5: a longer state is refused, never cut -- a cut one fails the client's own CSRF check. An error
  // sent back must carry the state it was sent (RFC 6749 §4.1.2.1), which this one cannot, so the
  // refusal stays on the page (re-review N1).
  if (state !== null && state.length > 512) {
    return { ok: false, redirectTo: null, error: "invalid_request", description: "The state parameter is longer than 512 characters." };
  }
  const refuse = (error: string, description: string): AuthorizationCheck => ({
    ok: false,
    redirectTo: redirectWith(redirectUri, origin, { error, error_description: description, state }),
    error,
    description,
  });
  if (params.response_type !== "code") return refuse("unsupported_response_type", "Only response_type=code is supported.");
  if (params.code_challenge_method !== "S256" || !PKCE_CHALLENGE.test(params.code_challenge ?? "")) {
    return refuse("invalid_request", "PKCE with code_challenge_method=S256 is required.");
  }
  if (params.resource !== undefined && !sameResource(params.resource, origin)) {
    return refuse("invalid_target", "The resource is not this server's MCP endpoint.");
  }
  // P1: offline_access is accepted and ignored here -- it grants no read scope; asking for it alone asks for the default set.
  const requested = (params.scope ?? "").split(" ").filter((scope) => scope !== "" && scope !== OFFLINE_ACCESS);
  if (requested.some((scope) => !(REMOTE_MCP_SCOPES as readonly string[]).includes(scope))) {
    return refuse("invalid_scope", "Only the read-only MCP scopes can be granted.");
  }
  const scopes = requested.length > 0 ? [...new Set(requested)].sort() as DeveloperScope[] : [...REMOTE_MCP_SCOPES];
  return {
    ok: true,
    request: { clientId: params.client_id!, client, redirectUri, codeChallenge: params.code_challenge!, scopes, state },
    view: { client: { name: client.n, redirectOrigin: redirectOrigin(redirectUri), ...cimdConsentHost(params.client_id, redirectUri) }, scopes, lifetime: consentLifetime(env) },
  };
}

export function denialRedirect(request: ValidRequest, origin: string) {
  return redirectWith(request.redirectUri, origin, { error: "access_denied", error_description: "The workspace member declined.", state: request.state });
}

export function issueAuthorizationCode(
  request: ValidRequest,
  principal: { userId: string; workspaceKey: string; authorizationRevision: number },
  key: Buffer,
  origin: string,
  now = Date.now(),
  worldIds?: string[],
) {
  const claims: CodeClaims = {
    v: 1,
    c: sha256(request.clientId),
    r: request.redirectUri,
    ch: request.codeChallenge,
    s: request.scopes,
    u: principal.userId,
    w: principal.workspaceKey,
    a: principal.authorizationRevision,
    exp: Math.floor(now / 1000) + REMOTE_MCP_CODE_TTL_SECONDS,
    j: randomBytes(16).toString("base64url"),
    ...(worldIds ? { wl: worldIds } : {}),
  };
  return redirectWith(request.redirectUri, origin, { code: `${CODE_PREFIX}${seal("code", claims, key)}`, state: request.state });
}

/* ----------------------------------------------------------------- token step */

export type TokenGrant = {
  /** Internal: the identity the key is minted for. */
  userId: string;
  workspaceKey: string;
  authorizationRevision: number;
  scopes: DeveloperScope[];
  clientName: string;
  /** The registered client id (sealed); its hash tags the key so a reconnect replaces its own key. */
  clientId: string;
  /** The code's single-use marker, written into the key name. */
  codeId: string;
  /** WO-MCP-3G: the Worlds this grant names. Absent: the grant names none and the token reads the whole workspace, as before. */
  worldIds?: string[];
};

export type TokenCheck = { ok: true; grant: TokenGrant; refreshKeyId?: string } | { ok: false; status: 400 | 401; error: string; error_description: string };

export function checkTokenRequest(form: URLSearchParams, key: Buffer, origin: string, now = Date.now()): TokenCheck {
  const bad = (error: string, error_description: string, status: 400 | 401 = 400): TokenCheck => ({ ok: false, status, error, error_description });
  if (form.get("grant_type") !== "authorization_code") return bad("unsupported_grant_type", "Only authorization_code is supported.");
  const clientId = form.get("client_id") ?? "";
  const client = openClient(clientId, key);
  if (!client) return bad("invalid_client", "The client is not registered with this server.", 401);
  const code = form.get("code") ?? "";
  const claims = code.startsWith(CODE_PREFIX) ? unseal("code", code.slice(CODE_PREFIX.length), key) : null;
  if (!claims || claims.v !== 1 || typeof claims.exp !== "number" || typeof claims.ch !== "string" || typeof claims.c !== "string"
    || typeof claims.r !== "string" || typeof claims.u !== "string" || typeof claims.w !== "string" || typeof claims.j !== "string"
    || !Number.isSafeInteger(claims.a) || !Array.isArray(claims.s)) {
    return bad("invalid_grant", "The authorization code is not valid.");
  }
  if (claims.exp <= Math.floor(now / 1000)) return bad("invalid_grant", "The authorization code has expired.");
  if (!sameText(claims.c, sha256(clientId))) return bad("invalid_grant", "The authorization code was issued to another client.");
  const redirectUri = form.get("redirect_uri");
  if (redirectUri !== null && redirectUri !== claims.r) return bad("invalid_grant", "The redirect URI does not match the authorization request.");
  const resource = form.get("resource");
  if (resource !== null && !sameResource(resource, origin)) return bad("invalid_target", "The resource is not this server's MCP endpoint.");
  const verifier = form.get("code_verifier") ?? "";
  if (!PKCE_VERIFIER.test(verifier) || !sameText(sha256(verifier), claims.ch)) return bad("invalid_grant", "The PKCE verifier does not match.");
  const scopes = (claims.s as unknown[]).filter((scope): scope is DeveloperScope => (REMOTE_MCP_SCOPES as readonly unknown[]).includes(scope));
  if (scopes.length !== claims.s.length || scopes.length === 0) return bad("invalid_grant", "The authorization code carries a scope this server does not grant.");
  const worldIds = claims.wl === undefined ? undefined : parseWorldIds(claims.wl);
  if (worldIds === null) return bad("invalid_grant", "The authorization code carries an invalid World set.");
  return {
    ok: true,
    grant: { userId: claims.u, workspaceKey: claims.w, authorizationRevision: Number(claims.a), scopes, clientName: client.n, clientId, codeId: claims.j, ...(worldIds ? { worldIds } : {}) },
  };
}

/** The refresh token for the key `keyId` just minted for `grant`; rotates with it. */
export function issueRefreshToken(grant: TokenGrant, keyId: string, key: Buffer, now = Date.now()): string {
  const claims: RefreshClaims = {
    v: 1, c: sha256(grant.clientId), s: grant.scopes, u: grant.userId, w: grant.workspaceKey,
    a: grant.authorizationRevision, exp: Math.floor(now / 1000) + REMOTE_MCP_REFRESH_TTL_SECONDS, j: grant.codeId, k: keyId,
    ...(grant.worldIds ? { wl: grant.worldIds } : {}),
  };
  return `${REFRESH_PREFIX}${seal("refresh", claims, key)}`;
}

/** grant_type=refresh_token: the sealed token, the client and the scope. Key state is the route's check. */
export function checkRefreshRequest(form: URLSearchParams, key: Buffer, now = Date.now()): TokenCheck {
  const bad = (error: string, error_description: string, status: 400 | 401 = 400): TokenCheck => ({ ok: false, status, error, error_description });
  const clientId = form.get("client_id") ?? "";
  const client = openClient(clientId, key);
  if (!client) return bad("invalid_client", "The client is not registered with this server.", 401);
  const token = form.get("refresh_token") ?? "";
  const claims = token.startsWith(REFRESH_PREFIX) ? unseal("refresh", token.slice(REFRESH_PREFIX.length), key) : null;
  if (!claims || claims.v !== 1 || typeof claims.exp !== "number" || typeof claims.c !== "string" || typeof claims.u !== "string"
    || typeof claims.w !== "string" || typeof claims.j !== "string" || typeof claims.k !== "string"
    || !Number.isSafeInteger(claims.a) || !Array.isArray(claims.s)) {
    return bad("invalid_grant", "The refresh token is not valid.");
  }
  if (claims.exp <= Math.floor(now / 1000)) return bad("invalid_grant", "The refresh token has expired.");
  if (!sameText(claims.c, sha256(clientId))) return bad("invalid_grant", "The refresh token was issued to another client.");
  const sealed = (claims.s as unknown[]).filter((scope): scope is DeveloperScope => (REMOTE_MCP_SCOPES as readonly unknown[]).includes(scope));
  if (sealed.length !== claims.s.length || sealed.length === 0) return bad("invalid_grant", "The refresh token carries a scope this server does not grant.");
  const requested = form.get("scope");
  const asked = requested === null ? [] : requested.split(" ").filter((scope) => scope !== "" && scope !== OFFLINE_ACCESS);
  const scopes = requested === null || (asked.length === 0 && requested.trim() === OFFLINE_ACCESS) ? sealed : asked as DeveloperScope[];
  if (scopes.length === 0 || !scopes.every((scope) => sealed.includes(scope))) return bad("invalid_scope", "The requested scope exceeds the granted scope.");
  const worldIds = claims.wl === undefined ? undefined : parseWorldIds(claims.wl);
  if (worldIds === null) return bad("invalid_grant", "The refresh token carries an invalid World set.");
  return {
    ok: true,
    refreshKeyId: claims.k,
    grant: { userId: claims.u, workspaceKey: claims.w, authorizationRevision: Number(claims.a), scopes: [...new Set(scopes)], clientName: client.n, clientId, codeId: claims.j, ...(worldIds ? { worldIds } : {}) },
  };
}

/**
 * The grant behind a refresh token presented for revocation: null for anything this server did not seal as one, an expired
 * one, or one sealed to another client. No registration lookup: the sealed client hash is the binding.
 */
export function openRefreshForRevocation(token: string, clientId: string, key: Buffer, now = Date.now()) {
  const claims = token.startsWith(REFRESH_PREFIX) ? unseal("refresh", token.slice(REFRESH_PREFIX.length), key) : null;
  if (!claims || claims.v !== 1 || typeof claims.exp !== "number" || typeof claims.c !== "string" || typeof claims.u !== "string"
    || typeof claims.w !== "string" || typeof claims.j !== "string" || typeof claims.k !== "string" || !Number.isSafeInteger(claims.a)) return null;
  if (claims.exp <= Math.floor(now / 1000) || !sameText(claims.c, sha256(clientId))) return null;
  return { userId: claims.u, workspaceKey: claims.w, authorizationRevision: Number(claims.a), codeId: claims.j, keyId: claims.k };
}

/**
 * Every key the remote MCP mints is named `MCP: ...`, so a member recognises it under Developers, and
 * new hand-made keys may not take the prefix (the create and rotate routes refuse it). The name is a
 * label only: which rows are MCP keys -- listed apart, revoked in bulk -- is their stored token_kind
 * (lib/developer-store.ts, review R2 N1), so a legacy hand-made key named "MCP: ..." stays manual.
 * Among MCP-kind rows the name carries the client's tag and the code id: the tag is how a reconnect
 * replaces its own earlier key, the code id how a second redemption of one code is recognised.
 */
export const REMOTE_MCP_KEY_NAME_PREFIX = "MCP: ";
export const reservedKeyName = (name: string) => name.trim().toUpperCase().startsWith("MCP:");
export const clientTag = (clientId: string) => createHash("sha256").update(clientId).digest("hex").slice(0, 12);
export const keyNameFor = (grant: TokenGrant) => `${REMOTE_MCP_KEY_NAME_PREFIX}${grant.clientName} ~${clientTag(grant.clientId)} #${grant.codeId}`;
export const codeIdMarker = (codeId: string) => ` #${codeId}`;

/* ------------------------------------------------------------- bearer at /mcp */

export type BearerCheck =
  | { kind: "anonymous" }
  | { kind: "principal"; token: string; scopes: readonly DeveloperScope[]; workspaceKey: string; userId: string; authorizationRevision: number; keyId: string; worldLimited: boolean }
  | { kind: "rejected"; description: string };

/**
 * Authenticates the bearer without spending a rate-limit unit; the route a tool reaches spends it.
 *
 * Absent: anonymous, which may initialize and list tools (exactly what the stdio bridge answers
 * with no key) and nothing else. Present: it must be a live developer key holding only read-only
 * MCP scopes. A key that can write is refused here even though no tool would use the write, so a
 * remote MCP credential is read-only by construction rather than by the tool list alone.
 */
export async function checkBearer(authorization: string | null): Promise<BearerCheck> {
  if (authorization === null || authorization === "") return { kind: "anonymous" };
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!token.startsWith("tvnl_live_") && !token.startsWith("tvnl_mcp_")) return { kind: "rejected", description: "The bearer is not a TAVONEL access token." };
  const authenticated = await authenticateDeveloperApiKey(token);
  if (!authenticated.ok) {
    return { kind: "rejected", description: authenticated.code === "API_KEY_EXPIRED" ? "The access token has expired." : "The access token is not valid." };
  }
  const scopes = authenticated.principal.scopes;
  if (scopes.some((scope) => !(REMOTE_MCP_SCOPES as readonly string[]).includes(scope))) {
    return { kind: "rejected", description: "The access token holds a scope outside the read-only MCP scopes, and the remote MCP endpoint accepts only those." };
  }
  return { kind: "principal", token, scopes, workspaceKey: authenticated.principal.workspaceKey, userId: authenticated.principal.userId, authorizationRevision: authenticated.principal.authorizationRevision, keyId: authenticated.principal.keyId, worldLimited: "worldLimited" in authenticated.principal && authenticated.principal.worldLimited === true };
}

/* ------------------------------------------------------------------- telemetry */

/** The tool's name when a tool is served under the current flags (the nine, plus the canonical, stage-2 and stage-3 names only while their flag is on), else "unknown": a client-chosen string never reaches a log, and the limiter buckets a name the server does not list with every other unknown name. */
export const remoteMcpToolLabel = (name: string | null, env: Env = process.env) =>
  (name !== null && remoteMcpToolScope(name, remoteMcpCanonicalToolsEnabled(env), remoteMcpStage2ToolsEnabled(env), remoteMcpStage3ToolsEnabled(env)) !== undefined ? name : "unknown");

const CODE = /^[A-Z][A-Z0-9_]{2,63}/;
/**
 * The constant code a refusal or a failed tool result leads with -- for the bridge's
 * `API_ERROR_404: WORLD_NOT_FOUND`, the API's own code after the status -- else TOOL_FAILED.
 * Only `[A-Z0-9_]` survives, so no message text, id or question can ride along.
 */
export function toolFailureCode(text: unknown): string {
  if (typeof text !== "string") return "TOOL_FAILED";
  const api = /^API_ERROR_[0-9]{3}: ([A-Z][A-Z0-9_]{2,63})/.exec(text);
  return api?.[1] ?? CODE.exec(text)?.[0] ?? "TOOL_FAILED";
}

export const REMOTE_MCP_SLI_SCHEMA = "tavonel.remote_mcp_sli.v1" as const;
/**
 * `status` is the HTTP status of the POST. `upstreamStatus` is the worst status among the /api/v1
 * routes the call dispatched to in-process (null when it reached none): a tool failure travels
 * inside a 200 JSON-RPC result, so an SLI that read the HTTP status alone would never see a 5xx
 * from the routes behind the tools.
 */
export type RemoteMcpSliRecord = { sli: typeof REMOTE_MCP_SLI_SCHEMA; method: string; tool: string | null; status: number; upstreamStatus: number | null; durationMs: number };


/** One structured line per /api/mcp POST on the server log (the funnel's sink, read by the log drain). */
export function recordRemoteMcpSli(input: { method: string | null; tool: string | null; status: number; upstreamStatus?: number | null; durationMs: number }) {
  const method = input.method !== null && /^[a-z/]{1,40}$/.test(input.method) ? input.method : "unknown";
  const record: RemoteMcpSliRecord = {
    sli: REMOTE_MCP_SLI_SCHEMA,
    method,
    tool: method === "tools/call" ? remoteMcpToolLabel(input.tool) : null,
    status: input.status,
    upstreamStatus: input.upstreamStatus ?? null,
    durationMs: Math.round(input.durationMs * 10) / 10,
  };
  try { console.info(JSON.stringify(record)); } catch { /* telemetry never breaks an answer */ }
}

/*
  WO-MCP-STAGES: one audit line per /api/mcp POST (blueprint section 2.2 item 3 and the V21.6 gateway
  contract: distinguish unauthenticated, forbidden, non-existent, revoked and rate-limited in the
  server log, with redacted ids, and no prompt, document or secret content).

  What a line holds: the schema, a request id minted here, the JSON-RPC method, the tool's name from
  the closed tables (else "unknown"), the HTTP status, an outcome from the closed set below, the
  constant code, and `workspaceRef` -- the first 12 hex characters of sha256(workspace key), so two
  lines of one workspace correlate and the key itself never reaches a log. It never holds a token, a
  collection or evidence id, a query, an argument or a result.
*/
export const REMOTE_MCP_AUDIT_SCHEMA = "tavonel.remote_mcp_audit.v1" as const;
export type RemoteMcpAuditOutcome =
  | "ok" | "tool_error" | "unauthenticated" | "token_expired" | "token_invalid" | "forbidden_scope" | "forbidden_cohort"
  | "origin_refused" | "not_found" | "rate_limited" | "invalid_request" | "too_large" | "upstream_error" | "not_configured";

/**
 * `rpcCode` is the constant code of a JSON-RPC error (the route's refusals); `toolText` is the first
 * text of a failed tool result (the bridge's `API_ERROR_<status>: CODE`, `INPUT_INVALID: ...`).
 * A tool result that is not an error is "ok" whatever it says.
 */
export function remoteMcpAuditOutcome(input: { status: number; rpcCode?: string | null; tokenExpired?: boolean; toolFailed?: boolean; toolText?: unknown }): RemoteMcpAuditOutcome {
  const { status, rpcCode } = input;
  if (rpcCode) {
    if (rpcCode === "AUTH_REQUIRED") return "unauthenticated";
    if (rpcCode === "AUTH_INVALID") return input.tokenExpired ? "token_expired" : "token_invalid";
    if (rpcCode === "API_SCOPE_REQUIRED") return "forbidden_scope";
    if (rpcCode === "REMOTE_MCP_COHORT_EXCLUDED") return "forbidden_cohort";
    if (rpcCode === "REMOTE_MCP_COHORT_CONFIG_INVALID" || rpcCode === "REMOTE_MCP_NOT_CONFIGURED") return "not_configured";
    if (rpcCode === "MCP_ORIGIN_REFUSED") return "origin_refused";
    if (rpcCode === "RATE_LIMIT") return "rate_limited";
    if (rpcCode === "NOT_FOUND") return "not_found";
    if (rpcCode === "RETRYABLE") return "upstream_error";
    if (rpcCode === "REQUEST_TOO_LARGE" || status === 413) return "too_large";
    // Any other JSON-RPC error (an unknown method, a parse error) is the caller's malformed request, even inside a 200.
    if (status < 400) return "invalid_request";
  }
  if (status === 413) return "too_large";
  if (status >= 500) return "upstream_error";
  if (status >= 400) return status === 401 ? "unauthenticated" : status === 403 ? "forbidden_scope" : "invalid_request";
  if (!input.toolFailed) return "ok";
  const text = typeof input.toolText === "string" ? input.toolText : "";
  const upstream = /^API_ERROR_([0-9]{3})/.exec(text)?.[1];
  if (upstream === "429") return "rate_limited";
  if (upstream === "404") return "not_found";
  if (upstream === "401") return "unauthenticated";
  if (upstream === "403") return "forbidden_scope";
  if (upstream !== undefined && Number(upstream) >= 500) return "upstream_error";
  if (/^NOT_FOUND\b/.test(text)) return "not_found";
  return "tool_error";
}

export type RemoteMcpAuditRecord = {
  audit: typeof REMOTE_MCP_AUDIT_SCHEMA; requestId: string; method: string; tool: string | null; status: number;
  outcome: RemoteMcpAuditOutcome; code: string | null; workspaceRef: string | null;
};

/** Redacted, correlatable workspace reference; null for a caller with no verified workspace. */
export const remoteMcpWorkspaceRef = (workspaceKey: string | null) => (workspaceKey === null ? null : createHash("sha256").update(`audit\0${workspaceKey}`).digest("hex").slice(0, 12));

export function recordRemoteMcpAudit(input: { requestId: string; method: string | null; tool: string | null; status: number; outcome: RemoteMcpAuditOutcome; code: string | null; workspaceKey: string | null }): RemoteMcpAuditRecord {
  const method = input.method !== null && /^[a-z/]{1,40}$/.test(input.method) ? input.method : "unknown";
  const record: RemoteMcpAuditRecord = {
    audit: REMOTE_MCP_AUDIT_SCHEMA,
    requestId: input.requestId,
    method,
    tool: method === "tools/call" ? remoteMcpToolLabel(input.tool) : null,
    status: input.status,
    outcome: input.outcome,
    // Only [A-Z0-9_]: no message text, id or question can ride along.
    code: input.code !== null && /^[A-Z][A-Z0-9_]{2,63}$/.test(input.code) ? input.code : null,
    workspaceRef: remoteMcpWorkspaceRef(input.workspaceKey),
  };
  try { console.info(JSON.stringify(record)); } catch { /* an audit line never breaks an answer */ }
  return record;
}

/**
 * p50/p95 latency and the 5xx ratio over SLI lines. The denominator is every call recorded --
 * refusals included -- and is returned beside the ratio, never without it. A call is a 5xx when
 * the POST was, or when the route its tool reached was (`upstreamStatus`); `http5xx` counts the
 * first kind alone. Nearest-rank percentiles; null when there are no calls rather than a zero
 * that reads as a measurement.
 */
export function summarizeRemoteMcpSli(records: readonly (Pick<RemoteMcpSliRecord, "status" | "durationMs"> & { upstreamStatus?: number | null })[]) {
  const calls = records.length;
  const sorted = records.map((record) => record.durationMs).sort((a, b) => a - b);
  const rank = (p: number) => (calls === 0 ? null : sorted[Math.max(0, Math.ceil(p * calls) - 1)]!);
  const http5xx = records.filter((record) => record.status >= 500).length;
  const server5xx = records.filter((record) => record.status >= 500 || (record.upstreamStatus ?? 0) >= 500).length;
  return { calls, p50Ms: rank(0.5), p95Ms: rank(0.95), http5xx, server5xx, server5xxRatio: calls === 0 ? null : server5xx / calls };
}

/** RFC 6750 §3 challenge, with the RFC 9728 pointer MCP clients start discovery from. */
export function bearerChallenge(origin: string, error?: { error: string; description: string; scope?: string }) {
  const parts = [`resource_metadata="${remoteMcpUrls(origin).resourceMetadata}"`];
  if (error) {
    parts.push(`error="${error.error}"`, `error_description="${error.description.replace(/"/g, "'")}"`);
    if (error.scope) parts.push(`scope="${error.scope}"`);
  }
  return `Bearer ${parts.join(", ")}`;
}
