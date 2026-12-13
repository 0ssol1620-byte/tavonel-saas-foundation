import { describe, expect, it } from "vitest";
import { REMOTE_MCP_ERROR_CODES, RETRY_AFTER_MAX_SECONDS, canonicalErrorCode, parseRetryAfter, toolFailureMeta, withToolFailureMeta } from "./remote-mcp-errors";

describe("canonicalErrorCode", () => {
  it.each([
    ["API_ERROR_429: API_RATE_LIMITED", "RATE_LIMIT"],
    ["API_ERROR_401: API_KEY_INVALID", "ACCESS_DENIED"],
    ["API_ERROR_403: API_SCOPE_REQUIRED", "ACCESS_DENIED"],
    ["API_ERROR_404: WORLD_NOT_FOUND", "NOT_FOUND"],
    ["API_ERROR_409: CONSUMER_CONTEXT_SNAPSHOT_SUPERSEDED", "REVISION_EXPIRED"],
    ["API_ERROR_400: WORLD_ID_INVALID", "INVALID_INPUT"],
    ["API_ERROR_500: INTERNAL", "RETRYABLE"],
    ["API_ERROR_503: WORLD_STORE_READ_FAILED", "RETRYABLE"],
    ["REVISION_EXPIRED: the cursor belongs to an earlier revision", "REVISION_EXPIRED"],
    ["UNSUPPORTED: units is not recorded", "UNSUPPORTED"],
    ["NOT_FOUND: no such evidence in this World", "NOT_FOUND"],
    ["INPUT_INVALID: limit must be an integer", "INVALID_INPUT"],
    ["TOOL_NOT_FOUND: nope", "INVALID_INPUT"],
    ["DELIVERY_OVER_TOOL_RESULT_BUDGET: 9000 tokens", "BUDGET_LIMIT"],
    ["FETCH_OVER_BUDGET: 2 regions on page 3 are 9000 estimated tokens", "BUDGET_LIMIT"],
    ["DELIVERY_ITEM_OVER_PART_BUDGET: u1 alone is 9000 estimated tokens", "BUDGET_LIMIT"],
    ["INCOMPLETE_SCOPE: part of the World is outside this grant", "INCOMPLETE_SCOPE"],
    ["ACCESS_DENIED", "ACCESS_DENIED"],
    ["API_SUCCESS_SCHEMA_INVALID: get_world", "RETRYABLE"],
    ["REMOTE_MCP_INTERNAL_ERROR", "RETRYABLE"],
    ["TOOL_FAILED", "RETRYABLE"],
  ] as const)("reads %j as %s", (text, code) => {
    expect(canonicalErrorCode(text)).toBe(code);
    expect(REMOTE_MCP_ERROR_CODES).toContain(code);
  });

  it("answers a non-string or a free-text failure with RETRYABLE, never a message", () => {
    for (const value of [undefined, null, 7, {}, "something went wrong with Acme's contract"]) expect(canonicalErrorCode(value)).toBe("RETRYABLE");
  });

  it("holds the blueprint's seven codes plus the two it names", () => {
    expect([...REMOTE_MCP_ERROR_CODES].sort()).toEqual(["ACCESS_DENIED", "BUDGET_LIMIT", "INCOMPLETE_SCOPE", "INVALID_INPUT", "NOT_FOUND", "RATE_LIMIT", "RETRYABLE", "REVISION_EXPIRED", "UNSUPPORTED"]);
  });
});

describe("parseRetryAfter", () => {
  it("reads whole seconds only, clamped", () => {
    expect(parseRetryAfter("7")).toBe(7);
    expect(parseRetryAfter(" 30 ")).toBe(30);
    expect(parseRetryAfter("0")).toBe(1);
    expect(parseRetryAfter("99999")).toBe(RETRY_AFTER_MAX_SECONDS);
  });
  it("refuses an HTTP date, a fraction, a sign, text and nothing", () => {
    for (const value of ["Wed, 21 Oct 2026 07:28:00 GMT", "1.5", "-3", "+3", "soon", "", "1e3", "9999999", null, undefined]) expect(parseRetryAfter(value)).toBeNull();
  });
});

describe("toolFailureMeta and withToolFailureMeta", () => {
  it("carries a wait only on a rate limit and only when one was given", () => {
    expect(toolFailureMeta("API_ERROR_429: X", 9)).toEqual({ code: "RATE_LIMIT", retryable: true, retry_after_seconds: 9 });
    expect(toolFailureMeta("API_ERROR_429: X", null)).toEqual({ code: "RATE_LIMIT", retryable: true });
    expect(toolFailureMeta("API_ERROR_500: X", 9)).toEqual({ code: "RETRYABLE", retryable: true });
    expect(toolFailureMeta("NOT_FOUND: x", 9)).toEqual({ code: "NOT_FOUND", retryable: false });
    expect(toolFailureMeta("FETCH_OVER_BUDGET: 2 regions on page 3", null)).toEqual({ code: "BUDGET_LIMIT", retryable: false });
  });

  it("annotates a failed result and leaves every other answer alone", () => {
    const failed = { jsonrpc: "2.0", id: 1, result: { isError: true, content: [{ type: "text", text: "API_ERROR_429: X" }] } };
    const out = withToolFailureMeta(failed, 5);
    expect(out.retryAfter).toBe(5);
    expect(out.answered).toEqual({ ...failed, result: { ...failed.result, _meta: { "tavonel/error": { code: "RATE_LIMIT", retryable: true, retry_after_seconds: 5 } } } });
    expect(failed.result).not.toHaveProperty("_meta");
    const ok = { jsonrpc: "2.0", id: 1, result: { isError: false, content: [] } };
    expect(withToolFailureMeta(ok, 5)).toEqual({ answered: ok, retryAfter: null });
    const protocolError = { jsonrpc: "2.0", id: 1, error: { code: -1, message: "X" } };
    expect(withToolFailureMeta(protocolError, 5).answered).toBe(protocolError);
    expect(withToolFailureMeta(null, null).answered).toBeNull();
  });

  it("keeps an existing _meta", () => {
    const failed = { result: { isError: true, content: [{ text: "NOT_FOUND: x" }], _meta: { other: 1 } } };
    expect((withToolFailureMeta(failed, null).answered as typeof failed).result._meta).toEqual({ other: 1, "tavonel/error": { code: "NOT_FOUND", retryable: false } });
  });
});
