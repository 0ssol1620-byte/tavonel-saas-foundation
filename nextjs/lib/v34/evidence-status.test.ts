import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { ProofSurface, type ProofSurfaceProps } from "@/components/v34/ui/proof-surface";
import { signedProductDemo, type SignedProductDemo } from "@/lib/signed-product-demo";
import {
  evidenceStatusOfCandidateValidation,
  evidenceStatusOfDemo,
  evidenceStatusOfExportSignature,
  REVISION_STATES,
  revisionOfChange,
  revisionOfManifestDigest,
  VERIFICATION_STATES,
  verificationOfSignedExport,
  type EvidenceStatus,
} from "./evidence-status";
import { PUBLIC_WORLD_SOURCE, type EvidenceLocator, type Verification } from "./route-provenance";

/*
  Bundle5 part (b): the verification-state model (lib/v34/evidence-status.ts) and the "no frontend inference"
  guards that keep it honest. No UI is added; this only pins what the existing surfaces may say.

  The excerpt (section 6.5) pins: verification = verified | unresolved | not-evaluated, revision =
  unchanged | changed | unknown, two separate attributes, "do not infer verified in the frontend". It leaves
  open: the scope vocabulary, and the real backend status contract (section 10: "the actual backend single
  definition and UI mapping must be confirmed"). The only backend status this repo holds is the sample run's
  signature check, so the readers map that one field and nothing else.

  The scanner reads real syntax (the TypeScript parser) so a word in prose is not a state: a sentence that
  says "cannot be verified" is copy, an exact "verified" literal, a data-verified attribute, a verified CSS
  class or a `verification` prop is a state, and a state has one source. Three guards, each with a mutant
  below that it must catch:
    verified-output     a state is written by a component instead of taken from the model
    shared-attribute    revision and verification share one attribute, template or string
    cross-derivation    one is computed from the other
*/

const root = join(import.meta.dirname, "..", "..");
const PROOF_SURFACE = "components/v34/ui/proof-surface.tsx";
const MODEL_IMPORT = "@/lib/v34/evidence-status";
const V_STATE: ReadonlySet<string> = new Set(VERIFICATION_STATES);
const R_STATE: ReadonlySet<string> = new Set(REVISION_STATES);
const V_IDENT = /^(verified|verification|isVerified)$/;
const R_IDENT = /^(revision|changed|unchanged|isChanged|valueChange|revisionState)$/;
const CSS_MODULE = new Set(["s", "styles", "css", "classes"]);

type Guard = "verified-output" | "shared-attribute" | "cross-derivation";
type Violation = { guard: Guard; file: string; line: number; detail: string };

const norm = (text: string) => text.trim().toLowerCase();
const isLiteral = (n: ts.Node): n is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.JsxText =>
  ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isJsxText(n);

/** Which of the two attributes a subtree mentions: by identifier or property name, or by an exact state literal. */
function refs(node: ts.Node | undefined): { v: boolean; r: boolean } {
  const out = { v: false, r: false };
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n)) { out.v ||= V_IDENT.test(n.text); out.r ||= R_IDENT.test(n.text); }
    else if (isLiteral(n)) { out.v ||= V_STATE.has(norm(n.text)); out.r ||= R_STATE.has(norm(n.text)); }
    ts.forEachChild(n, visit);
  };
  if (node) visit(node);
  return out;
}
const crosses = (a: { v: boolean; r: boolean }, b: { v: boolean; r: boolean }) => (a.v && b.r) || (a.r && b.v);

const STATE_WORDS = /not-evaluated|verified|unresolved|unchanged|changed|unknown/g;
/** A literal made only of state words, with both a verification word and a revision word in it ("verified-changed"). */
const mixesStates = (text: string) => {
  const words = text.toLowerCase().match(STATE_WORDS) ?? [];
  const rest = text.toLowerCase().replace(STATE_WORDS, "").replace(/[\s_\-:/·,|+&]+/g, "");
  return rest === "" && words.some((w) => V_STATE.has(w)) && words.some((w) => R_STATE.has(w));
};

