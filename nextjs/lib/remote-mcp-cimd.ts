import dns from "node:dns";
import { BlockList, isIP } from "node:net";
import https from "node:https";

/*
  WO-MCP-STAGES P2: OAuth Client ID Metadata Documents (draft-ietf-oauth-client-id-metadata-document)
  for the remote MCP, behind TAVONEL_REMOTE_MCP_CIMD_ENABLED (exactly "true"; any other value off).

  A client whose client_id is an https URL is not registered here: this server fetches the document
  at that URL and reads the client's name and redirect URIs from it. The fetch is made on behalf of
  an unauthenticated caller, so it is the one outbound request on this surface and is held to the
  strictest rules it can be:

    - the URL is https, on the default port, with a path, no userinfo, no fragment, no dot segments,
      and a host that is a name, never an IP literal;
    - every address the name resolves to, at connect time (the lookup is the connection's own, so a
      rebinding answer cannot differ between check and use), must be public: loopback, private,
      link-local, unique-local, CGNAT, documentation, multicast and reserved ranges refuse the call;
    - no redirect is followed (any 3xx is a refusal), the response must be 200 application/json, at
      most 16 KiB, in at most 5 s;
    - the document's own client_id must equal the URL, token_endpoint_auth_method may only be
      "none", and its redirect_uris must each pass the same rule registration applies.

  Successes are cached 5 minutes and failures 30 s per client id (bounded, instance-local), so a
  flood of authorize requests for one URL costs one fetch. A document that changes takes effect after
  the TTL; nothing is persisted.
*/

export const CIMD_MAX_BYTES = 16_384;
export const CIMD_TIMEOUT_MS = 5_000;
/** One deadline over connect, TLS, headers and body together: a server that drips a byte at a time still ends here. */
export const CIMD_TOTAL_MS = 5_000;
export const CIMD_CACHE_TTL_MS = 5 * 60_000;
export const CIMD_FAILURE_TTL_MS = 30_000;
const CACHE_MAX = 200;
const CLIENT_ID_MAX = 512;

export const remoteMcpCimdEnabled = (env: Readonly<Record<string, string | undefined>> = process.env): boolean => env.TAVONEL_REMOTE_MCP_CIMD_ENABLED === "true";

export type CimdClient = { name: string; redirectUris: string[] };
export type CimdFailure = "CIMD_RATE_LIMITED" | "CIMD_BUSY" | "CIMD_LIMITER_UNAVAILABLE" | "CIMD_CLIENT_ID_INVALID" | "CIMD_TARGET_NOT_PUBLIC" | "CIMD_FETCH_FAILED" | "CIMD_REDIRECT_REFUSED" | "CIMD_TOO_LARGE" | "CIMD_TIMEOUT" | "CIMD_DOCUMENT_INVALID";
export type CimdFetch = (url: URL) => Promise<{ status: number; contentType: string | null; body: string }>;

/* ----------------------------------------------------------------- addresses */

const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
  // Anycast and relay ranges that are not a customer's server: 6to4 relay, AS112, DNS64 / AMT.
  ["192.88.99.0", 24], ["192.31.196.0", 24], ["192.52.193.0", 24], ["192.175.48.0", 24], ["198.18.0.0", 15],
] as const) blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8], ["2001:db8::", 32], ["2001::", 32], ["2002::", 16], ["64:ff9b::", 96], ["100::", 64],
  // IPv4-compatible (::/96, deprecated, embeds any v4), site-local (fec0::/10), local-use NAT64 (IPv4-mapped addresses are judged by their embedded v4 in isPublicAddress), ORCHID, benchmarking, documentation (3fff::/20), SRv6 SIDs.
  ["::", 96], ["fec0::", 10], ["64:ff9b:1::", 48], ["2001:10::", 28], ["2001:20::", 28], ["2001:2::", 48], ["3fff::", 20], ["5f00::", 16],
] as const) blocked.addSubnet(net, bits, "ipv6");

/** True only for an address that is routable on the public internet. An address that does not parse is not public. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  // An IPv4-mapped IPv6 address is judged as the IPv4 address inside it.
  // Any spelling: the URL parser normalizes it to compressed hex, so 0:0:0:0:0:ffff:7f00:1 and ::ffff:127.0.0.1 are one thing.
  if (family === 6) {
    let normal: string;
    try { normal = new URL(`http://[${address}]/`).hostname.slice(1, -1); } catch { return false; }
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normal);
    if (hex) {
      const high = parseInt(hex[1]!, 16), low = parseInt(hex[2]!, 16);
      return isPublicAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
    }
    if (normal.startsWith("::ffff:")) return false;
    return !blocked.check(normal, "ipv6");
  }
  return !blocked.check(address, family === 4 ? "ipv4" : "ipv6");
}

type Lookup = (hostname: string, options: dns.LookupAllOptions, callback: (error: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void) => void;

/** Every address the name resolves to, or a throw when there is none or any one of them is not public. */
export async function resolvePublic(hostname: string, lookup: Lookup = dns.lookup as unknown as Lookup): Promise<dns.LookupAddress[]> {
  const addresses = await new Promise<dns.LookupAddress[]>((resolve, reject) => {
    lookup(hostname, { all: true, verbatim: true }, (error, found) => (error ? reject(error) : resolve(found)));
  });
  if (addresses.length === 0 || addresses.some((entry) => !isPublicAddress(entry.address))) throw new Error("CIMD_TARGET_NOT_PUBLIC");
  return addresses;
}

