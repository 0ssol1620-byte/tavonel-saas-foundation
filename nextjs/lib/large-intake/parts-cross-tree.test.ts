/**
 * The splitter restates numbers in a tree this one cannot import (`quarantine-sidecar/split-cloudrun/split_limits.py`).
 * This test reads that file as text, the way `intake-ceiling-cross-tree.test.ts` reads the processors, and fails when a
 * copy disagrees with the TypeScript it must equal: the source policy, the part limit of every intake-ceiling stage, the
 * refusal vocabulary and the retryable subset. It also pins what phase A did NOT do: nothing is wired and no ceiling moved.
 * No number is changed by this test.
 */
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { INTAKE_CEILING_STAGE, INTAKE_CEILING_STAGES } from "../../../shared/intakeCeiling";
import { SPLIT_POLICY } from "../intake/split-plan";
import { LARGE_DOCUMENT_POLICY } from "../operations-p0";
import { LARGE_INTAKE_SPLIT_FLAG, SPLITTER_IMPLEMENTED, splitterAvailable } from "./flags";
import { SPLIT_OPERATIONAL_CODES, SPLIT_REFUSAL_CODES, partLimitsFor } from "./parts";

const ROOT = resolve(import.meta.dirname, "..", "..", "..");
const SERVICE = "quarantine-sidecar/split-cloudrun";
// A Windows checkout is CRLF (core.autocrlf) and CI is LF; the anchors must see the same text.
const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8").replace(/\r\n/g, "\n");
const LIMITS = read(`${SERVICE}/split_limits.py`);

/** `2 * 1024 * MIB`, `5 * MIB`, `10_000`. A name other than MIB, a call or anything else is NaN and never matches. */
function integerLiteral(expression: string): number {
  const MIB = 1024 * 1024;
  const factors = expression.split("*").map((factor) => factor.trim());
  if (!factors.every((factor) => factor === "MIB" || /^\d[\d_]*$/.test(factor))) return Number.NaN;
  return factors.reduce((product, factor) => product * (factor === "MIB" ? MIB : Number(factor.replaceAll("_", ""))), 1);
}
const declared = (name: string) => integerLiteral(new RegExp(`^${name}: Final = (.+)$`, "m").exec(LIMITS)?.[1] ?? "");
const tupleOfStrings = (block: string) => [...block.matchAll(/"([A-Z0-9_]+)"/g)].map((match) => match[1]!);

describe("split_limits.py equals the TypeScript it restates", () => {
  it("the source policy is SPLIT_POLICY and LARGE_DOCUMENT_POLICY", () => {
    expect(declared("MAX_SOURCE_BYTES")).toBe(SPLIT_POLICY.splitSourceMaxBytes);
    expect(declared("MAX_SOURCE_BYTES")).toBe(LARGE_DOCUMENT_POLICY.splitSourceMaxBytes);
    expect(declared("MAX_SOURCE_PAGES")).toBe(SPLIT_POLICY.splitSourceMaxPages);
    expect(declared("MAX_SOURCE_PAGES")).toBe(LARGE_DOCUMENT_POLICY.splitSourceMaxPages);
    expect(declared("MAX_PARTS")).toBe(SPLIT_POLICY.splitPartLimit);
    expect(declared("MAX_PARTS")).toBe(LARGE_DOCUMENT_POLICY.splitPartLimit);
  });

  it("every stage's part limit is that stage's intake ceiling, and no stage is missing or extra", () => {
    const table = /^STAGE_PART_LIMITS: Final = \{\n([\s\S]*?)\n\}$/m.exec(LIMITS)?.[1] ?? "";
    const rows = [...table.matchAll(/^\s*"([0-9a-z]+)": \((.+?), (\d+)\),$/gm)].map((m) => ({ stage: m[1]!, bytes: integerLiteral(m[2]!), pages: Number(m[3]) }));
    expect(rows.map((row) => row.stage).sort()).toEqual(Object.keys(INTAKE_CEILING_STAGES).sort());
    for (const row of rows) {
      const ceiling = INTAKE_CEILING_STAGES[row.stage as keyof typeof INTAKE_CEILING_STAGES];
      expect({ bytes: row.bytes, pages: row.pages }, `stage ${row.stage}`).toEqual({ bytes: ceiling.maxSourceBytes, pages: ceiling.maxSourcePages });
      expect(partLimitsFor(row.stage === "1b" ? "1b" : (Number(row.stage) as 0 | 1))).toEqual({ maxBytes: row.bytes, maxPages: row.pages });
    }
  });

  it("the refusal vocabulary is the TypeScript vocabulary, in the same order", () => {
    const block = /^REFUSAL_CODES: Final = \(\n([\s\S]*?)\n\)$/m.exec(LIMITS)?.[1] ?? "";
    expect(tupleOfStrings(block)).toEqual([...SPLIT_REFUSAL_CODES]);
  });

  it("the retryable codes are the TypeScript retryable codes, and no verdict about a document is retryable", () => {
    const block = /^OPERATIONAL_CODES: Final = frozenset\(\{(.*)\}\)$/m.exec(LIMITS)?.[1] ?? "";
    expect(tupleOfStrings(block).sort()).toEqual([...SPLIT_OPERATIONAL_CODES].sort());
    for (const code of ["SPLIT_TIMEOUT", "SPLIT_CHILD_FAILED"]) expect(SPLIT_OPERATIONAL_CODES).not.toContain(code);
  });
});