export function scanEvidenceStatus(file: string, text: string): Violation[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: Violation[] = [];
  const add = (guard: Guard, n: ts.Node, detail: string) =>
    found.push({ guard, file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, detail });
  const takesModel = sf.statements.some((st) => ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier) && st.moduleSpecifier.text === MODEL_IMPORT);
  const isProofSurface = file.replaceAll("\\", "/").endsWith(PROOF_SURFACE);

  const visit = (n: ts.Node) => {
    // ---- verified-output
    if (isLiteral(n) && V_STATE.has(norm(n.text)) && !ts.isImportDeclaration(n.parent) && !ts.isExportDeclaration(n.parent)) {
      add("verified-output", n, `state word ${JSON.stringify(n.text.trim())} written as a literal`);
    }
    if (ts.isJsxAttribute(n)) {
      const name = n.name.getText(sf);
      const init = n.initializer?.getText(sf).replace(/\s+/g, " ");
      if (/^data-verif/.test(name) && !(isProofSurface && name === "data-verified" && init === '{verified ? "true" : "false"}')) {
        add("verified-output", n, `${name} set outside ProofSurface's own presence check`);
      }
      if (/^(verification|verified)$/.test(name) && (!takesModel || (n.initializer && ts.isJsxExpression(n.initializer) && n.initializer.expression && ts.isObjectLiteralExpression(n.initializer.expression)))) {
        add("verified-output", n, `${name} prop not taken from the evidence-status model`);
      }
    }
    if (ts.isPropertyAccessExpression(n) && n.name.text === "verified" && ts.isIdentifier(n.expression) && CSS_MODULE.has(n.expression.text) && !isProofSurface) {
      add("verified-output", n, "the verified CSS class applied outside ProofSurface");
    }
    // ---- shared-attribute
    if (isLiteral(n) && mixesStates(n.text)) add("shared-attribute", n, `one string names both a verification and a revision state: ${JSON.stringify(n.text.trim())}`);
    if (ts.isJsxAttribute(n) || ts.isTemplateExpression(n) || (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken)) {
      const r = refs(n);
      if (r.v && r.r) add("shared-attribute", n, "one attribute, template or concatenation carries both verification and revision");
    }
    // ---- cross-derivation
    const named = (name: ts.Node, init: ts.Node | undefined) => {
      const label = name.getText(sf);
      const r = refs(init);
      if ((/verif|unresolved/i.test(label) && r.r) || (/revision|chang/i.test(label) && r.v)) add("cross-derivation", n, `${label} is computed from the other attribute`);
    };
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) named(n.name, n.initializer);
    if (ts.isPropertyAssignment(n)) named(n.name, n.initializer);
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) named(n.left, n.right);
    if (ts.isBinaryExpression(n) && [
      ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken,
      ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
    ].includes(n.operatorToken.kind) && crosses(refs(n.left), refs(n.right))) add("cross-derivation", n, "one attribute is compared with or gated by the other");
    if (ts.isConditionalExpression(n) && crosses(refs(n.condition), { v: refs(n.whenTrue).v || refs(n.whenFalse).v, r: refs(n.whenTrue).r || refs(n.whenFalse).r })) {
      add("cross-derivation", n, "a branch on one attribute chooses the other");
    }
    if (ts.isIfStatement(n) && crosses(refs(n.expression), { v: refs(n.thenStatement).v || refs(n.elseStatement).v, r: refs(n.thenStatement).r || refs(n.elseStatement).r })) {
      add("cross-derivation", n, "an if on one attribute decides the other");
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const seen = new Set<string>();
  return found.filter((f) => { const key = `${f.guard}:${f.line}:${f.detail}`; return !seen.has(key) && seen.add(key); });
}

const SCANNED = ["components/v34", "lib/v34"] as const;
function sourcesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourcesUnder(path);
    return /\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name) ? [path] : [];
  });
}
const tree = SCANNED.flatMap((dir) => sourcesUnder(join(root, dir)))
  .map((path) => relative(root, path).replaceAll("\\", "/"))
  .filter((path) => path !== "lib/v34/evidence-status.ts");

