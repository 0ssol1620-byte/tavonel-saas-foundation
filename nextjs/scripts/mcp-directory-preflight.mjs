#!/usr/bin/env node
/*
  WO-MCP-DIRECTORY: the technical half of both directories' requirements, checked against a live server.

    node scripts/mcp-directory-preflight.mjs [https://tavonel.com] [--json]

  Read-only and credential-free: GET metadata, one unauthenticated `initialize`, one `tools/list`, one
  unauthenticated `tools/call` (which must be refused), a CORS-less OPTIONS/GET probe. It never sends a token,
  never registers a client, never writes. Exit 0 when no check failed (warnings allowed), 1 otherwise.

  Requirement ids (O = OpenAI, A = Anthropic) are those of receipts/WO-MCP-LISTING-1/CHECKLIST.md, re-fetched
  2026-11-30 in receipts/WO-MCP-DIRECTORY/SOURCES.md. A check that cannot be settled without credentials or a
  vendor portal is reported as `manual`, never as a pass.
*/
import { fileURLToPath } from "node:url";

const SCOPES = ["ask:read", "collections:download", "collections:read", "documents:read", "worlds:read"];
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

const result = (id, req, status, detail) => ({ id, req, status, detail });
const pass = (id, req, detail) => result(id, req, "pass", detail);
const fail = (id, req, detail) => result(id, req, "FAIL", detail);
const warn = (id, req, detail) => result(id, req, "warn", detail);
const manual = (id, req, detail) => result(id, req, "manual", detail);

/** Authorization-server metadata (RFC 8414) against O7 and A3-A6. */
export function checkAuthServerMetadata(meta, origin) {
  const out = [];
  if (!meta || typeof meta !== "object") return [fail("as.metadata", "O7 A3", "authorization server metadata is not a JSON object")];
  out.push(meta.issuer === origin ? pass("as.issuer", "O7", `issuer ${meta.issuer}`) : fail("as.issuer", "O7", `issuer ${meta.issuer} is not ${origin}`));
  for (const field of ["authorization_endpoint", "token_endpoint", "registration_endpoint"]) {
    const value = meta[field];
    out.push(typeof value === "string" && value.startsWith("https://") ? pass(`as.${field}`, "O7 A4", value) : fail(`as.${field}`, "O7 A4", `${field} missing or not https`));
  }
  const methods = meta.code_challenge_methods_supported;
  out.push(Array.isArray(methods) && methods.includes("S256") ? pass("as.pkce", "O7 A5", "S256 advertised") : fail("as.pkce", "O7 A5", "code_challenge_methods_supported lacks S256"));
  const grants = meta.grant_types_supported ?? [];
  out.push(grants.includes("authorization_code") ? pass("as.grant.code", "O7", "authorization_code") : fail("as.grant.code", "O7", "authorization_code not advertised"));
  out.push(grants.includes("refresh_token") ? pass("as.grant.refresh", "O10 A6", "refresh_token advertised") : fail("as.grant.refresh", "O10 A6", "refresh_token not advertised: ChatGPT may lose access after the first token expires"));
  out.push((meta.token_endpoint_auth_methods_supported ?? []).includes("none") ? pass("as.public-client", "A4", "token auth method none (public client)") : fail("as.public-client", "A4", "'none' not listed"));
  out.push(meta.authorization_response_iss_parameter_supported === true ? pass("as.iss-param", "O8", "RFC 9207 iss parameter supported") : warn("as.iss-param", "O8", "iss parameter not advertised: ChatGPT would use the per-connection callback URI"));
  out.push(Array.isArray(meta.scopes_supported) && SCOPES.every((scope) => meta.scopes_supported.includes(scope)) ? pass("as.scopes", "A5", meta.scopes_supported.join(" ")) : fail("as.scopes", "A5", "scopes_supported is missing a documented scope"));
  out.push((meta.scopes_supported ?? []).includes("offline_access")
    ? pass("as.offline_access", "A5", "offline_access listed")
    : warn("as.offline_access", "A5", "offline_access not in scopes_supported: Claude appends it only when listed. The token endpoint issues a refresh token whenever the flag is on, whatever scope was asked (token/route.ts:186), so this is optional hardening, settled by the >1h re-check (proposal P1 in NOTES.md)"));
  out.push(meta.client_id_metadata_document_supported === true
    ? pass("as.cimd", "O7 A4", "CIMD advertised")
    : warn("as.cimd", "O7 A4", "CIMD not advertised: DCR only. Accepted by both, but each fresh connection registers a new client (proposal P2)"));
  return out;
}

