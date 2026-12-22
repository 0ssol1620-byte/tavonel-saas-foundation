import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { h1Text, typedCounts, withoutCompileBand } from "./route-test-support";
import { CompilerBody } from "@/components/v34/routes/compiler/compiler";
import { COMPILER_DESTINATIONS, COMPILER_FILES, FORMATS, SOURCES } from "@/components/v34/routes/compiler/compiler-content";
import { BILLING_OFFERS } from "@/lib/billing-catalog";
import { PUBLIC_CORPUS_STATS, readPublicCorpus } from "@/lib/v34/public-corpus";
import { clause } from "@/lib/compiler-contract";
import { DEVELOPER_FILES } from "@/lib/mcp-tools";
import { CAPABILITY_MANIFEST, capabilityCensus, isAcceptedAtUpload, sharedAcceptedLimitationLabels } from "../../../shared/capabilityManifest";
import { MCP_TOOL_NAMES } from "@/lib/mcp-tools";
import { routeMetadata } from "./route-metadata";
import { v34Route, v34RouteByPath } from "./routes";

/*
  Source-level guards for the compiler route (app/compiler/page.tsx and components/v34/routes/compiler/**),
  plus one server render. The rules that keep a route honest are pinned here as text checks, the way
  home-page.test.ts pins them for the home route: a figure that is not computed, a price, a plan or
  a tool name typed by hand, a second h1, a colour that is not a token, a link to a held page, a
  sentence the register row removed. The art file is exempt from the figure scan alone: its numbers
  are drawing coordinates, and it holds no sentence.
*/

const root = fileURLToPath(new URL("../../", import.meta.url));
const routeDir = join(root, "components/v34/routes/compiler");

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

const sources = filesUnder(routeDir).map((path) => ({ file: relative(root, path).replaceAll("\\", "/"), text: readFileSync(path, "utf8") }));
const code = sources.filter((f) => /\.tsx?$/.test(f.file));
const copy = code.filter((f) => !f.file.endsWith("-art.tsx"));
const styles = sources.filter((f) => f.file.endsWith(".css"));

const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
const stripped = (list: typeof sources) => list.map((f) => ({ file: f.file, text: stripComments(f.text) }));
const copyText = stripped(copy).map((f) => f.text).join("\n");
const escapeHtml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#x27;");

const html = renderToStaticMarkup(createElement(CompilerBody));

describe("compiler route files", () => {
  it("has the component, its content and its sheet", () => {
    expect(sources.map((f) => f.file.split("/").pop()).sort()).toEqual(["compiler-content.ts", "compiler-diagrams-art.tsx", "compiler.module.css", "compiler.tsx"]);
  });

  it("is English only", () => {
    for (const f of sources) expect(f.text, f.file).not.toMatch(/[ㄱ-ㆎ가-힣]/);
  });
});

describe("app/compiler/page.tsx", () => {
  const page = stripComments(readFileSync(join(root, "app/compiler/page.tsx"), "utf8"));

  it("is the thin V34 page: registry metadata, the gate before anything renders, prerendered", () => {
    expect(page).toContain('routeMetadata("compiler")');
    expect(page).toContain('routeViewport("/compiler")');
    expect(page).toContain("<Compiler />");
    expect(page).not.toMatch(/export const dynamic\b/);
    const gate = page.indexOf('await releaseGate("compiler")');
    expect(gate).toBeGreaterThan(-1);
    expect(gate).toBeLessThan(page.indexOf("return"));
  });

  it("is a live registry route whose metadata and h1 are the registry's words", () => {
    const route = v34Route("compiler");
    expect(route.release).toBe("live");
    expect(routeMetadata("compiler").title).toBe(route.title);
    expect(html).toContain(`<h1`);
    expect(h1Text(html)).toBe("The compiler that reads documents into records");
    expect(html).toContain(escapeHtml(route.description));
  });
});

