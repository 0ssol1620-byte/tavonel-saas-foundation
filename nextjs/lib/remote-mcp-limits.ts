import { createHmac } from "node:crypto";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";
import { watchRemoteMcpCall } from "./remote-mcp-call-watchdog";

/*
  WO-MCP-3H (R15, R16): the remote MCP's limits, in one place, and the limiter that enforces them.

  Failure policies, per surface, each stated and each tested. The shared store is asked with a hard timeout
  (REMOTE_MCP_LIMITER_STORE_TIMEOUT_MS, 400 ms), and after one failure the store is not asked again for 10 s
  (an in-process breaker), so a slow or dead store costs a call at most one timeout per ten seconds, never the
  four seconds of the default admin request.

    authenticated reads (a tool call, a resource read, by a verified workspace)
        FAIL OPEN TO THE PER-INSTANCE LIMITER, WITH AN ALARM. The caller is a verified workspace whose own routes already
        rate-limit it; a store that is down must not take its reads down. On a store failure the same limits are counted
        in this process instead (looser across instances, never unlimited) and one `remote_mcp_limiter_degraded` line
        is written, which the alert rules (lib/remote-mcp-observability.ts) page on.
    client registration (unauthenticated, but DB-independent before this layer existed)
        FALLS BACK TO THE PER-INSTANCE LIMITER, WITH THE SAME ALARM. Registration must not become unavailable because a
        counter is; it is still bounded, per instance.
    the CIMD metadata fetch (unauthenticated, fetches a URL on the caller's behalf)
        FAIL CLOSED. A limiter that cannot count refuses (`unavailable`), and the route answers 503 with Retry-After.

  Where the counter lives. Flag off (`TAVONEL_MCP_DURABLE_LIMITER` not exactly "true"): in this process, bounded,
  per instance -- exactly the guarantee the CIMD limiter had, and registration has no limiter at all (unchanged).
  Flag on: public.consume_mcp_rate_limit (migration 20261130014000), one row per (bucket, window) shared by every
  instance, so the bound holds across a deploy's instances and across cold starts.

  What a bucket is made of. A caller never reaches the store by name: the bucket is the first 32 hex of
  HMAC-SHA256(key, surface | identity), where identity is the verified workspace key or the first forwarded address
  and key is HMAC(TAVONEL_REMOTE_MCP_SIGNING_SECRET, "tavonel/mcp-limiter-bucket/v1") (no new variable; a label of its
  own, so the sealing and cursor keys cannot be confused with it). An address is a guessable 32-bit space: unsalted, a
  database reader could reverse every bucket; keyed, they cannot. With no signing secret the shared store is not used
  at all (the per-instance limiter is). The database sees neither identity. Where the edge sets no forwarded address
  the identity is the fixed word "unknown", one shared bucket: stricter, never looser.

  Every number below is an uncalibrated start value (no corpus, no measured traffic). They are published as the
  limits in docs/runbooks/REMOTE_MCP_OPERATIONS.md and returned to a refused caller as Retry-After.
*/

type Env = Readonly<Record<string, string | undefined>>;
/** Exactly "true" applies the per-tool and per-workspace call limits below. Any other value is off. */
export const remoteMcpToolLimitsEnabled = (env: Env = process.env): boolean => env.TAVONEL_REMOTE_MCP_TOOL_LIMITS === "true";
/** Exactly "true" puts the limiter in the database (shared by every instance) and applies it to the unauthenticated surfaces (register, CIMD fetch). */
export const remoteMcpDurableLimiterEnabled = (env: Env = process.env): boolean => env.TAVONEL_MCP_DURABLE_LIMITER === "true";

export const REMOTE_MCP_LIMIT_WINDOW_SECONDS = 60;
/** The most a call waits for the shared store. The default admin request waits four seconds. */
export const REMOTE_MCP_LIMITER_STORE_TIMEOUT_MS = 400;
/** After a store failure the store is not asked again for this long; the per-instance limiter answers meanwhile. */
export const REMOTE_MCP_LIMITER_BREAKER_MS = 10_000;

/** Calls per workspace per minute, per tool. A tool not named here takes DEFAULT. Start values. */
export const REMOTE_MCP_TOOL_LIMITS: Readonly<Record<string, number>> = Object.freeze({
  list_sources: 60, list_worlds: 60, get_world: 60, get_object: 120, get_relation: 120, get_evidence: 120,
  search_world: 60, ask_world: 20, download_package: 6, search: 60, fetch: 120,
  get_world_context: 60, get_revision_diff: 20, compare_vintages: 20, explore_graph: 60, query_facts: 60,
  get_changes: 20, trace_relationship: 30, get_source_span: 120, get_compile_status: 60, list_recent_changes: 20,
  get_knowledge_freshness: 60, explain_answer: 60, discover_sources: 30, propose_worlds: 20, "resources/read": 60, "resources/list": 30, "resources/templates/list": 30,
});
export const REMOTE_MCP_TOOL_LIMIT_DEFAULT = 30;
/** The flagged v2 tools (lib/remote-mcp-v2-tools.ts). One ask_across_worlds asks up to 8 Worlds, so 3 a minute is about ask_world's 20 questions. */
export const REMOTE_MCP_V2_TOOL_LIMITS: Readonly<Record<string, number>> = Object.freeze({ find_worlds: 30, ask_across_worlds: 3, list_compile_jobs: 30 });
/** All of a workspace's calls together, per minute. */
export const REMOTE_MCP_WORKSPACE_LIMIT = 300;

