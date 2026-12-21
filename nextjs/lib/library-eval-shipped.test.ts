import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { judgeAcceptance, verifyGoldManifest } from "./library-eval-gate";
import { fingerprintOfPublicKey, goldSigningBytes, type GoldManifest, type GoldManifestBody } from "./library-eval-manifest";
import { TRUSTED_GOLD_KEYS } from "./library-eval-trusted-keys";

/*
  The production wiring, UNMOCKED. The acceptance gate in shipped code has no registry parameter, no test hook and no
  environment switch: the only registry it can read is library-eval-trusted-keys.ts, which ships empty. The tests of the
  verification logic replace that one module with vi.mock (library-eval-manifest.test.ts); nothing of that exists below.
*/

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const root = path.resolve(here, "..");
const sha = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const isTest = (file: string) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(file);

/** Every non-test source file the Next app is built from (never node_modules, build output or tests). */
function shippedSources(dir = root, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (["node_modules", ".next", ".git", "coverage", "e2e", "eval"].includes(name)) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) shippedSources(full, out);
    else if (/\.(ts|tsx|mjs|js|cjs)$/.test(name) && !isTest(name) && !name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}
const importsOf = (source: string): string[] => [...source.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]!);
const resolveRel = (from: string, spec: string): string | null => {
  if (!spec.startsWith(".")) return null;
  const base = path.resolve(path.dirname(from), spec);
  return [base + ".ts", base + ".tsx", path.join(base, "index.ts")].find(existsSync) ?? null;
};
function graphOf(entry: string): string[] {
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const spec of importsOf(readFileSync(file, "utf8"))) { const next = resolveRel(file, spec); if (next) walk(next); }
  };
  walk(entry);
  return [...seen];
}
const gateEntry = path.join(here, "library-eval-gate.ts");

describe("the shipped gate", () => {
  it("reads a registry that ships empty and frozen", () => {
    expect(TRUSTED_GOLD_KEYS).toEqual([]);
    expect(Object.isFrozen(TRUSTED_GOLD_KEYS)).toBe(true);
  });

  it("answers BLOCKED trusted_key_registry_empty for a perfectly signed manifest, whatever environment variables are set", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    expect(fingerprintOfPublicKey(publicKey)).toMatch(/^[0-9a-f]{64}$/);
    const body: GoldManifestBody = {
      schema: "tavonel.gold_manifest.v1", provenance: "human_gold", signerKeyId: "labeller-1", signedAt: "2026-12-01T00:00:00Z",
      labellerInstructions: { ref: "LI", sha256: sha("i") }, rights: { cleared: true, referenceId: "R" },
      strata: { definitionSha256: sha("s"), minDocsPerStratum: 30, language: ["en"], domain: ["legal"] },
      documents: Array.from({ length: 500 }, (_, i) => ({ id: `g-${i}`, contentSha256: sha(`c-${i}`), language: "en", domain: "legal", gold: ["A"] })),
      agreement: { metric: "alpha", value: 0.9, annotators: 2, docsDoubleLabelled: 100 },
    };
    const manifest: GoldManifest = { ...body, signature: { algorithm: "ed25519", keyId: "labeller-1", value: sign(null, goldSigningBytes(body), privateKey).toString("base64") } };
    const docs = manifest.documents.map((d) => ({ id: d.id, language: d.language, domain: d.domain, gold: d.gold }));
    const preds = manifest.documents.map((d) => ({ id: d.id, status: "accepted" as const, labels: d.gold, contentSha256: d.contentSha256 }));
    const saved = { VITEST: process.env.VITEST, NODE_ENV: process.env.NODE_ENV };
    try {
      for (const env of [{ VITEST: "1", NODE_ENV: "test" }, { VITEST: "", NODE_ENV: "production" }, { VITEST: "true", NODE_ENV: "development" }]) {
        Object.assign(process.env, env);
        expect(judgeAcceptance({ docs, preds, manifest })).toMatchObject({ verdict: "BLOCKED", reasons: ["trusted_key_registry_empty"] });
        expect(verifyGoldManifest(manifest)).toEqual({ ok: false, reasons: ["trusted_key_registry_empty"] });
      }
    } finally {
      for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    }
  });
});

describe("no test seam exists in shipped code", () => {
  it("the import graph of the public gate is exactly the gate, its core, the manifest definitions, the evaluator and the empty registry", () => {
    const names = graphOf(gateEntry).map((f) => path.basename(f)).sort();
    expect(names).toEqual(["library-eval-gate-core.ts", "library-eval-gate.ts", "library-eval-manifest.ts", "library-eval-trusted-keys.ts", "library-eval.ts"]);
    for (const file of graphOf(gateEntry)) {
      expect(isTest(file), file).toBe(false);
      expect(/testing|mock|fixture|synthetic/i.test(path.basename(file)), file).toBe(false);
    }
  });

  it("no module in the gate's graph reads the environment, names a test run, or accepts a registry from a caller", () => {
    for (const file of graphOf(gateEntry)) {
      const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
      expect(code, path.basename(file)).not.toMatch(/process\.env|import\.meta\.env|\bVITEST\b|NODE_ENV|WithRegistry|test_registry_outside_tests|underTest/);
    }
    const core = readFileSync(path.join(here, "library-eval-gate-core.ts"), "utf8");
    expect(core).not.toMatch(/export (async )?function \w+\([^)]*(registry|keys)\b/i);
    expect(existsSync(path.join(here, "library-eval-testing.ts"))).toBe(false);
  });

  it("no non-test source anywhere in the app imports the core, a testing module or the trusted-key list except through the gate", () => {
    const offenders: string[] = [];
    for (const file of shippedSources()) {
      const base = path.basename(file);
      for (const spec of importsOf(readFileSync(file, "utf8"))) {
        if (/library-eval-testing/.test(spec)) offenders.push(`${base} -> ${spec}`);
        if (/library-eval-gate-core/.test(spec) && base !== "library-eval-gate.ts") offenders.push(`${base} -> ${spec}`);
        if (/library-eval-trusted-keys/.test(spec) && !["library-eval-gate-core.ts", "library-eval-gate.ts"].includes(base)) offenders.push(`${base} -> ${spec}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the transpiled gate bundle contains no seam: no env access, no registry parameter name, no test-registry reason", () => {
    const bundle = graphOf(gateEntry).map((file) => ts.transpileModule(readFileSync(file, "utf8"), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, removeComments: true } }).outputText).join("\n");
    expect(bundle.length).toBeGreaterThan(1000);
    expect(bundle).not.toMatch(/process\.env|VITEST|NODE_ENV|WithRegistry|test_registry_outside_tests/);
  });

  it("a Next build output, when one exists, does not contain the seam either", () => {
    const out = path.join(root, ".next", "server");
    if (!existsSync(out)) return; // nothing built in this checkout; the transpiled bundle above is the check
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.js$/.test(name) && /trusted_key_registry_empty/.test(readFileSync(full, "utf8")) && /test_registry_outside_tests|judgeAcceptanceWithRegistry/.test(readFileSync(full, "utf8"))) hits.push(full);
      }
    };
    walk(out);
    expect(hits).toEqual([]);
  });
});
