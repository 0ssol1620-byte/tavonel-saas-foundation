/*
  W35-08d: the reader of the workspace POLICY EPOCH (W35-08b_REQUEST_policy_epoch_reader.md).

  The compile job authority binds an approval to the workspace's policy epoch and, at every unit and at completion, asks "is it still that
  number?". A different number revokes. This module is the question's answer:

      PolicyEpochReader = (workspaceKey) => Promise<number | null>

    - the CURRENT epoch of that workspace as a positive safe integer, read from `foundation_workspace_policy_epochs` through the one
      security-definer function `read_foundation_workspace_policy_epoch` (supabase/migrations/20261201200000_v35_workspace_policy_epoch.sql);
    - `null` for EVERYTHING else: no row, a database error, a transport failure, a timeout, a malformed value (0, negative, fractional, NaN,
      a string, an object, beyond 2^53), a workspace key that is not a plain string. null revokes (the authority holds a job whose epoch it cannot
      confirm); the reader never answers a default such as 1, and never the last value it saw after a failure;
    - tenant scope is the argument alone: one exact key goes to the database, one number comes back; nothing is listed, nothing is written, the
      only function it can call is the reader's (a client handed to it that offers `rpc` only).

  CACHING. Off by default. `cacheMs` (0..MAX_POLICY_EPOCH_CACHE_MS = 5 s) keeps a SUCCESSFUL read for that long, per workspace, inside this reader only;
  a failed or malformed read is never cached and also drops the entry, so an outage is seen at once. A longer cache would let a revoked approval run
  on, so a larger value is refused when the reader is built, not clamped.
*/

/** The shape of supabase-js's `rpc` (and of `createPostgrestRpcClient`): a database error is an ANSWER (`error`), not a throw. */
export type PolicyEpochRpcClient = {
  rpc(fn: string, args: Record<string, unknown>): Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;
};
export type PolicyEpochReader = (workspaceKey: string) => Promise<number | null>;

export const POLICY_EPOCH_RPC = "read_foundation_workspace_policy_epoch";
export const MAX_POLICY_EPOCH_CACHE_MS = 5_000;
export const DEFAULT_POLICY_EPOCH_TIMEOUT_MS = 4_000;
const MAX_CACHE_ENTRIES = 256;
/** A plain key: no control characters, no whitespace, at most what the table allows. The database decides whether it names a workspace. */
const KEY = /^[\x21-\x7e]{1,128}$/;

/** The epoch in `value`, or null: only a positive safe integer, as a number or a bigint, is an epoch. */
export function parsePolicyEpoch(value: unknown): number | null {
  if (typeof value === "bigint") return value >= 1n && value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : null;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

export type PolicyEpochReadFailure = "invalid_key" | "database_error" | "malformed" | "no_row" | "unavailable";

export function createPolicyEpochReader(options: {
  client: PolicyEpochRpcClient; cacheMs?: number; timeoutMs?: number; now?: () => number; onFailure?: (reason: PolicyEpochReadFailure, detail: string) => void;
}): PolicyEpochReader {
  const cacheMs = options.cacheMs ?? 0;
  if (!Number.isInteger(cacheMs) || cacheMs < 0 || cacheMs > MAX_POLICY_EPOCH_CACHE_MS) throw new Error(`policy epoch cacheMs must be an integer in 0..${MAX_POLICY_EPOCH_CACHE_MS}`);
  const timeoutMs = options.timeoutMs ?? DEFAULT_POLICY_EPOCH_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error("policy epoch timeoutMs must be a positive integer");
  const now = options.now ?? Date.now;
  const fail = options.onFailure ?? ((reason, detail) => console.error(JSON.stringify({ event: "policy_epoch_read_failed", reason, detail: detail.slice(0, 80) })));
  const cache = new Map<string, { epoch: number; at: number }>();

  return async (workspaceKey) => {
    if (typeof workspaceKey !== "string" || !KEY.test(workspaceKey)) { fail("invalid_key", "key"); return null; }
    // The entry's age counts from when the read STARTED (a slow read must not look younger than it is).
    const startedAt = cacheMs > 0 ? now() : 0;
    if (cacheMs > 0) {
      const hit = cache.get(workspaceKey);
      // A clock that went backwards makes the entry untrustworthy, not fresh.
      if (hit && startedAt >= hit.at && startedAt - hit.at < cacheMs) return hit.epoch;
    }
    cache.delete(workspaceKey);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answer = await Promise.race([
        options.client.rpc(POLICY_EPOCH_RPC, { p_workspace_key: workspaceKey }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("policy epoch read timed out")), timeoutMs); }),
      ]);
      if (answer.error) { fail("database_error", answer.error.code ?? "unknown"); return null; }
      if (answer.data === null || answer.data === undefined) { fail("no_row", "null"); return null; }
      const epoch = parsePolicyEpoch(answer.data);
      if (epoch === null) { fail("malformed", typeof answer.data); return null; }
      if (cacheMs > 0) {
        if (cache.size >= MAX_CACHE_ENTRIES) cache.clear();
        cache.set(workspaceKey, { epoch, at: startedAt });
      }
      return epoch;
    } catch (error) {
      fail("unavailable", error instanceof Error ? error.message : "unknown");
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}
