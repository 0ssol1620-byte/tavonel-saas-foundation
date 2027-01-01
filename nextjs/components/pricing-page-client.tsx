"use client";

// Route-owned, not layout-owned: see the note in app/layout.tsx. First, so the modules below still follow it.
import "@/app/paper-product.css";
import dynamic from "next/dynamic";
import Link from "next/link";
import type { Route } from "next";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import v34 from "@/components/v34/tokens.module.css";
import { Hero } from "@/components/v34/ui/hero";
import PricingPlanOverview, { pricingPlanDestinationClass, pricingPlanId } from "./pricing-plan-overview";
import PricingPlanCompare, { type PlanCompareRow } from "./pricing-plan-compare";
import tableStyles from "@/components/docs/docs-table.module.css";
import { useCheckout, type CheckoutHandlers, type NoticeLink, type NoticeTone } from "@/lib/use-checkout";
import { loginUrlForOffer, readOfferParam } from "@/lib/checkout-intent";
import { ENTITLEMENT_PENDING_SENTENCE, type EntitlementWaitResult } from "@/lib/entitlement-wait";
import {
  BILLING_OFFERS,
  LOCAL_FOLDER_AGENT_SENTENCE,
  METER_RATES_USD,
  PRICE_BOOK_EXTRA,
  REFUND_MAX_CONSUMED_FRACTION,
  REFUND_WINDOW_DAYS,
  refundablePageAllowance,
  type BillingOfferCode,
  type PlanAvailability,
} from "@/lib/billing-catalog";
import { COMPILE_MAX_DOCUMENTS, CORPUS_MAX_DOCUMENTS } from "@/lib/compile-limits";
import { ASK_DECLINE_CLAIM, RETENTION_SCOPE_CLAIM } from "@/lib/security-claims";
import { trackFunnel } from "@/lib/funnel-events";
import { ACCESS_CTA, EXPLORE_CTA, SELF_SERVE_CTA, TRIAL_ALLOWANCE } from "@/lib/site-navigation";
import { MCP_LIVE_TOOL_COUNT_WORD, MCP_TOOL_COUNT_WORD } from "@/lib/mcp-tools";
import { jsonLdHtml } from "@/lib/structured-data";
import { parsePublicStatusV2 } from "@/lib/public-status-contract";
import { formatUsd } from "@/lib/usage-pricing";
/*
  G2-008. The hard limits a buyer needs, read from the modules that enforce them rather than
  retyped beside the price.

  `shared/intakeCeiling.ts` is the size ceiling every processor in the chain agrees on, and it is
  what `/sources` and a 413 refusal already print. `lib/compile-limits.ts`
  is the corpus contract: CORPUS_MAX_DOCUMENTS is the largest selection one run may carry and
  COMPILE_MAX_DOCUMENTS is the size of the parts it is compiled in. Both were published on
  `/sources` and in the changelog and nowhere near the page where the money decision is made.
*/
import { PROCESSING_CEILING, PROCESSING_CEILING_MIB } from "../../shared/intakeCeiling";
import { NATIVE_TEXT_READ_SENTENCE, OCR_READ_SENTENCE } from "../../shared/nativeTextInputs";
import { COMPLEX_PAGE_MAX_STANDARD_PAGES, corpusFit, LIMIT_STATE_GLYPH, LIMIT_STATE_LABEL, normalizeCount, planCover, plural, type CorpusFit } from "@/lib/plan-limit-fit";

/*
  Two pieces of this page are not needed to read a price: the terms dialog (rendered only after a buyer
  clicks a plan, so it is never in the server HTML) and the local file-fit check (below the plan grid, an
  interaction rather than content). Both load as their own chunks instead of in the route's first-load
  script. The file check is client-only and reserves roughly its box so little moves when it arrives.
*/
const loadTermsDialog = () => import("@/components/processing-consent-panel").then((m) => m.ProcessingTermsDialog);
const ProcessingTermsDialog = dynamic(loadTermsDialog);
// Fetch the dialog chunk once the page is idle, so the first plan click does not wait on it. A failed prefetch is
// silent: the click path loads it again.
if (typeof window !== "undefined") {
  const idle = window.requestIdleCallback ?? ((run: () => void) => window.setTimeout(run, 2000));
  idle(() => void loadTermsDialog().catch(() => undefined));
}
const SourceFitCheck = dynamic(() => import("@/components/source-fit-check"), {
  ssr: false,
  loading: () => <div className="source-fit" aria-hidden="true" style={{ minHeight: 190 }} />,
});

/*
  Plans come from the billing catalog, not from a second list kept next to it.

  The array that used to live here promised Developer "500 standard compile pages" while the
  compile route demanded a Team subscription, and promised Team "Up to 5 seats" against a
  product with no invitations, roles or seat accounting. It also advertised Enterprise
  "SSO / SCIM when qualified" — a feature card for something that does not exist, with the
  qualification caveat doing the work a missing feature should do, which is to be missing.
*/
/*
  G2-009 (SD-08). Every price on this page carries its currency.

  "Tax is not included" was one line of small print under a table, and the only "USD" anywhere on
  the site was inside the enterprise PDF that has now been deleted -- so a buyer in Seoul, London
  or São Paulo read "$99" and had to guess which dollar. Paddle settles in USD and no second
  currency has a settlement path, so the currency is written into the price itself and the tax
  sentence is stated once, under the grid, where the four prices are.

  G2-039. The qualifier is a block under the price rather than a trailing `<small>`: at the
  Enterprise card's width "Custom / scoped with" wrapped and left "you" alone on the next line.
*/
/*
  Catalog v2 (PB-2026-11-V22). The plans a visitor can choose are the current offers, in catalog order.
  A retired offer stays in the catalog for the subscribers who hold it and is never rendered here.

  Whether a card buys or requests is `availability`, computed on the server by `planAvailability` (the
  product delivers the whole line and its price is configured) and passed in as data. This module reads
  no environment: a plan the server did not name is requested, never bought.
*/
type CurrentCode = { [K in BillingOfferCode]: (typeof BILLING_OFFERS)[K]["status"] extends "retired" ? never : K }[BillingOfferCode];
type CurrentOffer = (typeof BILLING_OFFERS)[CurrentCode];
const CURRENT_CODES = (Object.keys(BILLING_OFFERS) as BillingOfferCode[]).filter((code): code is CurrentCode => BILLING_OFFERS[code].status !== "retired");

/** The server's answer for each current plan, keyed by offer code. */
export type PlanAvailabilityByCode = Readonly<Partial<Record<BillingOfferCode, PlanAvailability>>>;
const availabilityOf = (availability: PlanAvailabilityByCode, code: BillingOfferCode): PlanAvailability => availability[code] ?? "request_access";

type Included = { pcu: number; kqu: number; storageGb: number; seats: number };

type Plan = {
  kind: "evaluation" | "paid" | "enterprise";
  name: string;
  price: string;
  /** The qualifier under the price. Every card has one, so the cards share a shape. */
  unit: string;
  description: string;
  features: readonly string[];
  /** Named on the card, never implied by its absence. See `notYetSold` in the billing catalog. */
  notYetSold: readonly string[];
  /** The monthly allowance the plan's line carries; absent on a card with no allowance of its own. */
  included: Included | null;
  /** The catalog offer behind the card, whatever its availability. */
  code: BillingOfferCode | null;
  /** The offer a Buy action opens: set only when the server computed `purchasable`. */
  offerCode: BillingOfferCode | null;
  note?: { href: Route; label: string };
  /** An in-page destination, for a card whose detail is a section rather than another page. */
  anchor?: string;
};

const paidPlans = (availability: PlanAvailabilityByCode): Plan[] => CURRENT_CODES.map((code) => {
  const offer = BILLING_OFFERS[code];
  /* Bought only where the server said `purchasable`; the channel check mirrors `decideOfferCheckoutPolicy`, which the checkout route also applies. */
  const offerCode = availabilityOf(availability, code) === "purchasable" ? code : null;
  return {
    kind: "paid",
    name: offer.label,
    price: `$${offer.priceUsd} USD`,
    unit: "per month",
    description: offer.description,
    features: offer.features as readonly string[],
    notYetSold: offer.notYetSold as readonly string[],
    included: offer.included,
    code,
    // A plan whose product is unfinished is sold through a conversation, whatever the commercial mode says.
    offerCode: offer.saleChannel === "self_serve" ? offerCode : null,
  };
});

/** Shown on the Evaluation card while `activationPolicy.customerData` is closed (SD-01). */
const EVALUATION_GATED_DESCRIPTION =
  "Explore a complete public Compiled World with Evidence and Ask, then download its digest-bound sample. We can scope an assisted evaluation with your own sources.";
const EVALUATION_GATED_FEATURES = [
  "A complete public World with source-linked Evidence",
  "Ask grounded in the public World",
  "Digest-bound sample World download",
  "No card or file upload required",
] as const;

/*
  CAT-D2. The Free card is the evaluation as it exists: `TRIAL_ALLOWANCE` is pinned to the trial policy
  migration, so its days, files and pages are read, never typed. It is labelled Free once the workspace
  is open to visitors and Evaluation while only the public World is on offer, so a closed deployment
  carries no self-serve label (UX-PLAN §6.3 rule 1).
*/
const EVALUATION: Plan = {
  kind: "evaluation",
  name: "Evaluation",
  price: `$${PRICE_BOOK_EXTRA.free.priceUsd} USD`,
  unit: `for ${TRIAL_ALLOWANCE.days} days`,
  // `bootstrapFoundationSelfServiceTrial` starts a trial for a Google account only.
  description: "Try TAVONEL with your own files. Google account required.",
  features: [
    `${TRIAL_ALLOWANCE.days} days free · No card required · Up to ${TRIAL_ALLOWANCE.files} files and ${TRIAL_ALLOWANCE.pages} standard pages`,
    // `admitCompile` refuses a larger selection on the evaluation.
    `${COMPILE_MAX_DOCUMENTS} files per compile; larger selections refused`,
    "1 Compiled World with Evidence and Ask",
    "1 read-only API key and 1 MCP connection",
    "Signed export",
  ],
  notYetSold: [],
  included: null,
  code: null,
  offerCode: null,
};

/*
  Audit P08. The card claims nothing it cannot deliver -- SSO, SCIM and seats came off it in an
  earlier pass -- but a buyer evaluating Enterprise had no way from here to the page that lists
  what enterprise readiness still lacks. /trust already publishes that split by name. The card now
  links to it at the moment the decision is made, rather than after a pilot has started.
*/
const ENTERPRISE: Plan = {
  kind: "enterprise",
  name: "Enterprise",
  price: "Custom",
  unit: "scoped with you",
  description: "An assisted pilot for larger corpora and knowledge operations run by a team, scoped in a conversation.",
  features: ["Custom volume", "Custom retention review", "Audit export", "Dedicated onboarding and support"],
  notYetSold: [],
  included: null,
  code: null,
  offerCode: null,
  /*
    BA-127. The label promised the reader a list of what we do not have, inside the one card that
    is meant to sell the largest engagement. /trust leads with what is published, so the label
    now names that, and the fine-print treatment is what makes it read as a card action rather
    than a pasted URL.
  */
  note: { href: "/trust" as Route, label: "Review public trust resources" },
  /*
    G2-001 (SD-03). The "Enterprise pricing sheet" link is gone and so is the file it pointed at.

    `public/legal/TAVONEL_ENTERPRISE_PRICING_2026-08-30.pdf` contradicted the page it was linked
    from on five material points: it sold prepaid credit packs under a headline promising no
    credit arithmetic, used a plan taxonomy nothing else on the site uses, said live paid sales
    were not open while three plans were on sale, said the business registration was pending
    while four live pages published the number, and was sixteen days older than the copy beside
    it. It is deleted rather than corrected -- a one-page unstyled export that nothing keeps in
    sync will drift again -- and what replaces it is the "Enterprise" section further down this
    page, written in the same vocabulary as the rest of it and rendered from the same constants.
  */
  anchor: "enterprise-pricing",
};

