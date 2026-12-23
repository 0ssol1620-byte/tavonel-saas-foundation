import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CompileBand, compileBandView } from "@/components/v34/bands/compile-band";
import { SolutionsBody } from "@/components/v34/routes/solutions/solutions";
import { AutopilotBody } from "@/components/v34/routes/autopilot/autopilot";
import { CapabilitiesBody } from "@/components/v34/routes/capabilities/capabilities";
import { CompilerBody } from "@/components/v34/routes/compiler/compiler";
import { MethodsBody } from "@/components/v34/routes/methods/methods";
import { PlatformBody } from "@/components/v34/routes/platform/platform";
import { activationPolicy } from "@/lib/activation-policy";
import { signedProductDemo, SIGNED_PRODUCT_DEMO_IDS, type SignedProductDemo } from "@/lib/signed-product-demo";
import { provenanceLine, renderViolations, scanRender } from "./route-provenance";

/*
  PR-B: the compile band (archetype B), on /compiler /platform /capabilities /autopilot /methods.

  What these pin: the band is a synthetic-sample ProofSurface whose digest is the sample compile's own manifest
  digest and whose provenance line is computed, not typed; every row is a field of that run (a changed run
  changes the table, which a hardcoded table would not); a run that is not in the state a row names makes the
  band throw; the band draws no image of its own; value change and checks stay separate; and all five routes
  import and render it, which is the count the overhaul's "real band" tally reads.
*/

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
const bare = (digest: string) => digest.replace(/^sha256:/, "");

const html = renderToStaticMarkup(createElement(CompileBand));
const view = compileBandView();
const digest = bare(signedProductDemo.candidate.manifestDigest);

/** A copy of the sample run with the fields at the given dotted paths replaced; the types follow the real run, the values do not. */
const changed = (...edits: [path: string, value: unknown][]): SignedProductDemo => {
  const run = structuredClone(signedProductDemo) as unknown as Record<string, unknown>;
  for (const [path, value] of edits) {
    const keys = path.split(".");
    const last = keys.pop()!;
    let node = run;
    for (const key of keys) node = node[key] as Record<string, unknown>;
    node[last] = value;
  }
  return run as unknown as SignedProductDemo;
};

