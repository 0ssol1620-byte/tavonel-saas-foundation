import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { h1Text, typedCounts } from "./route-test-support";
import { WorldBody } from "@/components/v34/routes/world/world";
import { WORLD_DESTINATIONS, WORLD_LINKED_RETAINED, WORLD_RETAINED } from "@/components/v34/routes/world/world-content";
import { BILLING_OFFERS } from "@/lib/billing-catalog";
import { DOCS_SECTIONS } from "@/lib/docs-content";
import { MCP_TOOL_NAMES } from "@/lib/mcp-tools";
import { PUBLIC_CORPUS_STATS } from "./public-corpus";
import { routeMetadata } from "./route-metadata";
import { v34Route, v34RouteByPath } from "./routes";

/*
  Source-level guards for the /world route (components/v34/routes/world/** and app/world/page.tsx),
  plus one server render. The rules that keep a route honest are pinned as text checks, as on the
  home page: a figure that is not computed, a price or plan or tool name typed by hand, a second h1, a
  colour that is not a token, a link to a held page, a sentence the product cannot back.
*/

const root = fileURLToPath(new URL("../../", import.meta.url));
const dir = join(root, "components/v34/routes/world");

function filesUnder(path: string): string[] {
  return readdirSync(path).flatMap((name) => {
    const full = join(path, name);
    return statSync(full).isDirectory() ? filesUnder(full) : [full];
  });
}

const sources = filesUnder(dir).map((path) => ({ file: relative(root, path).replaceAll("\\", "/"), text: readFileSync(path, "utf8") }));
const code = sources.filter((f) => /\.tsx?$/.test(f.file));
const styles = sources.filter((f) => f.file.endsWith(".css"));

const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
const stripped = (list: typeof sources) => list.map((f) => ({ file: f.file, text: stripComments(f.text) }));
const page = stripComments(readFileSync(join(root, "app/world/page.tsx"), "utf8"));
const html = renderToStaticMarkup(createElement(WorldBody));

describe("world route files", () => {
  it("has exactly the files this route composes", () => {
    expect(sources.map((f) => f.file.split("/").pop()).sort()).toEqual(["world-content.ts", "world.module.css", "world.tsx"]);
  });

  it("is English only and carries no internal id", () => {
    for (const f of sources) {
      expect(f.text, f.file).not.toMatch(/[ㄱ-ㆎ가-힣]/);
      expect(stripComments(f.text), f.file).not.toMatch(/\b(?:D\d{2}|U\d{2}|EG-\d+|WO-[A-Z]+(?:-[A-Z0-9]+)?)\b/);
    }
  });
});

describe("app/world/page.tsx", () => {
  it("is the thin V34 page: registry metadata, the release gate, then the body", () => {
    expect(page).toContain('routeMetadata("world")');
    expect(page).toContain('releaseGate("world")');
    expect(page).toContain('routeViewport("/world")');
    expect(page.indexOf('releaseGate("world")')).toBeLessThan(page.indexOf("<World"));
    expect(page).not.toMatch(/PublicSitePage|trust-next|own-files-cta|RouteStub/);
  });

  it("uses a key from the registry and takes its words from it", () => {
    expect(v34Route("world").path).toBe("/world");
    expect(v34Route("world").release).toBe("live");
    expect(routeMetadata("world").title).toBe(v34Route("world").title);
    expect(stripComments(sources.find((f) => f.file.endsWith("/world.tsx"))!.text)).toContain('route="world"');
  });
});

describe("one h1", () => {
  it("writes no h1 of its own and mounts exactly one Hero", () => {
    for (const f of stripped(code)) expect(f.text, f.file).not.toMatch(/<h1\b/);
    const body = stripped(code).find((f) => f.file.endsWith("/world.tsx"))!;
    expect(body.text.match(/<Hero\b/g)).toHaveLength(1);
  });

  it("renders exactly one h1 and it is the registry heading", () => {
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(h1Text(html)).toBe("A public reference World you can inspect");
    expect(v34Route("world").heading).toBe("A public reference World you can inspect");
  });
});

