import { createHash } from "node:crypto";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";

/*
  WO-MCP-3H (R15, R16): the remote MCP's limits, in one place, and the limiter that enforces them.

  Two kinds of caller, two failure policies, both stated and both tested:

    authenticated reads (a tool call, a resource read, by a verified workspace)
        FAIL OPEN WITH AN ALARM. The caller is a paying workspace whose own routes already rate-limit it; a limiter
        store that is down must not take its reads down with it. A store error allows the call and writes one
        `remote_mcp_limiter_degraded` line, which the alert rules (lib/remote-mcp-observability.ts) page on.
    unauthenticated surfaces (client registration, the CIMD metadata fetch)
        FAIL CLOSED. The caller is anyone; the surface writes nothing or fetches a URL on their behalf. A limiter
        that cannot count refuses (`unavailable`), and the route answers 503 with Retry-After.

  Where the counter lives. Flag off (`TAVONEL_MCP_DURABLE_LIMITER` not exactly "true"): in this process, bounded,
  per instance -- exactly the guarantee the CIMD limiter had, and registration has no limiter at all (unchanged).
  Flag on: public.consume_mcp_rate_limit (migration 20261130014000), one row per (bucket, window) shared by every
  instance, so the bound holds across a deploy's instances and across cold starts.

  What a bucket is made of. A caller never reaches the store by name: the bucket is the first 32 hex of
  sha256(surface | identity), where identity is the verified workspace key or the first forwarded address. The
  database sees neither. Where the edge sets no forwarded address the identity is the fixed word "unknown", one
  shared bucket: stricter, never looser.

  Every number below is an uncalibrated start value (no corpus, no measured traffic). They are published as the
  limits in docs/runbooks/REMOTE_MCP_OPERATIONS.md and returned to a refused caller as Retry-After.
*/

type Env = Readonly<Record<string, string | undefined>>;
/** Exactly "true" applies the per-tool and per-workspace call limits below. Any other value is off. */
export const remoteMcpToolLimitsEnabled = (env: Env = process.env): boolean => env.TAVONEL_REMOTE_MCP_TOOL_LIMITS === "true";
/** Exactly "true" puts the limiter in the database (shared by every instance) and applies it to the unauthenticated surfaces (register, CIMD fetch). */
export const remoteMcpDurableLimiterEnabled = (env: Env = process.env): boolean => env.TAVONEL_MCP_DURABLE_LIMITER === "true";

export const REMOTE_MCP_LIMIT_WINDOW_SECONDS = 60;

/** Calls per workspace per minute, per tool. A tool not named here takes DEFAULT. Start values. */
export const REMOTE_MCP_TOOL_LIMITS: Readonly<Record<string, number>> = Object.freeze({
  list_sources: 60, list_worlds: 60, get_world: 60, get_object: 120, get_relation: 120, get_evidence: 120,
  search_world: 60, ask_world: 20, download_package: 6, search: 60, fetch: 120,
  get_world_context: 60, get_revision_diff: 20, compare_vintages: 20, explore_graph: 60, query_facts: 60,
  get_changes: 20, trace_relationship: 30, get_source_span: 120, get_compile_status: 60, list_recent_changes: 20,
  get_knowledge_freshness: 60, explain_answer: 60, "resources/read": 60, "resources/list": 30, "resources/templates/list": 30,
});
export const REMOTE_MCP_TOOL_LIMIT_DEFAULT = 30;
/** All of a workspace's calls together, per minute. */
export const REMOTE_MCP_WORKSPACE_LIMIT = 300;

/** Per client address per minute, per unauthenticated surface, and all callers together. Start values. */
export const REMOTE_MCP_PUBLIC_LIMITS: Readonly<Record<"register" | "cimd", { perSource: number; global: number }>> = Object.freeze({
  register: { perSource: 20, global: 600 },
  cimd: { perSource: 6, global: 60 },
});
export type PublicSurface = keyof typeof REMOTE_MCP_PUBLIC_LIMITS;

export type LimitVerdict =
  | { allowed: true; degraded?: true }
  | { allowed: false; retryAfterSeconds: number; reason: "limited" | "unavailable" };

type Hit = { allowed: boolean; retryAfterSeconds: number };

/* ------------------------------------------------------------------- buckets */

export const limiterBucket = (surface: string, identity: string) =>
  createHash("sha256").update(`mcp-limit\0${surface}\0${identity}`).digest("hex").slice(0, 32);

/** The caller identity of an unauthenticated request: the first forwarded address, or the fixed word "unknown". Hashed into the bucket, never stored. */
export const limiterSource = (request: Request) => {
  const first = (request.headers.get("x-forwarded-for") ?? "").split(",")[0]!.trim();
  return first === "" ? "unknown" : first;
};

/* ------------------------------------------------------------ in-process window */

const MEMORY_MAX = 5_000;
const memory = new Map<string, { start: number; hits: number }>();
export const resetRemoteMcpLimits = () => memory.clear();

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

class StoreUnavailable extends Error {}