describe("the band is a synthetic-sample proof surface", () => {
  it("renders one ProofSurface of class synthetic-sample, from a public source, unverified", () => {
    expect(html.match(/data-proof-surface/g)).toHaveLength(1);
    expect(html).toContain('data-asset-class="synthetic-sample"');
    expect(html).toContain('data-origin="public-source"');
    expect(html).toContain('data-verified="false"');
    expect(html).toContain("PUBLIC SAMPLE · SYNTHETIC DATA");
  });

  it("carries the sample compile's manifest digest and prints the provenance line computed for it", () => {
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(html).toContain(`data-provenance-digest="${digest}"`);
    const line = provenanceLine({ world: SIGNED_PRODUCT_DEMO_IDS.worldStateId, digest, origin: "public-source" });
    expect(line).toBe(`public source · ${SIGNED_PRODUCT_DEMO_IDS.worldStateId} · hash ${digest.slice(0, 8)}`);
    expect(html).toContain(`data-provenance-line="">${line}<`);
  });

  it("draws no image, svg, video or canvas, and breaks no part of the proof-surface contract", () => {
    const scanned = scanRender(html);
    expect(scanned.visuals).toEqual([]);
    expect(renderViolations(scanned)).toEqual([]);
    expect(scanned.syntheticFrames).toBe(1);
    expect(stripComments(read("components/v34/bands/compile-band.tsx"))).not.toMatch(/<svg\b|<img\b|<video\b|<canvas\b|next\/image/);
  });

  it("is a server component: no client directive, no client import", () => {
    const source = read("components/v34/bands/compile-band.tsx");
    expect(source).not.toMatch(/^\s*["']use client["']/m);
    expect(source).not.toMatch(/from "react"|useState|useEffect|useRef/);
  });
});

describe("every row is a field of the sample run", () => {
  const { candidate, fixture, change, review, activation, answer, signedExport } = signedProductDemo;

  it("leads with the answer, then lists the stages of the run in order, one row each", () => {
    expect(view.rows.map((r) => r.key)).toEqual(["answer", "sources", "compile", "validate", "review", "activate", "export"]);
    expect([...html.matchAll(/data-compile-stage="([a-z]+)"/g)].map((m) => m[1])).toEqual(view.rows.map((r) => r.key));
    expect(html.indexOf('data-compile-stage="answer"')).toBeLessThan(html.indexOf('data-compile-stage="sources"'));
  });

  it("reads the counts, dates, ids and digests out of the run", () => {
    const row = Object.fromEntries(view.rows.map((r) => [r.key, r]));
    const n = (value: number) => value.toLocaleString("en-US");
    expect(row.sources!.produced).toContain(`${fixture.sources.length} documents`);
    expect(row.sources!.recorded).toContain(`${change.from} to ${change.to}`);
    expect(row.compile!.produced).toContain(`${n(candidate.counts.entities)} entities`);
    expect(row.compile!.produced).toContain(`${n(candidate.counts.relations)} relations`);
    expect(row.compile!.recorded).toContain(`manifest ${digest.slice(0, 8)}`);
    expect(row.validate!.produced).toBe(`${Object.keys(candidate.validationChecks).length} checks`);
    expect(row.review!.produced).toContain(review.actor);
    expect(row.review!.recorded).toContain(review.recordedAt.slice(0, 10));
    expect(row.activate!.recorded).toContain(`status: ${activation.status}`);
    expect(row.activate!.recorded).toContain(bare(activation.manifestDigest).slice(0, 8));
    expect(row.answer!.produced).toBe(answer.question);
    expect(row.answer!.recorded).toContain(answer.citation.evidenceId);
    expect(row.export!.produced).toContain(`${signedExport.fileCount} files`);
    for (const r of view.rows) expect(html, r.key).toContain(r.recorded.replaceAll("&", "&amp;"));
  });

  it("changes when the run changes, so the table is computed and not typed", () => {
    const other = compileBandView(changed(
      ["fixture.title", "Another sample"],
      ["candidate.counts.entities", 7777],
      ["candidate.manifestDigest", `sha256:${"ab".repeat(32)}`],
      ["review.actor", "someone-else"],
      ["signedExport.fileCount", 4242],
    ));
    expect(other.digest).toBe("ab".repeat(32));
    expect(other.title).toBe("Another sample");
    expect(other.rows.find((r) => r.key === "compile")!.produced).toContain("7,777 entities");
    expect(other.rows.find((r) => r.key === "compile")!.recorded).toContain("manifest abababab");
    expect(other.rows.find((r) => r.key === "review")!.produced).toContain("someone-else");
    expect(other.rows.find((r) => r.key === "export")!.produced).toContain("4,242 files");
  });

  it("types no hash, date or figure of the run in the component's own source", () => {
    const source = stripComments(read("components/v34/bands/compile-band.tsx"));
    expect(source).not.toMatch(/[0-9a-f]{8,}/);
    expect(source).not.toMatch(/\b20\d\d-\d\d-\d\d\b/);
    for (const literal of [String(candidate.counts.entities), String(candidate.counts.relations), String(signedExport.fileCount), change.from, change.to]) {
      expect(source, literal).not.toContain(`"${literal}`);
      expect(source, literal).not.toContain(`${literal} `);
    }
  });
});

describe("fail closed: a run that did not reach a stage does not describe it", () => {
  it("throws when the candidate is not a candidate", () => {
    expect(() => compileBandView(changed(["candidate.lifecycle", "review_required"]))).toThrow("compile_band_run_is_not_a_candidate");
  });
  it("throws when validation did not pass", () => {
    expect(() => compileBandView(changed(["candidate.validationStatus", "review_required"]))).toThrow("compile_band_validation_not_passed");
  });
  it("throws when the answer is not grounded", () => {
    expect(() => compileBandView(changed(["answer.status", "abstained"]))).toThrow("compile_band_answer_not_grounded");
  });
  it("throws when the manifest digest is not a sha256", () => {
    expect(() => compileBandView(changed(["candidate.manifestDigest", "sha256:abc"]))).toThrow("compile_band_manifest_digest_invalid");
  });
  it("reports a failed check as failed, never as passed", () => {
    const failing = compileBandView(changed(["candidate.validationChecks.evidenceCoverage", false], ["signedExport.verified", false]));
    expect(failing.rows.find((r) => r.key === "validate")!.recorded).toContain("evidence coverage failed");
    expect(failing.rows.find((r) => r.key === "export")!.recorded).toContain("signature check: failed");
  });
});

describe("verification and change stay separate", () => {
  it("never labels the sample verified, and names the value change as its own fact", () => {
    expect(html.replace(/<[^>]*>/g, " ")).not.toMatch(/verified/i);
    const sourcesRow = (rows: typeof view.rows) => rows.find((r) => r.key === "sources")!;
    expect(sourcesRow(view.rows).recorded).toMatch(/^value: (changed|unchanged) · /);
    expect(sourcesRow(compileBandView(changed(["change.to", signedProductDemo.change.from])).rows).recorded).toMatch(/^value: unchanged/);
  });
});

describe("the six compile-path routes render it", () => {
  const ROUTES = {
    compiler: () => createElement(CompilerBody),
    platform: () => createElement(PlatformBody),
    capabilities: () => createElement(CapabilitiesBody, { status: { activationPolicy: { ...activationPolicy } }, failed: false }),
    autopilot: () => createElement(AutopilotBody),
    methods: () => createElement(MethodsBody),
    solutions: () => createElement(SolutionsBody),
  } as const;

  for (const [name, body] of Object.entries(ROUTES)) {
    it(`/${name}: the route body imports and renders CompileBand, once`, () => {
      const dir = join(root, "components/v34/routes", name);
      const files = readdirSync(dir).filter((f) => /\.tsx$/.test(f)).map((f) => stripComments(readFileSync(join(dir, f), "utf8")));
      expect(files.some((text) => /import \{ CompileBand \} from "@\/components\/v34\/bands\/compile-band"/.test(text) && /<CompileBand\b/.test(text))).toBe(true);
      const rendered = renderToStaticMarkup(body());
      expect(rendered.match(/data-compile-band/g)).toHaveLength(1);
      expect(rendered).toContain(`data-provenance-digest="${digest}"`);
      expect(renderViolations(scanRender(rendered))).toEqual([]);
    });
  }

  it("replaces the decorative art on the three routes that had it, and leaves no unused art file", () => {
    for (const name of ["compiler", "platform", "methods"]) expect(existsSync(join(root, "components/v34/routes", name, `${name}-art.tsx`)), name).toBe(false);
  });

  it("is imported by no other route body (the count is six)", () => {
    const routes = join(root, "components/v34/routes");
    const importers = readdirSync(routes).filter((name) =>
      readdirSync(join(routes, name)).some((f) => /\.tsx$/.test(f) && /<CompileBand\b/.test(readFileSync(join(routes, name, f), "utf8"))));
    expect(importers.sort()).toEqual(["autopilot", "capabilities", "compiler", "methods", "platform", "solutions"]);
  });
});
