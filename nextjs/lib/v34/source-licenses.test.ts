import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { auditVisualAssets } from "./visual-assets";
import { readPublicCorpus } from "./public-corpus";
import { BRAND_ASSET_ALLOWLIST, LICENSE_ALLOWLIST, licenseProblems, SOURCE_LICENSES, type SourceLicense } from "./source-licenses";

const root = join(import.meta.dirname, "..", "..");
const row = (over: Partial<SourceLicense>): SourceLicense => ({ id: "x", kind: "public-source", use: "raster", assetClass: "source-evidence", license: "sec-edgar-public-filing", attribution: "Someone.", ...over });

describe("source licence manifest", () => {
  it("gives every source a licence and an attribution, and holds no customer row", () => {
    expect(licenseProblems(SOURCE_LICENSES)).toEqual([]);
    expect(new Set(SOURCE_LICENSES.map((r) => r.id)).size).toBe(SOURCE_LICENSES.length);
  });

  it("covers every source of the public corpus, each as a public source", () => {
    for (const id of Object.keys(readPublicCorpus().sources)) {
      const found = SOURCE_LICENSES.find((r) => r.id === id);
      expect(found, id).toBeDefined();
      expect(found!.kind, id).toBe("public-source");
    }
  });

  it("covers every source file a committed page raster was rendered from, with an allowlisted licence", () => {
    const manifest = JSON.parse(readFileSync(join(root, "public/explore-sample/pages/pages.manifest.json"), "utf8")) as { pages: { sourceFile: string }[] };
    const files = [...new Set(manifest.pages.map((p) => p.sourceFile))];
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const found = SOURCE_LICENSES.find((r) => r.id === file);
      expect(found, `${file} has no licence row`).toBeDefined();
      expect(found!.use, file).toBe("raster");
      expect(LICENSE_ALLOWLIST, file).toContain(found!.license);
    }
  });

  it("names every raster the overhaul serves (public/v34, public/evidence), each under an allowlisted licence", () => {
    const named = new Map(SOURCE_LICENSES.flatMap((r) => (r.rasters ?? []).map((p) => [p, r] as const)));
    for (const asset of auditVisualAssets(root).assets) {
      const owner = named.get(asset.path);
      expect(owner, `${asset.path} is not named by the licence manifest`).toBeDefined();
      expect(LICENSE_ALLOWLIST, asset.path).toContain(owner!.license);
    }
  });

  it("fails a raster whose licence is not allowlisted, and a row with a blank licence or attribution", () => {
    expect(licenseProblems([row({ license: "unreviewed" })])).toEqual(['x: raster license "unreviewed" is not allowlisted']);
    expect(licenseProblems([row({ license: " " })])).toContain("x: no license");
    expect(licenseProblems([row({ attribution: "" })])).toEqual(["x: no attribution"]);
    // A reference-only row may be unreviewed: nothing is drawn from it.
    expect(licenseProblems([row({ use: "reference", license: "unreviewed" })])).toEqual([]);
  });

  it("rejects a customer row on the marketing manifest", () => {
    expect(licenseProblems([row({ kind: "customer", use: "reference" })])).toEqual(["x: a customer source does not belong on the marketing manifest"]);
  });

  it("allowlists only brand files that exist", () => {
    for (const asset of BRAND_ASSET_ALLOWLIST) expect(() => readFileSync(join(root, "public", asset)), asset).not.toThrow();
  });
});
