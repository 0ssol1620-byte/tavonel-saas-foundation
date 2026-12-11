import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isSourceRegionBox } from "../source-region-box";
import {
  PERSONA_COMPILE_DIGESTS,
  PERSONA_ROUTES,
  PERSONA_SAMPLES,
  PERSONA_SAMPLE_BUILD,
  compilePersonaSample,
  personaCompileInput,
  personaSample,
  personaSampleForRoute,
} from "./persona-samples";
import { VISUAL_ASSET_LIMITS, auditVisualAssets } from "./visual-assets";

const root = join(import.meta.dirname, "..", "..");
const publicFile = (path: string) => readFileSync(join(root, "public", path.replace(/^\//, "")));
const sha256 = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

describe("persona samples (D5)", () => {
  it("has the three personas and the five routes that were promised them", () => {
    expect(PERSONA_SAMPLES.map((sample) => sample.persona)).toEqual(["finance", "property", "personal"]);
    for (const route of ["/markets", "/trading", "/realestate", "/personal", "/creators"]) {
      expect(personaSampleForRoute(route), route).not.toBeNull();
    }
    expect(personaSampleForRoute("/research")).toBeNull();
    expect(Object.values(PERSONA_ROUTES).flat()).toHaveLength(5);
  });

  it("compiles every document to the frozen digest through the real validator", () => {
    for (const sample of PERSONA_SAMPLES) {
      const id = sample.document.documentId;
      const { digest, artifact } = compilePersonaSample(sample);
      expect(PERSONA_COMPILE_DIGESTS[id], `paste this into PERSONA_COMPILE_DIGESTS: "${id}": "${digest}"`).not.toBeNull();
      expect(digest, id).toBe(PERSONA_COMPILE_DIGESTS[id]);
      /* Nothing dropped to fit: the same measurable form lib/explore-sample.ts relies on. */
      expect(artifact.lifecycle, id).toBe("candidate");
      expect(artifact.validation.counts.candidatesConsidered, id).toBe(
        (artifact.validation.counts.topics ?? 0) + (artifact.validation.counts.entities ?? 0) + (artifact.validation.counts.claims ?? 0),
      );
    }
  });

  it("binds the input to the document bytes it was read from", () => {
    for (const sample of PERSONA_SAMPLES) {
      const input = personaCompileInput(sample);
      expect(input.inputSha256).toBe(sample.document.sha256);
      expect(`sha256:${input.versionKey}`).toBe(sample.document.sha256);
      expect(input.pageCount).toBe(sample.document.pageCount);
      expect(input.regions?.length).toBe(sample.document.regionCount);
    }
  });

  it("carries the synthetic label in the page itself, top and bottom of every page", () => {
    for (const sample of PERSONA_SAMPLES) {
      for (let page = 1; page <= sample.document.pageCount; page += 1) {
        const labelled = sample.input.regions.filter((region) => region.pageNumber1 === page && region.text.startsWith(PERSONA_SAMPLE_BUILD.label.slice(0, 16)));
        expect(labelled.length, `${sample.document.documentId} p${page}`).toBeGreaterThanOrEqual(2);
      }
    }
  });

  it("takes every highlight from a region the compiler read, never from a typed box", () => {
    for (const sample of PERSONA_SAMPLES) {
      expect(sample.highlights.length).toBeGreaterThanOrEqual(3);
      for (const highlight of sample.highlights) {
        const region = sample.input.regions.find((candidate) => candidate.regionId === highlight.regionId);
        expect(region, `${sample.document.documentId}:${highlight.key}`).toBeDefined();
        expect(highlight.bbox1000).toEqual(region?.bbox1000);
        expect(highlight.excerpt).toBe(region?.text);
        expect(highlight.page).toBe(region?.pageNumber1);
        expect(isSourceRegionBox(highlight.bbox1000 as unknown as number[])).toBe(true);
      }
    }
  });

  it("answers each question with the source's own words", () => {
    const finance = personaSample("finance").highlights.find((highlight) => highlight.key === "operating-income");
    expect(finance?.excerpt).toContain("53.7");
    expect(finance?.excerpt).toContain("42.1");
    const lease = personaSample("property").highlights.find((highlight) => highlight.key === "early-termination");
    expect(lease?.excerpt).toContain("four months");
    const notes = personaSample("personal").highlights.find((highlight) => highlight.key === "deposit-due");
    expect(notes?.excerpt).toContain("$5,520");
  });

  it("commits exactly the rasters it names, at their recorded bytes, inside the 60 KB budget", () => {
    const named = new Set<string>();
    for (const sample of PERSONA_SAMPLES) {
      for (const page of sample.document.pages) {
        named.add(page.file);
        const bytes = publicFile(page.file);
        expect(sha256(bytes), page.file).toBe(page.sha256);
        expect(bytes.length, page.file).toBe(page.bytes);
      }
      for (const highlight of sample.highlights) {
        named.add(highlight.crop.file);
        const bytes = publicFile(highlight.crop.file);
        expect(sha256(bytes), highlight.crop.file).toBe(highlight.crop.sha256);
        expect(bytes.length, highlight.crop.file).toBe(highlight.crop.bytes);
      }
    }
    const report = auditVisualAssets(join(root, "public", ".."), ["public/evidence"]);
    expect(report.failures).toEqual([]);
    expect(new Set(readdirSync(join(root, "public", "evidence")).map((name) => `/evidence/${name}`))).toEqual(named);
    for (const asset of report.assets) expect(asset.bytes).toBeLessThanOrEqual(VISUAL_ASSET_LIMITS.maxBytes);
  });
});