/* ------------------------------------------------------------------- the URL */

/** The parsed client id when it is an acceptable CIMD URL, else null. A client id that is not an https URL is not a CIMD candidate at all. */
export function parseCimdClientId(value: unknown): URL | null {
  if (typeof value !== "string" || value.length > CLIENT_ID_MAX || !value.startsWith("https://")) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.href !== value) return null; // canonical form only: no case, default-port or encoding variants of one client id
  if (url.port !== "" || url.username || url.password || url.hash) return null;
  if (url.pathname === "/" || url.pathname.split("/").some((segment) => segment === "." || segment === "..")) return null;
  if (isIP(url.hostname.replace(/^\[|\]$/g, "")) !== 0 || !url.hostname.includes(".") || url.hostname.endsWith(".")) return null;
  return url;
}

/* --------------------------------------------------------------------- fetch */

/** The production fetch: https only, the connection's own lookup is the public-address check, no redirect, size and time capped. */
export const fetchCimdDocument: CimdFetch = (url) => new Promise((resolve, reject) => {
  const request = https.request({
    protocol: "https:", hostname: url.hostname, port: 443, path: `${url.pathname}${url.search}`, method: "GET",
    headers: { accept: "application/json", "user-agent": "tavonel-mcp-cimd/1" },
    timeout: CIMD_TIMEOUT_MS,
    signal: AbortSignal.timeout(CIMD_TOTAL_MS),
    lookup: (hostname, options, callback) => {
      resolvePublic(hostname).then(
        (found) => {
          const wanted = (options as { all?: boolean }).all === true;
          if (wanted) (callback as unknown as (error: null, all: dns.LookupAddress[]) => void)(null, found);
          else callback(null, found[0]!.address, found[0]!.family);
        },
        (error: Error) => callback(error as NodeJS.ErrnoException, "", 0),
      );
    },
  }, (response) => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > CIMD_MAX_BYTES) { request.destroy(new Error("CIMD_TOO_LARGE")); return; }
      chunks.push(chunk);
    });
    response.on("end", () => resolve({ status: response.statusCode ?? 0, contentType: String(response.headers["content-type"] ?? "") || null, body: Buffer.concat(chunks).toString("utf8") }));
    response.on("error", reject);
  });
  request.on("timeout", () => request.destroy(new Error("CIMD_TIMEOUT")));
  request.on("error", (error) => reject(error.name === "AbortError" || (error as NodeJS.ErrnoException).code === "ABORT_ERR" ? new Error("CIMD_TIMEOUT") : error));
  request.end();
});

/* ---------------------------------------------------------------- the document */

/*
  Bounds on the one unauthenticated outbound request. Instance-local by design (a durable limiter needs
  a table; see NOTES, pre-enable checklist): at most CIMD_MAX_CONCURRENT fetches in flight per instance,
  CIMD_PER_SOURCE_PER_MINUTE per caller (hash of the first forwarded address) and CIMD_GLOBAL_PER_MINUTE
  per instance, one in-flight fetch per client id however many callers ask, and failures cached for 30 s.
  A refusal here is not cached: it says nothing about the document.
*/
export const CIMD_MAX_CONCURRENT = 4;
export const CIMD_PER_SOURCE_PER_MINUTE = 6;
export const CIMD_GLOBAL_PER_MINUTE = 60;
const WINDOW_MS = 60_000;
const SOURCES_MAX = 500;
const started = new Map<string, number[]>();
let globalStarts: number[] = [];
const inflight = new Map<string, Promise<{ ok: true; client: CimdClient } | { ok: false; code: CimdFailure }>>();
export const cimdInflight = () => inflight.size;
export function resetCimdLimits() { started.clear(); globalStarts = []; inflight.clear(); }

function admit(source: string, at: number): CimdFailure | null {
  if (inflight.size >= CIMD_MAX_CONCURRENT) return "CIMD_BUSY";
  globalStarts = globalStarts.filter((time) => at - time < WINDOW_MS);
  const mine = (started.get(source) ?? []).filter((time) => at - time < WINDOW_MS);
  if (globalStarts.length >= CIMD_GLOBAL_PER_MINUTE || mine.length >= CIMD_PER_SOURCE_PER_MINUTE) return "CIMD_RATE_LIMITED";
  globalStarts.push(at);
  mine.push(at);
  started.delete(source);
  if (started.size >= SOURCES_MAX) started.delete(started.keys().next().value as string);
  started.set(source, mine);
  return null;
}

