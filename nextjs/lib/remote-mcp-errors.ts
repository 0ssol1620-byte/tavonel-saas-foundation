/*
  WO-MCP-3F (R11, R15): the uniform machine-readable error set of the remote MCP, and Retry-After.

  The blueprint's set (V21.6) is ACCESS_DENIED, REVISION_EXPIRED, INCOMPLETE_SCOPE, BUDGET_LIMIT, RATE_LIMIT,
  RETRYABLE, UNSUPPORTED. Two more are needed and are named here instead of being smuggled in: NOT_FOUND (the one
  answer for "absent" and "not yours", so existence is never told) and INVALID_INPUT (the caller's own mistake).

  This module only classifies the constant text a failed tool result already carries (the bridge's
  `API_ERROR_<status>: CODE`, a stage tool's `REVISION_EXPIRED: ...`). It reads no message text beyond that
  constant prefix and invents nothing: an unrecognised text is RETRYABLE only when it is a server-side failure,
  otherwise INTERNAL is not offered either -- it is the closed `RETRYABLE` or `INVALID_INPUT`.

  Off by default: the route attaches this only while TAVONEL_REMOTE_MCP_STAGE3_TOOLS is "true".
*/

export const REMOTE_MCP_ERROR_CODES = [
  "ACCESS_DENIED", "REVISION_EXPIRED", "INCOMPLETE_SCOPE", "BUDGET_LIMIT", "RATE_LIMIT", "RETRYABLE", "UNSUPPORTED", "NOT_FOUND", "INVALID_INPUT",
] as const;
export type RemoteMcpErrorCode = (typeof REMOTE_MCP_ERROR_CODES)[number];

export const RETRY_AFTER_MAX_SECONDS = 3_600;

/** The canonical code for the constant text of a failed tool result, or null for text that is not a failure. */
export function canonicalErrorCode(text: unknown): RemoteMcpErrorCode {
  const value = typeof text === "string" ? text : "";
  const api = /^API_ERROR_([0-9]{3})/.exec(value)?.[1];
  if (api !== undefined) {
    const status = Number(api);
    if (status === 429) return "RATE_LIMIT";
    if (status === 401 || status === 403) return "ACCESS_DENIED";
    if (status === 404) return "NOT_FOUND";
    if (status === 409) return "REVISION_EXPIRED";
    if (status >= 500) return "RETRYABLE";
    return "INVALID_INPUT";
  }
  if (/^(?:RATE_LIMIT|CIMD_RATE_LIMITED)\b/.test(value)) return "RATE_LIMIT";
  if (/^(?:ACCESS_DENIED|AUTH_|API_SCOPE_REQUIRED)/.test(value)) return "ACCESS_DENIED";
  if (/^REVISION_EXPIRED\b/.test(value)) return "REVISION_EXPIRED";
  if (/^INCOMPLETE_SCOPE\b/.test(value)) return "INCOMPLETE_SCOPE";
  if (/^(?:DELIVERY_OVER|DELIVERY_ITEM_OVER|FETCH_OVER_BUDGET|BUDGET_LIMIT)/.test(value)) return "BUDGET_LIMIT";
  if (/^UNSUPPORTED\b/.test(value)) return "UNSUPPORTED";
  if (/^NOT_FOUND\b/.test(value)) return "NOT_FOUND";
  if (/^(?:INPUT_INVALID|TOOL_NOT_FOUND)/.test(value)) return "INVALID_INPUT";
  // API_SUCCESS_SCHEMA_INVALID, REMOTE_MCP_*, TOOL_FAILED: the server could not finish; asking again is the honest advice.
  return "RETRYABLE";
}

/** Whole seconds from a Retry-After header (delta-seconds form only), clamped to 1..RETRY_AFTER_MAX_SECONDS; null when absent or not that form. */
export function parseRetryAfter(header: string | null | undefined): number | null {
  if (typeof header !== "string" || !/^[0-9]{1,6}$/.test(header.trim())) return null;
  const seconds = Number(header.trim());
  return seconds < 1 ? 1 : Math.min(seconds, RETRY_AFTER_MAX_SECONDS);
}

export type ToolFailureMeta = { code: RemoteMcpErrorCode; retryable: boolean; retry_after_seconds?: number };

/**
 * The `_meta` of a failed tool result: the canonical code, whether asking again can help, and the wait the
 * upstream route asked for (RATE_LIMIT only). The text and `isError` are untouched.
 */
export function toolFailureMeta(text: unknown, retryAfterSeconds: number | null): ToolFailureMeta {
  const code = canonicalErrorCode(text);
  const retryable = code === "RATE_LIMIT" || code === "RETRYABLE";
  return { code, retryable, ...(code === "RATE_LIMIT" && retryAfterSeconds !== null ? { retry_after_seconds: retryAfterSeconds } : {}) };
}

/**
 * The answer with `_meta["tavonel/error"]` on a failed tool result; any other answer is returned as it came.
 * Returns the `retry_after_seconds` it attached so the route can set the HTTP header from the same value.
 */
export function withToolFailureMeta(answered: unknown, retryAfterSeconds: number | null): { answered: unknown; retryAfter: number | null } {
  const reply = answered as { result?: { isError?: unknown; content?: Array<{ text?: unknown }>; _meta?: Record<string, unknown> } } | null;
  const result = reply?.result;
  if (!reply || !result || result.isError !== true) return { answered, retryAfter: null };
  const meta = toolFailureMeta(result.content?.[0]?.text, retryAfterSeconds);
  return {
    answered: { ...reply, result: { ...result, _meta: { ...(result._meta ?? {}), "tavonel/error": meta } } },
    retryAfter: meta.retry_after_seconds ?? null,
  };
}
