import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import SampleWorldFrame, { SAMPLE_FRAME_LABEL } from "@/components/sample-world-frame";
import { Figure } from "@/components/v34/ui/figure";
import { ProofSurface, type ProofSurfaceProps } from "@/components/v34/ui/proof-surface";
import { TAG_KINDS, type TagKind } from "@/components/v34/ui/tag";
import { signedProductDemo } from "@/lib/signed-product-demo";
import { provenanceLine, PUBLIC_WORLD_SOURCE, scanRender, SYNTHETIC_LABEL, type ProofSource, type Verification } from "./route-provenance";

const root = join(import.meta.dirname, "..", "..");
const art = createElement("svg", { role: "img", "aria-label": "art" });
type Variant<P = ProofSurfaceProps> = P extends unknown ? Omit<P, "children" | "caption" | "source"> : never;
const render = (props: Variant & { source?: ProofSource }) =>
  renderToStaticMarkup(createElement(ProofSurface, { source: PUBLIC_WORLD_SOURCE, caption: "A caption.", children: art, ...props } as ProofSurfaceProps));
const VERIFICATION: Verification = { artifactDigest: "b".repeat(64), verifier: "tavonel-verify-export" };

describe("ProofSurface type contract", () => {
  it("makes a missing digest a type error (tsc fails these lines if the digest becomes optional)", () => {
    const noDigest = { world: "w", origin: "public-source" as const };
    // @ts-expect-error digest is required on a ProofSource
    const bad: ProofSource = noDigest;
    // @ts-expect-error source is required on every class, decorative included
    const noSource: ProofSurfaceProps = { assetClass: "decorative", caption: "c", children: null };
    // @ts-expect-error a synthetic sample cannot be verified
    const verifiedSample: ProofSurfaceProps = { assetClass: "synthetic-sample", source: PUBLIC_WORLD_SOURCE, caption: "c", children: null, verification: VERIFICATION };
    // @ts-expect-error source-evidence needs its locator
    const noLocator: ProofSurfaceProps = { assetClass: "source-evidence", source: PUBLIC_WORLD_SOURCE, caption: "c", children: null };
    // @ts-expect-error a brand asset must be one of the allowlisted ids
    const offList: ProofSurfaceProps = { assetClass: "brand-asset", asset: "/brand/customer-logo.svg", source: PUBLIC_WORLD_SOURCE, caption: "c", children: null };
    expect([bad, noSource, verifiedSample, noLocator, offList]).toHaveLength(5);
  });

  it("also fails at runtime when a digest slips through a cast", () => {
    expect(() => render({ assetClass: "compiled-proof", source: { world: "w", origin: "public-source" } as unknown as ProofSource })).toThrow("proof_surface_digest_invalid");
  });
});