/** Protected-resource metadata (RFC 9728) against O7 and A3. */
export function checkProtectedResource(prm, origin) {
  if (!prm || typeof prm !== "object") return [fail("prm.metadata", "O7 A3", "protected resource metadata is not a JSON object")];
  return [
    prm.resource === `${origin}/api/mcp` ? pass("prm.resource", "A3", `resource ${prm.resource}`) : fail("prm.resource", "A3", `resource ${prm.resource} must equal ${origin}/api/mcp exactly`),
    Array.isArray(prm.authorization_servers) && prm.authorization_servers[0] === origin ? pass("prm.as", "A3", `first authorization server ${origin}`) : fail("prm.as", "A3", "first authorization_servers entry is not the issuer"),
    Array.isArray(prm.bearer_methods_supported) && prm.bearer_methods_supported.includes("header") ? pass("prm.bearer", "O9", "bearer in header") : warn("prm.bearer", "O9", "bearer_methods_supported does not list header"),
  ];
}

/** tools/list against O2-O4, A9, A11, A13. Annotation values are the live ones; read-only tools must say so explicitly. */
export function checkTools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return [fail("tools.list", "O2 A9", "tools/list returned no tools")];
  const out = [pass("tools.count", "O2", `${tools.length} tools: ${tools.map((tool) => tool.name).join(", ")}`)];
  const names = tools.map((tool) => tool.name);
  out.push(new Set(names).size === names.length ? pass("tools.unique", "O4", "names unique") : fail("tools.unique", "O4", "duplicate tool name"));
  const long = names.filter((name) => name.length > 64);
  out.push(long.length === 0 ? pass("tools.name-length", "A11", "all names <= 64 chars") : fail("tools.name-length", "A11", long.join(", ")));
  const untitled = tools.filter((tool) => typeof tool.title !== "string" || tool.title.trim() === "").map((tool) => tool.name);
  out.push(untitled.length === 0 ? pass("tools.title", "O2 A9", "every tool has a title") : fail("tools.title", "O2 A9", `missing title: ${untitled.join(", ")}`));
  const undescribed = tools.filter((tool) => typeof tool.description !== "string" || tool.description.trim() === "").map((tool) => tool.name);
  out.push(undescribed.length === 0 ? pass("tools.description", "O4", "every tool has a description") : fail("tools.description", "O4", `missing description: ${undescribed.join(", ")}`));
  const badAnnotations = tools.filter((tool) => ["readOnlyHint", "destructiveHint", "openWorldHint"].some((hint) => typeof tool.annotations?.[hint] !== "boolean")).map((tool) => tool.name);
  out.push(badAnnotations.length === 0 ? pass("tools.annotations-explicit", "O3 A11", "readOnlyHint, destructiveHint and openWorldHint are explicit booleans on every tool") : fail("tools.annotations-explicit", "O3 A11", `not explicit: ${badAnnotations.join(", ")}`));
  const notReadOnly = tools.filter((tool) => Object.entries(READ_ONLY).some(([hint, value]) => tool.annotations?.[hint] !== value)).map((tool) => tool.name);
  out.push(notReadOnly.length === 0 ? pass("tools.read-only", "O3 A13", "every tool is readOnly true, destructive false, openWorld false (a bounded private workspace)") : warn("tools.read-only", "O3 A13", `differs from the read-only submission shape: ${notReadOnly.join(", ")}`));
  for (const name of ["search", "fetch"]) {
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) { out.push(fail(`tools.${name}`, "O5 O6", `${name} is not listed (is TAVONEL_REMOTE_MCP_CANONICAL_TOOLS on?)`)); continue; }
    out.push(tool.outputSchema && tool.outputSchema.type === "object" ? pass(`tools.${name}.outputSchema`, "O2 O5", "outputSchema declared") : fail(`tools.${name}.outputSchema`, "O2 O5", "no outputSchema"));
  }
  const pushy = tools.filter((tool) => /\b(ignore|disregard|always call|you must call|call the .* tool)\b/i.test(tool.description ?? "")).map((tool) => tool.name);
  out.push(pushy.length === 0 ? pass("tools.no-steering", "O4 A13", "no description steers the model to other tools or overrides instructions (pattern check; not a review)") : warn("tools.no-steering", "O4 A13", `look at: ${pushy.join(", ")}`));
  const writeLike = names.filter((name) => /^(create|update|delete|upload|compile|promote|rollback|set|write|send|revoke)_/.test(name));
  out.push(writeLike.length === 0 ? pass("tools.no-write-names", "A13", "no write-shaped tool name") : fail("tools.no-write-names", "A13", writeLike.join(", ")));
  return out;
}