/** Per client address per minute, per unauthenticated surface, and all callers together. Start values. */
export const REMOTE_MCP_PUBLIC_LIMITS: Readonly<Record<"register" | "cimd", { perSource: number; global: number; onStoreFailure: "memory" | "refuse" }>> = Object.freeze({
  register: { perSource: 20, global: 600, onStoreFailure: "memory" },
  cimd: { perSource: 6, global: 60, onStoreFailure: "refuse" },
});
export type PublicSurface = keyof typeof REMOTE_MCP_PUBLIC_LIMITS;

export type LimitVerdict =
  | { allowed: true; degraded?: true }
  | { allowed: false; retryAfterSeconds: number; reason: "limited" | "unavailable" };

type Hit = { allowed: boolean; retryAfterSeconds: number };

/* ------------------------------------------------------------------- buckets */

class StoreUnavailable extends Error {}

/** The opaque, keyed bucket of one caller on one surface. Throws (a store failure) when no signing secret is configured. */
export function limiterBucket(surface: string, identity: string, env: Env = process.env): string {
  const secret = env.TAVONEL_REMOTE_MCP_SIGNING_SECRET?.trim() ?? "";
  if (secret.length < 32) throw new StoreUnavailable("no_key");
  const key = createHmac("sha256", secret).update("tavonel/mcp-limiter-bucket/v1").digest();
  return createHmac("sha256", key).update(`${surface}\0${identity}`).digest("hex").slice(0, 32);
}

/** The caller identity of an unauthenticated request: the first forwarded address, or the fixed word "unknown". Hashed into the bucket, never stored. */
export const limiterSource = (request: Request) => {
  const first = (request.headers.get("x-forwarded-for") ?? "").split(",")[0]!.trim();
  return first === "" ? "unknown" : first;
};

/* ------------------------------------------------------------ in-process window */

const MEMORY_MAX = 5_000;
const memory = new Map<string, { start: number; hits: number }>();
let storeOpenUntil = 0;
export const resetRemoteMcpLimits = () => { memory.clear(); storeOpenUntil = 0; };

function hitMemory(bucket: string, windowSeconds: number, limit: number, at: number): Hit {
  const windowMs = windowSeconds * 1000;
  const start = Math.floor(at / windowMs) * windowMs;
  const seen = memory.get(bucket);
  const entry = seen && seen.start === start ? seen : { start, hits: 0 };
  entry.hits += 1;
  memory.delete(bucket);
  if (memory.size >= MEMORY_MAX) memory.delete(memory.keys().next().value as string);
  memory.set(bucket, entry);
  return { allowed: entry.hits <= limit, retryAfterSeconds: Math.max(1, Math.ceil((start + windowMs - at) / 1000)) };
}

/* ------------------------------------------------------------ durable window */

async function hitStore(bucket: string, windowSeconds: number, limit: number): Promise<Hit> {
  const config = readSupabaseAdminConfig();
  if (!config) throw new StoreUnavailable("not_configured");
  let response: Response;
  try {
    response = await supabaseAdminRequest(config, "/rest/v1/rpc/consume_mcp_rate_limit", {
      method: "POST",
      body: JSON.stringify({ p_bucket: bucket, p_window_seconds: windowSeconds, p_limit: limit }),
      signal: AbortSignal.timeout(REMOTE_MCP_LIMITER_STORE_TIMEOUT_MS),
    });
  } catch (error) {
    throw new StoreUnavailable((error as { name?: string } | null)?.name === "TimeoutError" ? "timeout" : "unreachable");
  }
  if (!response.ok) throw new StoreUnavailable(`status_${response.status}`);
  const rows = await response.json().catch(() => null) as unknown;
  const row = Array.isArray(rows) ? rows[0] as { allowed?: unknown; retry_after_seconds?: unknown } | undefined : undefined;
  if (!row || typeof row.allowed !== "boolean" || !Number.isInteger(row.retry_after_seconds) || (row.retry_after_seconds as number) < 1) throw new StoreUnavailable("shape"); // the store floors the wait at 1 s, as hitMemory does
  return { allowed: row.allowed, retryAfterSeconds: row.retry_after_seconds as number };
}

const log = (event: string, fields: Record<string, string>) => {
  try { console.warn(JSON.stringify({ event, ...fields })); } catch { /* telemetry never breaks an answer */ }
};

/**
 * One counted hit. Durable flag off, or `forceMemory`: this process's window. Otherwise the shared store, which throws
 * StoreUnavailable (and opens the breaker) when it cannot answer within the timeout; the callers below decide what that means.
 */