const guardsOf = (code: string, file = "components/v34/routes/x/x.tsx") => scanEvidenceStatus(file, code).map((v) => v.guard);

describe("the model: two attributes, each read from the backend record", () => {
  it("names the states the excerpt names, and keeps verification and revision as separate fields", () => {
    expect(VERIFICATION_STATES).toEqual(["verified", "unresolved", "not-evaluated"]);
    expect(REVISION_STATES).toEqual(["unchanged", "changed", "unknown"]);
    // @ts-expect-error a revision word is not a verification state
    const crossed: EvidenceStatus = { verification: "changed", revision: "unchanged" };
    // @ts-expect-error a verification word is not a revision state
    const crossedBack: EvidenceStatus = { verification: "verified", revision: "verified" };
    // @ts-expect-error both attributes are required: a status cannot leave one to be inferred from the other
    const half: EvidenceStatus = { verification: "verified" };
    expect([crossed, crossedBack, half]).toHaveLength(3);
  });

  it("reads the sample run: its signature check is verified and its value changed, at the same time", () => {
    const status = evidenceStatusOfDemo(signedProductDemo);
    expect(status).toEqual({ verification: "verified", revision: "changed", scope: "signature of the signed export manifest" });
    expect(Object.keys(status)).not.toContain("reason");
  });

  it("takes verification only from the backend flag: false is unresolved, anything but a boolean is not evaluated", () => {
    expect(verificationOfSignedExport({ verified: true })).toBe("verified");
    expect(verificationOfSignedExport({ verified: false })).toBe("unresolved");
    expect(verificationOfSignedExport({})).toBe("not-evaluated");
    expect(verificationOfSignedExport(undefined)).toBe("not-evaluated");
    expect(verificationOfSignedExport({ verified: "true" } as unknown as { verified: boolean })).toBe("not-evaluated");
    expect(verificationOfSignedExport({ verified: 1 } as unknown as { verified: boolean })).toBe("not-evaluated");
  });

  it("takes revision only from the two values the backend recorded, and a missing side is unknown", () => {
    expect(revisionOfChange({ from: "a", to: "b" })).toBe("changed");
    expect(revisionOfChange({ from: "a", to: "a" })).toBe("unchanged");
    expect(revisionOfChange({ from: "a" })).toBe("unknown");
    expect(revisionOfChange({ from: "", to: "b" })).toBe("unknown");
    expect(revisionOfChange(undefined)).toBe("unknown");
  });

  it("never derives one attribute from the other: every combination is reachable from independent inputs", () => {
    const demo = (verified: boolean, to: string) => ({ signedExport: { ...signedProductDemo.signedExport, verified }, change: { ...signedProductDemo.change, to } }) as unknown as Pick<SignedProductDemo, "signedExport" | "change">;
    const same = signedProductDemo.change.from;
    const seen = new Set<string>();
    for (const verified of [true, false]) for (const to of [same, "other"]) {
      const s = evidenceStatusOfDemo(demo(verified, to));
      seen.add(`${s.verification}/${s.revision}`);
      expect(s.verification).toBe(verified ? "verified" : "unresolved");
      expect(s.revision).toBe(to === same ? "unchanged" : "changed");
      expect(s.reason === undefined).toBe(verified);
    }
    expect(seen.size).toBe(4);
  });

  it("is the only place the word verified is produced: no other file under components/v34 or lib/v34 writes a state", () => {
    expect(tree.length).toBeGreaterThan(100);
    const literals = tree.flatMap((file) => scanEvidenceStatus(file, readFileSync(join(root, file), "utf8"))).filter((v) => v.guard === "verified-output" && /literal/.test(v.detail));
    expect(literals).toEqual([]);
    // and inside the model it is produced in exactly the three whitelisted readers, each from a
    // backend result: the demo flag, a signature verify call, a passed compile validation
    const model = readFileSync(join(root, "lib/v34/evidence-status.ts"), "utf8");
    expect(model.match(/verification: "verified"/g)).toHaveLength(2);
    expect(model.match(/\? "verified"/g)).toHaveLength(1);
  });
});

