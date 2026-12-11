import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { VISUAL_ASSET_LIMITS, auditVisualAssets } from "./visual-assets";

const root = join(import.meta.dirname, "..", "..");
const scratch = mkdtempSync(join(tmpdir(), "tavonel-visual-assets-"));

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

describe("visual asset budget", () => {
  it("finds nothing to complain about in a directory that does not exist", () => {
    expect(auditVisualAssets(join(scratch, "absent"))).toEqual({ assets: [], failures: [] });
  });

  it("names a file over the 60 KB budget", () => {
    mkdirSync(join(scratch, "big"), { recursive: true });
    writeFileSync(join(scratch, "big", "poster.avif"), Buffer.alloc(VISUAL_ASSET_LIMITS.maxBytes + 1));
    const report = auditVisualAssets(scratch, ["big"]);
    expect(report.assets.map((asset) => asset.path)).toEqual(["big/poster.avif"]);
    expect(report.failures).toEqual([`big/poster.avif: ${VISUAL_ASSET_LIMITS.maxBytes + 1} bytes over the ${VISUAL_ASSET_LIMITS.maxBytes}-byte budget`]);
  });

  it("names a format it does not serve, and an empty file", () => {
    mkdirSync(join(scratch, "mixed"), { recursive: true });
    writeFileSync(join(scratch, "mixed", "crop.png"), Buffer.from("png"));
    writeFileSync(join(scratch, "mixed", "empty.webp"), Buffer.alloc(0));
    const report = auditVisualAssets(scratch, ["mixed"]);
    expect(report.failures).toEqual(["mixed/crop.png: .png is not one of .avif, .webp", "mixed/empty.webp: empty file"]);
    expect(report.assets).toEqual([]);
  });

  it("accepts a bounded AVIF and a bounded WebP", () => {
    mkdirSync(join(scratch, "good"), { recursive: true });
    writeFileSync(join(scratch, "good", "poster.avif"), Buffer.alloc(1024));
    writeFileSync(join(scratch, "good", "poster.webp"), Buffer.alloc(2048));
    const report = auditVisualAssets(scratch, ["good"]);
    expect(report.failures).toEqual([]);
    expect(report.assets.map((asset) => [asset.path, asset.bytes, asset.format])).toEqual([["good/poster.avif", 1024, ".avif"], ["good/poster.webp", 2048, ".webp"]]);
  });

  it("holds the assets this repository really serves to the same rule", () => {
    // Before PR-3 and PR-5 this is an empty list; afterwards it is the guard that keeps them honest.
    expect(auditVisualAssets(root).failures).toEqual([]);
  });
});