/** Free (the evaluation), the current plans, then Enterprise. `selfService` names the first card, as above. */
const plansFor = (availability: PlanAvailabilityByCode, selfService: boolean): Plan[] => [
  { ...EVALUATION, name: selfService ? PRICE_BOOK_EXTRA.free.label : EVALUATION.name },
  ...paidPlans(availability),
  ENTERPRISE,
];

/*
  The usage details, after the plan choices, derived rather than retyped.

  The page already carried every one of these facts, spread between a lede, four cards, an
  estimator and a fold, so answering "what do I pay and what happens when I use more" took a
  scroll and some arithmetic. Nothing here is a new number: the complex-page ceiling is
  `MAX_UNITS_PER_PAGE / STANDARD_UNITS_PER_PAGE`, the two constants the reservation code charges
  against, and the included pages are the catalog's `includedPages`.

  The "Unused pages" tile is the one to read carefully, and it is the one thing this merge had to
  decide. The entitlements lane held FD-03's term back -- "unused pages expire at the end of each
  billing month and do not roll over" -- because on its branch nothing reduced a `credit_balance`:
  no migration, job, trigger or route. That is no longer the state of this tree. LEDGER-EXPIRY's
  `20260911130000_included_page_expiry_at_renewal.sql` is merged, and the next month's grant
  expires whatever is left of the previous month as its own ledger row, taking nothing that is not
  that plan's included pages. So the term is stated -- in the ledger lane's wording, which is the
  wording the code keeps. The stronger "at the end of each billing month" promises a boundary the
  schema does not record (Paddle sends a period end; nothing stores it) and a job that does not
  exist, so it would say a balance was gone while the balance was still spendable;
  `product-claims-sync.test.ts` P06 fails if it comes back.

  The refund bright line (P07, FD-04) is a term rather than a behaviour and it stays: no route
  could enforce it -- refunds are issued by a person through Paddle -- and `liveChargesEnabled`
  is false, so no payment exists to refund yet.

  FD-03 and FD-04 are both a delegated decision, 2026-09-11 (orchestrator, under the founder's
  delegation), and not the founder's own statements; `docs/policy/DECISION_LOG_2026-09-11.md`
  requires that attribution, and the founder's direct ratification is a merge condition the lane
  reports carry.

  The numbers stay derived -- the refund figures from the catalog -- so a moved value moves this
  copy instead of leaving it stale.

  R1, delegated decision 2026-11-09. The page used to publish a per-page dollar rate past the
  included pages, and a higher dollar cap for a complex page. Nothing sells or
  bills that: there is no overage product in the catalog, a compile past the balance is refused
  (`foundation_credits_required`, migration 0045), and `overage_units` is recorded but never sent
  to Paddle. So the page states what does happen -- the plan's included pages each month, and
  additional volume arranged with us -- and a complex page is described in allowance terms, from
  the two unit constants the reservation code charges against.
*/
const grouped = (value: number) => value.toLocaleString("en-US");
/** "A", "A and B", "A, B and C": plan lists are read off the catalog, so they follow it when a plan is added. */
const inWords = (items: readonly string[]) => items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
const eachPlan = (say: (offer: CurrentOffer) => string) => inWords(CURRENT_CODES.map((code) => say(BILLING_OFFERS[code])));
const { personal: PERSONAL, developer: DEVELOPER, team: TEAM, business: BUSINESS } = BILLING_OFFERS;
/** A per-unit rate, from `METER_RATES_USD`: whole dollars bare, everything else to the cent or the mill. */
const rate = (usd: number) => new Intl.NumberFormat("en-US", {
  style: "currency", currency: "USD", minimumFractionDigits: Number.isInteger(usd) ? 0 : 2, maximumFractionDigits: 3,
}).format(usd);
/** Said wherever volume past a plan would otherwise carry a price. */
const ADDITIONAL_VOLUME = "Arranged with us";
/** The price-and-KQU comparison rows, read off the catalog: Free, then each current plan. Free has no monthly KQU allowance. */
const compareRowsFor = (freeLabel: string): PlanCompareRow[] => [
  { name: freeLabel, priceUsd: PRICE_BOOK_EXTRA.free.priceUsd, kqu: null },
  ...CURRENT_CODES.map((code) => ({ name: BILLING_OFFERS[code].label, priceUsd: BILLING_OFFERS[code].priceUsd, kqu: BILLING_OFFERS[code].included.kqu })),
];
const REFUND_MAX_CONSUMED_PERCENT = Math.round(REFUND_MAX_CONSUMED_FRACTION * 100);

/*
  The tiles, with the one row that is an entitlement answered by the entitlement function.

  "What differs by plan" used to be a typed sentence beside a table computed from
  `billingProductDecision`, which is how a page comes to promise the gate it had last quarter.
  It is now read off the same rows the table renders: the plans listed as reaching World
  activation are the plans the function admits, and nothing here can say otherwise.
*/
function glanceRows(planCapabilities: readonly PlanCapabilityRow[], selfServiceEvaluation: boolean) {
  const activation = planCapabilities.find((row) => row.level === "activation");
  const activationPlans = activation?.plans.filter((plan) => plan.state === "provided").map((plan) => plan.label) ?? [];
  return [
    [
      "Base subscription",
      `${CURRENT_CODES.map((code) => `${BILLING_OFFERS[code].label}: $${BILLING_OFFERS[code].priceUsd}/month`).join(". ")}. ${selfServiceEvaluation ? `Once your workspace is open, the ${TRIAL_ALLOWANCE.days}-day evaluation is free and needs no card.` : "The public World is free to explore. An evaluation with your own sources is arranged with us."}`,
    ],
    [
      "Included pages",
      `Standard pages each month: ${eachPlan((offer) => `${grouped(offer.includedPages)} on ${offer.label}`)}.`,
    ],
    [
      "Units",
      // Units defines PCU; KQU is defined in its own overage row below (WO-CAT-2 N4).
      `A PCU is one standard page. A complex page uses up to ${COMPLEX_PAGE_MAX_STANDARD_PAGES} PCU.`,
    ],
    [
      "Past the included pages",
      "Plans stop at their monthly allowance. Additional volume is arranged with us, so talk to us before you need it. Once a month's included pages are used, new sources wait for the next month's pages, and the Worlds you already compiled stay available. Ask and search keep working while your plan's monthly knowledge queries last.",
    ],
    // FD-03 (`docs/policy/DECISION_LOG_2026-09-11.md`): grant-time expiry, no roll-over, no refund
    // of unused pages. Delegated decision, 2026-09-11; the wording here is the customer's, per the
    // log's "Public wording of delegated values" section.
    [
      "Unused pages",
      `Included pages belong to the billing month they are granted in: when the next month's pages are granted, whatever is left of the previous month expires. Unused pages do not roll over and are not refunded if you cancel.`,
    ],
    // FD-02 (`docs/policy/DECISION_LOG_2026-09-11.md`): the observer level reaches activation when the
    // caller owns the workspace. Delegated decision, 2026-09-11; the row is read off the
    // entitlement function, so it cannot say more than the code admits.
    // SD-02 (G2-002). This row used to end "Team keeps shared membership and roles", which
    // Identity and team-access requirements stay in Enterprise scoping rather than plan copy.
    // WO-REL-4 (release review B5): Personal and Developer carry the same access level (observer_access),
    // so the same keys and the same review; what is enforced between them is the KQU allowance
    // (`included.kqu`, lib/kqu-meter.ts). Team and Business add pages and seats. Every figure is the
    // catalog's; connections are a paid-plan level (a trial is refused with TRIAL_FEATURE_NOT_INCLUDED).
    [
      "What differs by plan",
      `${DEVELOPER.label} differs from ${PERSONAL.label} in its monthly knowledge queries: ${grouped(DEVELOPER.included.kqu)} KQU against ${grouped(PERSONAL.included.kqu)}. ${TEAM.label} and ${BUSINESS.label} add included pages and seats: ${grouped(TEAM.includedPages)} and ${grouped(BUSINESS.includedPages)} pages, ${grouped(TEAM.included.seats)} and ${grouped(BUSINESS.included.seats)} seats. ${inWords(activationPlans)} reach World activation — activating a candidate and rolling one back — as the workspace owner. ${LOCAL_FOLDER_AGENT_SENTENCE}`,
    ],
    [
      "What does not consume pages",
      "Pages are reserved when a source is admitted for reading, once per document. Ask, search and recompiling sources already read reserve none — they check your plan, not your page balance. Each answered Ask or search counts against your plan's monthly knowledge queries.",
    ],
    [
      "Spreadsheets",
      "A spreadsheet is billed on the pages of the sanitized PDF it is converted to, counted after conversion. Preflight lists those files and marks their pages as not counted yet, and the count you are billed on is the one the conversion produces.",
    ],
    // FD-04 (`docs/policy/DECISION_LOG_2026-09-11.md`): the refund bright line. Delegated
    // decision, 2026-09-11; every figure below is derived from the billing catalog.
    [
      "Refunds",
      `Ask within ${REFUND_WINDOW_DAYS} days of payment and you get a full refund, provided you have used fewer than ${REFUND_MAX_CONSUMED_PERCENT}% of the plan's included pages — ${eachPlan((offer) => `${grouped(refundablePageAllowance(offer))} on ${offer.label}`)}. Past that, the payment is not refunded. Unused pages are not refunded when you cancel. Subject to the terms as updated.`,
    ],
    [
      "How to start",
      selfServiceEvaluation
        ? "Sign in to create your workspace. The workspace owner must accept processing terms before uploading or compiling sources. Nothing is charged until you choose a plan."
        : "Explore the public World and its evidence, then contact us to scope your own sources. Nothing is charged for exploring.",
    ],
  ] as const;
}

/*
  Audit P03. Four volumes, every figure computed from the same two constants the reservation code
  charges against and the catalog's own `includedPages`. The volumes themselves are derived from
  those included-page numbers rather than picked, so no number on this table is typed by hand and
  a rate change moves the table instead of leaving it stale. `product-claims-sync.test.ts`
  recomputes it.
*/
/**
 * A count with its own -/+ buttons. The field keeps the text the reader typed, so a blank or a minus
 * is never shown as one number and computed as another; leaving the field writes the number used.
 */