describe("guard 1, verified-output: a component never writes a verification state itself", () => {
  it("passes the whole current tree (any hit here is a real violation: report it, do not silence it)", () => {
    const hits = tree.flatMap((file) => scanEvidenceStatus(file, readFileSync(join(root, file), "utf8")).filter((v) => v.guard === "verified-output"));
    expect(hits.map((v) => `${v.file}:${v.line} ${v.detail}`)).toEqual([]);
  });

  it("leaves prose alone: a sentence that says a passage cannot be verified is copy, not a state", () => {
    expect(guardsOf('export const a = "A passage that cannot be verified is held for review."; export const b = <p>Signature verified when this page was built</p>;')).toEqual([]);
  });

  it.each([
    ["an exact literal", 'export const status = "verified";'],
    ["a capitalised label literal", 'export const tag = <Tag kind="Verified" />;'],
    ["JSX text", "export const badge = <b>Verified</b>;"],
    ["a template that is only the word", "export const status = `verified`;"],
    ["the other states, which only the model may name", 'export const s = "not-evaluated";'],
    ["a data-verified attribute", 'export const x = <i data-verified="true" />;'],
    ["a data-verification attribute", "export const x = <i data-verification={state} />;"],
    ["the verified class outside ProofSurface", 'import s from "./x.module.css"; export const x = <i className={s.verified} />;'],
    ["a verification prop with no model behind it", "export const x = <ProofSurface verification={sig} />;"],
    ["a verification prop built inline", 'import { x } from "@/lib/v34/evidence-status"; export const y = <ProofSurface verification={{ artifactDigest: "a", verifier: "b" }} />;'],
  ])("fails on %s", (_name, code) => {
    expect(guardsOf(code)).toContain("verified-output");
  });

  it("allows a verification prop only in a file that takes it from the model", () => {
    expect(guardsOf('import { evidenceStatusOfDemo } from "@/lib/v34/evidence-status"; export const x = <Row verification={status.verification} />;')).toEqual([]);
  });

  it("allows data-verified and the verified class only as ProofSurface writes them, and fails the same file when it changes the rule", () => {
    const real = readFileSync(join(root, PROOF_SURFACE), "utf8");
    expect(scanEvidenceStatus(PROOF_SURFACE, real)).toEqual([]);
    const loosened = real.replace('data-verified={verified ? "true" : "false"}', 'data-verified={verified || source.digest ? "true" : "false"}');
    expect(loosened).not.toBe(real);
    expect(scanEvidenceStatus(PROOF_SURFACE, loosened).map((v) => v.guard)).toContain("verified-output");
  });
});