async function hit(surface: string, identity: string, windowSeconds: number, limit: number, at: number, env: Env, forceMemory: boolean): Promise<Hit> {
  if (forceMemory || !remoteMcpDurableLimiterEnabled(env)) return hitMemory(`${surface}\0${identity}`, windowSeconds, limit, at);
  if (Date.now() < storeOpenUntil) throw new StoreUnavailable("breaker_open");
  try {
    return await hitStore(limiterBucket(surface, identity, env), windowSeconds, limit);
  } catch (error) {
    storeOpenUntil = Date.now() + REMOTE_MCP_LIMITER_BREAKER_MS;
    throw error;
  }
}

type Counted = { surface: string; identity: string; limit: number };
async function checkAll(counted: readonly Counted[], at: number, env: Env, forceMemory: boolean): Promise<LimitVerdict> {
  for (const entry of counted) {
    const mine = await hit(entry.surface, entry.identity, REMOTE_MCP_LIMIT_WINDOW_SECONDS, entry.limit, at, env, forceMemory);
    if (!mine.allowed) return { allowed: false, retryAfterSeconds: mine.retryAfterSeconds, reason: "limited" };
  }
  return { allowed: true };
}
const reasonOf = (error: unknown) => (error instanceof StoreUnavailable ? error.message : "error");
/** The same limits counted in this process, after a store failure: allowed is marked degraded, a refusal stays a refusal. */
async function fallback(counted: readonly Counted[], at: number, env: Env, surface: string, error: unknown): Promise<LimitVerdict> {
  // The breaker's own refusals are not logged again: the failure that opened it was.
  if (reasonOf(error) !== "breaker_open") log("remote_mcp_limiter_degraded", { surface, reason: reasonOf(error) });
  const verdict = await checkAll(counted, at, env, true);
  return verdict.allowed ? { allowed: true, degraded: true } : verdict;
}

/* ---------------------------------------------------------- authenticated reads */

/**
 * The per-tool and per-workspace limits for one authenticated call. Not enforced unless
 * TAVONEL_REMOTE_MCP_TOOL_LIMITS is exactly "true". `tool` is a name from the closed tables or "resources/read" /
 * "resources/list"; anything else is counted under "unknown" against the default.
 */
export async function checkAuthenticatedLimit(
  input: { workspaceKey: string; tool: string; now?: number; limits?: Readonly<Record<string, number>> },
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<LimitVerdict> {
  // s59 P2-14: every authenticated tool call and resource read passes here with its closed-table name, so the timeout watchdog is armed here, limits on or off.
  watchRemoteMcpCall(input.tool);
  if (!remoteMcpToolLimitsEnabled(env)) return { allowed: true };
  const at = input.now ?? Date.now();
  // `limits` lets another surface (the agent connect tools) name its own tools; omitted, it is the remote MCP's table, unchanged.
  const table = input.limits ?? REMOTE_MCP_TOOL_LIMITS;
  const tool = Object.hasOwn(table, input.tool) ? input.tool : "unknown";
  const toolLimit = Object.hasOwn(table, tool) ? table[tool]! : REMOTE_MCP_TOOL_LIMIT_DEFAULT;
  const counted = [{ surface: `tool:${tool}`, identity: input.workspaceKey, limit: toolLimit }, { surface: "workspace", identity: input.workspaceKey, limit: REMOTE_MCP_WORKSPACE_LIMIT }];
  try {
    return await checkAll(counted, at, env, false);
  } catch (error) {
    return fallback(counted, at, env, "authenticated", error);
  }
}

/* ------------------------------------------------------ unauthenticated surfaces */

/**
 * The limit of one unauthenticated surface, per caller and for all callers. Enforced only while
 * TAVONEL_MCP_DURABLE_LIMITER is exactly "true" (flag off, registration is unlimited as it has always been, and the
 * CIMD fetch keeps its own in-process bound). A store that cannot count: the CIMD fetch is refused; registration is counted
 * per instance instead (see the header).
 */
export async function checkPublicSurfaceLimit(
  input: { surface: PublicSurface; source: string; now?: number },
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<LimitVerdict> {
  if (!remoteMcpDurableLimiterEnabled(env)) return { allowed: true };
  const limits = REMOTE_MCP_PUBLIC_LIMITS[input.surface];
  const at = input.now ?? Date.now();
  const counted = [{ surface: `public:${input.surface}`, identity: input.source, limit: limits.perSource }, { surface: `public:${input.surface}:all`, identity: "all", limit: limits.global }];
  try {
    return await checkAll(counted, at, env, false);
  } catch (error) {
    if (limits.onStoreFailure === "memory") return fallback(counted, at, env, input.surface, error);
    if (reasonOf(error) !== "breaker_open") log("remote_mcp_limiter_unavailable", { surface: input.surface, reason: reasonOf(error) });
    return { allowed: false, retryAfterSeconds: 30, reason: "unavailable" };
  }
}