/**
 * Review r1 note 1. The splitter alone ACCEPTS a cyclic page tree, a claimed 10,000,000 over three pages and a /Count below the real
 * leaf count (see test_core.py). The only thing that refuses them is `reconcilePageCounts` against the TypeScript probe, so phase B
 * cannot consume a splitter answer without it. A file that cuts a source, assembles a part manifest or names a splitter route must
 * also name `reconcilePageCounts` and the `probe_undecided` basis (so what a probe that cannot decide may admit is decided in the
 * open, not by default). This returns the paths that do not.
 */
const CONSUMER_NEEDLES = ["cutSource", "assemblePartManifest", "/v1/inspect", "/v1/split-part"];
function consumersThatSkipReconciliation(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([path]) => !/\.test\.ts$/.test(path) && !/large-intake\/parts\.ts$/.test(path))
    .filter(([, text]) => CONSUMER_NEEDLES.some((needle) => text.includes(needle)))
    .filter(([, text]) => !(text.includes("reconcilePageCounts") && text.includes("probe_undecided")))
    .map(([path]) => path);
}

describe("phase B cannot consume the splitter without reconciling its page count", () => {
  it("flags a consumer that skips the call, or that never says what probe_undecided admits", () => {
    expect(consumersThatSkipReconciliation({ "worker/split.ts": "await cutSource(facts, cut)" })).toEqual(["worker/split.ts"]);
    expect(consumersThatSkipReconciliation({ "worker/split.ts": "fetch(`${base}/v1/inspect`)" })).toEqual(["worker/split.ts"]);
    expect(consumersThatSkipReconciliation({ "worker/split.ts": "assemblePartManifest(s, p); reconcilePageCounts(n, probe)" })).toEqual(["worker/split.ts"]);
    expect(consumersThatSkipReconciliation({ "worker/split.ts": "cutSource(); reconcilePageCounts(n, probe); basis === 'probe_undecided'" })).toEqual([]);
    expect(consumersThatSkipReconciliation({ "worker/split.test.ts": "cutSource()", "lib/large-intake/parts.ts": "export function cutSource" })).toEqual([]);
    expect(consumersThatSkipReconciliation({ "lib/unrelated.ts": "export const x = 1" })).toEqual([]);
  });

  it("no file in the places a call would be written consumes the splitter without it (vacuous in phase A: nothing is wired)", () => {
    const files: Record<string, string> = {};
    const walk = (directory: string) => {
      for (const entry of readdirSync(resolve(ROOT, directory), { withFileTypes: true })) {
        const path = `${directory}/${entry.name}`;
        if (entry.isDirectory()) { if (entry.name !== "node_modules" && entry.name !== ".next") walk(path); continue; }
        if (/\.(ts|tsx|mjs|js)$/.test(entry.name)) files[path] = read(path);
      }
    };
    ["quarantine-sidecar/foundation-cdr-worker/src", "nextjs/lib/large-intake"].forEach(walk);
    expect(consumersThatSkipReconciliation(files)).toEqual([]);
    expect(Object.keys(files).some((path) => /large-intake\/parts\.ts$/.test(path)), "the scan must really reach parts.ts").toBe(true);
    expect(files["nextjs/lib/large-intake/parts.ts"]).toContain("export function reconcilePageCounts");
  }, 30_000);
});

describe("phase A wired nothing and raised nothing", () => {
  it("the intake ceiling stage in force is 1, and stage 0 and 1b keep their numbers", () => {
    expect(INTAKE_CEILING_STAGE).toBe(1);
    expect(INTAKE_CEILING_STAGES["1b"]).toEqual({ maxSourceBytes: INTAKE_CEILING_STAGES[1].maxSourceBytes, maxSourcePages: 80 });
    expect(INTAKE_CEILING_STAGES[0]).toEqual({ maxSourceBytes: 5 * 1024 * 1024, maxSourcePages: 80 });
  });

  it("the product still reports the splitter unavailable, whatever the flag says", () => {
    expect(SPLITTER_IMPLEMENTED).toBe(false);
    expect(splitterAvailable({ [LARGE_INTAKE_SPLIT_FLAG]: "true" })).toBe(false);
  });

  it("nothing outside the service and parts.ts names the service, its secret or its host list", () => {
    const needles = ["tavonel-split", "TAVONEL_SPLIT_HMAC", "TAVONEL_SPLIT_ALLOWED_HOST_SUFFIXES", "split-cloudrun"];
    // The places that would call the service: the product's large-intake code and the Cloudflare worker that holds the CDR URL and HMAC.
    // (A whole-tree walk of nextjs/ takes 15 s on a Windows checkout; these two are where a call would have to be written.)
    const roots = ["quarantine-sidecar/foundation-cdr-worker/src", "nextjs/lib/large-intake"];
    const own = (path: string) => /large-intake\/parts(?:-cross-tree)?(?:\.test)?\.ts$/.test(path);
    const offenders: string[] = [];
    const walk = (directory: string) => {
      for (const entry of readdirSync(resolve(ROOT, directory), { withFileTypes: true })) {
        const path = `${directory}/${entry.name}`;
        if (entry.isDirectory()) { if (entry.name !== "node_modules" && entry.name !== ".next") walk(path); continue; }
        if (!/\.(ts|tsx|mjs|js|json|jsonc|yaml|yml)$/.test(entry.name) || own(path)) continue;
        const text = read(path);
        if (needles.some((needle) => text.includes(needle))) offenders.push(path);
      }
    };
    roots.forEach(walk);
    expect(offenders).toEqual([]);
    expect(read("quarantine-sidecar/foundation-cdr-worker/wrangler.jsonc")).not.toMatch(/tavonel-split|SPLIT_HMAC/);
  }, 30_000); // a directory walk: slow on a loaded Windows checkout, not a hang
});
