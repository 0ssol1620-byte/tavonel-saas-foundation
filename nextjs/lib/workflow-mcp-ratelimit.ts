import { createHash } from "node:crypto";

/*
  W35-03b (R7): per-token rate limits for the Workflow Control MCP. The existing `consume_foundation_api_rate_limit` is keyed to
  developer API keys and cannot be reused, so this is its own atomic fixed-window counter
  (consume_foundation_workflow_rate): one upsert per call that increments only while the count is below the limit, so N concurrent
  callers admit at most `limit` between them.

  Buckets are hashes (a token id, a user id and a workspace key never appear in a table). Classes: effects (request_*) are the
  strict class; everything else reads. Every limit is a constant here, in one place, and a test pins that the effect class is
  tighter than the read class.
*/

export type RateVerdict = { allowed: boolean; retryAfterSeconds: number };
export type RateRpc = { consumeRate(bucket: string, limit: number, windowSeconds: number): Promise<{ allowed: boolean; count: number; retryAfterSeconds: number }> };
export type RateLimiter = { consume(bucket: string, limit: number, windowSeconds: number): Promise<RateVerdict> };

export const WORKFLOW_RATE_CLASSES = {
  /** request_compile, request_cancel, propose_ontology_change: per access token. */
  request: { limit: 10, windowSeconds: 60 },
  /** discover, plan, status: per access token. */
  read: { limit: 60, windowSeconds: 60 },
  /** All effects of one workspace together, however many tokens it holds. */
  workspaceRequest: { limit: 30, windowSeconds: 60 },
  /** Authorization codes exchanged / revoked, per client. */
  token: { limit: 20, windowSeconds: 60 },
  /** Consent decisions, per signed-in person. */
  consent: { limit: 10, windowSeconds: 60 },
  /** scan_sources, classify_sources: per access token. Looser than `request` because a 128-source classification is about a dozen calls in a row. */
  source: { limit: 20, windowSeconds: 60 },
  /** Approval screen actions, per signed-in person. */
  approval: { limit: 20, windowSeconds: 60 },
  /** Client registration: ONE bucket for the whole server (nobody is identified before the call, and a header-keyed bucket is forgeable). */
  register: { limit: 30, windowSeconds: 60 },
  /** How often a repeated refusal of one subject is written to the audit table: once per window (the rest are counted in the rate windows). */
  refusalAudit: { limit: 1, windowSeconds: 60 },
} as const;
export type RateClass = keyof typeof WORKFLOW_RATE_CLASSES;

/** The tools whose call writes something: the route records an audit attempt BEFORE each (one list, here, so the route and the limiter cannot drift). */
export const EFFECT_TOOLS: ReadonlySet<string> = new Set(["request_compile", "request_cancel", "scan_sources", "classify_sources", "propose_ontology_change"]);
const SOURCE_TOOLS = new Set(["scan_sources", "classify_sources"]);
export const rateClassOf = (tool: string): "request" | "read" | "source" => (SOURCE_TOOLS.has(tool) ? "source" : EFFECT_TOOLS.has(tool) ? "request" : "read");

export const bucketOf = (parts: readonly string[]): string => createHash("sha256").update(["wf-rate", ...parts].join("\n")).digest("hex");

/** Throws when the database cannot answer (the caller refuses: a limiter that fails open is no limiter). */
export function createSqlRateLimiter(rpc: RateRpc): RateLimiter {
  return {
    async consume(bucket, limit, windowSeconds) {
      if (!Number.isInteger(limit) || !Number.isInteger(windowSeconds)) throw new Error("WORKFLOW_RATE_ARGUMENT_INVALID");
      const verdict = await rpc.consumeRate(bucket, limit, windowSeconds);
      return { allowed: verdict.allowed === true, retryAfterSeconds: verdict.retryAfterSeconds };
    },
  };
}

export function createMemoryRateLimiter(now: () => number = Date.now): RateLimiter {
  const windows = new Map<string, { start: number; count: number }>();
  return {
    async consume(bucket, limit, windowSeconds) {
      if (!Number.isInteger(limit) || limit < 1 || !Number.isInteger(windowSeconds) || windowSeconds < 1) throw new Error("WORKFLOW_RATE_ARGUMENT_INVALID");
      const size = windowSeconds * 1000;
      const start = Math.floor(now() / size) * size;
      const found = windows.get(bucket);
      const slot = found && found.start === start ? found : { start, count: 0 };
      windows.set(bucket, slot);
      if (slot.count >= limit) return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((start + size - now()) / 1000)) };
      slot.count += 1;
      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
}