describe("one h1", () => {
  it("writes no h1 of its own and mounts exactly one Hero", () => {
    for (const f of stripped(code)) expect(f.text, f.file).not.toMatch(/<h1\b/);
    const body = stripped(code).find((f) => f.file.endsWith("/compiler.tsx"))!;
    expect(body.text.match(/<Hero\b/g)).toHaveLength(1);
  });

  it("renders exactly one h1", () => {
    expect(html.match(/<h1\b/g)).toHaveLength(1);
  });
});

describe("numbers are computed, prices and plans come from the catalog, tools from the tool list", () => {
  it("types no price", () => {
    expect(copyText).not.toMatch(/[$€£₩]\s?\d/);
    expect(copyText).not.toMatch(/\b(?:USD|per month|per year|a month|a year)\b/i);
    expect(copyText).not.toMatch(/\bpriceUsd\b/);
  });

  it("names no plan by hand", () => {
    for (const offer of Object.values(BILLING_OFFERS)) {
      expect(copyText, `plan label "${offer.label}"`).not.toMatch(new RegExp(`\\b${offer.label}\\b`));
    }
  });

  it("names no MCP tool by hand", () => {
    for (const name of MCP_TOOL_NAMES) expect(copyText, name).not.toContain(name);
  });

  it("writes no figure: no grouped, decimal or three-digit number, no percentage, no count-plus-noun", () => {
    expect(copyText).not.toMatch(/\b\d{1,3}(?:,\d{3})+\b/);
    expect(copyText).not.toMatch(/\b\d+\.\d+\b/);
    expect(copyText).not.toMatch(/\b\d{3,}\b/);
    expect(copyText).not.toMatch(/\d\s?%/);
    expect(copyText).not.toMatch(/\b\d+\s+(?:records?|relationships?|sources?|documents?|pages?|files?|days?|minutes?|seconds?|tools?|formats?)\b/i);
  });

  it("renders nothing undefined", () => {
    expect(html).not.toMatch(/undefined|NaN|\[object/);
  });

  it("prints the format table from the capability manifest, one row per accepted format", () => {
    const accepted = CAPABILITY_MANIFEST.entries.filter((entry) => isAcceptedAtUpload(entry.status));
    expect(accepted.length).toBe(capabilityCensus().accepted);
    expect(withoutCompileBand(html).match(/<th scope="row"/g)).toHaveLength(accepted.length);
    for (const entry of accepted) for (const extension of entry.extensions) expect(html).toContain(extension.toUpperCase());
    for (const label of sharedAcceptedLimitationLabels()) expect(html).toContain(escapeHtml(label));
    expect(html).toContain(capabilityCensus().accepted.toLocaleString("en-US"));
  });

  it("lists a card for every loaded public source and counts both kinds from the corpus", () => {
    const stats = PUBLIC_CORPUS_STATS();
    const loaded = Object.values(readPublicCorpus().sources).filter((source) => source[1] !== "Source catalog");
    expect(loaded.length).toBe(stats.sources.loaded);
    for (const [name, , href] of loaded) {
      expect(html).toContain(escapeHtml(name));
      expect(html).toContain(escapeHtml(href));
    }
    expect(html).toContain(`${stats.sources.loaded} sources are loaded`);
    expect(html).toContain(`${stats.sources.referenceOnly} more public catalogs`);
    expect(html).toContain("Public reference corpus");
    // The 31 sources are disambiguated as loaded documents + catalog references, and the catalogs fold into a disclosure.
    expect(html).toContain(`${stats.sources.loaded} source documents and ${stats.sources.referenceOnly} catalog references`);
    expect(html).toContain(`${stats.sources.total} public sources:`);
    expect(html).toMatch(new RegExp(`<details[^>]*><summary[^>]*>${stats.sources.referenceOnly} reference catalogs</summary>`));
    expect(html).toContain('href="/world"');
  });

  it("keeps the publisher link of every reference-only source, from the corpus", () => {
    const catalogs = Object.values(readPublicCorpus().sources).filter((source) => source[1] === "Source catalog");
    expect(catalogs.length).toBe(PUBLIC_CORPUS_STATS().sources.referenceOnly);
    for (const [name, , href] of catalogs) {
      expect(html).toContain(escapeHtml(name));
      expect(html).toContain(`href="${escapeHtml(href)}"`);
    }
  });

  it("states what a region carries only while the evidence clause is still demonstrated, and downloads a published verifier", () => {
    expect(clause("evidence-preserving").state).toBe("demonstrated");
    expect(copyText).toContain("clause(\"evidence-preserving\").state !== \"demonstrated\"");
    expect(COMPILER_FILES).toEqual(["/developer/tavonel-verify-package.mjs"]);
    expect(DEVELOPER_FILES.some((entry) => COMPILER_FILES[0] === `/developer/${entry.file}`)).toBe(true);
  });
});

describe("what the register row removed stays out", () => {
  it("writes none of the removed claims", () => {
    for (const phrase of ["HWP", "Calibrated", "retry fee", "bypass OCR", "Target format", "Parser candidate", "Independent judge", "Billing"]) {
      expect(copyText.toLowerCase(), phrase).not.toContain(phrase.toLowerCase());
      expect(html.toLowerCase(), phrase).not.toContain(phrase.toLowerCase());
    }
  });

  it("states what things are, with no defensive disclaimer", () => {
    const content = stripped(copy).find((f) => f.file.endsWith("-content.ts"))!;
    expect(content.text).not.toMatch(/\b(?:not|never|no longer)\b|n't\b/i);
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
      expect(f.text, f.file).not.toMatch(/(?:color|background|border[\w-]*|outline[\w-]*|fill|stroke)\s*:[^;]*\b(?:white|black|red|green|blue|gray|grey|silver|orange|yellow|purple)\b/i);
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

  it("hides no overflow, imports nothing and has no motion of its own", () => {
    for (const f of stripped(styles)) {
      expect(f.text).not.toMatch(/overflow(?:-[xy])?\s*:\s*hidden/);
      expect(f.text).not.toMatch(/@import\b/);
      expect(f.text).not.toMatch(/\b(?:animation|transition|@keyframes)\b/);
    }
  });
});

describe("the shared table on a phone", () => {
  const sheet = readFileSync(join(root, "components/v34/ui/scroll-table.module.css"), "utf8");
  const component = readFileSync(join(root, "components/v34/ui/scroll-table.tsx"), "utf8");

  it("stacks every row under 650px with data-label column names and no 525px minimum", () => {
    expect(component).toContain("data-label={columns[cellIndex]}");
    expect(sheet).not.toContain("min-width: 525px");
    expect(sheet).toMatch(/@media \(max-width: 650px\)[\s\S]*\.table \{[\s\S]*min-width: 0;/);
    expect(sheet).toMatch(/@media \(max-width: 650px\)[\s\S]*\.cell::before \{[\s\S]*content: attr\(data-label\)/);
    expect(sheet).toMatch(/@media \(max-width: 650px\)[\s\S]*font-size: 0\.95rem;/);
  });
});

describe("the compiler page on a phone stays short", () => {
  const sheet = readFileSync(join(root, "components/v34/ui/scroll-table.module.css"), "utf8").replace(/\r\n/g, "\n");
  const phone = sheet.slice(sheet.indexOf("@media (max-width: 650px)"), sheet.indexOf("@media (forced-colors"));

  it("keeps one real row per accepted format: the compact density is the sheet's, no cell is merged away", () => {
    const accepted = CAPABILITY_MANIFEST.entries.filter((entry) => isAcceptedAtUpload(entry.status));
    expect(withoutCompileBand(html).match(/<th scope="row"/g)).toHaveLength(accepted.length);
    expect(withoutCompileBand(html).match(/<td /g)).toHaveLength(accepted.length * (FORMATS.columns.length - 1));
  });

  it("defines the compact rows only inside the phone media block, with the default stack untouched", () => {
    expect(phone).toMatch(/\.compact \.row \{[^}]*display: flex;[^}]*flex-wrap: wrap;/);
    expect(phone).toMatch(/\.compact \.cell::before \{[^}]*content: none;/);
    expect(phone).toMatch(/\.compact \.cell:last-child \{[^}]*flex: 1 1 100%;/);
    expect(sheet.slice(0, sheet.indexOf("@media (max-width: 650px)"))).not.toContain(".compact");
  });

  it("shows only the first few loaded source cards and folds the rest into a disclosure that still lists every one", () => {
    const loaded = Object.values(readPublicCorpus().sources).filter((source) => source[1] !== "Source catalog");
    expect(SOURCES.shown.length + SOURCES.folded.length).toBe(loaded.length);
    expect(SOURCES.shown.length).toBeGreaterThan(0);
    expect(SOURCES.folded.length).toBeGreaterThan(0);
    const before = html.slice(0, html.indexOf("<details"));
    for (const item of SOURCES.shown) expect(before).toContain(escapeHtml(item.href));
    for (const item of SOURCES.folded) expect(before).not.toContain(escapeHtml(item.href));
    const folded = html.match(new RegExp(`<details[^>]*><summary[^>]*>${SOURCES.folded.length} more source documents</summary>([\\s\\S]*?)</details>`));
    expect(folded).not.toBeNull();
    for (const item of SOURCES.folded) expect(folded![1]).toContain(escapeHtml(item.href));
    expect(folded![1]!.match(/<article\b/g)).toHaveLength(SOURCES.folded.length);
  });
});

describe("links", () => {
  it("types no path except the retained ones it names", () => {
    const allowed = ["/developer", "/sources"];
    for (const f of stripped(copy)) {
      for (const [literal] of f.text.matchAll(/["'`]\/[a-z][^"'`$]*/g)) {
        const path = literal.slice(1);
        expect(allowed.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)), `${f.file}: ${literal}`).toBe(true);
      }
    }
  });

  it("links only to live routes or to a retained page that exists", () => {
    expect(COMPILER_DESTINATIONS.length).toBeGreaterThan(0);
    for (const path of COMPILER_DESTINATIONS) {
      const route = v34RouteByPath(path);
      if (route) expect(route.release, `${path} is held`).toBe("live");
      else expect(existsSync(join(root, "app", path, "page.tsx")), `${path} is neither registered nor a page`).toBe(true);
    }
  });

  it("renders only links that resolve: a live registry route, a retained page or a published file", () => {
    const hrefs = [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1]!.replaceAll("&amp;", "&"));
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) {
      if (/^https?:\/\//.test(href) || href.startsWith("#")) continue;
      const path = href.split(/[?#]/)[0]!;
      if (path.startsWith("/developer/")) {
        expect(existsSync(join(root, "public", path)), `${href} is not a published file`).toBe(true);
        continue;
      }
      const route = v34RouteByPath(path);
      if (route) expect(route.release, `${href} is held`).toBe("live");
      else expect(existsSync(join(root, "app", path, "page.tsx")), `${href} has no page`).toBe(true);
    }
  });

  it("opens the primary action before the compile band in the document", () => {
    expect(html.indexOf("Create your World")).toBeGreaterThan(-1);
    expect(html.indexOf("Create your World")).toBeLessThan(html.indexOf("data-compile-band"));
  });

  it("draws the compile band in the hero in place of an illustration, with no genre label", () => {
    expect(html.match(/data-compile-band/g)).toHaveLength(1);
    // The hero is the compile band, in HTML. The only drawings are the figures below it, each labelled and each drawn twice (wide, tall).
    expect(withoutCompileBand(html).match(/<svg\b/g)).toHaveLength(4);
    expect(html.match(/<svg\b[^>]*role="img"[^>]*aria-label="[^"]{20,}"/g)).toHaveLength(4);
    expect(html).not.toContain("Illustration");
  });
});

describe("typed counts", () => {
  it("types no number word or digits before a counted noun", () => {
    expect(typedCounts("compiler")).toEqual([]);
  });
});
