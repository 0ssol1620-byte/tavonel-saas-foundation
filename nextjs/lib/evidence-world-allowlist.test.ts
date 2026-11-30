import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { AllowlistRefusal, assertAllowed, mdToHtml, projectResults, readAllowed, validateAllowlist } from "../scripts/evidence-world/build-evidence-world-input.mjs";

const allowlist = JSON.parse(readFileSync(join(__dirname, "../scripts/evidence-world/allowlist.json"), "utf8"));
const FOUNDATION_PACK = readFileSync(join(__dirname, "../content/evidence/public-claims-pack.json"));
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

describe("evidence world allowlist", () => {
  it("accepts the committed allowlist, and its claims pack pin equals the pack the site already serves", () => {
    expect(() => validateAllowlist(allowlist)).not.toThrow();
    const pack = allowlist.sources.find((s: { role: string }) => s.role === "claims");
    expect(pack.sha256).toBe(sha(FOUNDATION_PACK));
    expect(allowlist.sources.every((s: { decision: string }) => ["YES", "PROJ", "REF"].includes(s.decision))).toBe(true);
  });

  it.each([
    ["an IP register (legal hold)", "docs/ip/V4_DISCLOSURE_REGISTRY.yaml"],
    ["the FTO blueprint", "docs/north-star/TAVONEL_FTO_ABSORPTION_BLUEPRINT_v1.0.md"],
    ["an Arena complementarity matrix", "research/model_arena_20260903/reports/complementarity_20260906/complementarity_oracle_matrix.json"],
    ["the Arena registry (price snapshots)", "research/model_arena_20260903/model_registry.json"],
    ["router code", "packages/router/src/akc_router/engine.py"],
    ["a withheld failed hypothesis receipt", "docs/evidence/artifacts/folynta-blind-quality-detection-2026-08-08.json"],
    ["an internal regression receipt", "docs/evidence/product-core-semantic-qualification-2026-11-09.json"],
    ["a path that is simply not listed", "docs/evidence/FOLYNTA_PUBLIC_CLAIMS.md"],
    ["a path traversal", "docs/evidence/../ip/V4_DISCLOSURE_REGISTRY.yaml"],
    ["an absolute path", "/etc/passwd"],
    ["a windows path", "C:\\secrets\\key.txt"],
  ])("refuses %s", (_name, path) => {
    expect(() => assertAllowed(allowlist, path)).toThrow(AllowlistRefusal);
  });

  it("refuses an allowlist that opens a NO/HOLD source, a HOLD decision, or an unpinned entry", () => {
    const base = { schema: allowlist.schema, core: allowlist.core };
    const ok = { path: "docs/evidence/artifacts/folynta-measured-gpu-cost-2026-08-08.json", sha256: "a".repeat(64), decision: "YES", role: "receipt" };
    expect(() => validateAllowlist({ ...base, sources: [ok] })).not.toThrow();
    expect(() => validateAllowlist({ ...base, sources: [{ ...ok, path: "docs/ip/V4_DISCLOSURE_REGISTRY.yaml" }] })).toThrow(/deny rule/);
    expect(() => validateAllowlist({ ...base, sources: [{ ...ok, path: "research/experiments/EXP-0101/manifest.json" }] })).toThrow(/deny rule/);
    expect(() => validateAllowlist({ ...base, sources: [{ ...ok, decision: "HOLD" }] })).toThrow(/not publishable/);
    expect(() => validateAllowlist({ ...base, sources: [{ ...ok, decision: "NO" }] })).toThrow(/not publishable/);
    expect(() => validateAllowlist({ ...base, sources: [{ ...ok, sha256: "" }] })).toThrow(/pinned sha256/);
  });

  describe("reading from a Core ref", () => {
    const dir = mkdtempSync(join(tmpdir(), "ew-core-"));
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    const git = (...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { stdio: "pipe" });
    const rel = "docs/evidence/artifacts/folynta-measured-gpu-cost-2026-08-08.json";
    it("reads an allowlisted blob whose bytes match the pin, and refuses the same path when the bytes differ", () => {
      git("init", "-q");
      mkdirSync(dirname(join(dir, rel)), { recursive: true });
      writeFileSync(join(dir, rel), '{"a":1}\n');
      git("add", "-A"); git("commit", "-q", "-m", "one");
      const list = { schema: allowlist.schema, core: allowlist.core, sources: [{ path: rel, sha256: sha('{"a":1}\n'), decision: "YES", role: "receipt" }] };
      expect(readAllowed(list, dir, "HEAD", rel).buf.toString()).toBe('{"a":1}\n');
      writeFileSync(join(dir, rel), '{"a":2}\n');
      git("add", "-A"); git("commit", "-q", "-m", "two");
      expect(() => readAllowed(list, dir, "HEAD", rel)).toThrow(/hash mismatch/);
      // an off-list path in the same repo is refused before any read
      writeFileSync(join(dir, "docs-ip.yaml"), "x");
      expect(() => readAllowed(list, dir, "HEAD", "docs-ip.yaml")).toThrow(/not on the allowlist/);
    }, 60_000);
  });

  it("keeps the low-quality scan row and drops the held sections when projecting the campaign results", () => {
    const md = "# T\n\nintro\n\n## 3. Accuracy\n\n| type | acc |\n|---|---|\n| **Low-quality scans** | **36.9%** |\n\n## 7. Results that went against us\n\nsecret-held\n";
    const { md: kept, dropped } = projectResults(md, [3], { "7": "HOLD" });
    expect(kept).not.toContain("secret-held");
    expect(dropped).toEqual([{ section: 7, heading: "7. Results that went against us", reason: "HOLD" }]);
    expect(mdToHtml(kept)).toContain("<td><strong>36.9%</strong></td>");
  });
});