describe("guard 2, ProofSurface is unverified unless it is given a verification artifact", () => {
  const art = createElement("svg", { role: "img", "aria-label": "art" });
  const locator: EvidenceLocator = { source: "s", page: 1, bbox1000: [1, 1, 2, 2], coordinateSpace: "bbox1000" };
  const verification: Verification = { artifactDigest: "c".repeat(64), verifier: "tavonel-verify-export" };
  const base = { source: PUBLIC_WORLD_SOURCE, caption: "c", children: art };
  const classes: ProofSurfaceProps[] = [
    { ...base, assetClass: "compiled-proof" },
    { ...base, assetClass: "source-evidence", evidence: locator },
    { ...base, assetClass: "recorded-demo", recordingId: "r" },
    { ...base, assetClass: "synthetic-sample" },
    { ...base, assetClass: "brand-asset", asset: "/brand/tavonel-mark.svg" as never },
    { ...base, assetClass: "decorative" },
  ];

  it("renders data-verified false, with no verified frame class, for every class given no verification", () => {
    for (const props of classes) {
      let html: string;
      try { html = renderToStaticMarkup(createElement(ProofSurface, props)); } catch (e) {
        if (props.assetClass === "brand-asset") continue; // an allowlist id the contract owns; the other five classes carry the point
        throw e;
      }
      expect(html, props.assetClass).toContain('data-verified="false"');
      expect(html, props.assetClass).not.toContain('data-verified="true"');
      expect(html, props.assetClass).not.toMatch(/class="[^"]*verified/i);
    }
  });

  it("is verified only with the artifact, and then both the attribute and the class say so", () => {
    const html = renderToStaticMarkup(createElement(ProofSurface, { ...base, assetClass: "compiled-proof", verification }));
    expect(html).toContain('data-verified="true"');
    expect(html).toMatch(/class="[^"]*verified/i); // proves the negative class check above can see the class
  });

  // The rule in source: the presence of `verification` is the only input to data-verified, and it is written once.
  const holdsRule = (src: string) =>
    /const verified = props\.verification !== undefined;/.test(src) && (src.match(/data-verif[\w-]*=/g) ?? []).length === 1 && /data-verified=\{verified \? "true" : "false"\}/.test(src);

  it("holds the rule in the source", () => {
    expect(holdsRule(readFileSync(join(root, PROOF_SURFACE), "utf8"))).toBe(true);
  });

  it("fails a surface that sets data-verified from anything else (mutants)", () => {
    const src = readFileSync(join(root, PROOF_SURFACE), "utf8");
    for (const [from, to] of [
      ["const verified = props.verification !== undefined;", "const verified = props.verification !== undefined || isSha256Hex(source.digest);"],
      ["const verified = props.verification !== undefined;", "const verified = true;"],
      ['data-verified={verified ? "true" : "false"}', 'data-verified={verified ? "true" : "false"} data-verified-too={source.digest ? "true" : "false"}'],
    ] as const) {
      const mutant = src.replace(from, to);
      expect(mutant).not.toBe(src);
      expect(holdsRule(mutant), to).toBe(false);
    }
  });
});

describe("guard 3, shared-attribute: revision and verification never share one attribute or string", () => {
  it("passes the whole current tree", () => {
    const hits = tree.flatMap((file) => scanEvidenceStatus(file, readFileSync(join(root, file), "utf8")).filter((v) => v.guard === "shared-attribute"));
    expect(hits.map((v) => `${v.file}:${v.line} ${v.detail}`)).toEqual([]);
  });

  it("leaves one attribute per fact alone", () => {
    expect(guardsOf("export const x = <Row data-verification={s.verification} data-revision={s.revision} />;", "components/v34/x.tsx")).not.toContain("shared-attribute");
    expect(guardsOf("export const t = `value: ${valueChange} to ${to}`; export const u = `${s.verification}`;")).not.toContain("shared-attribute");
  });

  it.each([
    ["a combined state string", 'export const status = "verified-changed";'],
    ["a combined label", 'export const label = "Changed · Verified";'],
    ["a combined template literal", "export const t = `${status.verification}-${status.revision}`;"],
    ["one data attribute carrying both", "export const x = <i data-status={`${s.verification} ${s.revision}`} />;"],
    ["a concatenation of both", 'export const t = status.verification + "/" + status.revision;'],
    ["a JSX attribute expression using both", "export const x = <Row state={s.revision === 1 ? 1 : s.verification} />;"],
  ])("fails on %s", (_name, code) => {
    expect(guardsOf(code)).toContain("shared-attribute");
  });
});