describe("numbers come from the corpus and the product, prices and plans from the catalog", () => {
  const text = stripped(code).filter((f) => !f.file.endsWith("-art.tsx")).map((f) => f.text).join("\n");

  it("types no price", () => {
    expect(text).not.toMatch(/[$€£₩]\s?\d/);
    expect(text).not.toMatch(/\b(?:USD|per month|per year|a month|a year)\b/i);
    expect(text).not.toMatch(/\bpriceUsd\b/);
  });

  it("names no plan and no MCP tool by hand", () => {
    for (const offer of Object.values(BILLING_OFFERS)) {
      expect(text, `plan label "${offer.label}"`).not.toMatch(new RegExp(`\\b${offer.label}\\b`));
    }
    for (const tool of MCP_TOOL_NAMES) expect(text, `tool ${tool}`).not.toContain(tool);
  });

  it("writes no figure: no grouped, decimal or three-digit number, no percentage, no count-plus-noun", () => {
    expect(text).not.toMatch(/\b\d{1,3}(?:,\d{3})+\b/);
    expect(text).not.toMatch(/\b\d+\.\d+\b/);
    expect(text).not.toMatch(/\b\d{3,}\b/);
    expect(text).not.toMatch(/\d\s?%/);
    expect(text).not.toMatch(/\b\d+\s+(?:records?|relationships?|sources?|documents?|pages?|files?|days?|minutes?|seconds?|tools?|formats?|filings?|regions?)\b/i);
  });

  it("does not restate any count the corpus snapshot computes", () => {
    const stats = PUBLIC_CORPUS_STATS();
    const computed = [stats.records, stats.relations, stats.relationTypes, stats.sources.total, stats.sources.loaded, stats.sources.referenceOnly, stats.controlRecords, ...stats.layers.map((l) => l.count), ...stats.domains.map((d) => d.count)];
    for (const n of computed) {
      for (const form of [String(n), n.toLocaleString("en-US")]) {
        expect(text, `the computed figure ${form}`).not.toMatch(new RegExp(`(?<![\\w.,\\[])${form.replace(",", "\\,")}(?![\\w.,\\]])`));
      }
    }
  });

  it("renders without an unresolved value", () => {
    expect(html).not.toMatch(/undefined|NaN|\[object/);
    expect(html).toContain('data-world-instrument=""');
    expect(html).toContain('data-variant="full"');
    expect(html).toContain("Find a record");
    expect(html).toContain("Record kinds, one layer each");
    const stats = PUBLIC_CORPUS_STATS();
    for (const d of stats.domains) expect(html).toContain(d.count.toLocaleString("en-US"));
    expect(html).toContain(`${stats.sources.referenceOnly.toLocaleString("en-US")} are`);
  });

  /*
    The World image is the one picture on the page and it sits in the first screen, so it is the
    LCP element. `perf-lazy-above-fold` and `perf-lcp-hints` scored `/world` zero while the home
    page scored full, on the same component (2026-12-10 audit): the `full` variant took next/image's
    default `loading="lazy"`. The pin is on the rendered <img>, not on the source line.
  */
  it("fetches the World image eagerly, at high priority, on the full variant too", () => {
    const image = (html.match(/<img\b[^>]*world-layers\.svg[^>]*>/g) ?? []).at(0);
    expect(image, "the World image is rendered by the instrument").toBeDefined();
    expect(image).not.toMatch(/\sloading="lazy"/);
    expect(image).toMatch(/\sfetchpriority="high"/i);
  });
});

describe("tokens and explicit pairs", () => {
  it("uses no colour literal in the sheet or in code", () => {
    for (const f of stripped(sources)) {
      expect(f.text, f.file).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(f.text, f.file).not.toMatch(/\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color-mix)\(/i);
    }
  });

  it("names no basic colour and reads only --v34-* custom properties", () => {
    for (const f of stripped(styles)) {
      expect(f.text, f.file).not.toMatch(/(?:color|background|border[\w-]*|outline[\w-]*|fill|stroke)\s*:[^;]*(?<![\w-])(?:white|black|red|green|blue|gray|grey|silver|orange|yellow|purple)(?![\w-])/i);
      for (const [, name] of f.text.matchAll(/var\(\s*(--[\w-]+)/g)) expect(name, f.file).toMatch(/^--v34-/);
    }
  });

  it("sets a foreground wherever it paints a background", () => {
    for (const f of stripped(styles)) {
      for (const [, selector, body] of f.text.matchAll(/([^{}@][^{}]*)\{([^{}]*)\}/g)) {
        if (!/(?:^|;|\s)background(?:-color)?\s*:/.test(body!)) continue;
        expect(body, `${f.file}: ${selector!.trim()} paints a background without a colour`).toMatch(/(?:^|;|\s)color\s*:/);
      }
    }
  });

  it("hides no overflow, clamps no text and imports nothing", () => {
    for (const f of stripped(styles)) {
      expect(f.text).not.toMatch(/overflow(?:-[xy])?\s*:\s*hidden/);
      expect(f.text).not.toMatch(/line-clamp/);
      expect(f.text).not.toMatch(/@import\b/);
    }
  });

  it("has no motion of its own", () => {
    for (const f of stripped(styles)) expect(f.text).not.toMatch(/\b(?:animation|transition|@keyframes)\b/);
  });
});

describe("links", () => {
  const retained = WORLD_RETAINED.map((href) => href.split("?")[0]!);

  it("types no path outside the content file, and only retained paths there", () => {
    for (const f of stripped(code)) {
      if (f.file.endsWith("-content.ts")) continue;
      expect(f.text, f.file).not.toMatch(/["'\`]\/[a-z]/);
    }
    const content = stripped(code).find((f) => f.file.endsWith("-content.ts"))!;
    for (const [, path] of content.text.matchAll(/["'\`](\/[a-z][\w/-]*)/g)) {
      expect(retained, `${path} is not a declared retained destination`).toContain(path);
    }
  });

  it("points every retained destination at a page, a route handler or a docs section that exists", () => {
    expect(retained.length).toBeGreaterThan(0);
    for (const path of retained) {
      const docs = path.match(/^\/docs\/([\w-]+)$/);
      const found = docs
        ? DOCS_SECTIONS.some((section) => section.slug === docs[1])
        : existsSync(join(root, "app", path, "page.tsx")) || existsSync(join(root, "app", path, "route.ts"));
      expect(found, `${path} has no page`).toBe(true);
    }
  });

  it("links only to live registry routes", () => {
    for (const path of WORLD_DESTINATIONS) {
      const route = v34RouteByPath(path);
      expect(route, `${path} is not in the registry`).toBeDefined();
      expect(route!.release, `${path} is held`).toBe("live");
    }
  });

  it("points the shared explorer link at a retained page that exists", () => {
    for (const href of WORLD_LINKED_RETAINED) {
      const path = href.split("?")[0]!;
      expect(existsSync(join(root, "app", path, "page.tsx")), `${path} has no page`).toBe(true);
    }
  });

  it("opens each external source in a new tab, with the reason said to a screen reader", () => {
    const external = [...html.matchAll(/<a [^>]*href="https:\/\/[^"]+"[^>]*>/g)].map((m) => m[0]);
    for (const tag of external) expect(tag).toMatch(/target="_blank"[^>]*rel="noopener noreferrer"|rel="noopener noreferrer"[^>]*target="_blank"/);
    expect(html.match(/\(opens in a new tab\)/g)?.length ?? 0).toBeGreaterThanOrEqual(external.length);
  });
});

describe("analytics", () => {
  it("fires no event of its own", () => {
    for (const f of stripped(code)) expect(f.text, f.file).not.toMatch(/track[A-Z]\w*|data-analytics|gtag|dataLayer/);
  });
});

describe("copy", () => {
  const content = stripped(code).find((f) => f.file.endsWith("-content.ts"))!;

  it("states what things are, with no defensive disclaimer", () => {
    expect(content.text).not.toMatch(/\b(?:not|never|no longer)\b|n't\b/i);
  });

  it("leaves out what the product does not ship and what the register removed", () => {
    const text = stripped(code).map((f) => f.text).join("\n");
    for (const phrase of ["private Worlds remain isolated", "Proposed relationships", "model weights", "authorized source can belong", "first five minutes"]) expect(text.toLowerCase(), phrase).not.toContain(phrase.toLowerCase());
  });
});

describe("typed counts", () => {
  it("types no number word or digits before a counted noun", () => {
    expect(typedCounts("world")).toEqual([]);
  });
});

describe("selection, keyboard and save-data behaviour of the island", () => {
  const island = readFileSync(join(root, "components/v34/world/world-island.tsx"), "utf8");

  it("keeps the selected /world record in ?record= and restores it on popstate", () => {
    expect(island).toContain('const RECORD_PARAM = "record"');
    expect(island).toContain("window.history.replaceState");
    expect(island).toContain('window.addEventListener("popstate", applyFromUrl)');
    expect(island).toContain('window.removeEventListener("popstate", applyFromUrl)');
  });

  it("walks the shown records with the arrow keys on a focused application-role canvas", () => {
    expect(island).toContain('canvas.setAttribute("role", "application")');
    expect(island).toContain('e.key === "ArrowRight" || e.key === "ArrowDown" || e.key === "ArrowLeft" || e.key === "ArrowUp"');
    expect(island).toContain("choose(list[next]!.id)");
    expect(island).toContain('e.key === "Enter"');
  });

  it("loads records when the search input is typed in, and tells save-data readers to press the button", () => {
    expect(island).toContain("if (!wantLoad) setWantLoad(true);");
    expect(island).toContain("Press Explore the layers to load records");
    expect(island).toContain("Records failed to load. Press Explore the layers to try again.");
  });
});

describe("one corpus view", () => {
  it("mounts the interactive instrument as the hero art instead of repeating a static thumb above it", () => {
    const text = code.map((f) => f.text).join("\n");
    expect(text).not.toContain("WorldThumb");
    expect(text).toMatch(/art=\{[\s\S]*<WorldInstrument variant="full" \/>/);
    expect(text).not.toMatch(/\bFigure\b|\bTag\b|kind="Illustration"|Concept image|<svg\b/);
    const rendered = renderToStaticMarkup(createElement(WorldBody));
    expect(rendered).not.toContain('data-world-thumb="world"');
    expect(rendered.match(/data-world-instrument=""/g)).toHaveLength(1);
    expect(rendered).not.toMatch(/Illustration|Concept image/);
  });

  it("names the sample's source documents and catalog references, with no corpus total", () => {
    const stats = PUBLIC_CORPUS_STATS();
    const rendered = renderToStaticMarkup(createElement(WorldBody));
    expect(rendered).toContain(`${stats.sources.loaded} source documents`);
    expect(rendered).toContain(`${stats.sources.referenceOnly} catalog references`);
    expect(rendered).toContain("Fixed public reference sample · not live platform totals");
    expect(rendered).not.toContain(`${stats.sources.total} public sources`);
    expect(rendered).not.toContain(`${stats.records.toLocaleString("en-US")} records`);
  });

  it("links to the shared World explorer on /explore", () => {
    const rendered = renderToStaticMarkup(createElement(WorldBody));
    expect(rendered).toContain('href="/explore?act=world"');
  });
});
