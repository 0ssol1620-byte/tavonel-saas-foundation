import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import PricingPlanOverview, { pricingPlanId } from "../components/pricing-plan-overview";
import { BILLING_OFFERS } from "./billing-catalog";

// Catalog v2: the page's plans are the current offers. A retired offer is never rendered on a public page.
const current = Object.values(BILLING_OFFERS).filter(offer => offer.status !== "retired");
const summaries = current.map(offer => ({
  name: offer.label, price: `$${offer.priceUsd} USD`, unit: "per month",
}));
const english = readFileSync(new URL("../components/pricing-page-client.tsx", import.meta.url), "utf8");

function expectDisclosureBefore(source: string, disclosure: string, destination: string) {
  const disclosureIndex = source.indexOf(disclosure);
  const destinationIndex = source.indexOf(destination);
  expect(disclosureIndex, `Missing disclosure: ${disclosure}`).toBeGreaterThanOrEqual(0);
  expect(destinationIndex, `Missing destination: ${destination}`).toBeGreaterThanOrEqual(0);
  expect(disclosureIndex).toBeLessThan(destinationIndex);
}

describe("pricing plan overview", () => {
  it("rejects missing disclosures, missing destinations and reversed order", () => {
    expect(() => expectDisclosureBefore("action", "warning", "action")).toThrow();
    expect(() => expectDisclosureBefore("warning", "warning", "action")).toThrow();
    expect(() => expectDisclosureBefore("action warning", "warning", "action")).toThrow();
  });

  it("renders catalog prices as navigation to the corresponding detail sections", () => {
    const html = renderToStaticMarkup(createElement(PricingPlanOverview, { plans: summaries }));
    expect(html).toContain('aria-label="Compare plans and jump to details"');
    expect(current.map(offer => offer.label)).toEqual(["Personal", "Developer", "Team", "Business"]);
    for (const [index, offer] of current.entries()) {
      expect(html).toContain(`href="#${pricingPlanId(index)}"`);
      expect(html).toContain(`${offer.label} $${offer.priceUsd} USD per month — View plan details`);
      expect(html).toContain(`>${offer.label}</span>`);
      expect(html).toContain(`>$${offer.priceUsd} USD</span>`);
    }
    expect(html).not.toContain("checkout");
    expect(html).not.toContain("onClick");
  });

  it("keeps Korean navigation labels and the supplied price/period unchanged", () => {
    const plans = summaries.map(plan => ({ ...plan, price: plan.price.replace(" USD", ""), unit: "/월, USD" }));
    const html = renderToStaticMarkup(createElement(PricingPlanOverview, { plans, korean: true }));
    expect(html).toContain('aria-label="요금제 비교 및 상세 보기"');
    for (const [index, plan] of plans.entries()) {
      expect(html).toContain(`${plan.name} ${plan.price} ${plan.unit} — 요금제 상세 보기`);
      expect(html).toContain(`href="#${pricingPlanId(index)}"`);
    }
    expect(html).not.toContain("View plan details");
  });

  it("says what a run reserves as the ledger does: the standard count, not the approved maximum", () => {
    const prose = english.replace(/\s+/g, " ");
    expect(prose).toContain("one standard page is set aside from your allowance for each page");
    expect(prose).toContain("and a run is never charged more than that");
    expect(prose).not.toContain("Every run holds the ceiling");
    const reservation = readFileSync(new URL("./compute-reservation.ts", import.meta.url), "utf8");
    expect(reservation).toContain("p_reserved_credits: quote.standardUnits");
    expect(reservation).toContain("p_maximum_credits: quote.maximumUnits");
  });

  it("keeps the gated evaluation wording,the access note under the plans, and ships no unapproved plan-scope wording", () => {
    expect(english).toContain('unit: plan.kind === "evaluation" && !selfService ? "to explore the public World" : plan.unit');
    // SEC-2 / FE-B2 (review 2): plan-scope wording is pricing wording and is founder-only. main's
    // card line stays; the proposed sentence is listed for founder approval, not shipped.
    expect(english).not.toContain("single-member workspaces. The Team name does not include");
    // The plan cards name what each plan delivers and carry no membership line.
    expect(english).not.toContain("<b>Single-member workspace</b>");
    // 2026-12-27 polish: the policy sentence is one note under the plan grid, no longer above it.
    expectDisclosureBefore(english, "<PricingPlanCompare", 'gates.find(gate => gate.id === "customerData")?.reason');
    expect(english).toContain("plans={PLANS.map(plan => ({");
    expect(english).toContain('id={pricingPlanId(index)} tabIndex={-1}');
  });

  it("has no Korean pricing page: /ko/pricing redirects with a 307", () => {
    expect(existsSync(new URL("../app/ko", import.meta.url))).toBe(false);
    const config = readFileSync(new URL("../next.config.mjs", import.meta.url), "utf8");
    expect(config).toContain('{ source: "/ko/:path*", destination: "/:path*", permanent: false }');
  });
});

