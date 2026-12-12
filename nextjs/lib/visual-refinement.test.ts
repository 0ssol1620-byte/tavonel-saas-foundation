import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (path: string) => readFileSync(resolve(process.cwd(), path), "utf8");
const landing = read("app/landing-v2.css");
const chrome = read("app/chrome-v2.css");

describe("2026-09-20 visual refinement", () => {
  it("does not shrink the product film as a function of viewport height", () => {
    expect(landing).toContain("--lv2-film-w: 1120px");
    expect(landing).toContain("--lv2-film-w: 1280px");
    expect(landing).not.toMatch(/--lv2-film-w:[^;]*(?:svh|vh)/);
  });
  it("shares the outer measure across navigation, landing and public articles", () => {
    // UX-PLAN-2026-10-17 §4.5 (UX-L2): the shared measure is the one container token, 1320px
    // (DESIGN_MASTER_V3 §6.4), read from app/tavonel.css rather than a 1280px copy of its own.
    expect(chrome).toContain("--chrome-measure: var(--tv-page-max)");
    expect(chrome).toContain("--chrome-gutter: var(--tv-page-margin)");
    expect(landing).toContain("--lv2-gutter: var(--chrome-gutter)");
    expect(chrome).toContain(".public-page main .shell");
    expect(landing).toContain("width: min(var(--chrome-measure)");
  });
  it("keeps the emphasized source phrase in the same upright sans face", () => {
    const rule = landing.match(/\.lv2-emphasis\s*\{([^}]+)\}/)?.[1] ?? "";
    expect(rule).toContain("font-family: var(--f-sans)");
    expect(rule).toContain("font-style: normal");
    expect(rule).toContain("font-synthesis: inherit");
    expect(landing).not.toContain(".lv2-serif");
  });
  it("ships the unicode font subsets that the Korean fallback actually references", () => {
    const fonts = read("app/wanted-sans-korean.css");
    const urls = [...fonts.matchAll(/url\("(\/fonts\/[^\"]+)"\)/g)].map(match => match[1]);
    expect(urls.length).toBeGreaterThan(80);
    for (const url of urls) expect(existsSync(resolve(process.cwd(), "public" + url)), url).toBe(true);
    expect(fonts).toMatch(/unicode-range:\s*U\+d/i);
    expect(fonts).not.toMatch(/https?:\/\//);
    // 2026-12-08: the sheet is route-scoped, so the guard reads the routes that draw Hangul
    // instead of the global cascade. Both halves matter: the sheet must not creep back into
    // every route's render-blocking CSS, and the routes that render a Hangul glyph must not
    // lose the faces that draw it.
    expect(read("app/globals.css")).not.toContain('@import "./wanted-sans-korean.css"');
    for (const route of ["app/changelog/page.tsx", "app/evidence/page.tsx", "app/product/document-understanding/page.tsx", "app/workspace/layout.tsx"]) {
      expect(read(route)).toContain('import "@/app/wanted-sans-korean.css"');
    }
    expect(read("public/fonts/OFL.txt")).toContain("SIL OPEN FONT LICENSE");
  });
  it("makes the scrollable lifecycle diagram keyboard reachable and named", () => {
    const component = read("components/docs/world-lifecycle.tsx");
    expect(component).toMatch(/<figure[^>]*tabIndex=\{0\}[^>]*role="group"[^>]*aria-label="[^"]+"/);
  });
  it("leaves source data and the four-cut player as the source of the hero", () => {
    const component = read("components/landing-v2/hero-film.tsx");
    expect(component).toContain("COMPILE_STAGES.map");
    expect(component).toContain("HeroFilmDisclosure");
    const disclosure = read("components/landing-v2/hero-film-disclosure.tsx");
    expect(disclosure).toContain('data-testid="landing-hero-film"');
    expect(disclosure).toContain("<CompileStagePlayer");
    // the headline is split into sentences in code since the lookbehind went (Safari before 16.4)
    expect(read("components/landing-v2/hero-statement.tsx")).toContain("sentences(arm || copy.headline)");
  });
  // Backlog #20: the legal documents' layout, scoped to a class only PolicyLayout carries.
  it("scopes the legal-page layout rules to .legal-page, which only PolicyLayout sets", () => {
    const css = read("app/product-polish.css").replace(/\r\n/g, "\n");
    const layout = read("components/policy-layout.tsx");
    expect(layout).toMatch(/legal \? "scene doc policy-page legal-page" : "scene doc policy-page"/);
    expect(layout).toMatch(/<PolicyDocument \{\.\.\.document\} legal>/);
    // 44px rows for the "On this page" index, lists held to the 68ch token, ledger figures.
    expect(css).toMatch(/\.legal-page nav\[aria-label="On this page"\] a \{[^}]*min-height: 44px/);
    expect(css).toMatch(/\.legal-page \.policy-copy :is\(ul, ol\) \{ max-width: var\(--tv-measure, 68ch\); \}/);
    expect(css).toMatch(/\.legal-page \.docs-table \{[^}]*font-variant-numeric: tabular-nums/);
    expect(css).toMatch(/@media \(min-width: 621px\) \{\s*\.legal-page \.docs-table :is\(th, td\) \{ padding: 12px; \}/);
    // A phone gets a table wide enough to keep words whole, scrolling inside its own frame.
    expect(css).toMatch(/@media \(max-width: 640px\) \{\s*\.legal-page \.docs-table \{ min-width: 36rem; \}/);
    // No rule of this block reaches a shared docs selector.
    const block = css.slice(css.indexOf("Legal documents: /privacy"));
    expect(block).not.toMatch(/(^|\n)\s*(\.docs-body|\.docs-table|\.policy-copy)\b/);
  });
  it("makes /privacy's scrolling table frames keyboard reachable", () => {
    const page = read("app/privacy/page.tsx");
    expect(page.match(/<div className="table-scroll" tabIndex=\{0\}>/g)).toHaveLength(2);
    expect(page).not.toMatch(/<div className="table-scroll">/);
  });
});
