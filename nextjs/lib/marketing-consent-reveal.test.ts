import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ usePathname: () => "/" }));

const { default: MarketingConsent, MarketingConsentLink } = await import("../components/marketing-consent");

/*
  P1-01 (2026-12-28 live audit): the prompt is drawn as soon as the stored choice is read, as a slim bar
  fixed to the foot of the screen, so drawing it shifts nothing. The server render still holds no prompt: a reader who already
  answered must never see it (e2e/marketing-consent.spec.ts drives the browser half).
*/
describe("MarketingConsent first paint and placement", () => {
  it("server-renders no prompt on a measured page", () => {
    expect(renderToStaticMarkup(createElement(MarketingConsent))).toBe("");
  });

  it("has no timer or scroll gate in front of the prompt", () => {
    const component = readFileSync(resolve(import.meta.dirname, "../components/marketing-consent.tsx"), "utf8");
    expect(component).not.toMatch(/setTimeout|addEventListener\("scroll"/);
  });

  it("fixes the bar to the foot of the screen, so drawing it after hydration moves nothing", () => {
    const css = readFileSync(resolve(import.meta.dirname, "../components/marketing-consent.module.css"), "utf8");
    const panel = /\n\.panel \{([^}]*)\}/.exec(css)?.[1];
    for (const declaration of ["position: fixed;", "right: 0;", "bottom: 0;", "left: 0;"]) expect(panel).toContain(declaration);
    expect(css, "no second placement takes it back into flow").not.toMatch(/position: (relative|static|sticky)/);
  });

  it("brings the footer control back above a reopened bar, on narrow screens only", () => {
    const component = readFileSync(resolve(import.meta.dirname, "../components/marketing-consent.tsx"), "utf8");
    expect(component).toMatch(/if \(!editing \|\| !window\.matchMedia\("\(max-width: 899\.98px\)"\)\.matches\) return;\s+document\.querySelector\(`\[\$\{CONSENT_ANCHOR_ATTRIBUTE\}\]`\)\?\.scrollIntoView\(\{ block: "nearest" \}\);\s+\}, \[editing\]\);/);
  });

  it("puts the footer separator outside the link's pair, so a grid row can drop it", () => {
    const html = renderToStaticMarkup(createElement(MarketingConsentLink));
    expect(html).toMatch(/^<span class="site-footer-legal-sep" aria-hidden="true">·<\/span><span class="site-footer-legal-pair"><button/);
  });
});