type Cached = { at: number; ttl: number; client: CimdClient | null; failure: CimdFailure | null };
const cache = new Map<string, Cached>();
export const resetCimdCache = () => { cache.clear(); resetCimdLimits(); };

function failureOf(error: unknown): CimdFailure {
  const text = error instanceof Error ? error.message : "";
  if (text === "CIMD_TARGET_NOT_PUBLIC" || text === "CIMD_TOO_LARGE" || text === "CIMD_TIMEOUT") return text;
  return "CIMD_FETCH_FAILED";
}

function readDocument(clientId: string, body: string, acceptable: (uri: unknown) => boolean, clean: (name: unknown) => string): CimdClient | CimdFailure {
  let document: unknown;
  try { document = JSON.parse(body); } catch { return "CIMD_DOCUMENT_INVALID"; }
  if (!document || typeof document !== "object" || Array.isArray(document)) return "CIMD_DOCUMENT_INVALID";
  const record = document as Record<string, unknown>;
  if (record.client_id !== clientId) return "CIMD_DOCUMENT_INVALID";
  // A public client only: a document that names a secret or key-based authentication is not one this server authenticates.
  if (record.token_endpoint_auth_method !== undefined && record.token_endpoint_auth_method !== "none") return "CIMD_DOCUMENT_INVALID";
  if (Object.keys(record).some((key) => key === "client_secret" || key === "client_secret_expires_at" || key === "jwks" || key === "jwks_uri")) return "CIMD_DOCUMENT_INVALID";
  const uris = record.redirect_uris;
  if (!Array.isArray(uris) || uris.length < 1 || uris.length > 5 || !uris.every(acceptable)) return "CIMD_DOCUMENT_INVALID";
  return { name: clean(record.client_name), redirectUris: [...new Set(uris as string[])] };
}

/** The cached client for a client id, or null (never fetches). The synchronous half of openClient. */
export function cachedCimdClient(clientId: string, now = Date.now()): CimdClient | null {
  const hit = cache.get(clientId);
  return hit && now - hit.at < hit.ttl ? hit.client : null;
}

/**
 * Fetch (or reuse) the document for `clientId`. Never throws: a refusal is a code, and the code is all a
 * caller may say -- no host, address or document text reaches a response or a log.
 */
export async function resolveCimdClient(
  clientId: string,
  deps: { acceptable: (uri: unknown) => boolean; clean: (name: unknown) => string; fetchDocument?: CimdFetch; timeoutMs?: number; now?: () => number; source?: string },
): Promise<{ ok: true; client: CimdClient } | { ok: false; code: CimdFailure }> {
  const now = deps.now ?? Date.now;
  const hit = cache.get(clientId);
  if (hit && now() - hit.at < hit.ttl) return hit.client ? { ok: true, client: hit.client } : { ok: false, code: hit.failure ?? "CIMD_FETCH_FAILED" };
  const remember = (client: CimdClient | null, failure: CimdFailure | null) => {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(clientId, { at: now(), ttl: client ? CIMD_CACHE_TTL_MS : CIMD_FAILURE_TTL_MS, client, failure });
    return client ? { ok: true as const, client } : { ok: false as const, code: failure! };
  };
  const url = parseCimdClientId(clientId);
  if (!url) return { ok: false, code: "CIMD_CLIENT_ID_INVALID" };
  // One fetch per client id in flight: a second caller waits for the first one's answer and spends no budget.
  const running = inflight.get(clientId);
  if (running) return running;
  const refused = admit(deps.source ?? "unknown", now());
  if (refused) return { ok: false, code: refused };
  const work = fetchAndRead();
  inflight.set(clientId, work);
  try { return await work; } finally { inflight.delete(clientId); }

  async function fetchAndRead(): Promise<{ ok: true; client: CimdClient } | { ok: false; code: CimdFailure }> {
  const timeoutMs = deps.timeoutMs ?? CIMD_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const response = await Promise.race([
      (deps.fetchDocument ?? fetchCimdDocument)(url!),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("CIMD_TIMEOUT")), timeoutMs); }),
    ]);
    if (response.status >= 300 && response.status < 400) return remember(null, "CIMD_REDIRECT_REFUSED");
    if (response.status !== 200 || !(response.contentType ?? "").toLowerCase().startsWith("application/json")) return remember(null, "CIMD_FETCH_FAILED");
    if (response.body.length > CIMD_MAX_BYTES) return remember(null, "CIMD_TOO_LARGE");
    const read = readDocument(clientId, response.body, deps.acceptable, deps.clean);
    return typeof read === "string" ? remember(null, read) : remember(read, null);
  } catch (error) {
    return remember(null, failureOf(error));
  } finally {
    if (timer) clearTimeout(timer);
  }
  }
}
