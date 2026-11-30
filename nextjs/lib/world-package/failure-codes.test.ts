import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  WORLD_PACKAGE_FAILURES, WORLD_PACKAGE_FAILURE_CODES, isWorldPackageFailureCode, worldPackageFailureText,
} from "./failure-codes";

const source = (name: string) => readFileSync(new URL(`./${name}`, import.meta.url), "utf8");

describe("world package failure codes", () => {
  it("every code has a plain-language message and a next action", () => {
    expect(WORLD_PACKAGE_FAILURE_CODES.length).toBeGreaterThanOrEqual(60);
    for (const code of WORLD_PACKAGE_FAILURE_CODES) {
      const { message, next } = WORLD_PACKAGE_FAILURES[code];
      expect(code, code).toMatch(/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$/);
      expect(message.length, code).toBeGreaterThan(20);
      expect(next.length, code).toBeGreaterThan(15);
      expect(message.endsWith("."), `${code} message`).toBe(true);
      expect(next.endsWith("."), `${code} next`).toBe(true);
      expect(message, code).toMatch(/^[A-Z]/);
      expect(next, code).toMatch(/^[A-Z]/);
    }
  });

  it("speaks to a customer: no path, key, token or developer words, and never a plan name or price", () => {
    for (const code of WORLD_PACKAGE_FAILURE_CODES) {
      const text = `${WORLD_PACKAGE_FAILURES[code].message} ${WORLD_PACKAGE_FAILURES[code].next}`;
      expect(text, code).not.toMatch(/tvnl_|\bsk-|bearer|[A-Za-z]:\\|\/Users\/|\/home\/|\.\.\//i);
      expect(text, code).not.toMatch(/\b(HTTP|JSON|RPC|stack trace|exception|null|undefined|NaN|sha256|uuid|errno|Ed25519|zip|ZIP64|symlink)\b/i);
      expect(text, code).not.toMatch(/\b(free|personal|developer|team|business|enterprise)\s+(plan|tier)\b|\$\d|USD/i);
    }
  });

  it("the refusal text carries the code, the sentence and the next step", () => {
    expect(worldPackageFailureText("DIGEST_MISMATCH")).toEqual({
      code: "DIGEST_MISMATCH",
      message: WORLD_PACKAGE_FAILURES.DIGEST_MISMATCH.message,
      next: WORLD_PACKAGE_FAILURES.DIGEST_MISMATCH.next,
    });
    expect(isWorldPackageFailureCode("STATUS_LIE")).toBe(true);
    expect(isWorldPackageFailureCode("toString")).toBe(false);
    expect(isWorldPackageFailureCode(42)).toBe(false);
  });

  it("every code the validator can emit is defined, and none is defined without a use", () => {
    const emitted = new Set<string>();
    for (const name of ["validate.ts", "manifest.ts", "paths.ts", "zip.ts"]) {
      for (const match of source(name).matchAll(/["']([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)["']/g)) emitted.add(match[1] ?? "");
    }
    // Quoted upper-case words that are not codes: the schema ids, key names and constants the sources mention.
    const notCodes = new Set(["TAVONEL_COMPILED", "LOCAL_UNVERIFIED", "CONTRIBUTED_REVIEWED"]);
    const used = [...emitted].filter((word) => !notCodes.has(word));
    expect(used.filter((word) => !isWorldPackageFailureCode(word)), "emitted but not defined").toEqual([]);
    expect(WORLD_PACKAGE_FAILURE_CODES.filter((code) => !emitted.has(code)), "defined but never emitted").toEqual([]);
  });

  it("source: only a type import", () => {
    expect(source("failure-codes.ts")).not.toMatch(/^\s*import\s|require\(|from\s+["']/m);
  });
});
