import { PROCESSING_UNIT_USD, quoteCompilePages, quoteIntakeFile } from "../usage-pricing";
import { digestOf } from "./digest";
import type { LargeIntakePlan, PlannedFile } from "./plan";

/*
  WO-LI-1: the quote and the approval check for a planned large intake.

  Pure: no I/O, no clock of its own. Every credit figure comes from `quoteIntakeFile` and
  `quoteCompilePages` in lib/usage-pricing.ts, the functions the existing quote route runs, so no
  price, rate or constant is typed here (`PROCESSING_UNIT_USD` is only read, to show cents). Nothing here touches the price book.

  What it promises, and no more:
  - Pages that were counted are quoted at the count. A PDF whose pages nobody could count exactly is not
    quoted at all (review LI-1 r3): it is listed under `refused` with code NEEDS_WORKER_COUNT, and
    `verifyLargeApproval` refuses the whole plan until a trusted count has made a new plan and a new quote.
    (A non-PDF with no declared count is still quoted at the processing ceiling, quoteIntakeFile's own rule.)
  - The amount held for an item is its MAXIMUM credits. The customer's spend is bounded by what they
    approve; settlement (existing, unchanged) charges observed pages at the standard or maximum rate.
  - Never auto-overage. Items are covered in order while their maximum credits fit the credits the
    workspace has left and the customer's own envelope; the first item that does not fit and every
    one after it is HELD, and approving a held item is refused (`NEEDS_ALLOWANCE` / `ENVELOPE_EXCEEDED`).
    Overage is not billed anywhere today, so there is no path that spends past the allowance.
  - Partial approval is a statement the customer can act on: approve the covered subset, upgrade,
    raise their own limit, or leave the rest out. Top-up is reported as not available.
  - Nothing is reserved by this module. A reservation is made later, per batch, by the existing
    approval function; this quote is advisory until the server's own re-check at approval.
*/

export const LARGE_QUOTE_SCHEMA = "tavonel.large_intake.quote.v1" as const;
/** How long a quote may be acted on, counted from the SERVER's issue time. An uncalibrated start value. */
export const LARGE_QUOTE_TTL_MS = 15 * 60 * 1000;

export type QuoteOrder = "smaller_first" | "listed";
export const QUOTE_ORDERS: readonly QuoteOrder[] = ["smaller_first", "listed"];

export type Allowance = {
  /** Credits the workspace can still spend at this moment. Never inflated by overage. */
  readonly creditsLeft: number;
  /** The customer's own hard limit for this run, in credits; null where they set none. */
  readonly envelopeCredits: number | null;
  readonly billingHold: boolean;
  readonly upgradeUrl: string | null;
};

export type LimitedBy = "allowance" | "envelope" | "billing_hold";
export type QuoteItem = {
  readonly id: string;
  readonly disposition: "ready" | "needs_splitter";
  readonly pageBasis: "measured" | "declared" | "unknown";
  /** The pages the quote counts: the count, or the upper bound when there is none. */
  readonly reservedPages: number;
  readonly reservedCredits: number;
  readonly maximumCredits: number;
  readonly state: "covered" | "held";
};

export type PartialOption =
  | { readonly kind: "approve_subset"; readonly items: number; readonly pages: number; readonly maximumCredits: number }
  | { readonly kind: "upgrade"; readonly url: string }
  | { readonly kind: "top_up"; readonly available: false; readonly reason: "not_available_yet" }
  | { readonly kind: "raise_limits" }
  | { readonly kind: "skip"; readonly heldItems: number };

export type QuoteRefusalCode = "INTAKE_QUOTE_INVALID" | "SOURCE_EXCEEDS_PROCESSING_CEILING" | "PAGES_NOT_QUOTABLE" | "NEEDS_WORKER_COUNT";

