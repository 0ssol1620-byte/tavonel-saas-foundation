import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { h1Text, typedCounts } from "./route-test-support";
import { CompareBody } from "@/components/v34/routes/compare/compare";
import {
  COLUMNS, COMPARE_DESTINATIONS, COMPARE_RETAINED, FINAL, LANES, LIMITS, TABLE,
} from "@/components/v34/routes/compare/compare-content";
import { BILLING_OFFERS } from "@/lib/billing-catalog";
import { BENCHMARK_SOURCES } from "@/lib/compare-benchmarks";
import { COMPILE_MAX_DOCUMENTS, CORPUS_MAX_DOCUMENTS, PER_FILE_LIMIT_SENTENCE } from "@/lib/compile-limits";
import { EXPLORE_CTA } from "@/lib/site-navigation";
import { resolveGroups, V34_FOOTER_GROUPS, V34_MORE_GROUPS, V34_PRIMARY_NAV, resolveEntries } from "./nav";
import { routeMetadata } from "./route-metadata";
import { v34Route, v34RouteByPath } from "./routes";

/*
  Source-level guards for the /compare route (components/v34/routes/compare/** and app/compare/page.tsx),
  plus one server render, in the style of the other routes-*.test.ts files: one h1, a registry heading,
  no held-route link, no figure typed by hand, and the honesty rules this page adds. The first two
  columns of the comparison table describe a category and name no product; the TAVONEL column says
  only what the pages it points to already say. Named systems and figures live only in the benchmark
  section, whose data and guard are lib/compare-benchmarks(.test).ts.
*/

const root = fileURLToPath(new URL("../../", import.meta.url));
const dir = join(root, "components/v34/routes/compare");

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
const page = stripComments(readFileSync(join(root, "app/compare/page.tsx"), "utf8"));
const html = renderToStaticMarkup(createElement(CompareBody));
const visible = html.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

describe("compare route files", () => {
  it("has exactly the files this route composes", () => {
    expect(sources.map((f) => f.file.split("/").pop()).sort()).toEqual(["compare-content.ts", "compare.module.css", "compare.tsx"]);
  });

  it("is English only, says it is not open source, and carries no internal id", () => {
    for (const f of sources) {
      expect(f.text, f.file).not.toMatch(/[ㄱ-ㆎ가-힣]/);
      expect(f.text, f.file).not.toMatch(/open[- ]source/i);
      expect(stripComments(f.text), f.file).not.toMatch(/\b(?:D\d{2}|U\d{2}|EG-\d+|WO-[A-Z]+(?:-[A-Z0-9]+)?)\b/);
    }
  });
});

describe("app/compare/page.tsx", () => {
  it("is the thin V34 page: registry metadata, the release gate, then the body", () => {
    expect(page).toContain('routeMetadata("compare")');
    expect(page).toContain('releaseGate("compare")');
    expect(page).toContain('routeViewport("/compare")');
    expect(page.indexOf('releaseGate("compare")')).toBeLessThan(page.indexOf("<Compare"));
  });

  it("has an OG card built from the registry row", () => {
    const og = readFileSync(join(root, "app/compare/opengraph-image.tsx"), "utf8");
    expect(og).toContain('v34Route("compare")');
  });

  it("is a live registry route that no nav group carries", () => {
    const record = v34Route("compare");
    expect(record.path).toBe("/compare");
    expect(record.release).toBe("live");
    expect(record.nav).toBeNull();
    expect(routeMetadata("compare").title).toBe(record.title);
    const hrefs = [
      ...resolveEntries(V34_PRIMARY_NAV),
      ...resolveGroups(V34_MORE_GROUPS).flatMap((g) => g.links),
      ...resolveGroups(V34_FOOTER_GROUPS).flatMap((g) => g.links),
    ].map((link) => link.href);
    expect(hrefs).not.toContain("/compare");
  });

  // The home pipeline band's link to /compare is pinned in home-bands.test.ts.
  it("is linked from llms.txt", () => {
    expect(readFileSync(join(root, "public/llms.txt"), "utf8")).toContain("https://tavonel.com/compare");
  });
});