function Stepper({ id, label, max, value, onChange }: { id: string; label: string; max: number; value: string; onChange: (next: string) => void }) {
  const count = Number(value) || 0;
  const step = (by: number) => onChange(String(Math.min(max, Math.max(1, Math.floor(count) + by))));
  return (
    <p>
      <label htmlFor={id}>{label}</label>
      <span className="usage-stepper">
        <button type="button" aria-label={`Decrease: ${label}`} disabled={count <= 1} onClick={() => step(-1)}>−</button>
        <input id={id} type="number" inputMode="numeric" aria-label={label} min="1" max={max} step="1" value={value} onChange={(event) => onChange(event.target.value)} onBlur={(event) => onChange(normalizeCount(event.target.value))} />
        <button type="button" aria-label={`Increase: ${label}`} disabled={count >= max} onClick={() => step(1)}>+</button>
      </span>
    </p>
  );
}

const SCENARIO_PAGES = [
  Math.round(PERSONAL.includedPages * 0.6),
  PERSONAL.includedPages,
  PERSONAL.includedPages * 2,
  TEAM.includedPages,
  BUSINESS.includedPages,
] as const;

/** The subscription covers a volume up to the plan's included pages; past them there is no published price (R1). */
export function monthlyTotalUsd(offer: { priceUsd: number; includedPages: number }, pages: number): number | null {
  return pages <= offer.includedPages ? offer.priceUsd : null;
}

const totalOrArranged = (usd: number | null) => (usd === null ? ADDITIONAL_VOLUME : formatUsd(usd));

const isRefused = (fit: CorpusFit) => fit.rows.some((row) => row.state === "refused");

/*
  BA-121. What the estimator shows, computed by the function the volume table above is built
  from, so the two cannot disagree again.

  They did disagree, by a factor of two, on the same screen: the table read
  `monthlyTotalUsd` -- subscription plus the pages past the plan's included pages -- and the
  estimator read `quoteCompilePages`, which is pages x the unit rate and knows nothing about a
  plan. At the old default of 348 pages the estimator quoted a third of what the table said the
  same volume costs, because it had left out the subscription entirely. The number a buyer reads
  last was the one understating the bill.

  So the estimator's recommendation is read off every plan's total. `extraPages` is the row the old "Standard
  estimate" was trying to be: the pages past the plan, which are arranged with us (R1) rather
  than priced.

  `pricing-estimator.test.ts` holds these rows against `monthlyTotalUsd` and against the
  volume table's own figures at 50, 250, 300 and 348 pages.

  Catalog v2: one total per current plan, read off `CURRENT_CODES`, and `extraPages` is measured
  against the entry plan, the smallest allowance a buyer can choose.
*/
export function estimatorRows(pages: number) {
  const extraPages = Math.max(0, pages - PERSONAL.includedPages);
  return {
    pages,
    totalsUsd: Object.fromEntries(
      CURRENT_CODES.map((code) => [code, monthlyTotalUsd(BILLING_OFFERS[code], pages)]),
    ) as Record<string, number | null>,
    extraPages,
  };
}

/** Said under every answer: a larger selection is not one World. */
export const COMPILE_PARTS_NOTE = `Up to ${COMPILE_MAX_DOCUMENTS} files per compile · larger selections compile as separate Worlds that are not merged.`;

/**
 * The estimator's one answer, read off `planCover`, which the month row reads too. A plan is said to fit
 * without condition only when it also covers the complex-page maximum. A selection a ceiling refuses has
 * no plan, and a volume past every plan is arranged with us (R1). `freeEvaluation` is true only where the
 * page offers the self-serve evaluation.
 */
export function recommendationText(fit: CorpusFit, { freeEvaluation = false }: { freeEvaluation?: boolean } = {}): string {
  // The per-source ceiling is said first: it holds whatever the other numbers are.
  if (fit.rows.some((row) => row.id === "pages-per-source" && row.state === "refused")) {
    return `This selection is over a compile limit: one source can have at most ${grouped(PROCESSING_CEILING.maxSourcePages)} pages. See the limits below.`;
  }
  if (fit.problem) return `${fit.problem} No plan is recommended for these numbers.`;
  if (isRefused(fit)) return "This selection is over a compile limit. See the limits below.";
  const { standard, maxPcu, complex } = planCover(fit.pages);
  const pages = grouped(fit.pages);
  const assumed = `${plural(fit.sources, "file")} × ${plural(fit.pagesPerSource, "page")}`;
  const worst = `${pages} pages (${assumed}, as if every file were your longest)`;
  if (!standard) {
    return fit.totalGiven
      ? `${pages} pages is more than any plan includes. Additional volume is arranged with us.`
      : `Worst case: ${worst} is more than any plan includes. Additional volume is arranged with us. Enter your total pages: a smaller total may fit a plan.`;
  }
  const plan = `${standard.label} — $${standard.priceUsd}/month`;
  const included = grouped(standard.includedPages);
  const exceeds = maxPcu > standard.includedPages;
  const answerForComplex = complex
    ? `which needs ${complex.label} — $${complex.priceUsd}/month, or fewer pages this month.`
    : "more than any plan includes: additional volume is arranged with us, or use fewer pages this month.";
  const complexNote = exceeds
    ? ` Complex pages (up to ${COMPLEX_PAGE_MAX_STANDARD_PAGES} PCU each) can require up to ${grouped(maxPcu)} PCU, ${answerForComplex}`
    : "";
  /* For an estimate past the entry plan, name the cheaper step, so the price jump reads as the assumption it comes from. */
  if (!fit.totalGiven && standard.includedPages > BILLING_OFFERS[CURRENT_CODES[0]!].includedPages) {
    const below = Math.max(...CURRENT_CODES.map((c) => BILLING_OFFERS[c].includedPages).filter((size) => size < standard.includedPages));
    const cheaper = BILLING_OFFERS[CURRENT_CODES.find((c) => BILLING_OFFERS[c].includedPages === below)!];
    return `Worst case: ${worst} would need ${plan}${exceeds ? " for standard pages" : ""}. ${cheaper.label} — $${cheaper.priceUsd}/month includes ${grouped(cheaper.includedPages)} pages. Enter your total pages: a smaller total may fit a cheaper plan.${complexNote}`;
  }
  const detail = fit.totalGiven ? `${pages} of ${included} included pages` : `at most ${pages} of ${included} included pages: ${assumed}`;
  /* The evaluation activates one World, so only a selection that fits one compile is said to fit it. */
  if (freeEvaluation && fit.sources <= COMPILE_MAX_DOCUMENTS && fit.pages <= TRIAL_ALLOWANCE.pages) {
    const subject = maxPcu > TRIAL_ALLOWANCE.pages ? "Standard pages fit" : "This fits";
    return `${subject} the free ${TRIAL_ALLOWANCE.days}-day evaluation (up to ${TRIAL_ALLOWANCE.files} files and ${TRIAL_ALLOWANCE.pages} standard pages, ${COMPILE_MAX_DOCUMENTS} files per compile; Google account required, no card). After the evaluation, your files fit ${plan} (${detail}).`;
  }
  return `${exceeds ? "Standard pages fit" : "Your files fit"} ${plan} (${detail}).${complexNote}`;
}

const SCENARIOS = SCENARIO_PAGES.map((pages) => ({
  pages,
  totals: CURRENT_CODES.map((code) => monthlyTotalUsd(BILLING_OFFERS[code], pages)),
}));

/*
  G2-007. The rows on which the paid plans actually differ, and only those.

  "What each plan can do" further down is rendered from `billingProductDecision`, and every one of
  its rows answers the same for each plan that shares an access level, because those plans reach
  the same routes. A buyer reading rows of ✓ learned nothing about why one plan costs more than
  another, and the things that do differ were spread between a card, a tile and a fold.

  Included pages, KQU, seats and the plan's features come from `lib/billing-catalog.ts`; how you
  get a plan is `planAvailability`, computed on the server. A catalog change moves the table, but
  a closed purchase gate never leaves a visible "Checkout" promise behind. A row that is the same
  on every plan belongs in "Limits" below, not in a column here.
*/
/** A plan is bought only where the server said so and the deployment's purchase action is open; otherwise it is requested. */
function howYouGet(availability: PlanAvailability, checkoutOpen: boolean) {
  return checkoutOpen && availability === "purchasable" ? "Checkout" : ACCESS_CTA.label;
}

function planDifferences(availability: PlanAvailabilityByCode, checkoutOpen: boolean): ReadonlyArray<readonly string[]> {
  const row = (label: string, say: (offer: CurrentOffer, code: CurrentCode) => string) =>
    [label, ...CURRENT_CODES.map((code) => say(BILLING_OFFERS[code], code))] as const;
  return [
    row("Included standard pages each month", (offer) => grouped(offer.includedPages)),
    // C1 masterplan §4-D: Personal and Developer share the 500-page allowance and differ in monthly
    // knowledge queries (KQU), so the row that explains the price difference is shown here, from
    // the catalog's `included.kqu`.
    row("Included knowledge queries (KQU) each month", (offer) => `${grouped(offer.included.kqu)} KQU`),
    row("Storage", (offer) => `${grouped(offer.included.storageGb)} GB`),
    row("Seats", (offer) => grouped(offer.included.seats)),
    row("How you get it", (_offer, code) => howYouGet(availabilityOf(availability, code), checkoutOpen)),
    // WO-REL-4: "Review queue and version history" was read off a feature bullet and printed "—" for Personal and
    // Developer, which reach the review queue at the observer level like every plan. It differs on no plan, so no row.
  ];
}

/*
  G2-008. The hard limits, stated where the money decision is made rather than only on /sources.

  Four of these are constants the pipeline enforces; the rest are absences, written as absences.
  A buyer asking "what is the ceiling" was previously answered on `/sources` (size and pages), in
  the changelog (documents per run) and nowhere at all (retention, residency, resolution target),
  which meant the three that do not exist read as three we had not got round to publishing.

  Where a row says a limit is not set, that is the state of the deployment and not a promise of
  an unlimited one: `/privacy` says no retention period in days is established, `/security` says
  no data residency is guaranteed, and `docs/policy/SUPPORT_TARGETS.md` says the published target
  is an acknowledgement and not a resolution time.
*/
const LIMITS: ReadonlyArray<readonly [string, string]> = [
  [
    "Largest single source",
    `${PROCESSING_CEILING_MIB} MB. Nothing in the reading chain accepts more, so a larger file cannot be compiled at all.`,
  ],
  [
    "Most pages in one source",
    `${PROCESSING_CEILING.maxSourcePages}. A PDF is counted in your browser, also when it is inside a ZIP, and a longer one is refused before it uploads. Other formats, and a PDF the browser cannot open, are counted when they are read, and a longer one is refused then, with the reason on the source. Nothing is cut short.`,
  ],
  [
    "Sources in one run",
    `${CORPUS_MAX_DOCUMENTS}, compiled in parts of ${COMPILE_MAX_DOCUMENTS}. Each part compiles to its own World and is reviewed on its own. The parts are not merged.`,
  ],
  [
    "Seats in a workspace",
    `${eachPlan((offer) => `${grouped(offer.included.seats)} on ${offer.label}`)}. Identity requirements and access for more people are confirmed during Enterprise scoping.`,
  ],
  [
    "API requests",
    "Limited per key, per scope, per minute. The limits are the same on every paid plan and are not something a plan buys more of.",
  ],
  [
    "Retention period",
    "Not set. Material stays until you delete it, until the workspace is deleted, or until a legal retention duty applies — there is no day count, and the privacy notice says why.",
  ],
  [
    "Data residency",
    "Published plans make no contractual residency commitment. The privacy notice and subprocessor record maintain the applicable locations and international-processing disclosures.",
  ],
  [
    "Uptime and resolution targets",
    "Published plans do not include a contractual uptime or resolution SLA. Enterprise support terms are agreed during scoping.",
  ],
];

