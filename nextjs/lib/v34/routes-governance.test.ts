import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { typedCounts } from "./route-test-support";
import { BILLING_OFFERS } from "@/lib/billing-catalog";
import { GovernanceBody } from "@/components/v34/routes/governance/governance";
import { v34Route, v34RouteByPath } from "./routes";

/*
  Source-level guards for the held /governance route (app/governance/page.tsx and components/v34/routes/governance/**),
  plus one server render: the gate, the registry key, one h1, no typed price, plan, fee or figure,
  no defensive disclaimer, no link to a held route.
*/

const root = fileURLToPath(new URL("../../", import.meta.url));
const dir = join(root, "components/v34/routes/governance");
const strip = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
const files = readdirSync(dir).map((name) => ({ name, text: strip(readFileSync(join(dir, name), "utf8")) }));
const code = files.filter((f) => /\.tsx?$/.test(f.name)).map((f) => f.text).join("\n");
const page = strip(readFileSync(join(root, "app/governance/page.tsx"), "utf8"));
const html = renderToStaticMarkup(createElement(GovernanceBody));
// The thumb's caption and provenance line carry counts computed from the corpus; the rule is about figures typed into copy.
const visible = html.replace(/<figure\b[^>]*data-proof-surface[\s\S]*?<\/figure>/, "").replace(/<[^>]*>/g, " ");

describe("governance page", () => {
  it("is the thin V34 page: registry metadata, then the release gate, then the body", () => {
    expect(page).toContain('routeMetadata("governance")');
    expect(page).toContain("routeViewport()");
    expect(page).toContain('await releaseGate("governance")');
    expect(page.indexOf("releaseGate(")).toBeLessThan(page.indexOf("<Governance"));
    expect(v34Route("governance").release).toBe("held");
  });

  it("renders one h1 whose text is exactly the registry title, without the document-title suffix", () => {
    expect(html.match(/<h1\b/g)).toHaveLength(1);
    const h1 = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/)![1]!.replace(/<[^>]*>/g, "");
    expect(h1).toBe("Review and approval for compiled knowledge");
    expect(code).not.toMatch(/<h1\b/);
  });

  it("shows the document-title form nowhere on the page", () => {
    expect(visible).not.toMatch(/—\s*TAVONEL/);
    expect(html).not.toContain(v34Route("governance").title);
  });
});

describe("governance copy", () => {
  it("is English only", () => {
    for (const f of files) expect(f.text, f.name).not.toMatch(/[ㄱ-ㆎ가-힣]/);
  });

  it("types no price, plan, fee, seller or figure", () => {
    expect(code).not.toMatch(/[$€£₩]\s?\d/);
    expect(visible).not.toMatch(/\b\d{1,3}(?:,\d{3})+\b|\b\d+\.\d+\b|\b\d{2,}\b|\d\s?%/);
    expect(code).not.toMatch(/\b(?:USD|per month|a month|payout|commission|platform fee|MCP)\b/i);
    for (const offer of Object.values(BILLING_OFFERS)) expect(code).not.toMatch(new RegExp(`\\b${offer.label}\\b`));
  });

  it("uses none of the held-row forbidden terms", () => {
    expect(visible).not.toMatch(/\bSOC\b|certified|certification|compliance/i);
  });

  it("states what things are, with no defensive disclaimer and no internal id", () => {
    expect(code.replace(/aria-label="[^"]*"/g, "")).not.toMatch(/\b(?:not|never|no longer)\b|n't\b/i);
    expect(code).not.toMatch(/\b(?:D\d\d|U\d\d|EG-\d+|WO-RT)\b/);
  });

  it("gives its headings the surface's text colour, since the global h3 colour is near-white", () => {
    // every V34 surface points the site-wide h1-h3 colour (--text-hi) at its own text colour
    const tokens = readFileSync(join(root, "components/v34/tokens.module.css"), "utf8");
    expect(tokens.match(/--text-hi: var\(--v34-fg\);/g)).toHaveLength(2);
    const css = readFileSync(join(dir, "governance.module.css"), "utf8");
    expect(css).not.toMatch(/\.itemTitle \{[^}]*\bcolor:(?! var\(--v34-fg\))/);
  });

  it("draws a thumb of the public corpus, with no pill and no hand-drawn art", () => {
    expect(code).toContain('<WorldThumb view="governance"');
    expect(code).not.toMatch(/\bFigure\b|\bTag\b|kind="Illustration"|<svg\b/);
    expect(html).toContain('data-world-thumb="governance"');
    expect(html).toContain("data-provenance-line");
    expect(html).not.toMatch(/Illustration|Concept image/);
  });
});

describe("governance links", () => {
  it("types no path: every destination is a registry key", () => {
    expect(code).not.toMatch(/["'`]\/[a-z]/);
  });

  it("links only to live routes", () => {
    const hrefs = [...html.matchAll(/href="(\/[^"#?]*)/g)].map((m) => m[1]!).filter((h) => v34RouteByPath(h));
    for (const path of hrefs) expect(v34RouteByPath(path)!.release, path).toBe("live");
  });
});

describe("typed counts", () => {
  it("types no number word or digits before a counted noun", () => {
    expect(typedCounts("governance")).toEqual([]);
  });
});

/*
  Held because no approval workflow ships. The page says what it sets out (the steps, what a reviewer
  needs), never that the product approves, applies or records anything today, and promises no date.
*/
describe("an unshipped workflow, described rather than claimed", () => {
  it("states no step as something the product does today", () => {
    for (const claim of [
      "is written as a scoped proposal", "are checked", "approves, rejects or edits", "reaches the World",
      "the result is recorded", "stay in the trail", "passes through the same steps", "What a reviewer sees",
    ]) expect(visible, claim).not.toContain(claim);
    expect(visible).not.toMatch(/\bwill\b|coming soon|\bsoon\b|not (?:yet )?(?:available|shipped)/i);
  });
});