export type LargeIntakeQuote = {
  readonly schema: typeof LARGE_QUOTE_SCHEMA;
  readonly pricingFingerprint: string;
  readonly planDigest: string;
  readonly order: QuoteOrder;
  readonly allowance: Allowance;
  readonly items: readonly QuoteItem[];
  /** Planned-but-not-priced items: the plan refused them, pricing did, or they wait for a worker count (code NEEDS_WORKER_COUNT). */
  readonly refused: readonly { readonly id: string; readonly code: string }[];
  readonly totals: {
    readonly pages: number;
    readonly reservedCredits: number;
    readonly maximumCredits: number;
    readonly estimatedUsdCents: number;
    readonly maximumUsdCents: number;
  };
  readonly fit: {
    readonly coveredIds: readonly string[];
    readonly heldIds: readonly string[];
    readonly limitedBy: LimitedBy | null;
    readonly coveredMaximumCredits: number;
    /** What the held items would need on top of what is covered: the exact shortfall to name to the customer. */
    readonly heldMaximumCredits: number;
  };
  readonly options: readonly PartialOption[];
  readonly digest: string;
};

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const cents = (credits: number) => Math.round(credits * PROCESSING_UNIT_USD * 100);

type Priced = { file: PlannedFile; item: Omit<QuoteItem, "state"> };

function price(file: PlannedFile): { ok: true; priced: Priced } | { ok: false; code: QuoteRefusalCode } {
  if (file.disposition === "refused") return { ok: false, code: "PAGES_NOT_QUOTABLE" };
  // A PDF nobody could count exactly gets no price: not from its size, not from a ceiling. The worker counts it first.
  if (file.disposition === "needs_worker_count") return { ok: false, code: "NEEDS_WORKER_COUNT" };
  if (file.disposition === "needs_splitter") {
    const pages = file.pages?.basis === "server_probe_advisory" ? file.pages.pages : null;
    const quote = pages === null ? null : quoteCompilePages(pages);
    if (!quote || pages === null) return { ok: false, code: "INTAKE_QUOTE_INVALID" };
    return {
      ok: true,
      priced: {
        file,
        item: {
          id: file.id, disposition: "needs_splitter", pageBasis: "measured", reservedPages: pages,
          reservedCredits: quote.standardUnits, maximumCredits: quote.maximumUnits,
        },
      },
    };
  }
  const quoted = quoteIntakeFile({
    bytes: file.bytes,
    mimeType: (file.mime ?? "").toLowerCase(),
    claimedPages: file.quoteClaim.claimedPages,
    claimedBasis: file.quoteClaim.claimedBasis,
  });
  if (!quoted.ok) return { ok: false, code: quoted.code };
  return {
    ok: true,
    priced: {
      file,
      item: {
        id: file.id, disposition: "ready", pageBasis: quoted.quote.pageBasis, reservedPages: quoted.quote.approvedMaxPages,
        reservedCredits: quoted.quote.reservedCredits, maximumCredits: quoted.quote.maximumCredits,
      },
    },
  };
}

export function validAllowance(allowance: Allowance): boolean {
  return isCount(allowance.creditsLeft)
    && (allowance.envelopeCredits === null || isCount(allowance.envelopeCredits))
    && typeof allowance.billingHold === "boolean";
}