describe("one h1", () => {
  it("writes no h1 of its own and mounts exactly one Hero", () => {
    for (const f of stripped(code)) expect(f.text, f.file).not.toMatch(/<h1\b/);
    expect(stripped(code).find((f) => f.file.endsWith("/compare.tsx"))!.text.match(/<Hero\b/g)).toHaveLength(1);
  });

  it("renders exactly one h1 and it is the registry heading", () => {
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(h1Text(html)).toBe(v34Route("compare").heading);
    expect(h1Text(html)).not.toMatch(/—\s*TAVONEL/);
  });

  it("has a heading for each band", () => {
    for (const heading of [TABLE.title, LIMITS.title, FINAL.title]) expect(html).toMatch(new RegExp(`<h2[^>]*>${heading.replace(".", "\\.")}</h2>`));
  });
});

describe("the comparison", () => {
  it("is a table by role with the three columns and the six questions, in order", () => {
    expect(html).toContain('role="table"');
    const heads = [...html.matchAll(/role="columnheader">([^<]*)</g)].map((m) => m[1]!.replace(/&#x27;/g, "'"));
    expect(heads).toEqual([COLUMNS.subject, COLUMNS.upload, COLUMNS.rag, COLUMNS.tavonel]);
    const rows = [...html.matchAll(/role="rowheader">([^<]*)</g)].map((m) => m[1]);
    expect(rows).toEqual(["What you hand it", "What you get back", "Where an answer points", "When a source changes", "Who approves a compile", "What it refuses to do"]);
    // The benchmark tables follow and write out their own roles.
    expect(html.slice(0, html.indexOf("<table")).match(/role="cell"/g)).toHaveLength(rows.length * 3);
  });

  it("hedges every cell of the two category columns", () => {
    for (const row of TABLE.rows) {
      for (const column of ["upload", "rag"] as const) {
        expect(row.cells[column], `${row.label} / ${column}`).toMatch(/\b(?:typically|depends on)\b/i);
      }
    }
  });

  it("names no competitor and no product in any column of the comparison", () => {
    const names = /\b(?:ChatGPT|GPT|OpenAI|Claude|Anthropic|Gemini|Copilot|Perplexity|NotebookLM|LangChain|LlamaIndex|Pinecone|Weaviate|Elastic|Glean|Notion AI|Zep|Mem0|PageIndex|Mafin|LoCoMo)\b/i;
    expect(JSON.stringify([TABLE, LANES])).not.toMatch(names);
  });

  it("claims nothing for TAVONEL that is not shipped", () => {
    const tavonel = TABLE.rows.map((row) => row.cells.tavonel).join(" ");
    expect(tavonel).not.toMatch(/\b(?:autopilot|federat|marketplace|steward|skills?|point-in-time|as-of|real-time|instant|guarantee|always|never wrong|accurate|accuracy)\b/i);
    expect(tavonel).toContain("evidence regions");
    expect(tavonel).toContain("approves");
    expect(tavonel).toContain("only read");
  });

  it("uses no superlative or ranking against the other two", () => {
    expect(visible).not.toMatch(/\b(?:better|best|faster|cheaper|safer|more accurate|outperform|beats?|unlike)\b/i);
  });
});

describe("numbers, prices and plans", () => {
  const text = stripped(code).map((f) => f.text).join("\n");

  it("types no price, plan, percentage or figure", () => {
    expect(text).not.toMatch(/[$€£₩]\s?\d/);
    expect(text).not.toMatch(/\b(?:USD|per month|per year|a month|a year)\b/i);
    for (const offer of Object.values(BILLING_OFFERS)) expect(text, `plan label "${offer.label}"`).not.toMatch(new RegExp(`\\b${offer.label}\\b`));
    expect(text).not.toMatch(/\b\d{1,3}(?:,\d{3})+\b/);
    expect(text).not.toMatch(/\b\d+\.\d+\b/);
    expect(text).not.toMatch(/\b\d{2,}\b/);
    expect(text).not.toMatch(/\d\s?%/);
    expect(typedCounts("compare")).toEqual([]);
  });

  it("states the limits with the product's own sentence, not a retyped number", () => {
    expect(visible).toContain(PER_FILE_LIMIT_SENTENCE);
    expect(text).not.toMatch(/\b\d+ ?(?:MB|pages?)\b/i);
  });
});

describe("links", () => {
  it("types no path outside the content file", () => {
    for (const f of stripped(code)) {
      if (f.file.endsWith("-content.ts")) continue;
      expect(f.text, f.file).not.toMatch(/["'`]\/[a-z]/);
    }
  });

  it("links only to live registry routes and to retained pages that exist", () => {
    for (const path of COMPARE_DESTINATIONS) {
      const route = v34RouteByPath(path);
      expect(route, `${path} is not in the registry`).toBeDefined();
      expect(route!.release, `${path} is held`).toBe("live");
    }
    for (const path of COMPARE_RETAINED) expect(existsSync(join(root, "app", path, "page.tsx")), `${path} has no page`).toBe(true);
    const hrefs = [...html.matchAll(/<a [^>]*href="([^"#]+)"/g)].map((m) => m[1]!);
    const allowed = new Set<string>([...COMPARE_DESTINATIONS, ...COMPARE_RETAINED, ...BENCHMARK_SOURCES]);
    for (const href of hrefs) {
      if (v34RouteByPath(href)) expect(v34RouteByPath(href)!.release, `${href} is held`).toBe("live");
      else expect(allowed.has(href as never) || href.startsWith("/login") || href.startsWith("/access") || href === "/", `${href} is a destination nobody declared`).toBe(true);
    }
  });

  it("closes with the plans as the primary action and the proof as the second", () => {
    expect(FINAL.cta.href).toBe(v34Route("pricing").path);
    expect(FINAL.secondary.href).toBe(EXPLORE_CTA.href);
    expect(html).toContain(`href="${FINAL.cta.href}"`);
    expect(html).toContain(`href="${FINAL.secondary.href}"`);
  });
});

describe("the limits band", () => {
  it("says what is not claimed, from limits the product already documents", () => {
    expect(visible).toContain(LIMITS.eyebrow);
    expect(visible).toContain(`${CORPUS_MAX_DOCUMENTS} sources per run, compiled in parts of ${COMPILE_MAX_DOCUMENTS}`);
    expect(visible).toContain(FINAL.note);
    expect(LIMITS.items.map((i) => i.title)).toEqual(["Length of a file", "Formats", "Whether a source is right", "Activation"]);
    expect(html).not.toMatch(/undefined|NaN|\[object/);
  });
});

describe("tokens and explicit pairs", () => {
  it("uses no colour literal and reads only --v34-* custom properties", () => {
    for (const f of stripped(sources)) {
      expect(f.text, f.file).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(f.text, f.file).not.toMatch(/\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color-mix)\(/i);
    }
    for (const f of stripped(styles)) for (const [, name] of f.text.matchAll(/var\(\s*(--[\w-]+)/g)) expect(name, f.file).toMatch(/^--v34-/);
  });

  it("sets a foreground wherever it paints a background", () => {
    for (const f of stripped(styles)) {
      for (const [, selector, body] of f.text.matchAll(/([^{}@][^{}]*)\{([^{}]*)\}/g)) {
        if (!/(?:^|;|\s)background(?:-color)?\s*:/.test(body!)) continue;
        expect(body, `${f.file}: ${selector!.trim()} paints a background without a colour`).toMatch(/(?:^|;|\s)color\s*:/);
      }
    }
  });

  it("hides no overflow, has no motion, and stacks the table under 900px", () => {
    for (const f of stripped(styles)) {
      expect(f.text).not.toMatch(/overflow(?:-[xy])?\s*:\s*hidden/);
      expect(f.text).not.toMatch(/\b(?:animation|transition|@keyframes)\b/);
      expect(f.text).toMatch(/@media \(max-width: 899px\)/);
    }
  });
});
