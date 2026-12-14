





import "@/app/tavonel-public.css";
import "@/app/tavonel-pricing.css";
// WO-PERF-4: product-polish.css is route-scoped (it left globals.css); keep it the first import so it loads before this route's other sheets.
import "@/app/product-polish.css";
import PricingPageClient, {
  type PlanCapabilityRow,
  type PlanFeatureState,
  type PurchaseGate,
} from "@/components/pricing-page-client";
import type { Metadata } from "next";
import { routeViewport } from "@/lib/v34/route-metadata";
import { activationPolicy } from "@/lib/activation-policy";
import { BILLING_OFFERS, planAvailability, readConfiguredBillingOffers, type BillingOfferCode } from "@/lib/billing-catalog";
import { billingProductDecision, type ProductAccessLevel, type ProductAccessRole } from "@/lib/billing-product-access";
import type { FoundationBillingAccount } from "@/lib/billing-store";
import { readPublicStatusV2 } from "@/lib/public-status";
import BreadcrumbJsonLd from "@/components/breadcrumb-json-ld";
import SiteFooter from "@/components/v34/shell/site-footer";
import SiteHeader from "@/components/v34/shell/site-header";
import { routeDesign } from "@/lib/v34/route-design";
import { v34Route } from "@/lib/v34/routes";
import { CAPABILITY_MANIFEST, deriveUploadAccept } from "../../../shared/capabilityManifest";

export const dynamic = "force-dynamic";

export const viewport = routeViewport("/pricing");

export const metadata: Metadata = {
  title: "Pricing: plans, pages and hard spend limits — TAVONEL",
  description: "Plans priced in pages and dollars, with the free evaluation, each month's allowance and a per-page ceiling you approve before a run.",
  alternates: { canonical: "/pricing" },
  openGraph: { url: "/pricing", type: "website", siteName: "TAVONEL" },
};

/*
  Audit M04 and P05: the two gates a buyer meets after paying, disclosed before they pay.

  `/status`, `/security`, `/workspace` and `/login` all read `activationPolicy` and render it
  correctly. `/pricing` -- the page a self-serve $29 buyer reads *first* -- never mentioned it, so
  the customer-data gate and the human promotion gate were discoverable only after checkout. The
  same object /api/status serves is read here, on the server, and its own `reason` strings are
  what the page prints. Editing the disclosure means editing the policy.
*/
/*
  BA-119. Both gates stay disclosed here, in the policy's own words. What changed is that they
  stopped being two identical grey warnings directly above the plan grid.

  They were never the same kind of thing, and rendering them alike made the stronger of the two
  read as a defect. The promotion gate is closed on purpose, it is not waiting for anything --
  `lib/capabilities.ts` says so in those words -- and it is one of the properties this product is
  sold on, so its lead is now a feature heading and the client renders it inside the "How your plan
  works" grid. The intake gate is a fact about this deployment and belongs in fine print under the
  plans, which is where the client puts it.
*/
const PURCHASE_GATES: PurchaseGate[] = [
  {
    id: "customerData",
    lead: "What you can compile today",
    enabled: activationPolicy.customerData.enabled,
    reason: activationPolicy.customerData.reason,
  },
  {
    id: "candidatePromotion",
    lead: "Human activation",
    enabled: activationPolicy.candidatePromotion.enabled,
    reason: activationPolicy.candidatePromotion.reason,
  },
];

/*
  Audit P05 / M04: who can do what, decided by the function that decides it.

  The route level on each row is the level that route's own `authorizeFoundationProduct` /
  `authorizeFoundationRequest` call demands, and the Yes/No in each cell is
  `billingProductDecision` answering for that plan -- the same call the API makes. Nothing here
  restates an entitlement in prose. `product-claims-sync.test.ts` greps each named route file to
  prove the level on the row is the level the route asks for, so a route that tightens its gate
  fails the build instead of leaving a pricing table promising the old one.

  `role` is on the row because `activation` is the one level that is not a plan-only question.
  Promote and rollback pass the caller's real workspace role, so the table has to state the role
  it is answering for or it would be answering a different question than the API. Every row is
  answered for `owner` -- the role a buyer of either plan holds in their own workspace, and the
  only role a Developer plan has -- and the sentence under the table says so.
*/
const TABLE_ROLE: ProductAccessRole = "owner";

const CAPABILITIES: ReadonlyArray<{ capability: string; route: string; level: ProductAccessLevel }> = [
  { capability: "Upload sources and compile a candidate", route: "app/api/collections/compile/route.ts", level: "observer" },
  { capability: "Review a candidate: continue, retry, remove, cancel", route: "app/api/v1/reviews/route.ts", level: "observer" },
  { capability: "Ask, with evidence, over what your plan can reach", route: "app/api/collections/[id]/ask/route.ts", level: "observer" },
  { capability: "API keys and MCP access", route: "app/api/developer/keys/route.ts", level: "observer" },
  { capability: "Local-folder upload agent (Windows, Linux)", route: "app/api/connections/route.ts", level: "connections" },
  { capability: "Activate a candidate World", route: "app/api/collections/[id]/promote/route.ts", level: "activation" },
  { capability: "Roll back the active World to an earlier revision", route: "app/api/collections/[id]/world/rollback/route.ts", level: "activation" },
];

/** The entitlement function answers for the access level a plan carries; catalog v2 plans share the two levels the gates know. */
function account(plan: BillingOfferCode): FoundationBillingAccount {
  return { accessPlan: BILLING_OFFERS[plan].accessLevel, subscriptionStatus: "active", billingHold: false } as FoundationBillingAccount;
}

