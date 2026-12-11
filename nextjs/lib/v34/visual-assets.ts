/*
  The raster budget for the two directories the overhaul may serve pictures from, checked as a directory rather
  than as a list, because both are written by build scripts with content-addressed names:

    public/v34/       the World poster (PR-3): one representative frame, AVIF with a WebP fallback.
    public/evidence/  the evidence crops (PR-5): one page region per sample record.

  A name is not a review. What is reviewable is the rule: a raster here is AVIF or WebP, at most 60 KB, and — once
  `lib/v34/source-licenses.ts` lands in PR-4 — every file named by the licence manifest. This module holds the rule
  and the reader; `lib/v34/visual-assets.test.ts` runs it over the working tree and over a synthetic directory that
  breaks each clause, so the check is known to fail before anything depends on it.

  Files that are not rasters at all are not this check's subject: `public/v34/` also holds the public corpus JSON,
  which `lib/v34/public-corpus.test.ts` owns. The scan names a raster extension it does not serve (a PNG left by a
  screenshot tool) rather than silently ignoring it.

  Server-only by construction (`node:fs`): the marketing pages never import it.
*/

import { readdirSync, statSync } from "node:fs";
import { extname, join } from "node:path";

export const VISUAL_ASSET_LIMITS = Object.freeze({
  maxBytes: 60 * 1024,
  formats: Object.freeze([".avif", ".webp"]),
  /** Extensions that would be a raster this surface serves if they were allowed; anything else is out of scope. */
  rasterExtensions: Object.freeze([".avif", ".webp", ".png", ".jpg", ".jpeg", ".gif", ".svg", ".bmp", ".tif", ".tiff", ".heic"]),
  /** The only directories in this app that may hold a marketing raster. */
  directories: Object.freeze(["public/v34", "public/evidence"]),
});

export type VisualAsset = { readonly path: string; readonly bytes: number; readonly format: string };

export type VisualAssetReport = {
  readonly assets: readonly VisualAsset[];
  readonly failures: readonly string[];
};

/**
 * Reads every regular file in the given directories (relative to `root`) and returns the rasters it found with the
 * rules they broke. A missing directory is not a failure — before PR-3 the poster may not exist yet, and a check
 * that only works after the thing it checks exists is not a guard.
 */
export function auditVisualAssets(root: string, directories: readonly string[] = VISUAL_ASSET_LIMITS.directories): VisualAssetReport {
  const assets: VisualAsset[] = [];
  const failures: string[] = [];
  for (const directory of directories) {
    let names: string[];
    try {
      names = readdirSync(join(root, directory));
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      const path = `${directory}/${name}`;
      const stats = statSync(join(root, path));
      if (!stats.isFile()) continue;
      const format = extname(name).toLowerCase();
      if (!VISUAL_ASSET_LIMITS.rasterExtensions.includes(format)) continue;
      if (!VISUAL_ASSET_LIMITS.formats.includes(format)) {
        failures.push(`${path}: ${format} is not one of ${VISUAL_ASSET_LIMITS.formats.join(", ")}`);
        continue;
      }
      if (stats.size === 0) {
        failures.push(`${path}: empty file`);
        continue;
      }
      assets.push({ path, bytes: stats.size, format });
      if (stats.size > VISUAL_ASSET_LIMITS.maxBytes) failures.push(`${path}: ${stats.size} bytes over the ${VISUAL_ASSET_LIMITS.maxBytes}-byte budget`);
    }
  }
  return { assets, failures };
}