/*
  G2-001 (SD-03). Enterprise pricing as HTML, in this page's vocabulary.

  The deleted PDF answered this question with a price ladder nobody had scoped and a credit
  catalogue this product does not sell. What a buyer actually needs before a call is what the
  quote is built from, what we need from them to build it, and what an Enterprise scope does not
  contain today -- so those are the three lists, and no range is quoted, because none has been
  agreed. The rate and the ceiling below are the same two constants every other figure on this
  page is computed from: an Enterprise quote starts from the published rate, it does not replace
  it with a secret one.
*/
const ENTERPRISE_VARIABLES = [
  "Annual page volume, and how much of it arrives at once",
  "How many source systems are connected, and whether any of them needs work to read",
  "How much of the review is run by us rather than by you",
  "A retention and deletion review written against your own policy",
  "Onboarding depth, and any support target beyond the published acknowledgement target",
] as const;

const ENTERPRISE_QUOTE_NEEDS = [
  "A page volume, even a rough one, and the formats it arrives in",
  "Where the material sits today, and who is allowed to read it",
  "What the compiled knowledge has to feed — people, an agent, or your own application",
  "Who signs, and what their security review asks for",
] as const;

const ENTERPRISE_NOT_INCLUDED = [
  "A separate deployment. There is no self-hosted, private-cloud or air-gapped installation, on any scope.",
  "A contractual data residency guarantee. Applicable processing locations remain disclosed in the privacy notice and subprocessor record.",
  "Unreviewed identity, support, or assurance commitments. These are confirmed in writing for the qualified scope.",
] as const;

export type PurchaseGate = {
  id: "customerData" | "candidatePromotion";
  /** The sentence this gate leads with; each gate is a different kind of closed. */
  lead: string;
  enabled: boolean;
  reason: string;
};

/*
  G2-002 / gap #14, 2026-09-22. Three states, because a checkmark answers a question this table
  is not allowed to answer.

  Every cell used to be `allowed` -- one boolean from `billingProductDecision`, printed as a tick
  or a dash. That is correct for the six entitlement rows and wrong for the thing a buyer reads
  the table for, because the capability a plan is chosen on is the one it does not have yet. The
  catalog already names those: `notYetSold` on the Team offer lists shared members, roles and
  per-member source permissions, and the plan card prints them. The table did not, so the only
  place a buyer met them was a card they had already scrolled past.

  So a cell is one of three, and only the first ever renders a tick:

    provided   `billingProductDecision` admits this plan at this route's level, today.
    planned    the plan names it in `notYetSold`: a differentiator, not sold yet, not billed.
    not_sold   it is not part of this plan at all.

  Nothing here is typed out. `planned` is a plan listing the capability in its own catalog entry,
  `not_sold` is a plan that does not, and a capability that ships leaves `notYetSold` -- which
  deletes its row from this half of the table and adds it to the entitlement half, with no edit
  to the page. `lib/plan-feature-matrix.test.ts` fails if any cell that is not `provided` renders
  a checkmark.
*/
export type PlanFeatureState = "provided" | "planned" | "not_sold";

export const PLAN_FEATURE_STATE_LABEL: Record<PlanFeatureState, string> = {
  provided: "✓",
  planned: "Planned",
  not_sold: "Not sold",
};

/** The accessible name, because a tick and the word "Planned" are not read the same way. */
export const PLAN_FEATURE_STATE_NAME: Record<PlanFeatureState, string> = {
  provided: "Provided",
  planned: "Planned, not sold with this plan yet",
  not_sold: "Not sold with this plan",
};

export type PlanCapabilityRow = {
  capability: string;
  /** The route file whose access check this row's level is taken from; absent on an unsold row. */
  route?: string;
  level?: "observer" | "connections" | "studio" | "activation";
  plans: ReadonlyArray<{ label: string; saleChannel: string; state: PlanFeatureState }>;
};

/*
  §54's purchase friction map, answered on the page where the purchase is decided.

  The blueprint lists seventeen objections and asks that every one have a public answer. The
  answers were scattered over six pages, so a buyer had to know which page to look on.

  Nothing below is a new answer. Each one is the existing sentence from the page that owns it,
  shortened to the length someone reads on a pricing page, with the link to the page that says it
  in full -- so the wording stays maintained in one place and this list can only go stale by
  pointing somewhere that no longer says it. `lib/brand-copy.test.ts` counts the seventeen.

  Two of the blueprint's questions are reworded rather than quoted. "Why not <vendor> + a vector
  DB" names competitors, which §71 forbids on a public page, so it asks about the architecture
  instead. The fourth is phrased as a superiority claim over RAG -- the exact comparative SPEC
  13.3 bars, and one nothing in this repository has measured -- so it asks how the two relate.

  Writing that second reason out cost two test failures on the first run: the sentence explaining
  why the phrase is barred contained the phrase. Both guards read source text, comments included,
  which is correct -- a barred claim in a comment is one copy-paste from being a barred claim on
  the page.

  Readiness is answered as a positive inventory of the usable path, with current runtime state on
  /status. Detailed qualification stays with the source or service it describes.
*/
/*
  BA-123. The fifth field is the group this question belongs in.

  Seventeen identically collapsed 61px rows, each with an 11px uppercase mono question, read as a
  terminal directory listing rather than as the questions a company answers -- and they buried the
  value, which is the answers, behind the listing. The rows are now four labelled groups with the
  first question of each open, so the section opens showing four answers instead of seventeen
  closed bars. `brand-copy.test.ts` still counts seventeen rows and still requires each to carry
  the page that maintains its answer.
*/
const PURCHASE_FAQ: Array<[string, string, Route, string, string]> = [
  ["Is this just OCR?", "Reading the page is one step of the compile. What you keep is a Compiled World: objects, relations and claims that each carry the source region behind them, under a version you can go back to.", "/journal/compiler" as Route, "What a Knowledge Compiler is", "What it is"],
  ["Why not a parser plus a vector database?", "That is a way to build the retrieval layer, and the package ships one. What a parser and an index do not give you is the reviewed structure underneath, the evidence binding, or a version history when the sources change.", "/journal/compiler" as Route, "Where each category acts", "What it is"],
  ["What exactly is a World?", "The output of one compile: objects, relations, evidence, retrieval material and a validation report, addressed by a digest. Two Worlds with the same digest are the same World.", "/journal/compiler" as Route, "Glossary", "What it is"],
  ["How does this relate to RAG?", "RAG retrieves chunks at question time. Here the chunks are one file in the package, produced from a reviewed World, so they carry the page and region they came from and change only when the World does.", "/journal/compiler" as Route, "Compared with RAG", "What it is"],
  ["Can I verify an answer?", "Every object carries the regions that support it, and an export carries a manifest with a digest for each file, signed on the way out. The public key is published, so a recipient can check a package without asking us.", "/evidence" as Route, "How evidence is bound", "What a review will find"],
  ["What happens when a source document changes?", "The new bytes are a new version, and compiling produces a new candidate rather than editing the World in place. The active revision moves only when a person activates it, and the previous one stays readable.", "/journal/compiler" as Route, "Questions people ask", "What it is"],
  ["Can it read Office files, images and tables?", `It accepts them. ${OCR_READ_SENTENCE} A spreadsheet's cells and formulas do not survive that path. ${NATIVE_TEXT_READ_SENTENCE}`, "/sources" as Route, "What TAVONEL reads", "What a review will find"],
  ["Can my agent use it?", `A read-only MCP server and an HTTP API are published, with ${MCP_TOOL_COUNT_WORD} core tools over sources, Worlds, one World, search, Ask, objects, relations, evidence and package, and ${MCP_LIVE_TOOL_COUNT_WORD} read-only tools on the remote connector. The public MCP read connectors have no write tool, and activating a World requires a signed-in person. Connecting to your own workspace needs a paid plan or the free evaluation, which includes one read-only API key and one remote MCP connection.`, "/developers" as Route, "API and MCP", "What a review will find"],
  ["What does it do when it is uncertain?", ASK_DECLINE_CLAIM, "/journal/compiler" as Route, "Questions people ask", "What it is"],
  ["Is my data safe?", `Your sources go to a tenant-scoped quarantine and are sanitized before anything reads them. A reader receives the sanitized document, never the upload. ${RETENTION_SCOPE_CLAIM}`, "/security" as Route, "Where your documents go", "What happens to my data"],
  ["What is ready to use?", "A finished public World is available to read today, with source-linked Evidence, Ask, a public HTTP API and a digest-bound sample download. MCP access to your own workspace requires a paid plan or the free evaluation, and an API key or approved connection. Current service status stays visible on the linked page.", "/status" as Route, "Current service status", "What it costs"],
  ["How much does it cost?", "A monthly subscription with included pages, as shown above. Volume past the included pages is arranged with us, and the most any run can use is shown before it starts.", "/refunds" as Route, "Cancellation and refunds", "What it costs"],
  ["How much setup is required?", "Explore the public World and its evidence without a card. To evaluate your own sources, contact us to agree the scope and intake path before any processing or payment.", "/docs" as Route, "Documentation", "What it costs"],
  ["Will I be locked in?", "The package is open formats — canonical JSON, Turtle, JSON-LD, CSV and JSONL — and the two verifiers are readable scripts rather than a service, so a package can be checked and loaded without us.", "/docs/exports" as Route, "The package format", "What happens to my data"],
  ["Can I export?", "You can download the digest-bound public sample World today. Workspace exports are signed. Compiling and exporting your own sources requires an arranged evaluation.", "/reproducibility" as Route, "Public sample and checksums", "What happens to my data"],
  ["Can I delete my data?", "A workspace owner or administrator can request deletion of an uploaded source in the workspace. Everything else starts with a verified request to privacy@tavonel.com. Deletion is not instant: the privacy notice sets out the steps and timing.", "/privacy" as Route, "Storage and lifecycle", "What happens to my data"],
  /*
    BA-126 and BA-164. This row counted our own gaps on the page where a purchase is decided, and
    the count it used was ours: "the thirteen things such a review asks" is §45's internal list,
    not a standard anyone publishes, so quoting it asserted an unverifiable fact and leaked the
    shape of an internal spec. It had also been wrong twice, in both directions, as the trust
    index gained answers.

    It now leads with what is published and names the two open answers instead of arithmetic.
    `lib/trust-page-answers.test.ts` holds this sentence and /trust's lede to the same two
    absences -- the rows a reader can count on that page -- rather than to a shared number, and
    fails if either page reaches for the thirteen again.
  */
  ["Can an enterprise security review approve it?", "The Trust Center provides the public policies, processor record, legal terms, and reporting contacts. Deployment-specific architecture, control evidence, assurance scope, and questionnaire responses are provided through a qualified review. The reviewer makes the approval decision.", "/trust" as Route, "Trust Center", "What a review will find"],
];

