import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PUBLIC_CORPUS_PATH, PUBLIC_CORPUS_SHA256, PUBLIC_CORPUS_STATS } from "./public-corpus";
import { ASSET_CLASSES, isSha256Hex, provenanceLine, PUBLIC_WORLD_SOURCE, scanRender, SYNTHETIC_LABEL } from "./route-provenance";

const root = join(import.meta.dirname, "..", "..");

describe("provenance line", () => {
  it("is computed from the corpus: every figure in it comes from PUBLIC_CORPUS_STATS and the hash from the file", () => {
    const stats = PUBLIC_CORPUS_STATS();
    const line = provenanceLine(PUBLIC_WORLD_SOURCE);
    expect(line).toBe(`${stats.sources.total} public sources · ${stats.records} records · ${stats.relations.toLocaleString("en-US")} relations · hash ${PUBLIC_CORPUS_SHA256.slice(0, 8)}`);
    // The documented numbers are expected values here only; the module types none of them.
    expect(line).toBe("31 public sources · 567 records · 1,513 relations · hash d630a531");
    const bytes = readFileSync(join(root, "public", PUBLIC_CORPUS_PATH));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(PUBLIC_WORLD_SOURCE.digest);
  });

  it("types none of the figures it prints", () => {
    const source = readFileSync(join(import.meta.dirname, "route-provenance.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    for (const figure of ["567", "1513", "1,513", "d630a531", "275240"]) expect(source).not.toContain(figure);
  });

  it("refuses a digest that is not sha256 hex, and a public-corpus claim with another corpus's digest", () => {
    expect(() => provenanceLine({ ...PUBLIC_WORLD_SOURCE, digest: "" })).toThrow("provenance_digest_invalid");
    expect(() => provenanceLine({ ...PUBLIC_WORLD_SOURCE, digest: "A".repeat(64) })).toThrow("provenance_digest_invalid");
    expect(() => provenanceLine({ ...PUBLIC_WORLD_SOURCE, digest: "0".repeat(64) })).toThrow("provenance_digest_not_the_public_corpus");
  });

  it("tells a public source from a customer's", () => {
    const digest = "a".repeat(64);
    expect(provenanceLine({ world: "nist-800-53", digest, origin: "public-source" })).toBe("public source · nist-800-53 · hash aaaaaaaa");
    expect(provenanceLine({ world: "acme-world", digest, origin: "customer" })).toBe("customer source · acme-world · hash aaaaaaaa");
  });
});

describe("asset classes", () => {
  it("are the six the review named", () => {
    expect([...ASSET_CLASSES]).toEqual(["compiled-proof", "source-evidence", "recorded-demo", "synthetic-sample", "brand-asset", "decorative"]);
    expect(isSha256Hex("a".repeat(64))).toBe(true);
    expect(isSha256Hex("a".repeat(63))).toBe(false);
  });
});

describe("render scan", () => {
  const D = "a".repeat(64);
  it("finds a visual outside any surface, one inside, and nests through void and svg children", () => {
    const html = `<svg><path d="M0"/></svg><figure data-proof-surface="" data-provenance-digest="${D}"><div><img src="/x.png" alt=""><svg><g/></svg></div></figure>`;
    expect(scanRender(html).visuals).toEqual([
      { tag: "svg", governed: false, digest: null },
      { tag: "img", governed: true, digest: D },
      { tag: "svg", governed: true, digest: D },
    ]);
  });

  it("counts a synthetic frame without the label, and passes one with it", () => {
    expect(scanRender(`<div data-synthetic="true"><b>Sample</b></div>`)).toMatchObject({ syntheticFrames: 1, unlabelledSynthetic: 1 });
    expect(scanRender(`<div data-synthetic="true"><b>${SYNTHETIC_LABEL}</b></div>`)).toMatchObject({ syntheticFrames: 1, unlabelledSynthetic: 0 });
    // The label next to the frame, not inside it, does not count: a crop would lose it.
    expect(scanRender(`<b>${SYNTHETIC_LABEL}</b><div data-synthetic="true"></div>`).unlabelledSynthetic).toBe(1);
  });
});