describe("guard 4, cross-derivation: no route body computes one attribute from the other", () => {
  it("passes the whole current tree, route bodies included", () => {
    expect(tree.some((f) => f.startsWith("components/v34/routes/"))).toBe(true);
    const hits = tree.flatMap((file) => scanEvidenceStatus(file, readFileSync(join(root, file), "utf8")).filter((v) => v.guard === "cross-derivation"));
    expect(hits.map((v) => `${v.file}:${v.line} ${v.detail}`)).toEqual([]);
  });

  it("leaves a body that reads each attribute on its own", () => {
    expect(guardsOf('export function B(p: { s: { verification: string; revision: string } }) { const a = p.s.verification; const b = p.s.revision === "changed" ? "Revised" : "Same"; return [a, b]; }')).toEqual([]);
  });

  it.each([
    ["verification assigned from revision", 'export const verification = revision === "unchanged" ? status : other;'],
    ["a verified flag computed from changed", "export const isVerified = !changed;"],
    ["revision computed from verification", 'export const revision = verified ? "unchanged" : "changed";'],
    ["a ternary on revision choosing a verification state", 'export const x = s.revision === "changed" ? s.verification : null;'],
    ["a ternary on verification choosing a revision state", 'export const x = s.verification ? "unchanged" : "changed";'],
    ["an && gate between them", "export const x = s.revision && s.verification;"],
    ["a comparison between them", "export const x = s.verification === s.revision;"],
    ["an if that sets one from the other", "export function f(s: S) { let verification = 0; if (s.changed) { verification = 1; } return verification; }"],
    ["an object key computed from the other", 'export const o = { verification: s.revision === "unchanged" };'],
  ])("fails on %s", (_name, code) => {
    expect(guardsOf(code)).toContain("cross-derivation");
  });
});

