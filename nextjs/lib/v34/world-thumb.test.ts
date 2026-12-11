import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { THUMB_MAX_RECORDS, THUMB_VIEWS, WorldThumb, thumbSubset, type ThumbView } from "@/components/v34/bands/world-thumb";
import { PUBLIC_CORPUS_SHA256, PUBLIC_CORPUS_STATS, readPublicCorpus } from "./public-corpus";
import { provenanceLine, PUBLIC_WORLD_SOURCE } from "./route-provenance";

/*
  WorldThumb (PR-7): a static, server-rendered subset of the real public corpus on the eight C-archetype
  routes. A view picks records by a predicate over the corpus; it never invents a record or a line.
*/

const root = fileURLToPath(new URL("../../", import.meta.url));
const corpus = readPublicCorpus();
const views = Object.keys(THUMB_VIEWS) as ThumbView[];
const render = (view: ThumbView) => renderToStaticMarkup(createElement(WorldThumb, { view }));

describe("the eight views", () => {
  it("are the eight C-archetype routes", () => {
    expect(views.sort()).toEqual(["catalog", "federation", "governance", "marketplace", "outcomes", "studio", "teams", "world"]);
  });

  for (const view of views) {
    it(`${view}: draws only records and relationships of the corpus, within the cap, deterministically`, () => {
      const subset = thumbSubset(corpus, view);
      const ids = new Set(corpus.nodes.map((n) => n.id));
      expect(subset.nodes.length).toBeGreaterThan(0);
      expect(subset.nodes.length).toBeLessThanOrEqual(THUMB_MAX_RECORDS);
      expect(subset.nodes.length).toBeLessThanOrEqual(subset.matched);
      for (const n of subset.nodes) expect(ids.has(n.id), n.id).toBe(true);
      const drawn = new Set(subset.nodes.map((n) => n.id));
      const real = new Set(corpus.edges.map((e) => `${e.a}\u0000${e.b}\u0000${e.relation}`));
      for (const e of subset.edges) {
        expect(drawn.has(e.a) && drawn.has(e.b), `${e.a} -> ${e.b}`).toBe(true);
        expect(real.has(`${e.a}\u0000${e.b}\u0000${e.relation}`)).toBe(true);
      }
      expect(thumbSubset(corpus, view)).toEqual(subset);
    });
  }

  it("world draws the whole corpus's domains; a domain view draws only its own", () => {
    expect(new Set(thumbSubset(corpus, "world").nodes.map((n) => n.domain)).size).toBe(PUBLIC_CORPUS_STATS(corpus).domains.length);
    expect(new Set(thumbSubset(corpus, "governance").nodes.map((n) => n.domain))).toEqual(new Set(["Standards"]));
    expect(new Set(thumbSubset(corpus, "marketplace").nodes.map((n) => n.domain))).toEqual(new Set(["Creative"]));
    expect(thumbSubset(corpus, "catalog").nodes.every((n) => n.kind === "Source")).toBe(true);
    expect(thumbSubset(corpus, "federation").nodes.some((n) => n.domain === "Standards")).toBe(false);
  });

  it("a view smaller than the cap is drawn whole", () => {
    const studio = thumbSubset(corpus, "studio");
    expect(studio.nodes).toHaveLength(studio.matched);
  });
});

describe("the render", () => {
  for (const view of views) {
    it(`${view}: one proof surface carrying the corpus digest and the computed provenance line`, () => {
      const html = render(view);
      expect(html).toContain(`data-world-thumb="${view}"`);
      expect(html).toContain('data-proof-surface=""');
      expect(html).toContain(`data-provenance-digest="${PUBLIC_CORPUS_SHA256}"`);
      expect(html).toContain('data-origin="public-source"');
      expect(html).toContain('data-verified="false"');
      expect(html).toContain(provenanceLine(PUBLIC_WORLD_SOURCE));
      expect(html).toMatch(/<svg\b[^>]*role="img"[^>]*aria-label="[^"]{20,}"/);
      expect(html).not.toMatch(/undefined|NaN|\[object/);
    });

    it(`${view}: is static, with no script, no animation and no raster`, () => {
      const html = render(view);
      expect(html).not.toMatch(/<script\b|<animate|<set\b|onclick|style="[^"]*animation/i);
      expect(html).not.toMatch(/<img\b|<canvas\b|<video\b/);
    });

    it(`${view}: the caption counts what it draws`, () => {
      const subset = thumbSubset(corpus, view);
      const html = render(view);
      expect(html).toContain(`${subset.nodes.length.toLocaleString("en-US")} of ${subset.matched.toLocaleString("en-US")} records`);
      expect(html).toContain(`${subset.edges.length.toLocaleString("en-US")} relations drawn`);
      expect((html.match(/<line\b/g) ?? []).length).toBe(subset.edges.length);
      expect((html.match(/<(?:circle|rect)\b/g) ?? []).length).toBe(subset.nodes.length);
    });
  }

  it("keeps every record inside the viewBox, so nothing is cropped", () => {
    for (const view of views) {
      const html = render(view);
      const [w, h] = html.match(/viewBox="0 0 (\d+) (\d+)"/)!.slice(1).map(Number) as [number, number];
      const centres = [...html.matchAll(/<circle cx="([-\d.]+)" cy="([-\d.]+)"/g), ...html.matchAll(/<rect x="([-\d.]+)" y="([-\d.]+)"/g)];
      expect(centres.length, view).toBeGreaterThan(0);
      for (const [, x, y] of centres) {
        expect(Number(x), view).toBeGreaterThanOrEqual(0);
        expect(Number(x), view).toBeLessThanOrEqual(w);
        expect(Number(y), view).toBeGreaterThanOrEqual(0);
        expect(Number(y), view).toBeLessThanOrEqual(h);
      }
    }
  });

  it("states no verification and no customer", () => {
    for (const view of views) expect(render(view)).not.toMatch(/verified by|certified|customer|인증/i);
  });
});

describe("the source", () => {
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  const tsx = read("components/v34/bands/world-thumb.tsx");
  const css = read("components/v34/bands/world-thumb.module.css");

  it("is a server component: no client directive, no hook, no new dependency", () => {
    expect(tsx).not.toMatch(/["']use client["']|\buse(?:State|Effect|Ref|LayoutEffect)\b/);
    expect(tsx.match(/^import .* from "([^"]+)"/gm)!.every((line) => /from "(?:@\/|\.\/)/.test(line))).toBe(true);
  });

  it("has no motion", () => {
    expect(css).not.toMatch(/@keyframes|animation|transition/);
  });

  it("does not import the workspace explorer", () => {
    expect(tsx).not.toMatch(/\/workspace\/|world-explorer/);
  });
});
