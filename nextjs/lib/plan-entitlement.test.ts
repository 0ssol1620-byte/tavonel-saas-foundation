import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BILLING_OFFERS, DELIVERED, type BillingOfferCode, type Capability } from "./billing-catalog";
import { billingProductDecision } from "./billing-product-access";
import type { FoundationBillingAccount } from "./billing-store";

/**
 * A plan may only claim what a route actually grants.
 *
 * Every failure this file guards against was live at once. The pricing page sold Developer "500
 * standard compile pages" and "API + MCP" while `/api/collections/compile` and every developer
 * key route demanded a Team subscription — so the entry plan could upload documents, pay to
 * have them read, and then reach neither the compiler nor a credential. It sold Team "Up to 5
 * seats" against a product with no invitation, no roles and no seat accounting, and Enterprise
 * "SSO / SCIM when qualified", which is a feature card for something that does not exist.
 *
 * The bullets now come from the billing catalog, and these tests check them against the code
 * that enforces them. A new bullet without a route behind it fails here.
 */

const root = new URL("../", import.meta.url);
const read = (relative: string) => readFileSync(new URL(relative, root), "utf8");

function account(plan: BillingOfferCode): FoundationBillingAccount {
  return {
    accessPlan: plan,
    subscriptionStatus: "active",
    billingHold: false,
  } as FoundationBillingAccount;
}

/** Routes whose capability a paid plan's bullets promise, with the level each demands. */
const PROMISED_ROUTES = [
  ["app/api/collections/compile/route.ts", "compile your own worlds"],
  ["app/api/uploads/capability/route.ts", "upload documents"],
  ["app/api/developer/keys/route.ts", "mint an API key"],
  ["app/api/developer/keys/[id]/route.ts", "revoke an API key"],
  ["app/api/v1/developer/keys/[id]/rotate/route.ts", "rotate an API key"],
  ["app/api/connections/route.ts", "create a file-server connection"],
  ["app/api/connections/[id]/route.ts", "revoke a file-server connection"],
  ["app/api/v1/connections/[id]/sync/route.ts", "sync a file-server connection"],
  ["app/api/v1/oauth-connectors/authorize/route.ts", "connect Google Drive"],
  ["app/api/v1/oauth-connectors/connections/[id]/route.ts", "revoke a provider connection"],
  ["app/api/v1/oauth-connectors/connections/[id]/sync/route.ts", "import a provider connection"],
  ["app/api/v1/oauth-connectors/viewer-links/revoke/route.ts", "revoke a viewer link"],
] as const;

