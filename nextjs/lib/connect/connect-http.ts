import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { CONNECT_ERRORS, isConnectErrorCode } from "./error-codes";

/*
  WO-CN-05 — the response shapes every Connect route shares. A refusal carries its code and, when the code has customer text
  (lib/connect/error-codes.ts), the sentence and the one thing to do next; the code is for programs and the sentence is for the person.
  Nothing here echoes a request value, a token, a path or a file name. Every answer is no-store.
*/
export const NO_STORE = { "Cache-Control": "no-store" } as const;

/** The answer a route that does not exist gives: flag off, outside the cohort, or an id that is not this caller's. */
export const connectNotFound = () => NextResponse.json({ code: "NOT_FOUND" }, { status: 404, headers: NO_STORE });

export function connectRefusal(code: string, status: number, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const text = isConnectErrorCode(code) ? CONNECT_ERRORS[code] : null;
  return NextResponse.json(
    { code, ...(text ? { message: text.message, next: text.next } : {}), ...extra },
    { status, headers: { ...NO_STORE, ...headers } },
  );
}

/** A refusal from a store call (lib/source-grants.ts): its status is the table's, a busy store says when to retry. */
export function connectStoreRefusal(code: string, status: number, extra: Record<string, unknown> = {}) {
  return connectRefusal(code, status, extra, status === 429 || status === 503 ? { "Retry-After": status === 429 ? "5" : "2" } : {});
}

/**
 * At most `max` hits per `windowMs` per key, in this instance's memory. The pilot's other public bounds are the same; the stores bound the rest.
 * Fails closed: when the table is full of live windows a new key is refused rather than the table cleared (a flood of keys must not lift the bound).
 */
export function makeKeyLimiter(max: number, windowMs: number, capacity = 5_000) {
  const seen = new Map<string, { start: number; count: number }>();
  return (key: string, now = Date.now()): boolean => {
    const entry = seen.get(key);
    if (!entry || now - entry.start >= windowMs) {
      if (!entry && seen.size >= capacity) {
        for (const [k, v] of seen) if (now - v.start >= windowMs) seen.delete(k);
        if (seen.size >= capacity) return false;
      }
      seen.set(key, { start: now, count: 1 });
      return true;
    }
    entry.count += 1;
    return entry.count <= max;
  };
}

/** The first hop of the forwarded address, or one shared key: a missing header must not become an unlimited path. */
export const clientKey = (request: Request) => request.headers.get("x-forwarded-for")?.split(",")[0]?.trim().slice(0, 64) || "unknown";

/** The same key, hashed: the limiter's memory holds no address. */
export const hashedClientKey = (request: Request) => createHash("sha256").update(clientKey(request), "utf8").digest("hex").slice(0, 32);

/** A failure from lib/ingest-plans.ts: its own status, a retry hint when the store was busy, and the reason a quote went stale (a machine word, never a value). */
export function connectIngestRefusal(f: { code: string; status: number; reason?: string }) {
  return connectStoreRefusal(f.code, f.status, f.reason ? { reason: f.reason } : {});
}