describe("ProofSurface render", () => {
  it("carries data-provenance-digest and a provenance line computed from the corpus", () => {
    const html = render({ assetClass: "compiled-proof" });
    expect(html).toContain(`data-provenance-digest="${PUBLIC_WORLD_SOURCE.digest}"`);
    expect(html).toContain(provenanceLine(PUBLIC_WORLD_SOURCE));
    expect(html).toContain('data-asset-class="compiled-proof"');
    expect(html).toContain('data-origin="public-source"');
  });

  it("is not verified by default, and is verified only with a verification artifact", () => {
    expect(render({ assetClass: "compiled-proof" })).toContain('data-verified="false"');
    expect(render({ assetClass: "compiled-proof", verification: VERIFICATION })).toContain('data-verified="true"');
    expect(() => render({ assetClass: "compiled-proof", verification: { artifactDigest: "", verifier: "v" } })).toThrow("proof_surface_verification_artifact_invalid");
  });

  it("keeps the verified colour out of everything but the verified rule", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (/\.(css|tsx?)$/.test(name) && !name.endsWith(".test.ts") && /#167451/i.test(readFileSync(path, "utf8"))) hits.push(relative(root, path).replaceAll("\\", "/"));
      }
    };
    for (const dir of ["components/v34", "lib/v34"]) walk(join(root, dir));
    expect(hits).toEqual(["components/v34/ui/proof-surface.module.css"]);
    const css = readFileSync(join(root, "components/v34/ui/proof-surface.module.css"), "utf8");
    expect(css.match(/#167451/gi)).toHaveLength(1);
    expect(css).toMatch(/\.verified\s*\{[^}]*#167451/);
  });

  it("always labels a synthetic sample inside its frame", () => {
    const html = render({ assetClass: "synthetic-sample" });
    expect(html).toContain(SYNTHETIC_LABEL);
    expect(scanRender(html)).toMatchObject({ syntheticFrames: 1, unlabelledSynthetic: 0 });
    expect(render({ assetClass: "compiled-proof" })).not.toContain("data-synthetic");
    // The label is the words the existing frame draws; one rule, two surfaces.
    expect(SYNTHETIC_LABEL).toBe(SAMPLE_FRAME_LABEL);
    expect(renderToStaticMarkup(createElement(SampleWorldFrame, { demo: signedProductDemo }))).toContain(SAMPLE_FRAME_LABEL);
  });

  it("carries source, page and coordinates for source-evidence, and refuses a box off the page", () => {
    const html = render({ assetClass: "source-evidence", evidence: { source: "apple-2025-form-10-k.pdf", page: 4, bbox1000: [30, 291, 971, 380], coordinateSpace: "bbox1000" } });
    expect(html).toContain("apple-2025-form-10-k.pdf · page 4 · region 30, 291, 971, 380");
    const bad = (evidence: { source: string; page: number; bbox1000: [number, number, number, number]; coordinateSpace?: string }) => () => render({ assetClass: "source-evidence", evidence: { coordinateSpace: "bbox1000", ...evidence } } as unknown as ProofSurfaceProps);
    expect(bad({ source: "s", page: 0, bbox1000: [0, 0, 10, 10] })).toThrow("proof_surface_evidence_locator_invalid");
    expect(bad({ source: "s", page: 1, bbox1000: [0, 0, 1001, 10] })).toThrow("proof_surface_evidence_locator_invalid");
    expect(bad({ source: "s", page: 1, bbox1000: [10, 0, 10, 10] })).toThrow("proof_surface_evidence_locator_invalid");
    // The coordinate space is part of the locator: a box that does not say per mille is not accepted.
    expect(bad({ source: "s", page: 1, bbox1000: [0, 0, 10, 10], coordinateSpace: "px" })).toThrow("proof_surface_evidence_locator_invalid");
    expect(bad({ source: "s", page: 1, bbox1000: [0, 0, 10, 10], coordinateSpace: undefined })).toThrow("proof_surface_evidence_locator_invalid");
  });

  it("renders only allowlisted brand assets, and hides decoration from assistive technology", () => {
    expect(render({ assetClass: "brand-asset", asset: "/brand/page-seal-v22.svg" })).toContain('data-asset-class="brand-asset"');
    expect(() => render({ assetClass: "brand-asset", asset: "/brand/nist-logo.svg" } as unknown as ProofSurfaceProps)).toThrow("proof_surface_brand_asset_not_allowlisted");
    expect(render({ assetClass: "decorative" })).toContain('aria-hidden="true"');
  });

  it("marks a customer source as customer, apart from the public data sources", () => {
    const html = render({ assetClass: "compiled-proof", source: { world: "acme-world", digest: "c".repeat(64), origin: "customer" } });
    expect(html).toContain('data-origin="customer"');
    expect(html).toContain("customer source · acme-world · hash cccccccc");
  });
});

describe("Figure and Tag: no genre pill", () => {
  it("no longer offers the genre kinds, and a route cannot pass them", () => {
    expect(TAG_KINDS).not.toContain("Illustration");
    expect(TAG_KINDS).not.toContain("Concept image");
    // @ts-expect-error "Illustration" named the medium and is no longer a TagKind
    const genre: TagKind = "Illustration";
    expect(genre).toBe("Illustration");
  });

  it("renders the caption and no tag when a route passes no kind", () => {
    const html = renderToStaticMarkup(createElement(Figure, { art, caption: "A caption." }));
    expect(html).toContain("A caption.");
    for (const kind of TAG_KINDS) expect(html).not.toContain(kind);
    expect(html).not.toContain("Illustration");
    expect(html).not.toContain("Concept image");
  });

  it("still renders a tag when a route names the object", () => {
    expect(renderToStaticMarkup(createElement(Figure, { art, caption: "A caption.", kind: "Sample" }))).toContain(">Sample<");
  });
});