describe("plan entitlement", () => {
  it("admits the Developer plan to every capability its card promises", () => {
    expect(billingProductDecision(account("observer_access"), "observer")).toEqual({ ok: true });
  });

  it("admits the Team plan everywhere the Developer plan is admitted", () => {
    expect(billingProductDecision(account("studio_access"), "observer")).toEqual({ ok: true });
    expect(billingProductDecision(account("studio_access"), "studio")).toEqual({ ok: true });
  });

  it("keeps Team-only capabilities closed to the Developer plan", () => {
    const decision = billingProductDecision(account("observer_access"), "studio");
    expect(decision.ok).toBe(false);
    expect(decision.ok === false && decision.code).toBe("STUDIO_SUBSCRIPTION_REQUIRED");
  });

  /*
    World activation is the exception, and neither card claims it either way.

    No plan bullet promises or withholds promotion -- the /pricing capability table is where a
    buyer reads it, rendered from this same function. What is pinned here is the shape of the
    grant: Developer reaches activation as the workspace owner and not otherwise, and Team's
    answer has not moved, so "Everything in Developer" on the Team card stays true.
  */
  it("admits the Developer plan to World activation only as the workspace owner", () => {
    expect(billingProductDecision(account("observer_access"), "activation", "owner")).toEqual({ ok: true });
    for (const role of ["admin", "member", "viewer"] as const) {
      const decision = billingProductDecision(account("observer_access"), "activation", role);
      expect(decision.ok, `a Developer-plan ${role} must not activate a World`).toBe(false);
    }
  });

  it("leaves the Team plan's activation answer where it was", () => {
    for (const role of ["owner", "admin", "member", "viewer"] as const) {
      expect(billingProductDecision(account("studio_access"), "activation", role)).toEqual({ ok: true });
    }
  });

  it.each(PROMISED_ROUTES)("%s is reachable by the entry plan, so it can %s", (route) => {
    const source = read(route);
    expect(source, `${route} must not require a Team subscription`)
      .not.toMatch(/(?:authorizeFoundationRequest|requireFoundationSession)\([^)]*"studio"/);
  });

  /*
    Unenforced claims, named so they cannot come back by habit.

    Seats, SSO and SCIM are the three that were on the page without anything behind them. Each
    belongs on a card the day the mechanism ships, and not before.
  */
  it("makes no plan claim the product cannot enforce", () => {
    const bullets = Object.values(BILLING_OFFERS)
      .flatMap((offer) => offer.features as readonly string[])
      .join(" ")
      .toLowerCase();
    for (const unenforced of ["sso", "scim", "when qualified", "coming soon"]) {
      expect(bullets, `no plan may advertise "${unenforced}" yet`).not.toContain(unenforced);
    }
  });

  /*
    Seats, KQU and storage are metered by capabilities that are not delivered. A bullet for one is
    allowed the day its capability is in DELIVERED (the release commit that proves it), and not before.
  */
  const METERED: Array<[Capability, RegExp]> = [
    ["seat_cap", /\bseats?\b/i],
    ["kqu_meter", /\bKQU\b|\bqueries\b/i],
    ["storage_meter", /\bGB\b|\bstorage\b/i],
  ];
  const meteredBullets = (bullets: readonly string[], delivered: ReadonlySet<Capability>) =>
    bullets.flatMap((bullet) => METERED.filter(([capability, pattern]) => pattern.test(bullet) && !delivered.has(capability)).map(([c]) => `${c}: ${bullet}`));

  it("allows a seat, KQU or storage bullet only when its capability is delivered", () => {
    for (const [code, offer] of Object.entries(BILLING_OFFERS)) {
      expect(meteredBullets(offer.features as readonly string[], DELIVERED), code).toEqual([]);
    }
  });

  it("catches a metered bullet whose capability is not delivered (failure path)", () => {
    expect(meteredBullets(["Up to 5 seats", "100 GB of storage", "10,000 KQU"], new Set<Capability>())).toHaveLength(3);
    expect(meteredBullets(["Up to 5 seats"], new Set<Capability>(["seat_cap"]))).toEqual([]);
  });

  it("states included pages on the card and in the ledger as one number", () => {
    for (const offer of Object.values(BILLING_OFFERS)) {
      // D-07 / C3 (G1-COPY): "verified" was deleted from the bullet; the number and the rest stay.
      const claim = offer.features.find((feature) => feature.endsWith(" standard pages"));
      expect(claim, `${offer.label} must state its included pages`).toBeDefined();
      expect(claim).toContain(offer.includedPages.toLocaleString("en-US"));
    }
  });

  /*
    Team is contact-sales until the membership flow exists, and that must not depend on
    billing being in pilot. Pilot routes every plan to /contact because checkout is closed
    for everyone; the day live checkout opens, that cover disappears and a plan selling
    invitations, roles and seat accounting -- none of which exist in any migration or route
    -- would start taking cards. The gate therefore lives on the offer, not on the mode.
  */
  it("keeps a plan whose product is unfinished off self-serve checkout", () => {
    // The gate is `planAvailability` (capabilities delivered and a configured price), not the commercial mode:
    // WO-REL-1: DELIVERED holds the Personal/Developer line only; Team and Business wait on per-member source scopes
    // nothing delivers, and the retired plans are never purchasable.
    expect(BILLING_OFFERS.studio_access.saleChannel).toBe("contact");
    expect(BILLING_OFFERS.observer_access.status).toBe("retired");
    expect(BILLING_OFFERS.studio_access.status).toBe("retired");
    expect(DELIVERED.has("per_member_source_scopes")).toBe(false);
    expect(BILLING_OFFERS.team.requires).toContain("per_member_source_scopes");
    expect(BILLING_OFFERS.business.requires).toContain("per_member_source_scopes");
    const pricing = readFileSync(new URL("../components/pricing-page-client.tsx", import.meta.url), "utf8");
    expect(pricing, "the pricing card must derive checkout from saleChannel")
      .toContain('offerCode: offer.saleChannel === "self_serve" ? offerCode : null');
    expect(pricing, "contact-only plans must never enter checkout")
      .toContain('if (!plan.offerCode || !liveCheckout) return `/contact?plan=${encodeURIComponent(plan.name)}`');
    expect(pricing, "a signed-out Developer buyer must carry the offer through sign-in")
      .toContain("return loginUrlForOffer(plan.offerCode)");
    // One-step buy (2026-11-10, intended): the click goes through `buy`, which keeps the notice in the card.
    expect(pricing, "a signed-in Developer buyer must open the existing checkout")
      .toContain("buy(plan.offerCode)");
    expect(pricing).toContain("void startCheckout(offer)");
  });

  it("compares the plans outside the details fold and states the billing period it sells", () => {
    const pricing = readFileSync(new URL("../components/pricing-page-client.tsx", import.meta.url), "utf8");
    const table = pricing.indexOf('id="plan-differences-title"');
    expect(table).toBeGreaterThan(0);
    expect(table).toBeLessThan(pricing.indexOf('id="plan-details"'));
    // The sentence is true only while no offer has an annual price: an annual price env must revisit it.
    expect(pricing).toContain("Paid plans are billed monthly; there is no annual billing option today.");
    expect(Object.values(BILLING_OFFERS).filter((offer) => /ANNUAL|YEARLY/i.test(offer.priceEnv))).toEqual([]);
  });

  it("keeps secondary pricing detail available without leading with it", () => {
    const pricing = readFileSync(new URL("../components/pricing-page-client.tsx", import.meta.url), "utf8");
    expect(pricing).toContain('<details className="status-fold pricing-depth" id="plan-details">');
    expect(pricing).toContain("Plan limits and capability details");
    expect(pricing).toContain('<details className="status-fold pricing-depth" id="pricing-faq">');
    expect(pricing, "FAQ rows should be closed until a buyer asks the question")
      .not.toMatch(/<details className="status-fold" key=\{question\} open=/);
  });

  it("does not sell a plan the pricing page invents on its own", () => {
    const pricing = read("components/pricing-page-client.tsx");
    expect(pricing, "plans come from the billing catalog").toContain("BILLING_OFFERS");
    expect(pricing, "no second hand-written plan list").not.toMatch(/offerCode: "observer_access"/);
    expect(pricing, "no second hand-written plan list").not.toMatch(/offerCode: "studio_access"/);
  });
});