/** The plans a visitor can choose. A retired offer stays in the catalog for its holders and is never rendered here. */
const PLAN_CODES = (Object.keys(BILLING_OFFERS) as BillingOfferCode[]).filter((code) => BILLING_OFFERS[code].status !== "retired");

const ENTITLEMENT_ROWS: PlanCapabilityRow[] = CAPABILITIES.map((row) => ({
  capability: row.capability,
  route: row.route,
  level: row.level,
  plans: PLAN_CODES.map((code) => ({
    label: BILLING_OFFERS[code].label,
    saleChannel: BILLING_OFFERS[code].saleChannel,
    // An entitlement row is provided or it is not part of the plan. It is never "planned":
    // the function either admits the call today or it refuses it today.
    state: (billingProductDecision(account(code), row.level, TABLE_ROLE).ok
      ? "provided"
      : "not_sold") satisfies PlanFeatureState,
  })),
}));

/*
  G2-002 / gap #14: the rows a buyer chooses a plan for, which the entitlement function cannot
  answer because there is no route to ask it about.

  `notYetSold` in the billing catalog is the list of capabilities a plan is described by and does
  not sell yet -- Team names shared members, roles and per-member source permissions. The plan
  card has printed them since SD-02; the comparison table has not, so the one place a buyer met
  the plan's actual differentiator was a card above a table that then answered ✓ / ✓ on six rows.

  A plan that lists the capability reads "Planned". A plan that does not list it does not sell it
  at all, so it reads "Not sold". Neither renders a tick, which is the whole point of the row:
  `lib/plan-feature-matrix.test.ts` fails if an unsold capability ever gets one. When the
  capability ships it leaves `notYetSold` and the row disappears from here by itself.
*/
const UNSOLD_CAPABILITIES = [
  ...new Set(PLAN_CODES.flatMap((code) => BILLING_OFFERS[code].notYetSold as readonly string[])),
];

const UNSOLD_ROWS: PlanCapabilityRow[] = UNSOLD_CAPABILITIES.map((capability) => ({
  capability,
  plans: PLAN_CODES.map((code) => ({
    label: BILLING_OFFERS[code].label,
    saleChannel: BILLING_OFFERS[code].saleChannel,
    state: ((BILLING_OFFERS[code].notYetSold as readonly string[]).includes(capability)
      ? "planned"
      : "not_sold") satisfies PlanFeatureState,
  })),
}));

const PLAN_CAPABILITIES: PlanCapabilityRow[] = [...ENTITLEMENT_ROWS, ...UNSOLD_ROWS];

/*
  Masterplan §0-2 #2's file check reads the picker's hint from the manifest here, on the server.

  A buyer should be able to open the files they actually intend to compile, and the list of
  extensions the reading chain accepts is `deriveUploadAccept(CAPABILITY_MANIFEST)` -- the same
  call the workspace picker makes. Only the strings cross to the client: the manifest itself
  carries support tiers, per-row receipts and reader ids that a price list has no reason to
  ship (the same trade `publicCapabilityRows` makes on /sources).
*/
const SOURCE_FIT_ACCEPT = deriveUploadAccept(CAPABILITY_MANIFEST);

/*
  G2-032's JSON-LD is not here, and that is a runtime constraint rather than a preference.

  The obvious home for an Offer and a FAQPage block is this server component. It cannot be: the
  seventeen FAQ rows live in the client component, and a "use client" module's non-component
  exports are replaced by client references in the server bundle, so importing the array here
  builds and then fails at page-data collection with `PURCHASE_FAQ.map is not a function`.

  Moving the rows into a lib module would work and costs three claim guards their reader. Emitting
  the block from the client component costs nothing: Next server-renders it into the HTML a
  crawler reads, and because the array is already in that chunk for the visible accordion, the
  serialized block adds no duplicated strings to the client bundle. So it is emitted there, beside
  the data, and `lib/output-escaping.test.ts` carries the justification for the sink.
*/
export default function PricingPage() {
  // Dark-theme stage 2.3: the ground is the route's RouteDesign row, read here on the server (the client takes a boolean).
  const deep = routeDesign("/pricing")?.ground === "deep";
  const status = readPublicStatusV2();
  /*
    Catalog v2. Whether a plan is bought here or requested is decided once, on the server, from what the
    product delivers and which price ids this deployment holds (`planAvailability`). The client receives
    the answer as data and reads no environment of its own, so the markup it hydrates is the markup that
    was sent, whatever a browser could or could not see.
  */
  const configured = readConfiguredBillingOffers();
  const availability = Object.fromEntries(PLAN_CODES.map((code) => [code, planAvailability(code, configured)]));
  return (
    <>
      <BreadcrumbJsonLd trail={[{ name: "Pricing", path: "/pricing" }]} />
      <PricingPageClient
      availability={availability}
      initialLiveCheckout={status.availableActions.purchasePlan.enabled}
      initialSelfService={status.availableActions.createAccount.enabled}
      deep={deep}
      header={<SiteHeader currentPath={v34Route("pricing").path} deep={deep} />}
      footer={<SiteFooter deep={deep} />}
      gates={PURCHASE_GATES}
      planCapabilities={PLAN_CAPABILITIES}
      sourceFitAccept={SOURCE_FIT_ACCEPT}
      />
    </>
  );
}