/** Everything else that needs an HTTP answer; `fetchJson` is injected so the suite can stay offline. */
export async function runPreflight(origin, request = fetch) {
  const out = [];
  const get = async (path, init) => {
    try {
      const response = await request(`${origin}${path}`, { signal: AbortSignal.timeout(20_000), ...init });
      const text = await response.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* not JSON */ }
      return { status: response.status, headers: response.headers, text, json };
    } catch (error) {
      return { status: 0, headers: new Headers(), text: String(error), json: null };
    }
  };
  const rpc = (body, headers = {}) => get("/api/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });

  out.push(origin.startsWith("https://") ? pass("transport.https", "O1 A1", origin) : fail("transport.https", "O1 A1", "the endpoint is not HTTPS"));
  const as = await get("/.well-known/oauth-authorization-server");
  out.push(as.status === 200 && /json/.test(as.headers.get("content-type") ?? "") ? pass("as.http", "O7", "200 application/json") : fail("as.http", "O7", `status ${as.status}`));
  out.push(...checkAuthServerMetadata(as.json, origin));
  const prm = await get("/.well-known/oauth-protected-resource/api/mcp");
  out.push(prm.status === 200 ? pass("prm.http", "O7 A3", "path-suffixed PRM 200") : fail("prm.http", "O7 A3", `status ${prm.status}`));
  out.push(...checkProtectedResource(prm.json, origin));
  const bare = await get("/.well-known/oauth-protected-resource");
  out.push(bare.status === 200 ? pass("prm.bare", "A3", "bare PRM fallback 200") : warn("prm.bare", "A3", `bare PRM status ${bare.status}`));

  const init = await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "tavonel-directory-preflight", version: "1" } } });
  out.push(init.status === 200 && init.json?.result?.serverInfo?.name ? pass("mcp.initialize", "O1", `serverInfo ${init.json.result.serverInfo.name} ${init.json.result.serverInfo.version}, protocol ${init.json.result.protocolVersion}`) : fail("mcp.initialize", "O1", `status ${init.status}`));
  const listed = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  if (listed.status === 200) out.push(...checkTools(listed.json?.result?.tools));
  else out.push(fail("mcp.tools-list", "O2", `status ${listed.status}`));

  const anonymous = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_worlds", arguments: {} } });
  const challenge = anonymous.headers.get("www-authenticate") ?? "";
  out.push(anonymous.status === 401 ? pass("auth.401", "A3 O9", "an unauthenticated tools/call is 401") : fail("auth.401", "A3 O9", `status ${anonymous.status}, expected 401`));
  out.push(challenge.startsWith("Bearer") && challenge.includes(`resource_metadata="${origin}/.well-known/oauth-protected-resource`) ? pass("auth.challenge", "A3 O7", challenge) : fail("auth.challenge", "A3 O7", `WWW-Authenticate: ${challenge || "(none)"}`));
  out.push(anonymous.json?.error?.message ? pass("errors.shape", "A13", `JSON-RPC error with a code and message (${anonymous.json.error.code} ${anonymous.json.error.message})`) : fail("errors.shape", "A13", "no JSON-RPC error body"));
  const badBody = await get("/api/mcp", { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
  out.push(badBody.status >= 400 && badBody.status < 500 ? pass("errors.bad-json", "A13", `malformed JSON -> ${badBody.status}`) : warn("errors.bad-json", "A13", `malformed JSON -> ${badBody.status}`));
  const getRoute = await get("/api/mcp", { method: "GET" });
  out.push(getRoute.status === 405 ? pass("transport.get", "O1", "GET -> 405 Allow: POST (JSON-response streamable HTTP, no SSE stream)") : warn("transport.get", "O1", `GET -> ${getRoute.status}`));

  const hsts = as.headers.get("strict-transport-security");
  out.push(hsts ? pass("headers.hsts", "A11", hsts) : warn("headers.hsts", "A11", "no Strict-Transport-Security"));
  out.push(as.headers.get("access-control-allow-origin") ? pass("headers.cors", "O1", "CORS header present") : warn("headers.cors", "O1", "no Access-Control-Allow-Origin: both vendors connect server to server; only browser-based inspectors need it"));
  const challengeRoute = await get("/.well-known/openai-apps-challenge");
  out.push(challengeRoute.status === 200 && /^text\/plain/.test(challengeRoute.headers.get("content-type") ?? "") && challengeRoute.text.trim() !== ""
    ? pass("domain.openai-challenge", "O15", "serves a plain-text token")
    : warn("domain.openai-challenge", "O15", `status ${challengeRoute.status}: expected 404 until the founder sets TAVONEL_OPENAI_APPS_CHALLENGE from the OpenAI dashboard; after that it must be 200 text/plain`));

  for (const path of ["/privacy", "/terms", "/contact", "/security", "/docs/mcp"]) {
    const page = await get(path);
    out.push(page.status === 200 ? pass(`pages${path}`, "O14 A10", `${path} 200`) : fail(`pages${path}`, "O14 A10", `${path} -> ${page.status}`));
  }
  out.push(manual("manual.latency", "A6", "endpoint latency under 10 s (refresh 30 s) and Anthropic egress 160.79.104.0/21 not blocked by the WAF: confirm in the Vercel firewall and with the live custom-connector test"));
  out.push(manual("manual.refresh", "O10 A6", "refresh behaviour of ChatGPT and Claude after one hour: runbook REFRESH_RECHECK.md"));
  out.push(manual("manual.reviewer-account", "O16 A11", "reviewer account signs in without MFA, email or SMS code, from a clean profile: runbook step 'Rehearsal'"));
  return out;
}

export function render(rows) {
  const width = Math.max(...rows.map((row) => row.id.length));
  const lines = rows.map((row) => `${row.status.padEnd(6)} ${row.id.padEnd(width)}  ${row.req.padEnd(8)} ${row.detail}`);
  const count = (status) => rows.filter((row) => row.status === status).length;
  return [...lines, "", `pass ${count("pass")}  FAIL ${count("FAIL")}  warn ${count("warn")}  manual ${count("manual")}`].join("\n");
}

export async function main(argv = process.argv.slice(2)) {
  const origin = (argv.find((arg) => arg.startsWith("https://")) ?? "https://tavonel.com").replace(/\/$/, "");
  const rows = await runPreflight(origin);
  console.log(argv.includes("--json") ? JSON.stringify({ origin, at: new Date().toISOString(), rows }, null, 2) : `target ${origin}  at ${new Date().toISOString()}\n${render(rows)}`);
  return rows.some((row) => row.status === "FAIL") ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then((code) => process.exit(code), (error) => { console.error(`mcp-directory-preflight: ${error.message}`); process.exit(2); });
}