export function quoteLargeIntake(input: {
  plan: LargeIntakePlan;
  allowance: Allowance;
  pricingFingerprint: string;
  order?: QuoteOrder;
}): { ok: true; quote: LargeIntakeQuote } | { ok: false; code: "INPUT_INVALID"; reason: string } {
  const { plan, allowance } = input;
  const order = input.order ?? "smaller_first";
  if (!QUOTE_ORDERS.includes(order)) return { ok: false, code: "INPUT_INVALID", reason: "order_invalid" };
  if (!validAllowance(allowance)) return { ok: false, code: "INPUT_INVALID", reason: "allowance_invalid" };
  if (!input.pricingFingerprint) return { ok: false, code: "INPUT_INVALID", reason: "pricing_fingerprint_missing" };

  const refused: { id: string; code: string }[] = [];
  const priced: Priced[] = [];
  for (const file of plan.files) {
    const result = price(file);
    if (result.ok) priced.push(result.priced);
    else refused.push({ id: file.id, code: file.refusal?.code ?? result.code });
  }

  const sorted = order === "listed" ? priced : [...priced].sort((a, b) =>
    a.item.reservedPages - b.item.reservedPages || (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0));
  const envelope = allowance.envelopeCredits;
  let limitedBy: LimitedBy | null = allowance.billingHold ? "billing_hold" : null;
  let used = 0;
  const items: QuoteItem[] = [];
  for (const { item } of sorted) {
    if (limitedBy === null) {
      if (used + item.maximumCredits > allowance.creditsLeft) limitedBy = "allowance";
      else if (envelope !== null && used + item.maximumCredits > envelope) limitedBy = "envelope";
    }
    if (limitedBy === null) used += item.maximumCredits;
    items.push({ ...item, state: limitedBy === null ? "covered" : "held" });
  }
  const covered = items.filter((item) => item.state === "covered");
  const held = items.filter((item) => item.state === "held");
  const sum = (list: readonly QuoteItem[], key: "reservedPages" | "reservedCredits" | "maximumCredits") => list.reduce((total, item) => total + item[key], 0);

  const options: PartialOption[] = [];
  if (held.length > 0) {
    if (covered.length > 0) options.push({ kind: "approve_subset", items: covered.length, pages: sum(covered, "reservedPages"), maximumCredits: sum(covered, "maximumCredits") });
    if (limitedBy === "envelope") options.push({ kind: "raise_limits" });
    else {
      options.push({ kind: "top_up", available: false, reason: "not_available_yet" });
      if (allowance.upgradeUrl) options.push({ kind: "upgrade", url: allowance.upgradeUrl });
    }
    options.push({ kind: "skip", heldItems: held.length });
  }

  const body = {
    schema: LARGE_QUOTE_SCHEMA,
    pricingFingerprint: input.pricingFingerprint,
    planDigest: plan.digest,
    order,
    allowance,
    items,
    refused: refused.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    totals: {
      pages: sum(items, "reservedPages"),
      reservedCredits: sum(items, "reservedCredits"),
      maximumCredits: sum(items, "maximumCredits"),
      estimatedUsdCents: cents(sum(items, "reservedCredits")),
      maximumUsdCents: cents(sum(items, "maximumCredits")),
    },
    fit: {
      coveredIds: covered.map((item) => item.id),
      heldIds: held.map((item) => item.id),
      limitedBy,
      coveredMaximumCredits: sum(covered, "maximumCredits"),
      heldMaximumCredits: sum(held, "maximumCredits"),
    },
    options,
  };
  return { ok: true, quote: { ...body, digest: digestOf(body) } };
}

// ---- approval ---------------------------------------------------------------------------------------------------

export type ApprovalRefusalCode =
  | "INPUT_INVALID"
  | "QUOTE_STALE"
  | "QUOTE_DIGEST_MISMATCH"
  | "BILLING_HOLD"
  | "NEEDS_ALLOWANCE"
  | "ENVELOPE_EXCEEDED"
  | "PLAN_HAS_REFUSED_ITEM"
  | "PLAN_HAS_UNCOUNTED_ITEM"
  | "ITEM_NOT_IN_QUOTE"
  | "ITEM_REFUSED";

export type ApprovalMode = { readonly mode: "all" } | { readonly mode: "subset"; readonly itemIds: readonly string[] };

/**
 * What the server checks before it records an approval. The quote is the one the SERVER stored when it
 * issued it, with the server's own issue time; the only thing read from the caller is the digest it
 * saw and which items it wants, and neither is believed beyond being compared with the stored quote.
 * Order: the issue window, the digest, the price, the credits, then what is being approved.
 */
