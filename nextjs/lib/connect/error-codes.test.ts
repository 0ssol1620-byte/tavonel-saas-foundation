import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CONNECT_TOOLS } from "./contracts";
import { CONNECT_ERRORS, CONNECT_ERROR_CODES, connectToolError, isConnectErrorCode } from "./error-codes";

describe("connect error codes", () => {
  it("every code has a plain-language message and a next action", () => {
    expect(CONNECT_ERROR_CODES.length).toBeGreaterThanOrEqual(50);
    for (const code of CONNECT_ERROR_CODES) {
      const { message, next } = CONNECT_ERRORS[code];
      expect(code, code).toMatch(/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/);
      expect(message.length, code).toBeGreaterThan(20);
      expect(next.length, code).toBeGreaterThan(15);
      expect(message.endsWith("."), `${code} message`).toBe(true);
      expect(next.endsWith("."), `${code} next`).toBe(true);
      expect(message, code).toMatch(/^[A-Z]/);
      expect(next, code).toMatch(/^[A-Z]/);
    }
  });

  it("speaks to a customer: no token, path, id shape, stack words or framing of cloud as lesser", () => {
    for (const code of CONNECT_ERROR_CODES) {
      const text = `${CONNECT_ERRORS[code].message} ${CONNECT_ERRORS[code].next}`;
      expect(text, code).not.toMatch(/tvnl_|\bsk-|bearer|[A-Za-z]:\\|\/Users\/|\/home\//i);
      expect(text, code).not.toMatch(/\b(HTTP|JSON|RPC|stack trace|exception|null|undefined|NaN|sha256|uuid|errno)\b/i);
      expect(text, code).not.toMatch(/downgrad|degrad|inferior|lesser|worse|fallback/i);
      expect(text, code).not.toMatch(/\b(free|personal|developer|team|business|enterprise)\s+(plan|tier)\b/i);
    }
  });

  it("the route-unavailable text says what is available, and the local-only text offers the cloud route per file", () => {
    expect(CONNECT_ERRORS.ROUTE_NOT_AVAILABLE.message).toBe("The cloud route for this kind of file is not available yet.");
    expect(CONNECT_ERRORS.ROUTE_NOT_AVAILABLE.next).toMatch(/Build these files on this computer/);
    expect(CONNECT_ERRORS.ROUTE_POLICY_LOCAL_ONLY.next).toMatch(/chosen files/);
  });

  it("the error result carries the code, the sentence and the next step", () => {
    expect(connectToolError("NOT_APPROVED")).toEqual({
      ok: false,
      code: "NOT_APPROVED",
      message: CONNECT_ERRORS.NOT_APPROVED.message,
      next: CONNECT_ERRORS.NOT_APPROVED.next,
    });
    expect(isConnectErrorCode("NEEDS_ALLOWANCE")).toBe(true);
    expect(isConnectErrorCode("toString")).toBe(false);
    expect(isConnectErrorCode(42)).toBe(false);
  });

  it("covers every failure code the tool table names", () => {
    const used = new Set(CONNECT_TOOLS.flatMap((tool) => [...tool.failureCodes]));
    expect([...used].filter((code) => !isConnectErrorCode(code))).toEqual([]);
  });

  it("source: imports nothing", () => {
    const source = readFileSync(new URL("./error-codes.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/^\s*import\s|require\(|from\s+["']/m);
  });
});
