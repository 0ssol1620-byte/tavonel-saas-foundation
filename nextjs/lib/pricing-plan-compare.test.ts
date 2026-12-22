import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import PricingPlanCompare, { planUpgradeDelta, type PlanCompareRow } from "../components/pricing-plan-compare";
import { BILLING_OFFERS } from "./billing-catalog";

const current = Object.values(BILLING_OFFERS).filter(offer => offer.status !== "retired");
const rows: PlanCompareRow[] = [
  { name: "Free", priceUsd: 0, kqu: null },
  ...current.map(offer => ({ name: offer.label, priceUsd: offer.priceUsd, kqu: offer.included.kqu })),
];
const client = readFileSync(new URL("../components/pricing-page-client.tsx", import.meta.url), "utf8");

describe("pricing plan compare", () => {
  it("derives the Personal to Developer step from the catalog", () => {
    const [, personal, developer] = rows;
    expect(personal.name).toBe("Personal");
    expect(developer.name).toBe("Developer");
    expect(planUpgradeDelta(personal, developer)).toEqual({ extraUsd: 20, extraKqu: 4000, multiple: 5 });
    expect(planUpgradeDelta(rows[0], personal)).toBeNull();
  });

  it("renders every plan's price and KQU, the upgrade callout and the plain-English unit note", () => {
    const html = renderToStaticMarkup(createElement(PricingPlanCompare, { rows }));
    for (const row of rows) expect(html).toContain(`>${row.name}</span>`);
    for (const price of ["$0", "$29", "$49", "$199", "$799"]) expect(html).toContain(price);
    expect(html).toContain("1,000 KQU");
    expect(html).toContain("5,000 KQU");
    expect(html).toContain("+$20/mo");
    expect(html).toContain("+4,000 KQU");
    expect(html).toContain("5× the queries");
    expect(html).toContain("one standard page you compile");
    expect(html).toContain("one answered Ask or search request");
  });

  it("scales bars against the largest allowance and never overflows", () => {
    const html = renderToStaticMarkup(createElement(PricingPlanCompare, { rows }));
    expect(html).toContain("width:100%");
    expect(html).not.toMatch(/width:(?:10[1-9]|[2-9]\d\d)/);
  });

  it("omits the callout when the pair is not in the rows", () => {
    const html = renderToStaticMarkup(createElement(PricingPlanCompare, { rows: rows.slice(0, 2) }));
    expect(html).not.toContain("+$20/mo");
  });

  it("is wired under the plan grid and the scope banner stays", () => {
    expect(client.indexOf("<PricingPlanCompare")).toBeGreaterThan(client.indexOf('className="plans"'));
    expect(client).toContain("Check the scope before choosing a plan");
  });
});