describe("evaluation figures are read from TRIAL_ALLOWANCE, never typed (lead note, CAT-D2)", () => {
  const login = readFileSync(new URL("../app/login/login-client.tsx", import.meta.url), "utf8");
  // Strip comments so prose about the rule does not trip it; what is left is rendered copy and code.
  const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  for (const [name, source] of [["pricing page", english], ["sign-in page", login]] as const) {
    it(`${name} types no evaluation day, file or page count`, () => {
      const rendered = code(source);
      expect(rendered, "3 files").not.toMatch(/\b3 files\b/);
      expect(rendered, "50 pages").not.toMatch(/\b50 (standard )?pages\b/);
      expect(rendered, "seven-day").not.toMatch(/seven-day/i);
      expect(rendered, "for 7 days").not.toMatch(/for 7\s+days/);
    });
    it(`${name} interpolates the allowance`, () => {
      expect(source).toContain("TRIAL_ALLOWANCE.files");
      expect(source).toContain("TRIAL_ALLOWANCE.pages");
    });
  }
});

describe("Plan Ledger: the /pricing tables keep their ledger declarations (presentation only)", () => {
  const css = readFileSync(new URL("../app/paper-product.css", import.meta.url), "utf8").replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "");
  const block = (query: string) => {
    const start = css.indexOf(`@media ${query} {`);
    expect(start, `@media ${query}`).toBeGreaterThanOrEqual(0);
    return css.slice(start, css.indexOf("\n}\n", start));
  };

  it("sets uppercase 12px/.08em/400 column heads and tabular figures", () => {
    expect(css).toContain(".pricing-page .docs-table { font-variant-numeric: tabular-nums; }");
    expect(css).toMatch(/\.pricing-page \.docs-table thead th \{[^}]*font: 400 12px\/1\.4[^}]*letter-spacing: 0\.08em; text-transform: uppercase/);
  });

  it("holds 44px rows from 761px, 40px from 621px, on a 1px --tv-rule hairline and no zebra", () => {
    expect(block("(min-width: 761px)")).toContain("tbody tr { height: 44px; }");
    const mid = block("(min-width: 621px)");
    expect(mid).toContain("tbody tr { height: 40px; }");
    expect(mid).toContain("border-bottom: 1px solid var(--tv-rule)");
    expect(css).not.toMatch(/\.pricing-page \.docs-table[^{]*nth-child\((even|odd|2n)/);
  });

  it("right-aligns the figure columns and keeps the stacked phone layout out of the row-height rules", () => {
    expect(block("(min-width: 621px)")).toMatch(/pricing-scenarios-title"\] :is\(td, thead th:not\(:first-child\)\)[\s\S]*text-align: right/);
    expect(css).not.toMatch(/^\.pricing-page \.docs-table tbody tr \{ height/m);
  });
});