async function hitStore(bucket: string, windowSeconds: number, limit: number): Promise<Hit> {
  const config = readSupabaseAdminConfig();
  if (!config) throw new StoreUnavailable("not_configured");
  let response: Response;
  try {
    response = await supabaseAdminRequest(config, "/rest/v1/rpc/consume_mcp_rate_limit", {
      method: "POST",
      body: JSON.stringify({ p_bucket: bucket, p_window_seconds: windowSeconds, p_limit: limit }),
    });
  } catch {
    throw new StoreUnavailable("unreachable");
  }
  if (!response.ok) throw new StoreUnavailable(`status_${response.status}`);
  const rows = await response.json().catch(() => null) as unknown;
  const row = Array.isArray(rows) ? rows[0] as { allowed?: unknown; retry_after_seconds?: unknown } | undefined : undefined;
  if (!row || typeof row.allowed !== "boolean" || !Number.isInteger(row.retry_after_seconds)) throw new StoreUnavailable("shape");
  return { allowed: row.allowed, retryAfterSeconds: row.retry_after_seconds as number };
}

const log = (event: string, fields: Record<string, string>) => {
  try { console.warn(JSON.stringify({ event, ...fields })); } catch { /* telemetry never breaks an answer */ }
};

/** One counted hit, in the store the flag names. A store error is a throw here; the two policies below decide what it means. */
async function hit(bucket: string, windowSeconds: number, limit: number, at: number, env: Readonly<Record<string, string | undefined>>): Promise<Hit> {
  return remoteMcpDurableLimiterEnabled(env) ? hitStore(bucket, windowSeconds, limit) : hitMemory(bucket, windowSeconds, limit, at);
}

/* ---------------------------------------------------------- authenticated reads */

/**
 * The per-tool and per-workspace limits for one authenticated call. Not enforced unless
 * TAVONEL_REMOTE_MCP_TOOL_LIMITS is exactly "true". `tool` is a name from the closed tables or "resources/read" /
 * "resources/list"; anything else is counted under "unknown" against the default.
 */
export async function checkAuthenticatedLimit(
  input: { workspaceKey: string; tool: string; now?: number },
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<LimitVerdict> {
  if (!remoteMcpToolLimitsEnabled(env)) return { allowed: true };
  const at = input.now ?? Date.now();
  const tool = Object.hasOwn(REMOTE_MCP_TOOL_LIMITS, input.tool) ? input.tool : "unknown";
  const toolLimit = Object.hasOwn(REMOTE_MCP_TOOL_LIMITS, tool) ? REMOTE_MCP_TOOL_LIMITS[tool]! : REMOTE_MCP_TOOL_LIMIT_DEFAULT;
  try {
    const mine = await hit(limiterBucket(`tool:${tool}`, input.workspaceKey), REMOTE_MCP_LIMIT_WINDOW_SECONDS, toolLimit, at, env);
    if (!mine.allowed) return { allowed: false, retryAfterSeconds: mine.retryAfterSeconds, reason: "limited" };
    const all = await hit(limiterBucket("workspace", input.workspaceKey), REMOTE_MCP_LIMIT_WINDOW_SECONDS, REMOTE_MCP_WORKSPACE_LIMIT, at, env);
    return all.allowed ? { allowed: true } : { allowed: false, retryAfterSeconds: all.retryAfterSeconds, reason: "limited" };
  } catch (error) {
    // Open with an alarm: the line is what the alert rule counts. Nothing that names a workspace is in it.
    log("remote_mcp_limiter_degraded", { surface: "authenticated", reason: error instanceof StoreUnavailable ? error.message : "error" });
    return { allowed: true, degraded: true };
  }
}

/* ------------------------------------------------------ unauthenticated surfaces */

/**
 * The limit of one unauthenticated surface, per caller and for all callers. Enforced only while
 * TAVONEL_MCP_DURABLE_LIMITER is exactly "true" (flag off, registration is unlimited as it has always been, and the
 * CIMD fetch keeps its own in-process bound). Fail closed: a store that cannot count is a refusal.
 */
export async function checkPublicSurfaceLimit(
  input: { surface: PublicSurface; source: string; now?: number },
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<LimitVerdict> {
  if (!remoteMcpDurableLimiterEnabled(env)) return { allowed: true };
  const limits = REMOTE_MCP_PUBLIC_LIMITS[input.surface];
  const at = input.now ?? Date.now();
  try {
    const mine = await hit(limiterBucket(`public:${input.surface}`, input.source), REMOTE_MCP_LIMIT_WINDOW_SECONDS, limits.perSource, at, env);
    if (!mine.allowed) return { allowed: false, retryAfterSeconds: mine.retryAfterSeconds, reason: "limited" };
    const all = await hit(limiterBucket(`public:${input.surface}:all`, "all"), REMOTE_MCP_LIMIT_WINDOW_SECONDS, limits.global, at, env);
    return all.allowed ? { allowed: true } : { allowed: false, retryAfterSeconds: all.retryAfterSeconds, reason: "limited" };
  } catch (error) {
    log("remote_mcp_limiter_unavailable", { surface: input.surface, reason: error instanceof StoreUnavailable ? error.message : "error" });
    return { allowed: false, retryAfterSeconds: 30, reason: "unavailable" };
  }
}
