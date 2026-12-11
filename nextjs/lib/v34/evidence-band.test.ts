import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { EvidenceBand } from "@/components/v34/bands/evidence-band";
import { ResearchBody } from "@/components/v34/routes/research/research";
import { sampleEvidencePage } from "@/lib/evidence-regions";
import { exploreSampleWorld } from "@/lib/explore-sample";
import { sourcePageRaster, sourceRegionRaster } from "@/lib/source-page-rasters";
import { isSha256Hex, scanRender, renderViolations } from "./route-provenance";
import { LICENSE_ALLOWLIST, licenseProblems, SOURCE_LICENSES } from "./source-licenses";
import { scan } from "../../scripts/check-proof-surface.mjs";

/*
  PR-5: the evidence band, the first route migrated onto ProofSurface (/research).

  What these pin: the band is a source-evidence ProofSurface whose digest is the sha256 of the real source
  PDF; the committed page raster and every committed region crop on that page hash to the manifest on disk
  (P02); the excerpt and locator on screen are the selected region's own record (P04); the licence row of the
  band's source is on the allowlist (P10); the coordinate space is named (P06, partial: rotation and CropBox
  are not in the manifest); and /research no longer carries the concept art the band replaces.
*/

const root = join(import.meta.dirname, "..", "..");
const publicFile = (publicPath: string) => readFileSync(join(root, "public", publicPath));
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const bare = (digest: string) => digest.replace(/^sha256:/, "");
const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");

const view = sampleEvidencePage();
const first = view.regions[0]!;
const html = renderToStaticMarkup(createElement(EvidenceBand));
const digest = bare(view.source.digest);
const manifest = JSON.parse(readFileSync(join(root, "public/explore-sample/pages/pages.manifest.json"), "utf8")) as {
  pages: { sourceFile: string; sourceSha256: string; page: number; file: string; sha256: string; regions: { bbox1000: number[]; file: string; sha256: string }[] }[];
};
const entry = manifest.pages.find((p) => p.sourceSha256 === view.source.digest && p.page === view.source.page)!;

describe("the band is a source-evidence proof surface", () => {
  it("renders one ProofSurface of class source-evidence, from a public source", () => {
    expect(html.match(/data-proof-surface/g)).toHaveLength(1);
    expect(html).toContain('data-asset-class="source-evidence"');
    expect(html).toContain('data-origin="public-source"');
    expect(html).toContain('data-verified="false"');
  });

  it("carries the sha256 of the real source PDF, which is the manifest's source digest", () => {
    expect(isSha256Hex(digest)).toBe(true);
    expect(html).toContain(`data-provenance-digest="${digest}"`);
    expect(entry, "the band's page has a manifest entry").toBeDefined();
    expect(bare(entry.sourceSha256)).toBe(digest);
    expect(sha256(publicFile(`explore-sample/${view.source.filename}`))).toBe(digest);
  });

  it("names the sample World by its own id and prints the provenance line for it", () => {
    const line = `public source · ${exploreSampleWorld.world.id} · hash ${digest.slice(0, 8)}`;
    expect(html).toContain(`data-provenance-line="">${line}<`);
  });

  it("governs every visual it draws, and draws no image of its own", () => {
    const scanned = scanRender(html);
    expect(scanned.visuals.map((v) => v.tag)).toEqual(["img"]);
    expect(scanned.visuals.every((v) => v.governed && v.digest === digest)).toBe(true);
    expect(renderViolations(scanned)).toEqual([]);
    const source = stripComments(readFileSync(join(root, "components/v34/bands/evidence-band.tsx"), "utf8"));
    expect(source).not.toMatch(/<svg\b|<img\b|<video\b|<canvas\b|next\/image/);
    // The route checker reads components/v34/routes/** only; the band lives in bands/ and the migrated route has nothing left to count.
    expect(Object.keys(scan()).filter((file) => file.startsWith("components/v34/bands/"))).toEqual([]);
  });

  it("names the coordinate space of the box it locates (P06, partial)", () => {
    expect(html).toContain(`${view.source.filename} · page ${view.source.page} · region ${first.bbox1000.join(", ")}`);
    expect(stripComments(readFileSync(join(root, "components/v34/bands/evidence-band.tsx"), "utf8"))).toContain('coordinateSpace: "bbox1000"');
  });
});