export function verifyLargeApproval(input: {
  quote: LargeIntakeQuote;
  issuedAtMs: number;
  nowMs: number;
  presentedDigest: string;
  currentPricingFingerprint: string;
  current: Allowance;
  approve: ApprovalMode;
}): { ok: true; approvedIds: readonly string[]; heldIds: readonly string[]; approvedMaximumCredits: number } | { ok: false; code: ApprovalRefusalCode; reason: string } {
  const { quote } = input;
  const fail = (code: ApprovalRefusalCode, reason: string) => ({ ok: false as const, code, reason });
  if (!Number.isFinite(input.nowMs) || !Number.isFinite(input.issuedAtMs) || !validAllowance(input.current)) return fail("INPUT_INVALID", "verifier_input_invalid");
  if (input.nowMs < input.issuedAtMs) return fail("QUOTE_STALE", "issued_in_future");
  if (input.nowMs >= input.issuedAtMs + LARGE_QUOTE_TTL_MS) return fail("QUOTE_STALE", "expired");
  if (input.presentedDigest !== quote.digest) return fail("QUOTE_DIGEST_MISMATCH", "digest_mismatch");
  if (input.currentPricingFingerprint !== quote.pricingFingerprint) return fail("QUOTE_STALE", "pricing_changed");
  if (input.current.billingHold) return fail("BILLING_HOLD", "billing_hold");

  // Nothing in a plan that holds a PDF nobody has counted exactly can be approved, the rest included: the customer
  // approves one exact quote for the whole plan, and that quote does not exist until the worker's count does.
  if (quote.refused.some((entry) => entry.code === "NEEDS_WORKER_COUNT")) return fail("PLAN_HAS_UNCOUNTED_ITEM", "plan_has_uncounted_item");

  const covered = new Set(quote.fit.coveredIds);
  const known = new Set(quote.items.map((item) => item.id));
  const refusedIds = new Set(quote.refused.map((entry) => entry.id));
  let chosen: readonly string[];
  if (input.approve.mode === "all") {
    if (quote.refused.length > 0) return fail("PLAN_HAS_REFUSED_ITEM", "plan_has_refused_item");
    if (quote.fit.heldIds.length > 0) return fail(quote.fit.limitedBy === "envelope" ? "ENVELOPE_EXCEEDED" : "NEEDS_ALLOWANCE", "plan_exceeds_allowance");
    chosen = quote.fit.coveredIds;
  } else {
    const ids = new Set(input.approve.itemIds);
    if (ids.size === 0 || ids.size !== input.approve.itemIds.length) return fail("INPUT_INVALID", "selection_invalid");
    for (const id of [...ids].sort()) {
      if (refusedIds.has(id)) return fail("ITEM_REFUSED", "item_refused");
      if (!known.has(id)) return fail("ITEM_NOT_IN_QUOTE", "unknown_item");
      if (!covered.has(id)) return fail(quote.fit.limitedBy === "envelope" ? "ENVELOPE_EXCEEDED" : "NEEDS_ALLOWANCE", "item_exceeds_allowance");
    }
    chosen = quote.fit.coveredIds.filter((id) => ids.has(id));
  }
  if (chosen.length === 0) return fail("INPUT_INVALID", "nothing_to_approve");
  const approvedMaximumCredits = quote.items.filter((item) => chosen.includes(item.id)).reduce((total, item) => total + item.maximumCredits, 0);
  // The allowance may have shrunk since the quote (another run spent it). It may not be spent past.
  if (approvedMaximumCredits > input.current.creditsLeft) return fail("NEEDS_ALLOWANCE", "allowance_shrank");
  if (quote.allowance.envelopeCredits !== null && approvedMaximumCredits > quote.allowance.envelopeCredits) return fail("ENVELOPE_EXCEEDED", "envelope");
  return {
    ok: true,
    approvedIds: chosen,
    heldIds: quote.items.filter((item) => !chosen.includes(item.id)).map((item) => item.id),
    approvedMaximumCredits,
  };
}

