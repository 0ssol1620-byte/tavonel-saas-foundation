import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({ usePathname: () => "/" }));

const { default: MarketingConsent, MarketingConsentLink } = await import("../components/marketing-consent");

/*
  P1-01 (2026-12-28 live audit): the prompt is drawn as soon as the stored choice is read, as a bar in
  document flow, so it covers nothing. The server render still holds no prompt: a reader who already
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

  it("keeps the first ask in document flow; only the reopened dock is fixed", () => {
    const css = readFileSync(resolve(import.meta.dirname, "../components/marketing-consent.module.css"), "utf8");
    expect(/\n\.panel \{([^}]*)\}/.exec(css)?.[1]).toContain("position: relative;");
    expect(/\n\.panel\[data-reopened\] \{([^}]*)\}/.exec(css)?.[1]).toContain("position: fixed;");
  });

  it("puts the footer separator outside the link's pair, so a grid row can drop it", () => {
    const html = renderToStaticMarkup(createElement(MarketingConsentLink));
    expect(html).toMatch(/^<span class="site-footer-legal-sep" aria-hidden="true">·<\/span><span class="site-footer-legal-pair"><button/);
  });
});
