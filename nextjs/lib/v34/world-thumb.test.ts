import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { THUMB_MAX_LINKS, THUMB_VIEWS, WorldThumb, thumbSchematic, type ThumbView } from "@/components/v34/bands/world-thumb";
import { PUBLIC_CORPUS_SHA256, PUBLIC_CORPUS_STATS, readPublicCorpus } from "./public-corpus";
import { provenanceLine, PUBLIC_WORLD_SOURCE } from "./route-provenance";

/*
  WorldThumb: a static, server-rendered card schematic of one real record of the public corpus and its
  relationships. A view picks records by a predicate over the corpus; it never invents one.
*/

const root = fileURLToPath(new URL("../../", import.meta.url));
const corpus = readPublicCorpus();
const views = Object.keys(THUMB_VIEWS) as ThumbView[];
const render = (view: ThumbView) => renderToStaticMarkup(createElement(WorldThumb, { view }));

describe("the seven views", () => {
  it("are the routes that draw a thumb", () => {
    expect(views.sort()).toEqual(["catalog", "federation", "governance", "marketplace", "outcomes", "studio", "teams"]);
  });

  for (const view of views) {
    it(`${view}: shows only records and relationships of the corpus, within the cap, deterministically`, () => {
      const { focus, links } = thumbSchematic(corpus, view);
      expect(THUMB_VIEWS[view].pick(corpus).has(focus.id)).toBe(true);
      expect(links.length).toBeGreaterThan(0);
      expect(links.length).toBeLessThanOrEqual(THUMB_MAX_LINKS);
      for (const { node, relation, outgoing } of links) {
        const [a, b] = outgoing ? [focus.id, node.id] : [node.id, focus.id];
        expect(corpus.edges.some((e) => e.a === a && e.b === b && e.relation === relation), `${a} ${relation} ${b}`).toBe(true);
      }
      expect(thumbSchematic(corpus, view)).toEqual({ focus, links });
    });
  }

  it("a domain view focuses on its own domain; the catalog on a source", () => {
    expect(thumbSchematic(corpus, "governance").focus.domain).toBe("Standards");
    expect(thumbSchematic(corpus, "marketplace").focus.domain).toBe("Creative");
    expect(thumbSchematic(corpus, "teams").focus.domain).toBe("Science");
    expect(thumbSchematic(corpus, "catalog").focus.kind).toBe("Source");
    expect(thumbSchematic(corpus, "federation").focus.domain).not.toBe("Standards");
  });
});

describe("the render", () => {
  for (const view of views) {
    it(`${view}: one proof surface carrying the corpus digest and the fixed-sample line`, () => {
      const html = render(view);
      expect(html).toContain(`data-world-thumb="${view}"`);
      expect(html).toContain('data-proof-surface=""');
      expect(html).toContain(`data-provenance-digest="${PUBLIC_CORPUS_SHA256}"`);
      expect(html).toContain('data-origin="public-source"');
      expect(html).toContain('data-verified="false"');
      expect(html).toContain(provenanceLine(PUBLIC_WORLD_SOURCE));
      expect(html).not.toMatch(/undefined|NaN|\[object/);
    });

    it(`${view}: is static text cards, with no drawing, script or raster`, () => {
      const html = render(view);
      expect(html).not.toMatch(/<svg\b|<script\b|<animate|onclick|style="/i);
      expect(html).not.toMatch(/<img\b|<canvas\b|<video\b/);
      expect((html.match(/data-thumb-link=/g) ?? []).length).toBe(thumbSchematic(corpus, view).links.length);
    });

    it(`${view}: prints no corpus total and no hash`, () => {
      const visible = render(view).replace(/<[^>]*>/g, " ");
      const stats = PUBLIC_CORPUS_STATS(corpus);
      for (const n of [stats.records, stats.relations]) expect(visible).not.toContain(n.toLocaleString("en-US"));
      expect(visible).not.toContain(`${stats.sources.total} public sources`);
      expect(visible).not.toContain(PUBLIC_CORPUS_SHA256.slice(0, 8));
    });
  }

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