/** Keep the visible FAQ and its JSON-LD aligned with the same self-service gate as the cards. */
const SELF_SERVICE_FAQ_ANSWERS: Record<string, string> = {
  "What is ready to use?": "A finished public World is open today. Once your workspace is open, you can evaluate your own files with source-linked Evidence, grounded Ask and signed export. Signing in creates the workspace, and it shows whether it is open. The plan comparison above shows which capabilities each plan includes.",
  "How much setup is required?": `Sign in to create your workspace. Once it is open, a free ${TRIAL_ALLOWANCE.days}-day Evaluation covers up to ${TRIAL_ALLOWANCE.files} files and ${TRIAL_ALLOWANCE.pages} standard pages. No card is needed, and nothing is charged until you choose a plan. The free evaluation includes one read-only API key and one remote MCP connection.`,
  "Can I export?": "Yes. The public sample World is digest-bound. Once your workspace is open, a signed workspace export is included with a World compiled during your free Evaluation.",
};

function purchaseFaqRows(selfService: boolean): typeof PURCHASE_FAQ {
  return PURCHASE_FAQ.map(([question, answer, href, label, group]): [string, string, Route, string, string] => [
    question,
    selfService ? SELF_SERVICE_FAQ_ANSWERS[question] ?? answer : answer,
    href,
    label,
    group,
  ]);
}

/** The order the groups are shown in. Declared rather than derived, because it is an argument. */
const FAQ_GROUPS = ["What it is", "What it costs", "What happens to my data", "What a review will find"] as const;

/** A refusal names its next step. Without one from the hook, it is a conversation about the plan. */
function noticeLink(notice: { tone: NoticeTone; link?: NoticeLink }, planName: string): NoticeLink | undefined {
  if (notice.link || notice.tone !== "alert") return notice.link;
  return { href: `/contact?plan=${encodeURIComponent(planName)}`, label: `Contact us about ${planName}` };
}

