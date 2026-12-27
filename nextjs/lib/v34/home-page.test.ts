import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { typedCounts } from "./route-test-support";
import { BILLING_OFFERS } from "@/lib/billing-catalog";
import { primaryCallToAction } from "@/lib/commercial-state";
import { MARKETING_EVENTS } from "@/lib/marketing-analytics";
import { BRAND_LINE, SELF_SERVE_CTA } from "@/lib/site-navigation";
import { CREATE_WORLD_LABEL, createWorldAction } from "@/components/v34/ui/create-world";
import { MCP_LIVE_EXTENSION_TOOL_COUNT, MCP_TOOLS } from "@/lib/mcp-tools";
import { HomeBody } from "@/components/v34/routes/home/home";
import { Walkthrough } from "@/components/v34/walkthrough/walkthrough";
import { ARCHITECTURE, HOME_DESTINATIONS, ONTOLOGY } from "@/components/v34/routes/home/home-content";
import { ONTOLOGY_GUIDE_HREF, TRIAL_NOTE } from "./home-benchmarks";
import { BUILT_IN_WORLD_SCHEMA } from "@/lib/workflow-mcp-ontology";
import { DOCS_SECTIONS } from "@/lib/docs-content";
import { PUBLIC_CORPUS_STATS } from "./public-corpus";
import { routeMetadata } from "./route-metadata";
import { v34Route, v34RouteByPath } from "./routes";

/*
  Source-level guards for the home route (components/v34/routes/home/** and app/page.tsx), plus one
  server render. The home page is the reference the other routes copy, so the rules that keep a
  route honest are pinned here as text checks: a figure that is not computed, a price or plan name
  typed by hand, a second h1, a colour that is not a token, a link to a held page.
*/

const root = fileURLToPath(new URL("../../", import.meta.url));
const homeDir = join(root, "components/v34/routes/home");

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : [path];
  });
}

const files = existsSync(homeDir) ? filesUnder(homeDir) : [];
const sources = files.map((path) => ({ file: relative(root, path).replaceAll("\\", "/"), text: readFileSync(path, "utf8") }));
const code = sources.filter((f) => /\.tsx?$/.test(f.file));
const styles = sources.filter((f) => f.file.endsWith(".css"));

const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
const stripped = (list: typeof sources) => list.map((f) => ({ file: f.file, text: stripComments(f.text) }));

const counts = (n: number) => [String(n), n.toLocaleString("en-US")];

describe("home route files", () => {
  it("has the component, its memory chart, its content, its analytics, its sheet, the hero's film", () => {
    // film-slot and its film-player are the hero's film; their words live in lib/v34/film-quiet-proof
    // and lib/v34/home-bands.test.ts guards them.
    expect(sources.map((f) => f.file.split("/").pop()).sort()).toEqual([
      "film-player.tsx", "film-slot.module.css", "film-slot.tsx", "home-analytics.tsx", "home-content.ts", "home-drop-guard.tsx",
      "home.module.css", "home.tsx", "memory-chart.module.css", "memory-chart.tsx",
      "proof-trace-visual.module.css", "proof-trace-visual.tsx",
    ]);
  });

  it("is English only", () => {
    for (const f of sources) expect(f.text, f.file).not.toMatch(/[ㄱ-ㆎ가-힣]/);
  });
});