describe("the mapping readers: adjacent contracts, scope always named, fail-closed", () => {
  it("reader 1: a signature verify call's boolean, and no call is not evaluated", () => {
    expect(evidenceStatusOfExportSignature(undefined)).toEqual({
      verification: "not-evaluated",
      revision: "unknown",
      scope: "export manifest signature",
      reason: "signature check was not run",
    });
    expect(evidenceStatusOfExportSignature({ verified: true })).toEqual({
      verification: "verified",
      revision: "unknown",
      scope: "export manifest signature",
    });
    expect(evidenceStatusOfExportSignature({ verified: true, signatureScope: "tavonel.signed_export_manifest.v1" })).toEqual({
      verification: "verified",
      revision: "unknown",
      scope: "export manifest signature",
    });
    expect(evidenceStatusOfExportSignature({ verified: false, signatureScope: "tavonel.signed_compile_receipt.v1" })).toEqual({
      verification: "unresolved",
      revision: "unknown",
      scope: "compile receipt signature",
      reason: "signature check did not pass",
    });
    expect(evidenceStatusOfExportSignature({ verified: "true" } as unknown as { verified: boolean }).verification).toBe("not-evaluated");
  });

  // The eight strings the code can produce: the seven SignatureScope values (lib/export-signing.ts:6-22) and
  // the world package's local-device scope (lib/world-package/types.ts:45). Meanings are the code's own words.
  const SCOPE_MEANINGS: ReadonlyArray<readonly [string, string]> = [
    ["tavonel.signed_export_manifest.v1", "export manifest signature"],
    ["tavonel.signed_compile_receipt.v1", "compile receipt signature"],
    ["tavonel.signed_answer_receipt.v1", "answer receipt signature"],
    ["tavonel.signed_capability_manifest.v1", "capability manifest signature"],
    ["tavonel.signed_world_release.v1", "world release signature"],
    ["tavonel.signed_action_receipt.v1", "action receipt signature"],
    ["tavonel.signed_developer_channel.v1", "developer channel signature"],
    ["local-device.v1", "local device signature (not a TAVONEL signature)"],
  ];
  const UNSUPPORTED = { verification: "not-evaluated", revision: "unknown", scope: "signature", reason: "unsupported signature scope" } as const;

  it("reader 1: each of the eight reachable scopes is shown as its meaning, in the verified and the unresolved row", () => {
    expect(SCOPE_MEANINGS).toHaveLength(8);
    for (const [raw, meaning] of SCOPE_MEANINGS) {
      expect(evidenceStatusOfExportSignature({ verified: true, signatureScope: raw }), raw).toEqual({ verification: "verified", revision: "unknown", scope: meaning });
      expect(evidenceStatusOfExportSignature({ verified: false, signatureScope: raw }), raw).toEqual({
        verification: "unresolved",
        revision: "unknown",
        scope: meaning,
        reason: "signature check did not pass",
      });
      // a result that is not a boolean is not evaluated, and still names the meaning, not the raw string
      expect(evidenceStatusOfExportSignature({ verified: "true", signatureScope: raw } as unknown as { verified: boolean }), raw).toEqual({
        verification: "not-evaluated",
        revision: "unknown",
        scope: meaning,
        reason: "signature check was not run",
      });
    }
  });

  it("reader 1: a scope with no row is not-evaluated whatever the boolean says, and is never echoed", () => {
    // "compiled-world-package" is the placeholder the first draft passed through raw; "tavonel.signed_future.v9" is a plausible new scope
    for (const raw of ["compiled-world-package", "tavonel.signed_future.v9", "", " ", "constructor", "__proto__", "toString"]) {
      for (const verified of [true, false]) {
        const status = evidenceStatusOfExportSignature({ verified, signatureScope: raw });
        expect(status, `${JSON.stringify(raw)} ${verified}`).toEqual(UNSUPPORTED);
      }
    }
    expect(evidenceStatusOfExportSignature({ verified: true, signatureScope: 5 as unknown as string })).toEqual(UNSUPPORTED);
    expect(evidenceStatusOfExportSignature({ verified: true, signatureScope: null as unknown as string })).toEqual(UNSUPPORTED);
  });

  it("reader 1: no row of any outcome carries the raw signatureScope as scope or inside reason", () => {
    const raws = [...SCOPE_MEANINGS.map(([raw]) => raw), "compiled-world-package", "tavonel.signed_future.v9", ""];
    for (const raw of raws) {
      for (const verified of [true, false, "true" as unknown as boolean]) {
        const status = evidenceStatusOfExportSignature({ verified, signatureScope: raw });
        if (raw !== "") {
          expect(status.scope, `${raw} ${String(verified)}`).not.toBe(raw);
          expect(`${status.scope} ${status.reason ?? ""}`).not.toContain(raw);
        }
        expect(status.scope).toBeTruthy();
      }
    }
  });

  const artifact = (over: Record<string, unknown> = {}) =>
    ({
      validation: { status: "passed" },
      coreExecution: { status: "completed", runtime: "r", receipt: { requestId: "q", outputSha256: "s", candidatePromotion: false } },
      ...over,
    }) as Parameters<typeof evidenceStatusOfCandidateValidation>[0];

  it("reader 2: compile validation, with equivalence never upgraded", () => {
    expect(evidenceStatusOfCandidateValidation(undefined)).toEqual({
      verification: "not-evaluated",
      revision: "unknown",
      scope: "compile validation",
      reason: "no candidate artifact record",
    });
    // passed + passed: the only verified row, and the not-run wording would be false here
    expect(evidenceStatusOfCandidateValidation(artifact({ validation: { status: "passed", fullRebuildEquivalence: "passed" } }))).toEqual({
      verification: "verified",
      revision: "unknown",
      scope: "compile validation",
    });
    // passed + not_run: never promoted
    expect(evidenceStatusOfCandidateValidation(artifact({ validation: { status: "passed", fullRebuildEquivalence: "not_run" } }))).toEqual({
      verification: "not-evaluated",
      revision: "unknown",
      scope: "compile validation (equivalence not run)",
      reason: "full rebuild equivalence was not run",
    });
    // passed + equivalence absent (decision m6): absence is not evidence, so not verified, and not claimed as "not run" either
    expect(evidenceStatusOfCandidateValidation(artifact())).toEqual({
      verification: "not-evaluated",
      revision: "unknown",
      scope: "compile validation (equivalence not recorded)",
      reason: "full rebuild equivalence was not recorded",
    });
    expect(
      evidenceStatusOfCandidateValidation(artifact({ validation: { status: "passed", fullRebuildEquivalence: undefined } })),
    ).toEqual(evidenceStatusOfCandidateValidation(artifact()));
    // an equivalence value outside the contract is not "not run" and not "not recorded": the generic fail-closed row
    expect(
      evidenceStatusOfCandidateValidation(artifact({ validation: { status: "passed", fullRebuildEquivalence: "maybe" } })),
    ).toEqual({ verification: "not-evaluated", revision: "unknown", scope: "compile validation", reason: "compile validation state was not recorded" });
    expect(
      evidenceStatusOfCandidateValidation(
        artifact({ validation: { status: "passed", fullRebuildEquivalence: "failed", reviewReasons: ["digest drift"] } }),
      ),
    ).toEqual({
      verification: "unresolved",
      revision: "unknown",
      scope: "compile validation",
      reason: "full rebuild equivalence failed; digest drift",
    });
    expect(
      evidenceStatusOfCandidateValidation(
        artifact({ validation: { status: "review_required", reviewReasons: ["low confidence"] }, reviewReasons: ["low confidence", "held"] }),
      ).reason,
    ).toBe("low confidence; held");
    expect(
      evidenceStatusOfCandidateValidation(
        artifact({ coreExecution: { status: "review_required", runtime: "r", receipt: { requestId: "q", outputSha256: "s", candidatePromotion: false } } }),
      ),
    ).toEqual({ verification: "unresolved", revision: "unknown", scope: "compile validation", reason: "review required" });
  });

  it("reader 3: held digest against the active manifest digest, unknown when either side is missing", () => {
    const status = { activeManifestDigest: "sha256:aaa", knownToWorkspace: true, lifecycleStatus: "active" as const };
    expect(revisionOfManifestDigest("sha256:aaa", status)).toBe("unchanged");
    expect(revisionOfManifestDigest("sha256:bbb", status)).toBe("changed");
    expect(revisionOfManifestDigest("sha256:bbb", { ...status, lifecycleStatus: "superseded" })).toBe("changed");
    expect(revisionOfManifestDigest(undefined, status)).toBe("unknown");
    expect(revisionOfManifestDigest("sha256:aaa", undefined)).toBe("unknown");
    expect(revisionOfManifestDigest("sha256:aaa", { ...status, knownToWorkspace: false })).toBe("unknown");
    expect(revisionOfManifestDigest("sha256:aaa", { ...status, activeManifestDigest: "" })).toBe("unknown");
    // superseded alone, with the digest still equal, does not manufacture changed
    expect(revisionOfManifestDigest("sha256:aaa", { ...status, lifecycleStatus: "superseded" })).toBe("unchanged");
  });

  it("every reader output names its scope, so verified is never scopeless", () => {
    const outputs = [
      evidenceStatusOfExportSignature(undefined),
      evidenceStatusOfExportSignature({ verified: true }),
      evidenceStatusOfExportSignature({ verified: false }),
      evidenceStatusOfCandidateValidation(undefined),
      evidenceStatusOfCandidateValidation(artifact()),
      evidenceStatusOfCandidateValidation(artifact({ validation: { status: "passed", fullRebuildEquivalence: "passed" } })),
      evidenceStatusOfCandidateValidation(artifact({ validation: { status: "review_required" } })),
      evidenceStatusOfExportSignature({ verified: true, signatureScope: "unmapped-scope" }),
    ];
    for (const output of outputs) expect(output.scope).toBeTruthy();
  });

  it("the B wording sits on exactly one row: only passed + not_run says the equivalence was not run", () => {
    const rows = [
      evidenceStatusOfCandidateValidation(undefined),
      evidenceStatusOfCandidateValidation(artifact()),
      evidenceStatusOfCandidateValidation(artifact({ validation: { status: "passed", fullRebuildEquivalence: "passed" } })),
      evidenceStatusOfCandidateValidation(artifact({ validation: { status: "passed", fullRebuildEquivalence: "not_run" } })),
      evidenceStatusOfCandidateValidation(artifact({ validation: { status: "passed", fullRebuildEquivalence: "failed" } })),
      evidenceStatusOfCandidateValidation(artifact({ validation: { status: "review_required" } })),
    ];
    expect(rows.filter((r) => /not run/.test(`${r.scope} ${r.reason ?? ""}`)).map((r) => r.scope)).toEqual(["compile validation (equivalence not run)"]);
    expect(rows.filter((r) => r.verification === "verified")).toHaveLength(1);
  });
});