describe("P02: the committed rasters are the bytes the manifest says", () => {
  it("hashes the page file on disk to the manifest's sha256", () => {
    const raster = sourcePageRaster(view.source.digest, view.source.page)!;
    expect(raster.file).toBe(view.image!.src);
    expect(sha256(publicFile(view.image!.src))).toBe(bare(raster.sha256));
    expect(html).toContain(`src="${view.image!.src}"`);
  });

  it("hashes every committed region crop of that page to the manifest's sha256", () => {
    expect(entry.regions.length).toBeGreaterThan(0);
    for (const crop of entry.regions) expect(sha256(publicFile(crop.file)), crop.file).toBe(bare(crop.sha256));
  });

  it("hashes the selected region's own crop when one is committed, and the band draws none", () => {
    const crop = sourceRegionRaster(view.source.digest, view.source.page, first.bbox1000);
    // The first region of this page has no committed crop (the crops are the four a proof pick uses), so
    // there is nothing to hash and nothing to serve; if one is ever committed it must match.
    if (crop) expect(sha256(publicFile(crop.file))).toBe(bare(crop.sha256));
    expect(html).not.toMatch(/-r\d+-\d+-\d+-\d+\.webp/);
  });
});

describe("P04: what is shown is the selected record", () => {
  it("selects the first region, and shows its excerpt and its locator", () => {
    expect(html.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(html.match(/aria-pressed="false"/g)).toHaveLength(view.regions.length - 1);
    // the selected row, the quotation and the locator all carry the first region's own text
    expect(html).toContain(`${escape(first.excerpt)}${first.excerptTruncated ? "…" : ""}</blockquote>`);
    expect(html).toContain(`>${escape(first.locator)}</p>`);
  });

  it("draws the selected region's box at its own coordinates", () => {
    const [x0, y0, x1, y1] = first.bbox1000;
    expect(html).toContain(`left:${x0 / 10}%;top:${y0 / 10}%;width:${(x1 - x0) / 10}%;height:${(y1 - y0) / 10}%`);
  });

  it("keeps the region list expanded, with a row per region and no disclosure", () => {
    expect(html).not.toContain("<details");
    expect(html.match(/aria-pressed=/g)).toHaveLength(view.regions.length);
  });

  it("says what it is: a page of the public sample World's filing, and not the evidence of the page it sits on", () => {
    expect(html).toContain(view.source.filename);
    expect(html).toContain(`Page ${view.source.page} of ${view.source.pageCount}`);
    expect(html).toContain(`${view.regions.length} evidence regions`);
    expect(html).toContain("not evidence for the records on this page");
    expect(html).toMatch(/public SEC filing/);
    expect(html).not.toMatch(/TRAPPIST|NASA|Webb/i);
  });

  it("holds the decorative connector out of the accessibility tree", () => {
    expect(html).toMatch(/<span class="[^"]*" aria-hidden="true"><\/span>/);
    const css = readFileSync(join(root, "components/v34/bands/evidence-band.module.css"), "utf8");
    expect(css).toMatch(/\.connector\s*\{[^}]*position:\s*absolute/);
    expect(css).toMatch(/max-width:\s*480px/);
  });
});

describe("P10: the band's source is licensed for a raster", () => {
  it("has a raster row on the allowlist, and the whole manifest has no problem", () => {
    const row = SOURCE_LICENSES.find((r) => r.id === view.source.filename);
    expect(row, `${view.source.filename} has no licence row`).toBeDefined();
    expect(row!.use).toBe("raster");
    expect(row!.kind).toBe("public-source");
    expect(LICENSE_ALLOWLIST).toContain(row!.license);
    expect(licenseProblems(SOURCE_LICENSES).filter((p) => p.startsWith(view.source.filename))).toEqual([]);
    expect(licenseProblems(SOURCE_LICENSES)).toEqual([]);
  });
});

describe("/research after the migration", () => {
  const body = renderToStaticMarkup(createElement(ResearchBody));

  it("opens on the band and carries no concept art, photograph or illustration tag", () => {
    expect(body).toContain("data-evidence-band");
    expect(body).toContain("data-proof-surface");
    expect(body).toContain("data-provenance-digest");
    expect(body).not.toContain(">Illustration<");
    expect(body).not.toContain("Concept image");
    expect(body).not.toContain("Original concept artwork");
    expect(body).not.toContain("<svg");
  });

  it("leaves no visual outside a proof surface", () => {
    const visuals = scanRender(body).visuals;
    expect(visuals.length).toBeGreaterThan(0);
    expect(visuals.filter((v) => !v.governed)).toEqual([]);
  });
});