describe("the page-wide drop guard", () => {
  const guard = stripComments(sources.find((f) => f.file.endsWith("home-drop-guard.tsx"))!.text);

  it("cancels dragover and drop on the document and keeps no file", () => {
    expect(guard).toMatch(/addEventListener\("dragover"/);
    expect(guard).toMatch(/addEventListener\("drop"/);
    expect(guard).toMatch(/preventDefault\(\)/);
    expect(guard).not.toMatch(/\.files\b|getAsFile|FileReader|FormData|fetch\(|localStorage|sessionStorage|indexedDB/);
  });

  it("is mounted by the page and renders nothing", () => {
    expect(stripped(code).find((f) => f.file.endsWith("/home.tsx"))!.text).toMatch(/<HomeDropGuard draggingClass=\{s\.dragging!\} \/>/);
    expect(renderToStaticMarkup(createElement(HomeBody))).not.toMatch(/drop-guard|dragging/);
  });
});

describe("one h1", () => {
  it("writes no h1 of its own and mounts exactly one Hero", () => {
    for (const f of stripped(code)) expect(f.text, f.file).not.toMatch(/<h1\b/);
    const home = stripped(code).find((f) => f.file.endsWith("/home.tsx"))!;
    expect(home.text.match(/<Hero\b/g)).toHaveLength(1);
  });

  it("renders exactly one h1 and it reads as the page title", () => {
    const html = renderToStaticMarkup(createElement(HomeBody));
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    expect(html).toMatch(/<h1[^>]*>Sources your AI can cite, <span[^>]*>page by page\.<\/span><\/h1>/);
  });
});

describe("numbers come from the corpus, prices and plans from the catalog", () => {
  const text = stripped(code).map((f) => f.text).join("\n");

  it("types no price", () => {
    expect(text).not.toMatch(/[$€£₩]\s?\d/);
    expect(text).not.toMatch(/\b(?:USD|per month|per year|a month|a year)\b/i);
    expect(text).not.toMatch(/\bpriceUsd\b/);
  });

  it("names no plan by hand", () => {
    for (const offer of Object.values(BILLING_OFFERS)) {
      expect(text, `plan label "${offer.label}"`).not.toMatch(new RegExp(`\\b${offer.label}\\b`));
    }
  });

  it("writes no figure: no grouped, decimal or three-digit number, no percentage, no count-plus-noun", () => {
    expect(text).not.toMatch(/\b\d{1,3}(?:,\d{3})+\b/);
    expect(text).not.toMatch(/\b\d+\.\d+\b/);
    expect(text).not.toMatch(/\b\d{3,}\b/);
    expect(text).not.toMatch(/\d\s?%/);
    expect(text).not.toMatch(/\b\d+\s+(?:records?|relationships?|sources?|documents?|pages?|files?|days?|minutes?|seconds?|tools?|formats?)\b/i);
  });

  it("does not restate any count the corpus snapshot computes", () => {
    const stats = PUBLIC_CORPUS_STATS();
    const computed = [stats.records, stats.relations, stats.relationTypes, stats.sources.total, stats.controlRecords, ...stats.layers.map((l) => l.count)];
    for (const n of computed) {
      for (const form of counts(n)) {
        expect(text, `the computed figure ${form}`).not.toMatch(new RegExp(`(?<![\\w.,])${form.replace(",", "\\,")}(?![\\w.,])`));
      }
    }
  });

  it("prints no corpus tally on the landing, so a small public corpus never reads as a test fixture", () => {
    const stats = PUBLIC_CORPUS_STATS();
    const html = renderToStaticMarkup(createElement(HomeBody));
    const visible = html.replace(/<[^>]*>/g, " ");
    const tallies = [stats.records, stats.relations, stats.sources.total, ...stats.layers.map((l) => l.count)].filter((n) => n >= 10);
    expect(tallies.length).toBeGreaterThan(0);
    for (const n of tallies) {
      for (const form of counts(n)) {
        expect(visible, `the corpus tally ${form}`).not.toMatch(new RegExp(`(?<![\\w.,#-])${form.replace(",", "\\,")}(?![\\w.,])`));
      }
    }
    expect(html).not.toMatch(/undefined|NaN/);
  });

  it("keeps the corpus architecture and the trace bar free of digits other than step ordinals", () => {
    const html = renderToStaticMarkup(createElement(HomeBody));
    const at = (marker: string) => {
      const index = html.indexOf(marker);
      expect(index, marker).toBeGreaterThan(-1);
      return index;
    };
    const text = (markup: string) => markup.replace(/<[^>]*>/g, " ").replace(/&#x?[0-9a-f]+;/gi, " ");
    const regions = {
      "corpus architecture": html.slice(at('data-corpus-index=""'), html.lastIndexOf("<details", at("data-release-context"))),
      "trace bar": html.slice(at('data-proof-trace=""'), html.lastIndexOf("<", at('data-proof-stage=""'))),
    };
    for (const [name, markup] of Object.entries(regions)) {
      const digits = (text(markup).match(/\d+/g) ?? []).filter((d) => !/^0[1-5]$/.test(d) && d !== "1000");
      expect(digits, `${name} prints a number`).toEqual([]);
    }
  });

  it("names the five layers in the corpus's own order", () => {
    const stats = PUBLIC_CORPUS_STATS();
    expect(ARCHITECTURE.layers.map((l) => l.kind)).toEqual(stats.layers.map((l) => l.kind));
    expect(ARCHITECTURE.layers.map((l) => l.name)).toEqual(stats.layers.map((l) => l.plural.replace(/^./, (c) => c.toUpperCase())));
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
      expect(f.text, f.file).not.toMatch(/(?:color|background|border[\w-]*|outline[\w-]*)\s*:[^;]*\b(?:white|black|red|green|blue|gray|grey|silver|orange|yellow|purple)\b/i);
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

  it("hides no overflow and imports nothing", () => {
    for (const f of stripped(styles)) {
      expect(f.text).not.toMatch(/overflow(?:-[xy])?\s*:\s*hidden/);
      expect(f.text).not.toMatch(/@import\b/);
    }
  });

  it("keeps the trust list dense: hairline items, 12/16 padding, a 12px 0.08em uppercase weight-400 kicker, no zebra", () => {
    const sheet = stripped(styles).find((f) => f.file.endsWith("home.module.css"))!.text;
    const rule = (selector: string) => new RegExp(`(?:^|\\})\\s*${selector.replace(/[.:]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(sheet)?.[1] ?? "";
    expect(rule(".trustItem")).toMatch(/padding:\s*12px 16px\s*;/);
    expect(rule(".trustItem")).toMatch(/border-left:\s*1px solid var\(--v34-fg-rule\)/);
    const kicker = rule(".trustKicker");
    expect(kicker).toMatch(/font-size:\s*var\(--v34-eyebrow\)/);
    expect(kicker).toMatch(/font-weight:\s*400\s*;/);
    expect(kicker).toMatch(/letter-spacing:\s*0\.08em\s*;/);
    expect(kicker).toMatch(/text-transform:\s*uppercase\s*;/);
    expect(sheet).not.toMatch(/\.trust\w*:nth-child\(\s*(?:even|odd|2n)/);
  });

  it("has no motion of its own: nothing animates, and a hover or press may only ease a state inside no-preference", () => {
    for (const f of stripped(styles)) {
      expect(f.text, f.file).not.toMatch(/\b(?:animation|@keyframes)\b/);
      // A transition is allowed only in a `prefers-reduced-motion: no-preference` block, so reduce keeps every state instant.
      const outside = f.text.replace(/@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{(?:[^{}]*\{[^{}]*\})*[^{}]*\}/g, "");
      expect(outside, f.file).not.toMatch(/\btransition\b/);
    }
  });
});

describe("links and the primary action", () => {
  it("types no path: every destination is a registry key", () => {
    for (const f of stripped(code)) expect(f.text, f.file).not.toMatch(/["'`]\/[a-z]/);
  });

  it("links only to live routes", () => {
    expect(HOME_DESTINATIONS.length).toBeGreaterThan(0);
    for (const path of HOME_DESTINATIONS) {
      const route = v34RouteByPath(path);
      expect(route, `${path} is not in the registry`).toBeDefined();
      expect(route!.release, `${path} is held`).toBe("live");
    }
  });

  it("takes the primary label and destination from the shared action", () => {
    const home = stripped(code).find((f) => f.file.endsWith("/home.tsx"))!;
    expect(home.text).toContain("createWorldAction()");
    expect(home.text).not.toContain(CREATE_WORLD_LABEL);
    expect(CREATE_WORLD_LABEL).toBe("Create your World");
    expect(createWorldAction()).toEqual({ href: primaryCallToAction().href, label: "Create your World" });
  });

  it("puts the primary action before the film in the document", () => {
    const html = renderToStaticMarkup(createElement(HomeBody));
    const primary = html.indexOf('data-analytics="hero-primary"');
    expect(primary).toBeGreaterThan(-1);
    expect(primary).toBeLessThan(html.indexOf("data-film-state"));
    const label = createWorldAction().href === SELF_SERVE_CTA.href ? SELF_SERVE_CTA.label : createWorldAction().label;
    expect(html).toMatch(new RegExp(`data-analytics="hero-primary"[^>]*>(?:<[^>]*>)*${label}`));
    // The trial terms are printed only where the action really starts a trial.
    expect(html.includes(TRIAL_NOTE)).toBe(createWorldAction().href === SELF_SERVE_CTA.href);
  });

  /*
    WO-CI-16c, restated for dark-theme stage 1: the hero's picture is the film's poster, drawn by the
    <video> element, so there is no <img> to give fetchpriority to. The poster is preloaded at high
    priority instead, and it is the one resource on the page that is, so nothing competes with it.
    (The hero World canvas, whose image was the LCP element before, is no longer on this page.)
  */
  it("preloads the film poster, and only it, at high priority, and puts no image on the hero at high priority", () => {
    const html = renderToStaticMarkup(createElement(HomeBody));
    const preloads = (html.match(/<link\b[^>]*>/g) ?? []).filter((tag) => /rel="preload"/.test(tag) && /fetchPriority="high"/i.test(tag));
    expect(preloads).toHaveLength(1);
    expect(preloads[0]).toContain('as="image"');
    expect(preloads[0]).toContain('href="/media/tavonel-hero-loop-v13-9-2-poster.jpg"');
    expect((html.match(/<img\b[^>]*>/g) ?? []).filter((tag) => /\sfetchpriority="high"/i.test(tag))).toEqual([]);
  });

  it("scrolls the secondary action to a section that exists", () => {
    const html = renderToStaticMarkup(createElement(HomeBody));
    expect(html).toContain('href="#proof-trace"');
    expect(html).toContain('id="proof-trace"');
    expect(html).toContain('id="walkthrough"');
  });
});

describe("analytics use only existing event names", () => {
  it("fires names that are already forwarded", () => {
    const analytics = stripped(code).find((f) => f.file.endsWith("home-analytics.tsx"))!;
    const names = [...analytics.text.matchAll(/"([a-z]+(?:_[a-z0-9]+)+)"/g)].map((m) => m[1]!);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(MARKETING_EVENTS.has(name), name).toBe(true);
  });
});

describe("copy", () => {
  it("states what things are, with no defensive disclaimer", () => {
    const content = stripped(code).find((f) => f.file.endsWith("home-content.ts"))!;
    // One plain statement about customer data is the exception; it is pinned word for word.
    const statement = "TAVONEL does not use your documents to train shared models. That covers TAVONEL's own use: model-training terms are not confirmed for every provider on the Subprocessors page.";
    expect(content.text).toContain(statement);
    expect(content.text.replace(statement, "")).not.toMatch(/\b(?:not|never|no longer)\b|n't\b/i);
  });
});

describe("app/page.tsx", () => {
  const page = stripComments(readFileSync(join(root, "app/page.tsx"), "utf8"));

  it("is the thin V34 page: registry metadata, gate, dynamic CTA, no Landing V2 import", () => {
    expect(page).toContain('routeMetadata("home")');
    expect(page).toContain('releaseGate("home")');
    expect(page).toContain('routeViewport("/")');
    expect(page).toMatch(/export const dynamic = "force-dynamic"/);
    expect(page).not.toMatch(/landing-v2|landing-experiments|compile-stages/);
  });

  it("keeps the named home title exception", () => {
    const { title } = routeMetadata("home");
    expect(title).toBe(`Tavonel C-1 — ${BRAND_LINE.headline}`);
    expect(v34Route("home").title).toBe(title);
  });
});

describe("hero_demo_interact carries the step it opens", () => {
  it("puts the destination step on every walkthrough control and sends it as `scene`", () => {
    const html = renderToStaticMarkup(createElement(Walkthrough));
    // four tabs, then four "next" buttons that open the following step and wrap at the end
    expect([...html.matchAll(/data-step="(\d)"/g)].map((m) => m[1]).join("")).toBe("01231230");
    const analytics = readFileSync(join(root, "components/v34/routes/home/home-analytics.tsx"), "utf8");
    expect(analytics).toContain('trackFunnelOnce("hero_demo_interact", { scene: stepButton.dataset.step ?? "" })');
  });
});

describe("the Dots P1 blocks", () => {
  it("removes the white source-record receipt and renders the proof trace and corpus architecture", () => {
    const html = renderToStaticMarkup(createElement(HomeBody));
    expect(html).not.toContain("data-evidence-inset");
    expect(html).toContain('data-proof-trace=""');
    expect(html).toContain('data-corpus-index=""');
    expect(html).toContain('data-corpus-layers=""');
    expect(html).toContain('data-bbox-verification=""');
    expect(html).toContain('data-locator=""');
    expect(html).toContain("Corpus architecture");
    expect(html).toContain("Source-backed bbox verification");
    expect(html).toContain("Filing context");
    // No KPI tiles: the old index printed three counts and their breakdown.
    expect(html).not.toContain("data-corpus-stats");
    for (const old of ["Corpus index", "compiled documents", "catalog-only references", "explicit links between records"]) expect(html).not.toContain(old);
  });

  it("reads the five layers source to change, then the three steps of the region check", () => {
    const html = renderToStaticMarkup(createElement(HomeBody));
    const list = html.slice(html.indexOf('data-corpus-layers=""'), html.indexOf('data-bbox-verification=""'));
    const names = [...list.matchAll(/<h4[^>]*>([^<]+)<\/h4>/g)].map((m) => m[1]);
    expect(names).toEqual(["Sources", "Entities", "Concepts", "Claims", "Changes"]);
    const steps = html.slice(html.indexOf('data-bbox-verification=""'), html.indexOf("data-release-context"));
    expect([...steps.matchAll(/<\/span>(Read|Cite|Verify)<\/p>/g)].map((m) => m[1])).toEqual(["Read", "Cite", "Verify"]);
  });
});

describe("the landing rebuild: dark ground, mint light, glass cards", () => {
  const sheet = stripped(styles).find((f) => f.file.endsWith("home.module.css"))!.text;

  it("draws links in the lime, never in the deep ground's blue", () => {
    for (const cls of ["worldLink", "textLink", "sourceLink", "watch"]) {
      const body = new RegExp(`(?:^|\\})\\s*\\.${cls}\\s*\\{([^}]*)\\}`).exec(sheet)?.[1] ?? "";
      expect(body, `.${cls}`).toMatch(/(?:^|[;\s])color:\s*var\(--v34-lime\)/);
    }
    expect(sheet).not.toMatch(/--v34-(?:d-link|fg-link)/);
  });

  it("renders the three cases as bento cards with a mint number chip and no flat rule list", () => {
    const html = renderToStaticMarkup(createElement(HomeBody));
    expect(html.match(/class="[^"]*caseNo[^"]*"/g)).toHaveLength(3);
    expect(sheet).toMatch(/\.cases\s*\{[^}]*grid-template-columns:\s*repeat\(3,/);
    expect(sheet).toMatch(/\.caseNo\s*\{[^}]*border:\s*1px solid var\(--v34-mint-hair\)/);
  });

  it("prints the remote connector's tool count from the tool list", () => {
    const html = renderToStaticMarkup(createElement(HomeBody));
    const tools = html.match(/data-mcp-tools=""[^>]*>\s*<span[^>]*>(\d+)<\/span>/);
    expect(tools?.[1]).toBe(String(MCP_TOOLS.length + MCP_LIVE_EXTENSION_TOOL_COUNT));
    expect(tools?.[1]).toBe("23");
  });

  it("still reads the verified corpus: 31 public sources, 567 records, 1,513 relationships, none of them printed", () => {
    const stats = PUBLIC_CORPUS_STATS();
    expect([stats.sources.total, stats.records, stats.relations]).toEqual([31, 567, 1513]);
    expect(stats.layers.map((l) => l.count)).toEqual([92, 17, 453, 2, 3]);
  });
});

describe("the typed ontology diagram", () => {
  it("names only kinds and relations the built-in vocabulary has, in four steps, and links to a docs page that exists", () => {
    const html = renderToStaticMarkup(createElement(HomeBody));
    const relations = BUILT_IN_WORLD_SCHEMA.relations.map((r) => r.name);
    const [source, node, relation] = ONTOLOGY.steps;
    for (const kind of [...source!.chips, ...node!.chips]) expect(BUILT_IN_WORLD_SCHEMA.classes).toContain(kind);
    for (const name of [ONTOLOGY.relation, ...relation!.chips]) expect(relations).toContain(name);
    expect(html.slice(html.indexOf('data-ontology=""')).split("</ol>")[0]!.match(/<h3\b/g)).toHaveLength(4);
    expect(html).toContain(`href="${ONTOLOGY_GUIDE_HREF}"`);
    expect(DOCS_SECTIONS.map((page) => `/docs/${page.slug}`)).toContain(ONTOLOGY_GUIDE_HREF);
  });
});

describe("typed counts", () => {
  it("types no number word or digits before a counted noun", () => {
    expect(typedCounts("home")).toEqual([]);
  });
});
