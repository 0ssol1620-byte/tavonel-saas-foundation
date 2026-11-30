import { readBoundedSourceBody } from "../bounded-source-body";
import { presignWorkspaceLargeIntakeSourceGet } from "../r2-presign";
import type { R2SignerEnv } from "../r2-synthetic-canary";
import type { ByteSource } from "./pdf-probe";

/*
  WO-LI-1: ranged reads of one source already in object storage, under hard budgets.

  The object is never fetched whole. Every read is a `Range` request on a short-lived presigned GET of
  `<staging|quarantine>/<workspace>/<document>/source` in the caller's own workspace (the key is checked
  by `assertWorkspaceLargeIntakeSourceKey`, so another tenant's key cannot be named). Three budgets
  stop a hostile or oversized object from costing more than a plan is worth: a byte budget over all
  reads of one source, a request budget, and a per-request timeout. A response that ignores the range
  (a 200 carrying the whole object) is refused unless it is already within the range asked for. No
  redirect is followed. The URL, which is a credential for its minute, is never logged or returned.
*/

export type RangeReaderBudget = { maxBytes: number; maxRequests: number; timeoutMs: number; presignSeconds: number };
export const DEFAULT_RANGE_BUDGET: RangeReaderBudget = {
  maxBytes: 80 * 1024 * 1024,
  maxRequests: 400,
  timeoutMs: 8_000,
  presignSeconds: 120,
};

export class RangeReadError extends Error {
  constructor(readonly code: "SOURCE_NOT_FOUND" | "SOURCE_READ_FAILED" | "RANGE_BUDGET_EXCEEDED") {
    super(code);
  }
}

export type OpenedSource = ByteSource & { readonly stats: { requests: number; bytes: number } };

export async function openWorkspaceSource(input: {
  env: R2SignerEnv;
  workspaceKey: string;
  key: string;
  budget?: Partial<RangeReaderBudget>;
  fetchImpl?: typeof fetch;
  now?: Date;
  /** An absolute time (ms, `clock`) after which no request starts and none runs past it. */
  deadlineAt?: number;
  clock?: () => number;
}): Promise<{ ok: true; source: OpenedSource } | { ok: false; code: "KEY_REFUSED" | "SOURCE_NOT_FOUND" | "SOURCE_READ_FAILED" }> {
  const budget = { ...DEFAULT_RANGE_BUDGET, ...input.budget };
  const doFetch = input.fetchImpl ?? fetch;
  const signed = presignWorkspaceLargeIntakeSourceGet(input.env, {
    workspaceId: input.workspaceKey, key: input.key, expiresInSeconds: budget.presignSeconds, ...(input.now ? { now: input.now } : {}),
  });
  if (!signed.ok) return { ok: false, code: "KEY_REFUSED" };
  const stats = { requests: 0, bytes: 0 };
  const clock = input.clock ?? Date.now;

  const fetchRange = async (start: number, endInclusive: number) => {
    if (stats.requests >= budget.maxRequests) throw new RangeReadError("RANGE_BUDGET_EXCEEDED");
    // The call-wide deadline: no new request after it, and none outlives it.
    const left = input.deadlineAt === undefined ? budget.timeoutMs : input.deadlineAt - clock();
    if (left <= 0) throw new RangeReadError("SOURCE_READ_FAILED");
    stats.requests += 1;
    try {
      return await doFetch(signed.readUrl, {
        method: "GET", redirect: "error", cache: "no-store",
        headers: { Range: `bytes=${start}-${endInclusive}` },
        signal: AbortSignal.timeout(Math.max(1, Math.min(budget.timeoutMs, left))),
      });
    } catch {
      throw new RangeReadError("SOURCE_READ_FAILED");
    }
  };

  // The first request names the object's size, from Content-Range, so no HEAD (a presigned GET cannot HEAD).
  const first = await fetchRange(0, 0).catch(() => null);
  if (!first) return { ok: false, code: "SOURCE_READ_FAILED" };
  let size: number;
  if (first.status === 404) { await first.body?.cancel().catch(() => undefined); return { ok: false, code: "SOURCE_NOT_FOUND" }; }
  if (first.status === 416) {
    // R2 answers a range on an empty object with 416 and `bytes */0`.
    size = Number(/^bytes \*\/(\d+)$/.exec(first.headers.get("content-range") ?? "")?.[1] ?? Number.NaN);
    await first.body?.cancel().catch(() => undefined);
    if (size !== 0) return { ok: false, code: "SOURCE_READ_FAILED" };
  } else if (first.status === 206) {
    size = Number(/^bytes 0-0\/(\d+)$/.exec(first.headers.get("content-range") ?? "")?.[1] ?? Number.NaN);
    await first.body?.cancel().catch(() => undefined);
  } else {
    await first.body?.cancel().catch(() => undefined);
    return { ok: false, code: "SOURCE_READ_FAILED" };
  }
  if (!Number.isSafeInteger(size) || size < 0) return { ok: false, code: "SOURCE_READ_FAILED" };

  const source: OpenedSource = {
    size,
    stats,
    async read(start, endExclusive) {
      const end = Math.min(endExclusive, size);
      if (!Number.isSafeInteger(start) || start < 0 || end <= start) return new Uint8Array(0);
      if (stats.bytes + (end - start) > budget.maxBytes) throw new RangeReadError("RANGE_BUDGET_EXCEEDED");
      const response = await fetchRange(start, end - 1);
      if (response.status !== 206) {
        // A 200 means the range was ignored; the body would be the whole object. Never read it.
        await response.body?.cancel().catch(() => undefined);
        throw new RangeReadError(response.status === 404 ? "SOURCE_NOT_FOUND" : "SOURCE_READ_FAILED");
      }
      const body = await readBoundedSourceBody(response, end - start);
      if (!body.ok || body.bytes.byteLength !== end - start) throw new RangeReadError("SOURCE_READ_FAILED");
      stats.bytes += body.bytes.byteLength;
      return body.bytes;
    },
  };
  return { ok: true, source };
}