export default function PricingPageClient({
  deep,
  initialLiveCheckout,
  initialSelfService,
  header,
  footer,
  gates,
  planCapabilities,
  availability,
  sourceFitAccept,
}: {
  /**
   * Dark-theme stage 2.3: the route's ground, read from its RouteDesign row on the server (a boolean crosses, the manifest does not).
   * Deep: the page is drawn on the deep palette and no longer carries `.paper-product`; the rules it still takes from
   * app/paper-product.css (the plan sheet, the ledger) are re-stated for the deep ground in app/tavonel-pricing.css.
   */
  deep: boolean;
  initialLiveCheckout: boolean;
  initialSelfService: boolean;
  /**
   * The extensions the file picker offers, from `deriveUploadAccept(CAPABILITY_MANIFEST)` on the
   * server. Passed rather than imported so the manifest's internal identifiers do not travel to
   * every browser that reads the price list (the same reason `/sources` hands the table rows).
   */
  sourceFitAccept: readonly string[];
  /**
   * Whether each plan is bought here or requested, decided on the server by `planAvailability` and passed in.
   * Nothing in this module reads the environment, so hydration cannot differ from the markup that was sent.
   */
  availability: PlanAvailabilityByCode;
  /**
   * The V34 header and footer, rendered on the server and passed in: this client module cannot read the
   * commercial flags (BA-232), and the shell's route registry stays out of its bundle.
   */
  header: ReactNode;
  footer: ReactNode;
  /** Read on the server from `lib/activation-policy`, the object /api/status serves verbatim. */
  gates: readonly PurchaseGate[];
  planCapabilities: readonly PlanCapabilityRow[];
}) {
  /*
    Journey A9 (D-08): the checkout hook says whether a sentence is progress or a refusal.

    One-step buy (2026-11-10): the sentence sits in the card of the plan it is about, in the page,
    instead of a toast fixed to the foot of the screen. A refusal always names a next step: the
    hook's own link where it has one, otherwise a conversation about that plan.
  */
  const [notice, setNotice] = useState<{ text: string; tone: NoticeTone; link?: NoticeLink } | null>(null);
  const [noticeOffer, setNoticeOffer] = useState<BillingOfferCode | null>(null);
  const notify = useCallback((text: string, tone: NoticeTone, link?: NoticeLink) => setNotice({ text, tone, link }), []);
  /* The terms dialog, open for this offer. A second terms refusal after an acceptance is a sentence, never the dialog again. */
  const [termsFor, setTermsFor] = useState<BillingOfferCode | null>(null);
  const termsAccepted = useRef(false);
  /* What happened after Paddle reported the payment: pending until the bounded wait reads the plan. */
  const [purchase, setPurchase] = useState<{ offer: BillingOfferCode; outcome: "pending" | "active" | "unconfirmed" } | null>(null);
  const purchaseRef = useRef<HTMLElement | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const [ownerBillingExempt, setOwnerBillingExempt] = useState(false);
  // SD-01: the same `activationPolicy` row the fine print under the grid prints.
  const ownFilesOpen = gates.some((gate) => gate.id === "customerData" && gate.enabled);
  /*
    Whether a real charge is possible, not merely which mode a label says.

    The page used to read `commercialMode` alone, which is one of the three inputs to that
    question; a deployment could report mode "live" with launch approval withheld and this page
    would offer a checkout the API then refused.
  */
  const [liveCheckout, setLiveCheckout] = useState(initialLiveCheckout);
  const [selfServiceFlag, setSelfServiceFlag] = useState(initialSelfService);
  /*
    TRUST-03. `ACCESS_MODE` is a necessary condition for a self-serve evaluation, not a
    sufficient one. While `activationPolicy.customerData` is closed this deployment compiles
    no visitor files at all, so "Start free evaluation" sent a buyer to a sign-in that leads
    nowhere. The page offers the site's one access action instead -- the same action the
    header and the landing page offer, from the same constant.
  */
  const selfService = selfServiceFlag && ownFilesOpen;
  const faqRows = purchaseFaqRows(selfService);
  const PLANS = plansFor(availability, selfService);
  const compareRows = compareRowsFor(PLANS[0].name);
  /*
    G2-032. The prices and the questions on this page, in the markup a search or answer engine reads.

    The site's global JSON-LD is Organization + SoftwareApplication and stops there, on the stated
    ground that a private pilot has no public catalogue. An `Offer` is a statement that a plan can be
    bought, so one is emitted only for a plan the server computed as `purchasable`: a plan that is
    requested is not described to a crawler as a checkout, and the free evaluation and Enterprise
    have no price to cite. The block is built by mapping over the catalog the page already renders, so
    a price change moves the markup instead of leaving a crawler with a stale `Offer`.

    It is emitted from this client component rather than from `app/pricing/page.tsx` because a
    "use client" module's non-component exports are client references in the server bundle, so the
    server component cannot read `PURCHASE_FAQ`. Next server-renders this into the HTML either way.
    It lives inside the component because it needs the server's `availability`; the input is the
    server's data and authored literals, never a request.
  */
  const pricingJsonLd = (purchaseReady: boolean, faqRows: typeof PURCHASE_FAQ) => ({
    "@context": "https://schema.org",
    "@graph": [
      ...(Object.entries(BILLING_OFFERS) as Array<[BillingOfferCode, (typeof BILLING_OFFERS)[BillingOfferCode]]>)
        .filter(([code]) => purchaseReady && availabilityOf(availability, code) === "purchasable")
        .map(([, offer]) => ({
          "@type": "Offer",
          name: offer.label,
          description: offer.description,
          url: "https://tavonel.com/pricing",
          itemOffered: { "@id": "https://tavonel.com/#software" },
          seller: { "@id": "https://tavonel.com/#organization" },
          category: "subscription",
          availability: "https://schema.org/InStock",
          priceSpecification: {
            "@type": "UnitPriceSpecification",
            price: offer.priceUsd,
            priceCurrency: "USD",
            valueAddedTaxIncluded: false,
            unitText: "month",
            billingDuration: 1,
            billingIncrement: 1,
          },
        })),
      {
        "@type": "FAQPage",
        mainEntity: faqRows.map(([question, answer]) => ({
          "@type": "Question",
          name: question,
          acceptedAnswer: { "@type": "Answer", text: answer },
        })),
      },
    ],
  });
  /*
    BA-128. 348 read as leftover test data. The default is now the entry plan's included
    pages, so the control opens on "your plan already covers this" rather than on a figure
    nobody chose.
  */
  /*
    Gap #5 (V-5). One corpus, described the way a buyer holds it, priced and measured at once.

    The control was a single "Processed pages" box, and a page count alone cannot answer the
    question a buyer asks before the price: does this corpus compile here? That answer needs the
    shape -- how many sources, and how long the longest one is -- because every ceiling in this
    deployment is per source or per run, never per month. So the estimator reads the shape and
    derives the volume from it, which also stops the calculator from stating a page total that
    the selection beside it contradicts.

    The defaults multiply to the entry plan's included pages, which is where BA-128 put the
    old single control: the calculator still opens on "your plan already covers this".
  */
  const [sources, setSources] = useState<string>("25");
  const [pagesPerSource, setPagesPerSource] = useState<string>("20");
  /* Empty until the reader types it; once given it replaces the files-times-longest ceiling. */
  const [totalPages, setTotalPages] = useState<string>("");
  /* A number field reports text it cannot parse as "": kept apart so it is not read as "no total". */
  const [totalUnreadable, setTotalUnreadable] = useState(false);
  /* A blank required field is not zero files: `Number("")` would be, so it is passed as not-a-number. */
  const typed = (raw: string) => (raw === "" ? Number.NaN : Number(raw));
  const total = totalUnreadable ? Number.NaN : totalPages === "" ? undefined : Number(totalPages);
  const fit = corpusFit(typed(sources), typed(pagesPerSource), total);
  const settlePurchase = useCallback((wait: EntitlementWaitResult) => {
    setPurchase((current) => current && { ...current, outcome: wait.outcome === "active" ? "active" : "unconfirmed" });
  }, []);
  const checkoutHandlers = useMemo<CheckoutHandlers>(() => ({
    onTermsRequired: (offer) => {
      if (!termsAccepted.current) {
        setTermsFor(offer);
        return;
      }
      notify(
        "Your agreement is recorded. File processing is not open for this workspace yet, so nothing was opened or charged.",
        "alert",
        { href: "/workspace", label: "Open your workspace" },
      );
    },
    onCompleted: (offer) => {
      setNotice(null);
      setPurchase({ offer, outcome: "pending" });
    },
  }), [notify]);
  const { start: startCheckout, busy: billingBusy } = useCheckout(notify, settlePurchase, checkoutHandlers);
  const buy = useCallback((offer: BillingOfferCode) => {
    setNotice(null);
    setNoticeOffer(offer);
    void startCheckout(offer);
  }, [startCheckout]);
  // The terms POST takes the session token the checkout uses; the server reads workspace and user from it.
  const sessionToken = useCallback(async () => {
    const { getSupabaseBrowserClient } = await import("@/lib/supabase-browser");
    const { data } = await getSupabaseBrowserClient()?.auth.getSession() ?? { data: { session: null } };
    return data.session?.access_token ?? null;
  }, []);
  useEffect(() => {
    if (!purchase) return;
    purchaseRef.current?.scrollIntoView({ block: "center" });
    purchaseRef.current?.focus({ preventScroll: true });
  }, [purchase?.offer]); // eslint-disable-line react-hooks/exhaustive-deps -- once per purchase, not per outcome

  /*
    §32 `pricing_plan_viewed`, fired when the grid is actually on screen.

    Firing it on mount would report a plan view for every visitor who lands and leaves, and on
    a phone the cards start well below the fold. One observer, one event, disconnected after it
    fires -- the funnel wants "did they get to the plans", not a scroll trace.
  */
  const plansRef = useRef<HTMLDivElement | null>(null);
  const planCount = PLANS.length;
  useEffect(() => {
    const node = plansRef.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      trackFunnel("pricing_plan_viewed", { plans: String(planCount) });
    }, { threshold: 0.25 });
    observer.observe(node);
    return () => observer.disconnect();
  }, [planCount]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      let session = false;
      const { getSupabaseBrowserClient } = await import("@/lib/supabase-browser");
      const client = getSupabaseBrowserClient();
      if (client && !cancelled) {
        const { data } = await client.auth.getSession();
        session = Boolean(data.session);
        if (!cancelled) setSignedIn(Boolean(data.session));
        if (data.session) {
          try {
            const billing = await fetch("/api/billing/status", {
              cache: "no-store",
              headers: { authorization: `Bearer ${data.session.access_token}` },
            });
            const payload = await billing.json().catch(() => null) as {
              access?: { source?: unknown; billingExempt?: unknown };
            } | null;
            if (!cancelled && billing.ok) {
              setOwnerBillingExempt(payload?.access?.source === "owner" && payload.access.billingExempt === true);
            }
          } catch {
            if (!cancelled) setOwnerBillingExempt(false);
          }
        }
      }
      try {
        const response = await fetch("/api/status/v2", { cache: "no-store" });
        if (!response.ok) throw new Error("status unavailable");
        const status = parsePublicStatusV2(await response.json());
        if (!status) throw new Error("invalid status contract");
        if (!cancelled) {
          setLiveCheckout(status.availableActions.purchasePlan.enabled);
          setSelfServiceFlag(status.availableActions.createAccount.enabled);
        }
      } catch {
        // Fail closed: an unreachable status endpoint must never open checkout or public signup.
        if (!cancelled) {
          setLiveCheckout(false);
          setSelfServiceFlag(false);
        }
      }
      /*
        One-step buy (2026-11-10). A buyer who picked a plan signed out comes back here from sign-in
        as /pricing?checkout=<offer> (`resumeDestination`), and the purchase continues on this page.
        `readOfferParam` admits only a code on the offer list. The parameter is stripped first, so a
        reload or a back-navigation cannot start a second checkout. Signed out, nothing resumes.
      */
      const resume = readOfferParam(window.location.search);
      if (!cancelled && resume && session) {
        const url = new URL(window.location.href);
        url.searchParams.delete("checkout");
        window.history.replaceState(null, "", url.toString());
        trackFunnel("checkout_opened", { offer: resume });
        buy(resume);
      }
    })();
    return () => { cancelled = true; };
    // The mount sequence runs once. `buy` is stable (its handlers are memoized on setters).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /*
    G2-003. Where each plan's action goes, as a URL rather than as a click handler.

    All four controls were `<button type="button">`: not linkable, not openable in a new tab,
    inert with JavaScript disabled and invisible to a crawler, on the one page where the buyer
    decides. They are anchors now, and this function is what fills the `href`.

    The Paddle overlay still exists and still needs a click, so the Developer anchor keeps an
    `onClick` that calls `preventDefault()` and opens it -- but only in the one state where the
    overlay is reachable, which is live checkout with a session. In every other state the href is
    where the click was going to send the visitor anyway: the sign-in that carries the offer, or
    /contact. Nothing about the destination depends on JavaScript having run.
  */
  const planHref = (plan: Plan) => {
    if (plan.kind === "enterprise") return "/contact?plan=Enterprise";
    if (plan.anchor) return `#${plan.anchor}`;
    if (plan.kind === "evaluation") return selfService ? SELF_SERVE_CTA.href : EXPLORE_CTA.href;
    if (ownerBillingExempt && plan.offerCode) return "/workspace";
    if (!plan.offerCode || !liveCheckout) return `/contact?plan=${encodeURIComponent(plan.name)}`;
    return loginUrlForOffer(plan.offerCode);
  };

  /** True only where the Paddle overlay can actually open, which is where the anchor is hijacked. */
  const opensOverlay = (plan: Plan) =>
    Boolean(plan.offerCode) && liveCheckout && signedIn && !ownerBillingExempt;

  return (
    <div className={`page pricing-page${deep ? "" : " paper-product"} ${v34.site}`} data-v34-site="" data-v34-chrome={deep ? "deep" : undefined} data-template="T2">
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLdHtml(pricingJsonLd(initialLiveCheckout, faqRows)) }}
      />
      {/* Conversion pass 2026-11-09: the phone sheet's start action, the same one the Evaluation card offers. */}
      {header}
      <main id="main" className={deep ? v34.deep : undefined}>
        {/*
          WO-UI-A1 (layout only). The H1 and its one-sentence lede are the v34 split hero (no art: left on the container edge, the one H1 role /contact holds) every other v34
          page opens with (components/v34/ui/hero.tsx), instead of the legacy left-aligned .document-title. Same
          words, same figures: the sentence is the one the pricing-context grid used to carry.
        */}
        <Hero
          variant="split"
          surface={deep ? "deep" : "paper"}
          title="Pages and dollars."
          lead={<>
            {selfService ? `Try it free for ${TRIAL_ALLOWANCE.days} days with a Google account, no card needed. ` : ""}
            Paid plans start at ${PERSONAL.priceUsd} a month and include {grouped(PERSONAL.includedPages)} to{" "}
            {grouped(BUSINESS.includedPages)} standard pages.
          </>}
        />
        <section className="scene doc">
          <div className="shell">
            <PricingPlanOverview plans={PLANS.map(plan => ({
              name: plan.name, price: plan.price,
              unit: plan.kind === "evaluation" && !selfService ? "to explore the public World" : plan.unit,
            }))} />
            {purchase ? (
              /*
                One-step buy (2026-11-10). After Paddle reports the payment its overlay is closed and the
                outcome is stated here: pending while the bounded wait reads billing, then active with
                the plan's included pages from the catalog, or still unconfirmed with where to look.
              */
              <section className="notice static pricing-purchase" role="status" ref={purchaseRef} tabIndex={-1} aria-labelledby="pricing-purchase-title">
                <h2 id="pricing-purchase-title">
                  {purchase.outcome === "active" ? `${BILLING_OFFERS[purchase.offer].label} is active.` : "Payment accepted."}
                </h2>
                <p>
                  {purchase.outcome === "active"
                    ? `${BILLING_OFFERS[purchase.offer].includedPages.toLocaleString("en-US")} pages this month.`
                    : purchase.outcome === "pending"
                      ? `${BILLING_OFFERS[purchase.offer].label} turns on when Paddle's signed confirmation reaches us. This page is checking for it now.`
                      : ENTITLEMENT_PENDING_SENTENCE}
                </p>
                <p className="pricing-purchase-actions">
                  <Link className="btn" href={"/workspace" as Route}>Open your workspace</Link>
                  {purchase.outcome === "unconfirmed" ? <Link href={"/workspace/settings/usage" as Route}>Usage &amp; billing</Link> : null}
                </p>
              </section>
            ) : null}
            {termsFor ? (
              <ProcessingTermsDialog
                title="Accept the processing terms"
                lead={`${BILLING_OFFERS[termsFor].label} checkout opens as soon as you accept.`}
                getToken={sessionToken}
                onAccepted={() => {
                  termsAccepted.current = true;
                  setTermsFor(null);
                  buy(termsFor);
                }}
                onClose={() => setTermsFor(null)}
              />
            ) : null}
            <div className="plans" ref={plansRef} data-visual>
              {PLANS.map((plan, index) => (
                <article className={`plan ${pricingPlanDestinationClass}`} id={pricingPlanId(index)} tabIndex={-1} key={plan.name} data-featured={plan.code === "personal" ? 1 : 0}>
                  {/*
                    BQ-027. Four cards, four shared baselines.

                    The cards were a flex column each, so every one of them stacked from its own
                    top and the four titles, prices, bodies and buttons landed wherever their
                    neighbours' content left them -- 32px apart at 1440. They are a subgrid now:
                    `.plans` owns four rows and each card spans them, so the row heights are the
                    tallest card's and each of the four slots below starts on the same line in
                    all four cards. It is four wrappers rather than a `min-height` per part,
                    because a fixed height is a measurement of today's copy.

                    BA-125's tag is gone rather than re-reserved (BQ-028). It said "START HERE"
                    and "TRY IT FREE" on two of four cards, shouted in caps above a heading that
                    already names the plan, and it was the element whose presence on two cards
                    and absence on two was half of the misalignment. The featured plan is still
                    marked -- `data-featured` supplies a blue top rule and its button.

                    BA-131 stands: every card carries a unit under its price, so "$0" and
                    "Custom" line up with the two that have one.
                  */}
                  <div className="plan-head">
                    <h2>{plan.name}</h2>
                    <span className="price">
                      <span>{plan.price.endsWith(" USD") ? plan.price.slice(0, -4) : plan.price}</span>
                      {plan.price.endsWith(" USD") ? <>{" "}<small className="price-currency">USD</small></> : null}
                    </span>
                    <p className="fine price-period">{plan.kind === "evaluation" && !selfService ? "to explore the public World" : plan.unit}</p>
                  </div>
                  {/*
                    SD-01 (G1-001 on this page). The Evaluation card promised "your own files"
                    while `customerData` is closed. The card now reads the same gate the fine
                    print under the grid reads, and describes what the trial reaches today.
                  */}
                  <p className="plan-body">
                    {plan.kind === "evaluation" && !selfService ? EVALUATION_GATED_DESCRIPTION : plan.description}
                  </p>
                  <div className="plan-features">
                    {!ownFilesOpen && plan.kind === "paid" ? (
                      <p className="fine">Ask us about an approved source-processing pilot before your first compile.</p>
                    ) : null}
                    {/* The allowance the plan's line carries each month, from the catalog's `included`. */}
                    {plan.included ? (
                      <p className="fine plan-included">
                        Each month: {grouped(plan.included.pcu)} PCU · {grouped(plan.included.kqu)} KQU · {grouped(plan.included.storageGb)} GB · {grouped(plan.included.seats)} {plan.included.seats === 1 ? "seat" : "seats"}
                      </p>
                    ) : null}
                    <ul>{(plan.kind === "evaluation" && !selfService ? EVALUATION_GATED_FEATURES : plan.features).map((feature) => (
                      <li key={feature}>{!ownFilesOpen && feature === "Compile your own worlds" ? "Own-source compilation requires an approved pilot" : feature}</li>
                    ))}</ul>
                    {/* The plan's allowance is on the card; detailed exclusions remain available on demand. */}
                    {plan.notYetSold.length > 0 ? (
                      <details className="status-fold">
                        <summary>Plan limits</summary>
                        <ul>{plan.notYetSold.map((item) => <li key={item}>{item}: not available today, planned</li>)}</ul>
                      </details>
                    ) : null}
                    {plan.note ? (
                      <p className="fine"><Link href={plan.note.href}>{plan.note.label}</Link></p>
                    ) : null}
                  </div>
                  <div className="plan-action">
                  {/*
                    BA-120. The page where the purchase is decided had no primary action: every
                    plan button was `btn ghost`, so the buy control carried exactly the weight of
                    "Cancellation and refunds" at the foot of the page. The featured plan is filled
                    and the other three stay ghost, and each label says what happens next instead
                    of four plans all saying "Request access".

                    G2-003. It is an anchor now, with the destination in the markup. How a workspace
                    opens is said once, in the note under the grid, not under each button.
                  */}
                  <a
                    className={plan.code === "personal" ? "btn" : "btn ghost"}
                    href={planHref(plan)}
                    aria-disabled={billingBusy !== null && billingBusy === plan.offerCode ? true : undefined}
                    onClick={(event) => {
                      if (billingBusy !== null && billingBusy === plan.offerCode) {
                        event.preventDefault();
                        return;
                      }
                      // The plan name is an enumerated UI state, not customer data.
                      trackFunnel("pricing_start_clicked", { plan: plan.name });
                      if (!opensOverlay(plan) || !plan.offerCode) return;
                      event.preventDefault();
                      buy(plan.offerCode);
                    }}
                  >
                    {ownerBillingExempt && plan.offerCode
                      ? "Open your workspace"
                      : plan.kind === "evaluation"
                      ? selfService ? SELF_SERVE_CTA.label : EXPLORE_CTA.label
                      : plan.kind === "enterprise"
                        ? "Scope an Enterprise pilot"
                        : !plan.offerCode || !liveCheckout
                          ? `Request ${plan.name} access`
                          : billingBusy === plan.offerCode
                            ? "Opening checkout…"
                            // Conversion pass 2026-11-09 (funnel audit fix 2): the label names the purchase and its
                            // catalog price. The note under the plan grid says how a workspace opens.
                            : `Buy ${plan.name} — $${BILLING_OFFERS[plan.offerCode].priceUsd}/month`}
                  </a>
                  {plan.kind === "evaluation" && !selfService ? (
                    <Link className="fine pricing-secondary-link" href="/contact">Discuss your sources</Link>
                  ) : null}
                  {plan.code ? (
                    /*
                      Journey A9 (D-08). Both regions are in the card before any sentence arrives -- a
                      region that mounts together with its text is often not read at all -- and a
                      refusal is announced at once. Empty, they take no space.
                    */
                    (["status", "alert"] as const).map((region) => (
                      <div key={region} role={region}>
                        {notice?.tone === region && noticeOffer === plan.code ? (
                          <p className="notice static pricing-buy-notice">
                            {notice.text}
                            {noticeLink(notice, plan.name) ? <> <Link href={noticeLink(notice, plan.name)!.href as Route}>{noticeLink(notice, plan.name)!.label}</Link></> : null}
                          </p>
                        ) : null}
                      </div>
                    ))
                  ) : null}
                  </div>
                </article>
              ))}
            </div>
            <PricingPlanCompare rows={compareRows} fromName={PERSONAL.label} toName={DEVELOPER.label} />
            {/*
              G2-009 (SD-08). The currency and tax sentence, once, where the four prices are.

              Paddle is the merchant of record and settles in US dollars. No second currency has a
              settlement path here, so none is offered rather than quoted and then not honoured.
            */}
            <p className="fine">
              Every price on this page is in US dollars and excludes tax. Paddle is the merchant of
              record and presents the applicable tax, the renewal terms and the final amount before
              you pay. Paid plans are billed monthly; there is no annual billing option today.
            </p>
            {/*
              How a workspace opens, once, under the plans: the policy's own sentence, open or closed
              (review PR201-R1 B3). It used to sit between the hero and the plans.
            */}
            <div className="pricing-context">
              <aside className="paper-purchase-boundary" aria-label="Before choosing a plan">
                <h2>{selfService ? "Check the scope before choosing a plan" : "Start with the sample. Agree on your evaluation."}</h2>
                {/* Review PR201-R1 B3: open or closed, the policy sentence says how a workspace gets in. */}
                <p data-purchase-gate={ownFilesOpen ? undefined : "customerData"}>{gates.find(gate => gate.id === "customerData")?.reason}</p>
                {/*
                  No plan-scope sentence here: what a plan includes is pricing wording, which is the
                  founder's (CLAUDE.md). The proposed sentence waits in PR #141's "Founder wording
                  approval needed" list; main's Team card keeps "Single-member workspace".
                */}
                <nav className="pricing-utility-links" aria-label="Pricing resources">
                  <Link href="/enterprise#evaluation-scope">Discuss an evaluation</Link>
                  <Link href="/sources">Read processing limits</Link>
                  <Link href="/status">Check current availability</Link>
                </nav>
              </aside>
            </div>
            {/*
              G2-007. The rows on which the paid plans differ, open below the plan grid rather than inside the
              details fold: it is the one place the four plans are read side by side, including which are
              bought online and which are requested. The entitlement table, whose cells mostly agree,
              stays in the fold.
            */}
            <span id="credits" />
            <h3 id="plan-differences-title" className="plan-differences-title">What changes from plan to plan</h3>
            <div className="table-scroll">
            <table className={`docs-table plan-differences ${tableStyles.rowHeader}`} aria-labelledby="plan-differences-title">
              <thead>
                <tr>
                  <th scope="col">&nbsp;</th>
                  {CURRENT_CODES.map((code) => <th scope="col" key={code}>{BILLING_OFFERS[code].label}</th>)}
                </tr>
              </thead>
              <tbody>
                {planDifferences(availability, liveCheckout).map(([label, ...cells]) => (
                  <tr key={label}>
                    <th scope="row">{label}</th>
                    {cells.map((cell, index) => (
                      <td key={CURRENT_CODES[index]} data-label={BILLING_OFFERS[CURRENT_CODES[index]!].label}>{cell}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
            <p className="fine">
              Those are the plan differences. Beyond them, every paid plan includes compiling,
              evidence, Ask, signed export, API and MCP access, reviewing a candidate,
              activating a World and rolling one back, under the same limits. The capability table
              under Plan limits and capability details compares those plan entitlements.
              {ownFilesOpen ? null : " It does not open a closed customer-data gate."}
            </p>
            <details className="status-fold pricing-depth" id="plan-details">
              <summary>Plan limits and capability details</summary>
            <section className="pricing-details" aria-labelledby="pricing-details-title">
              <h2 id="pricing-details-title">How your plan works</h2>
            <div className="tiles pricing-glance">
              {glanceRows(planCapabilities, selfService).map(([title, body]) => (
                <article className="tile" key={title}>
                  <h3>{title}</h3>
                  <p>{body}</p>
                </article>
              ))}
              {/*
                BA-119(b). The promotion gate, sold as the feature it is, in the same grid as the
                rest of what a plan does. The string is still `activationPolicy`'s, so a gate that
                ever opens stops printing here by itself.
              */}
              {gates.filter((gate) => gate.id === "candidatePromotion" && !gate.enabled).map((gate) => (
                <article className="tile" key={gate.id} data-purchase-gate={gate.id}>
                  <h3>{gate.lead}</h3>
                  <p>{gate.reason} Nothing reaches an active World without a person, on any plan.</p>
                </article>
              ))}
            </div>
            {/*
              G2-008. The ceilings a buyer has to know before they buy, and the three they will
              ask about that do not exist. Written as a list rather than a fourth column because
              none of them varies by plan.
            */}
            <h3 id="pricing-limits-title">Limits, and what is not capped</h3>
            <div className="tiles">
              {LIMITS.map(([label, value]) => (
                <article className="tile" key={label}>
                  <h4>{label}</h4>
                  <p>{value}</p>
                </article>
              ))}
            </div>
            <p className="fine">
              The first three are enforced by the reading chain itself and are the same figures{" "}
              <Link href={"/sources" as Route}>Sources</Link> publishes and a refusal quotes back
              at you. The last three are absences: where this page says a limit is not set, nothing
              has established one, and that is not a promise of an unlimited allowance.
            </p>
            {/*
              Masterplan §0-2 #2. The ceiling above is a sentence until a reader can measure
              their own file against it, and the first place that used to happen was after they
              paid, in the workspace. This panel answers the question on the page where the money
              decision is made: the file is read in the browser (pdf.js page tree), nothing is
              uploaded, and a refusal says which ceiling it missed. The two funnel events it
              fires are what make the rejection rate countable.
            */}
            <h4 id="pricing-file-fit-title">Check your own files before you pay</h4>
            <p>
              Choose the files you intend to compile. Each one is measured against the ceiling
              above in this browser — the PDF&apos;s page tree is read locally, no byte of the
              file is uploaded and no account is needed.
            </p>
            <SourceFitCheck accept={sourceFitAccept} />
            {/*
              G2-010. Standard and complex, defined rather than assumed.

              "Complex pages are escalated only when a page needs it" was circular on a page whose
              entire price depends on which of the two a page is. What follows is the mechanism
              rather than a taxonomy, because the mechanism is what exists: `lib/usage-pricing.ts`
              defines a standard and a maximum unit count per page. The reservation before a run is
              the standard count, the maximum is the approved cap, and
              `settle_foundation_compute_v4` charges the pages read within it. No rule anywhere in this
              repository classifies a page in advance, and no measurement here says what share of
              a corpus escalates -- so neither is claimed.
            */}
            <h3 id="page-classes-title">What makes a page complex</h3>
            <div className="tiles">
              <article className="tile">
                <h4>Standard page</h4>
                <p>
                  A page the reader gets through in the standard time: a digital PDF page, a
                  converted document or slide, a clean single-column scan of ordinary type. It uses
                  one standard page of your allowance, and most pages are this.
                </p>
              </article>
              <article className="tile">
                <h4>Complex page</h4>
                <p>
                  A page that takes the same reader longer: a skewed, noisy or low-contrast scan, a
                  tightly packed multi-column layout, a page that is mostly drawing or photograph.
                  It uses more of your allowance than a standard page and never more than{" "}
                  {COMPLEX_PAGE_MAX_STANDARD_PAGES} standard pages.
                </p>
              </article>
              <article className="tile">
                <h4>Who decides, and when</h4>
                <p>
                  Nobody decides in advance. Before a run starts, one standard page is set aside from your
                  allowance for each page, and the run is then settled on the pages actually read. The
                  maximum you approve counts every page at {COMPLEX_PAGE_MAX_STANDARD_PAGES} standard pages,
                  and a run is never charged more than that.
                </p>
              </article>
              <article className="tile">
                <h4>How many escalate</h4>
                <p>
                  The share depends on your documents. Preflight shows the maximum for your own files
                  before you commit, so the decision uses your documents rather than a generic
                  average.
                </p>
              </article>
            </div>
            {/*
              Audit P05 / M04. Which plan reaches which capability, answered by the function the
              API calls rather than by a sentence about it. Every cell is
              `billingProductDecision(plan, level)` from the server component, and the level on
              each row is read from the route that enforces it.
            */}
            <h3 id="plan-capability-title">What each plan includes once access is enabled</h3>
            <div className="table-scroll">
            <table className={`docs-table ${tableStyles.rowHeader}`} aria-labelledby="plan-capability-title">
              <thead>
                <tr>
                  <th scope="col">Capability</th>
                  {planCapabilities[0]?.plans.map((plan) => (
                    <th scope="col" key={plan.label}>{plan.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {/*
                  BA-124. One table was speaking three vocabularies: "Yes", "No", and the sentence
                  "Scoped in the pilot" repeated down all six Enterprise cells. The Yes/No column
                  is now a glyph pair with an accessible name, and the Enterprise column says the
                  one thing it has to say once, under the table.

                  "No" was also the same blue as the capability text, so a cell that denies a
                  capability read as a link to it.
                */}
                {planCapabilities.map((row) => (
                  <tr key={row.capability}>
                    <th scope="row">{row.capability}</th>
                    {row.plans.map((plan) => (
                      <td
                        key={plan.label}
                        data-label={plan.label}
                        data-state={plan.state}
                        aria-label={PLAN_FEATURE_STATE_NAME[plan.state]}
                      >
                        {PLAN_FEATURE_STATE_LABEL[plan.state]}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
            {/*
              G2-035. Two consecutive paragraphs carried the same sentence twice, differing in one
              word -- the evaluation reached "the Developer rows", then "the Developer columns".
              One paragraph, said once.
            */}
            <p className="fine">
              This table compares plan entitlements, not what a new visitor can start today.
              {!ownFilesOpen ? " While source processing is closed, a tick does not open uploads or compilation. Request an approved pilot first." : null}
              {" "}A row marked Planned is a capability the plan names in its own catalog entry as not
              sold yet. It is not billed, not enabled by buying the plan, and not a date. A row
              marked Not sold is not part of that plan at all. Only a capability the plan&apos;s
              authorization check admits carries a tick. Every row is answered for the workspace owner, the role a
              buyer of any plan holds in their own workspace. {selfService
                ? `The free evaluation reaches ${PERSONAL.label} capabilities inside its file and page limits, including activating its one World, asking it questions, one read-only API key and one remote MCP connection. A second World and rollback need a paid plan, which is why it has no column here.`
                : "An evaluation of your own sources is arranged with us while self-service intake is closed."}
              {" "}An Enterprise scope is agreed in the conversation rather than compared against
              these plans. Nothing an Ask answer returns is invented for it: every answer names the
              retrieval path it took, and{" "}
              <Link href={"/docs/ask" as Route}>the Ask reference</Link> states which paths exist
              and what each one reads.
            </p>
            {/*
              Audit P03. Five volumes, derived from the catalog's included pages and read through the
              same `monthlyTotalUsd` the estimator uses. No figure below is typed.
            */}
            <h3 id="pricing-scenarios-title">What these volumes cost</h3>
            <div className="table-scroll">
            <table className={`docs-table ${tableStyles.rowHeader}`} aria-labelledby="pricing-scenarios-title">
              <thead>
                <tr>
                  <th scope="col">Pages read in a month</th>
                  {CURRENT_CODES.map((code) => <th scope="col" key={code}>{BILLING_OFFERS[code].label}</th>)}
                </tr>
              </thead>
              <tbody>
                {SCENARIOS.map((scenario) => (
                  <tr key={scenario.pages}>
                    <th scope="row">{grouped(scenario.pages)}</th>
                    {scenario.totals.map((total, index) => (
                      <td key={CURRENT_CODES[index]} data-label={BILLING_OFFERS[CURRENT_CODES[index]!].label}>{totalOrArranged(total)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
            <p className="fine">
              The subscription covers every page up to the plan&apos;s included pages. A volume
              past them is arranged with us. A page is counted when a source is admitted for
              reading, so re-asking, searching and recompiling sources already read do not appear
              in this table. Every figure is in US dollars, excluding tax.
            </p>
            {/*
              CAT-D3. The V22 meter rates, read from `METER_RATES_USD`, with the one action every paid line
              has today: Request access. Plans stop at their monthly allowance, so nothing here is a buy
              control. Automation runs, curated Worlds and the marketplace fee are not products and have no row.
              WO-CAT-2 N4: KQU is defined in its own row, one of the two places a not_sold meter may be named. N6: a
              meter is not a plan, so its Request access link carries no `plan` and goes to the contact page as is.
              WO-REL-4 (lead decision C3): the storage and extra-seat rows are gone. Nothing measures GB-months, and a
              second person cannot be added to a workspace today, so neither rate has a meter behind it.
            */}
            <h3 id="pricing-overage-title">Arranged capacity past an allowance</h3>
            <div className="table-scroll">
            <table className={`docs-table ${tableStyles.rowHeader}`} aria-labelledby="pricing-overage-title">
              <thead>
                <tr>
                  <th scope="col">Meter</th>
                  <th scope="col">Rate, USD</th>
                  <th scope="col">How to get it</th>
                </tr>
              </thead>
              <tbody>
                {([
                  ["PCU", `${rate(METER_RATES_USD.pcu)} / unit`, null],
                  ["KQU", `${rate(METER_RATES_USD.kqu)} / unit`, "One KQU covers one answered Ask or search request. Failed or refused requests use no KQU."],
                ] as const).map(([meter, price, definition]) => (
                  <tr key={meter}>
                    <th scope="row">
                      {meter}
                      {definition ? <><br /><span className="fine">{definition}</span></> : null}
                    </th>
                    <td data-label="Rate, USD">{price}</td>
                    <td data-label="How to get it">
                      <Link href={ACCESS_CTA.href as Route}>{ACCESS_CTA.label}</Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
            <p className="fine">
              Plans stop at their monthly allowance. Capacity past an allowance is arranged with us.
            </p>
            </section>
            </details>
            <section className="usage-estimator" aria-labelledby="usage-estimator-title" data-visual>
              <div>
                {/* G2-042. The widget states its own currency and tax basis: a reader who scrolls
                    straight to the calculator never passes the sentence under the plan grid. */}
                <h3 id="usage-estimator-title">What will this run cost?</h3>
                <p className="fine">All figures in US dollars, excluding tax.</p>
                <div className="usage-estimator-inputs">
                  <Stepper id="pricing-sources" label="Number of files" max={CORPUS_MAX_DOCUMENTS * 2} value={sources} onChange={setSources} />
                  <Stepper id="pricing-pages" label="Pages in the longest file" max={PROCESSING_CEILING.maxSourcePages * 2} value={pagesPerSource} onChange={setPagesPerSource} />
                  <p>
                    <label htmlFor="pricing-total-pages">Total pages, if you know it</label>
                    <span className="usage-stepper">
                      <input id="pricing-total-pages" type="number" inputMode="numeric" min="1" step="1" placeholder="Optional" value={totalPages} onChange={(event) => setTotalPages(event.target.value)} onInput={(event) => setTotalUnreadable(event.currentTarget.validity.badInput)} onBlur={(event) => setTotalUnreadable(event.currentTarget.validity.badInput)} />
                    </span>
                  </p>
                </div>
              </div>
              <p className="usage-estimator-recommend" role="status">
                {recommendationText(fit, { freeEvaluation: selfService })}
                <span className="fine" style={{ display: "block", marginTop: 8 }}>{COMPILE_PARTS_NOTE}</span>
              </p>
              {/*
                Gap #5. What the selection above meets before it meets a price.

                Every row states the ceiling it is measured against and says on which plans that
                ceiling holds, which on this deployment is all of them. A reader who came looking
                for the plan that lifts the per-source page ceiling reads here that there is not one,
                instead of buying and finding out.
              */}
              <dl className="usage-estimator-fit" aria-label="How this corpus meets the compile ceilings">
                {fit.rows.map((row) => (
                  <div key={row.id} data-fit={row.state}>
                    <dt>
                      <span aria-hidden="true">{LIMIT_STATE_GLYPH[row.state]}</span>
                      {row.label}
                      <small>{LIMIT_STATE_LABEL[row.state]}</small>
                    </dt>
                    <dd>{row.value}<small>{row.ceiling}</small></dd>
                  </div>
                ))}
              </dl>
            </section>
            <details className="status-fold">
              <summary>How usage is measured</summary>
              <p>
                Usage is measured in pages. A PDF page is a page, one image is one page, and a slide
                is a page-equivalent.
              </p>
              <p>
                Preflight shows an estimate before you commit. A file that declares no page
                count of its own is listed with its pages marked as not counted yet rather than
                with a number derived from its size. The billed count is confirmed once the
                documents have been read, and never exceeds the maximum you were shown.
              </p>
            </details>
            {/*
              G2-001 (SD-03). What used to be a one-page PDF, as a section of the page it was
              linked from. `/enterprise` is another lane's file; the content lives here, where the
              prices are, and that page is offered the same block as a cross-lane request.
            */}
            <section id="enterprise-pricing" aria-labelledby="enterprise-pricing-title">
              <h2 id="enterprise-pricing-title">Enterprise</h2>
              <p className="lede">
                Scope a larger corpus with us. We will review the source mix, deployment needs,
                onboarding, and support, then send a written quote in US dollars, excluding tax.
              </p>
              <div className="actions">
                <Link className="btn" href="/contact?plan=Enterprise">Scope an Enterprise pilot</Link>
                <Link className="btn ghost" href={"/trust" as Route}>Review public trust resources</Link>
              </div>
              <details className="status-fold pricing-depth">
                <summary>How the quote is built</summary>
                <p>
                  The quote is built from your page volume and source mix, starting from the
                  published plans above. The final scope is agreed in writing before processing.
                </p>
                <h3 id="enterprise-variables-title">What moves the quote</h3>
                <ul aria-labelledby="enterprise-variables-title">
                  {ENTERPRISE_VARIABLES.map((item) => <li key={item}>{item}</li>)}
                </ul>
                <h3 id="enterprise-needs-title">What we need to write one</h3>
                <ul aria-labelledby="enterprise-needs-title">
                  {ENTERPRISE_QUOTE_NEEDS.map((item) => <li key={item}>{item}</li>)}
                </ul>
                <h3 id="enterprise-absent-title">What an Enterprise scope does not include today</h3>
                <ul aria-labelledby="enterprise-absent-title">
                  {ENTERPRISE_NOT_INCLUDED.map((item) => <li key={item}>{item}</li>)}
                </ul>
              </details>
            </section>
            <details className="status-fold pricing-depth" id="pricing-faq">
              <summary id="pricing-faq-title">Questions before you buy</summary>
              <section aria-labelledby="pricing-faq-title">
              {FAQ_GROUPS.map((group) => (
                <div key={group}>
                  <h3>{group}</h3>
                  <div className="pricing-faq">
                    {faqRows.filter(([,,,, rowGroup]) => rowGroup === group).map(([question, answer, href, label]) => (
                      <details className="status-fold" key={question}>
                        <summary>{question}</summary>
                        <p>{answer}</p>
                        <p className="fine"><Link href={href}>{label}</Link></p>
                      </details>
                    ))}
                  </div>
                </div>
              ))}
              </section>
            </details>

            {/*
              §12.4. The four questions that stop a purchase, each pointed at the page that
              answers it rather than at a sales conversation. "Refunds" is the cancellation and
              refund terms page.
            */}
            {/*
              BQ-110. Five ghost buttons in a row is five equal-weight controls and no decision.

              They are not actions -- none of them buys, starts or cancels anything; each is a
              page that answers one of the four questions that stop a purchase. So they read as
              what they are: a sentence of links in fine print. The page's actual primary control
              is the plan button, four rows above, and it stops competing with five neighbours
              that look exactly like it.
            */}
            <p className="fine">
              Before you buy: <Link href="/security">where your documents go</Link> ·{" "}
              <Link href={"/privacy" as Route}>how data is handled</Link> ·{" "}
              <Link href={"/sources" as Route}>what we can read</Link> ·{" "}
              <Link href="/evidence">how evidence is bound</Link> ·{" "}
              <Link href={"/refunds" as Route}>cancellation and refunds</Link>.
            </p>
          </div>
        </section>
      </main>
      {footer}
    </div>
  );
}
