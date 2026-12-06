/*
  WO-CN-04 — the plan quote: per route, pages, credits and USD before any spend; what fits the allowance now, what does not,
  and what a person can do about the rest. Pure: no I/O, no clock of its own, no network.

  Nothing here sets or computes a price. Every figure comes from `quoteIntakeFile` (lib/usage-pricing.ts), the function the
  server's own quote route runs, so the number shown is the number the approval will compute. The allowance snapshot and the
  pricing fingerprint are inputs; the server's re-quote at approval is the only one that binds. This module prepares the
  statement and refuses to let an approval go past it.

  Rules the code keeps:
  - Never auto-overage. A plan that does not fit is split into "covered now" and "needs more"; approving the part that does
    not fit is refused (`NEEDS_ALLOWANCE`, or `ENVELOPE_EXCEEDED` when the person's own limit is the edge).
  - A page count nobody has measured is quoted at the processing ceiling, and says so.
  - A route is a decision per document; the text never calls the cloud route a downgrade, and never names a plan or a price book.
  - The quote carries counts and opaque item ids. File names and paths are not an input.

  Refusal `code`s are CONNECT_ERRORS keys (lib/connect/error-codes.ts); the sentence for a code is `CONNECT_ERRORS[code]`, filled by
  the screen. This module returns the code and a machine `reason`.

  Trust: approval never believes the object it is verifying. The server keeps the digest and the issue time it got when it made the
  quote (`issuedRecord`), passes them back with a clock it trusts, and the quote is rebuilt from the plan and compared byte for byte.
  Expiry is the issue time plus a constant here; the quote's own `quotedAt` and `expiresAt` are display fields and are never read.

  The verifier is stateless, so single use is the integrator's job: consume each issued record once, atomically (a unique key on the
  digest, or compare-and-set on the plan row), in the same transaction that creates the approval. `consumeIssuedRecord` is the pure
  contract for that step and what its test pins; it persists nothing. Without it, an approved quote could be approved again inside its window.

  Input validation (the plan comes from a computer the customer runs, so none of it is believed):
  - sizes: every `bytes` is a safe integer in [0, 64 GiB]; the plan holds at most 100,000 items, so no sum can pass 2^53. A cloud item over
    the processing ceiling is refused for itself.
  - the upgrade link is one of a fixed list of TAVONEL paths and is emitted from that list, never echoed from the caller.
  - consents are an exact object: the three route kinds as strict booleans, the consent text version, no other key. A route that is used
    needs `true`; a consent recorded against another text version refuses the plan.
*/
import { PROCESSING_CEILING } from "../../../shared/intakeCeiling";
import {
  PROCESSING_UNIT_USD,
  STANDARD_UNITS_PER_PAGE,
  quoteIntakeFile,
  type IntakeFileQuote,
  type PageEstimateBasis,
} from "../usage-pricing";
import type { ConnectErrorCode } from "./error-codes";
import type { PartialApprovalOrder, RouteKind, Sha256Digest, SkipReason } from "./contracts";
import { isAcceptedConsentTextVersion } from "./consent-versions";
import { CLOUD_NOT_AVAILABLE_NOTE, routeIsOpen, routesForMime, cloudNotAvailableYet } from "./route-table";

export const PLAN_QUOTE_SCHEMA = "tavonel.connect.plan_quote.v1" as const;
/** How long a quote may be acted on. An uncalibrated start value; the server's re-quote at approval is what binds. */
export const PLAN_QUOTE_TTL_MS = 15 * 60 * 1000;

/** A quote issued up to this much ahead of the verifying clock is accepted (two servers' clocks); further ahead is refused. */
export const PLAN_QUOTE_CLOCK_SKEW_MS = 30 * 1000;
const ORDERS: readonly PartialApprovalOrder[] = ["smaller_first", "folder_order"];

export type PlanItem = {
  /** Opaque. Never a path or a name. */
  readonly itemId: string;
  readonly mime: string;
  readonly bytes: number;
  /** Locally measured where the format states it; null otherwise (then quoted at the ceiling). */
  readonly claimedPages: number | null;
  readonly claimedBasis: PageEstimateBasis | null;
  readonly route: RouteKind | "needs_decision";
  readonly skipReason?: SkipReason | null;
  /** Position in the person's folder order; used by `folder_order`. */
  readonly folderOrder: number;
};

/** What the person agreed to, per route kind (ConsentKind), and the version of the fixed text they agreed to. Exactly these keys. */
export type PlanConsents = {
  readonly textVersion: string;
  readonly cloud_native: boolean;
  readonly cloud_ocr: boolean;
  readonly local_only_items: boolean;
};
const CONSENT_KEYS = ["textVersion", "cloud_native", "cloud_ocr", "local_only_items"] as const;

/** The only links the quote will ever emit. Relative paths on TAVONEL's own origin; matched exactly, no query, no scheme, no host. */
export const UPGRADE_PATHS = ["/billing"] as const;
/** Per-item and per-plan bounds. 100,000 items of at most 64 GiB sum to under 2^53. */
export const PLAN_MAX_ITEMS = 100_000;
export const PLAN_MAX_ITEM_BYTES = 2 ** 36;

export type BridgePlan = {
  readonly items: readonly PlanItem[];
  readonly consents: PlanConsents;
  /** Whether the Bridge reports the local engine installed. */
  readonly localEngineInstalled: boolean;
};

export type AllowanceSnapshot = {
  /** Changes whenever the workspace's allowance changes; a quote made under another revision is stale. */
  readonly revision: string;
  readonly asOf: string;
  readonly pagesLeft: number;
  /** A free evaluation's file cap; null where there is none. */
  readonly filesLeft: number | null;
  /** Credits left under the person's own limit for this computer; null where no limit applies. */
  readonly envelopeCreditsLeft: number | null;
  /** Must be one of UPGRADE_PATHS or null; anything else refuses the quote. */
  readonly upgradeUrl: string | null;
};

export type RefusalCode = Extract<
  ConnectErrorCode,
  | "QUOTE_STALE"
  | "PROPOSAL_PREVIEW_CHANGED"
  | "ROUTE_NOT_AVAILABLE"
  | "CONSENT_ROUTE_MISSING"
  | "NEEDS_ALLOWANCE"
  | "ENVELOPE_EXCEEDED"
  | "SOURCE_EXCEEDS_PROCESSING_CEILING"
  | "ENGINE_NOT_INSTALLED"
  | "INPUT_INVALID"
>;

export type Refusal = { readonly ok: false; readonly code: RefusalCode; readonly reason: string };

export type Money = { readonly estimate: number; readonly max: number };
export type RouteQuote = {
  readonly route: "cloud_native" | "cloud_ocr";
  readonly items: number;
  readonly bytes: number;
  /** Pages by how they were arrived at. `unknown` pages are the processing ceiling per file, not a count. */
  readonly pages: { readonly measured: number; readonly declared: number; readonly unknown: number };
  readonly ceilingItems: number;
  readonly credits: Money;
  /** Whole US cents, so no float is summed. */
  readonly usdCents: Money;
  readonly consentGiven: boolean;
};

export type Slice = { readonly items: number; readonly pages: number; readonly credits: number; readonly usdCents: number; readonly itemIds: readonly string[] };

export type PartialOption =
  | { readonly kind: "approve_subset"; readonly items: number; readonly pages: number; readonly credits: number }
  | { readonly kind: "top_up"; readonly available: false; readonly reason: "not_available_yet" }
  | { readonly kind: "upgrade"; readonly url: string }
  | { readonly kind: "raise_limits" }
  | { readonly kind: "skip"; readonly heldItems: number };

export type QuotedRefusal = { readonly itemId: string; readonly code: RefusalCode };

export type PlanQuote = {
  readonly schema: typeof PLAN_QUOTE_SCHEMA;
  readonly quotedAt: string;
  readonly expiresAt: string;
  readonly pricingFingerprint: string;
  readonly order: PartialApprovalOrder;
  readonly allowance: AllowanceSnapshot;
  readonly routes: {
    readonly cloud_native: RouteQuote;
    readonly cloud_ocr: RouteQuote;
    readonly local_native: { readonly items: number; readonly bytes: number; readonly credits: 0; readonly usdCents: 0 };
    readonly skipped: { readonly items: number; readonly byReason: Readonly<Partial<Record<SkipReason, number>>> };
    readonly needsDecision: number;
  };
  readonly totals: { readonly cloudItems: number; readonly pages: number; readonly credits: Money; readonly usdCents: Money };
  readonly fit: {
    readonly coveredNow: Slice;
    readonly needsMore: Slice;
    readonly limitedBy: "pages" | "files" | "envelope" | null;
    readonly withinAllowance: boolean;
    readonly withinEnvelope: boolean;
    readonly allowanceCreditsLeft: number;
  };
  readonly options: readonly PartialOption[];
  readonly refused: readonly QuotedRefusal[];
  readonly consent: { readonly required: readonly ("cloud_native" | "cloud_ocr")[]; readonly missing: readonly ("cloud_native" | "cloud_ocr")[] };
  readonly summary: readonly string[];
  readonly digest: Sha256Digest;
};

// ---- canonical JSON and digest ----------------------------------------------------------------------------------

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function sha256(text: string): Promise<Sha256Digest> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return `sha256:${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// ---- the quote --------------------------------------------------------------------------------------------------

const ROUTES: readonly PlanItem["route"][] = ["cloud_native", "cloud_ocr", "local_native", "skipped", "needs_decision"];
const isCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const usdCents = (credits: number) => Math.round(credits * PROCESSING_UNIT_USD * 100);
const acc = () => ({ items: 0, bytes: 0, measured: 0, declared: 0, unknown: 0, ceilingItems: 0, estimate: 0, max: 0 });

type Priced = { item: PlanItem; q: IntakeFileQuote; route: RouteQuote["route"] };

export type QuoteInput = {
  readonly plan: BridgePlan;
  readonly allowance: AllowanceSnapshot;
  /** `intakePricingFingerprint()` at quote time. */
  readonly pricingFingerprint: string;
  readonly now: Date;
  readonly order?: PartialApprovalOrder;
};

function validInput(input: QuoteInput): string | null {
  const { plan, allowance } = input;
  if (!isCount(allowance.pagesLeft)) return "allowance_pages_invalid";
  if (allowance.filesLeft !== null && !isCount(allowance.filesLeft)) return "allowance_files_invalid";
  if (allowance.envelopeCreditsLeft !== null && !isCount(allowance.envelopeCreditsLeft)) return "allowance_envelope_invalid";
  if (allowance.upgradeUrl !== null && !(UPGRADE_PATHS as readonly unknown[]).includes(allowance.upgradeUrl)) return "upgrade_url_not_allowed";
  if (!allowance.revision || !input.pricingFingerprint || Number.isNaN(input.now.getTime())) return "snapshot_incomplete";
  const consent = plan.consents as unknown;
  if (!consent || typeof consent !== "object" || Array.isArray(consent)) return "consents_invalid";
  const keys = Object.keys(consent);
  if (keys.some((k) => !(CONSENT_KEYS as readonly string[]).includes(k)) || CONSENT_KEYS.some((k) => !keys.includes(k))) return "consents_keys";
  const c = consent as Record<string, unknown>;
  if (c.cloud_native !== true && c.cloud_native !== false) return "consents_not_boolean";
  if (c.cloud_ocr !== true && c.cloud_ocr !== false) return "consents_not_boolean";
  if (c.local_only_items !== true && c.local_only_items !== false) return "consents_not_boolean";
  if (!isAcceptedConsentTextVersion(c.textVersion)) return "consent_text_version";
  if (typeof plan.localEngineInstalled !== "boolean") return "plan_invalid";
  if (!Array.isArray(plan.items) || plan.items.length < 1) return "plan_empty";
  if (plan.items.length > PLAN_MAX_ITEMS) return "plan_too_large";
  if (input.order !== undefined && !ORDERS.includes(input.order)) return "order_invalid";
  const ids = new Set<string>();
  for (const item of plan.items) {
    if (typeof item.itemId !== "string" || !item.itemId || ids.has(item.itemId) || !isCount(item.folderOrder) || !ROUTES.includes(item.route)) return "item_invalid";
    if (typeof item.mime !== "string" || item.mime.length < 1 || item.mime.length > 255) return "item_invalid";
    if (!isCount(item.bytes) || item.bytes > PLAN_MAX_ITEM_BYTES) return "item_bytes_invalid";
    if (item.claimedPages !== null && !isCount(item.claimedPages)) return "item_pages_invalid";
    if (item.claimedBasis !== null && typeof item.claimedBasis !== "string") return "item_pages_invalid";
    ids.add(item.itemId);
  }
  return null;
}

/** Everything but the digest is a pure function of the input, so approval can rebuild it and compare. */
async function buildQuote(input: QuoteInput, quotedAt: Date): Promise<PlanQuote | Refusal> {
  const bad = validInput(input);
  if (bad) return { ok: false, code: bad === "consent_text_version" ? "CONSENT_ROUTE_MISSING" : "INPUT_INVALID", reason: bad };
  const { plan, allowance } = input;
  const order = input.order ?? "smaller_first";
  const sums = { cloud_native: acc(), cloud_ocr: acc() };
  const refused: QuotedRefusal[] = [];
  const priced: Priced[] = [];
  const local = { items: 0, bytes: 0 };
  const skipped: Partial<Record<SkipReason, number>> = {};
  let skippedItems = 0;
  let needsDecision = 0;
  const missing = new Set<"cloud_native" | "cloud_ocr">();

  for (const item of plan.items) {
    if (item.route === "needs_decision") { needsDecision += 1; continue; }
    if (item.route === "skipped") {
      skippedItems += 1;
      const reason = item.skipReason ?? "type_not_accepted";
      skipped[reason] = (skipped[reason] ?? 0) + 1;
      continue;
    }
    if (item.route === "local_native") {
      if (!plan.consents.local_only_items) refused.push({ itemId: item.itemId, code: "CONSENT_ROUTE_MISSING" });
      else if (!plan.localEngineInstalled || !routeIsOpen(item.mime, "local_native", { installed: true })) {
        refused.push({ itemId: item.itemId, code: !plan.localEngineInstalled ? "ENGINE_NOT_INSTALLED" : "ROUTE_NOT_AVAILABLE" });
      } else { local.items += 1; local.bytes += item.bytes; }
      continue;
    }
    // A cloud route: the manifest must open it for this type, the person must have agreed to it, and the quote must accept the file.
    if (!routeIsOpen(item.mime, item.route)) { refused.push({ itemId: item.itemId, code: "ROUTE_NOT_AVAILABLE" }); continue; }
    if (!plan.consents[item.route]) { missing.add(item.route); refused.push({ itemId: item.itemId, code: "CONSENT_ROUTE_MISSING" }); continue; }
    if (item.bytes > PROCESSING_CEILING.maxSourceBytes) { refused.push({ itemId: item.itemId, code: "SOURCE_EXCEEDS_PROCESSING_CEILING" }); continue; }
    const quoted = item.bytes > 0
      ? quoteIntakeFile({ bytes: item.bytes, mimeType: item.mime.toLowerCase(), claimedPages: item.claimedPages, claimedBasis: item.claimedBasis })
      : null;
    if (!quoted) { refused.push({ itemId: item.itemId, code: "INPUT_INVALID" }); continue; }
    if (!quoted.ok) {
      refused.push({ itemId: item.itemId, code: quoted.code === "SOURCE_EXCEEDS_PROCESSING_CEILING" ? quoted.code : "INPUT_INVALID" });
      continue;
    }
    priced.push({ item, q: quoted.quote, route: item.route });
  }

  // Order the priced items, then cut at the first one the allowance, the file cap or the person's own limit does not cover.
  const pagesOf = (p: Priced) => p.q.approvedMaxPages;
  const sorted = [...priced].sort((a, b) =>
    order === "folder_order"
      ? a.item.folderOrder - b.item.folderOrder || (a.item.itemId < b.item.itemId ? -1 : 1)
      : pagesOf(a) - pagesOf(b) || a.item.bytes - b.item.bytes || a.item.folderOrder - b.item.folderOrder || (a.item.itemId < b.item.itemId ? -1 : 1));
  const covered: Priced[] = [];
  const more: Priced[] = [];
  let usedPages = 0;
  let usedMax = 0;
  let limitedBy: PlanQuote["fit"]["limitedBy"] = null;
  for (const p of sorted) {
    if (limitedBy === null) {
      if (usedPages + pagesOf(p) > allowance.pagesLeft) limitedBy = "pages";
      else if (allowance.filesLeft !== null && covered.length + 1 > allowance.filesLeft) limitedBy = "files";
      else if (allowance.envelopeCreditsLeft !== null && usedMax + p.q.maximumCredits > allowance.envelopeCreditsLeft) limitedBy = "envelope";
    }
    if (limitedBy === null) { covered.push(p); usedPages += pagesOf(p); usedMax += p.q.maximumCredits; } else more.push(p);
  }

  for (const p of priced) {
    const r = sums[p.route];
    r.items += 1;
    r.bytes += p.item.bytes;
    r[p.q.pageBasis] += p.q.approvedMaxPages;
    if (p.q.pageBasis === "unknown") r.ceilingItems += 1;
    r.estimate += p.q.reservedCredits;
    r.max += p.q.maximumCredits;
  }
  const routeQuote = (route: RouteQuote["route"]): RouteQuote => {
    const r = sums[route];
    return {
      route, items: r.items, bytes: r.bytes, pages: { measured: r.measured, declared: r.declared, unknown: r.unknown }, ceilingItems: r.ceilingItems,
      credits: { estimate: r.estimate, max: r.max }, usdCents: { estimate: usdCents(r.estimate), max: usdCents(r.max) }, consentGiven: plan.consents[route],
    };
  };
  const cloudRoutes = { cloud_native: routeQuote("cloud_native"), cloud_ocr: routeQuote("cloud_ocr") };

  const slice = (list: Priced[]): Slice => {
    const reserved = list.reduce((s, p) => s + p.q.reservedCredits, 0);
    return { items: list.length, pages: list.reduce((s, p) => s + pagesOf(p), 0), credits: reserved, usdCents: usdCents(reserved), itemIds: list.map((p) => p.item.itemId) };
  };
  const coveredNow = slice(covered);
  const needsMore = slice(more);
  const totalCreditsMax = priced.reduce((s, p) => s + p.q.maximumCredits, 0);
  const totalCredits = priced.reduce((s, p) => s + p.q.reservedCredits, 0);
  const withinEnvelope = allowance.envelopeCreditsLeft === null || totalCreditsMax <= allowance.envelopeCreditsLeft;

  const options: PartialOption[] = [];
  if (more.length > 0) {
    if (coveredNow.items > 0) options.push({ kind: "approve_subset", items: coveredNow.items, pages: coveredNow.pages, credits: coveredNow.credits });
    if (limitedBy === "envelope") options.push({ kind: "raise_limits" });
    else {
      options.push({ kind: "top_up", available: false, reason: "not_available_yet" });
      const url = UPGRADE_PATHS.find((p) => p === allowance.upgradeUrl);
      if (url) options.push({ kind: "upgrade", url });
    }
    options.push({ kind: "skip", heldItems: needsMore.items });
  }

  const required = (["cloud_native", "cloud_ocr"] as const).filter((k) => cloudRoutes[k].items > 0 || missing.has(k));
  const quote: Omit<PlanQuote, "digest" | "summary"> = {
    schema: PLAN_QUOTE_SCHEMA,
    quotedAt: quotedAt.toISOString(),
    expiresAt: new Date(quotedAt.getTime() + PLAN_QUOTE_TTL_MS).toISOString(),
    pricingFingerprint: input.pricingFingerprint,
    order,
    allowance,
    routes: { ...cloudRoutes, local_native: { ...local, credits: 0, usdCents: 0 }, skipped: { items: skippedItems, byReason: skipped }, needsDecision },
    totals: {
      cloudItems: priced.length,
      pages: priced.reduce((s, p) => s + pagesOf(p), 0),
      credits: { estimate: totalCredits, max: totalCreditsMax },
      usdCents: { estimate: usdCents(totalCredits), max: usdCents(totalCreditsMax) },
    },
    fit: { coveredNow, needsMore, limitedBy, withinAllowance: more.length === 0, withinEnvelope, allowanceCreditsLeft: allowance.pagesLeft * STANDARD_UNITS_PER_PAGE },
    options,
    refused: refused.sort((a, b) => (a.itemId < b.itemId ? -1 : 1)),
    consent: { required, missing: [...missing].sort() },
  };
  const withSummary = { ...quote, summary: planSummary(quote, plan) };
  // The digest binds the plan's own inputs as well as the quote, so an edited item or consent cannot ride an old digest.
  const digest = await sha256(canonical({ quote: withSummary, plan, order }));
  return { ...withSummary, digest };
}

export async function quotePlan(input: QuoteInput): Promise<{ ok: true; quote: PlanQuote } | Refusal> {
  const built = await buildQuote(input, input.now);
  return "ok" in built ? built : { ok: true, quote: built };
}

// ---- approval check ---------------------------------------------------------------------------------------------

export type Approval = { readonly mode: "all" } | { readonly mode: "subset"; readonly itemIds: readonly string[] };

/**
 * The single-use contract, pure: given the digests already consumed, either consume this record or refuse it as already used.
 * The integrator persists the returned set (or does the same as one atomic insert on a unique digest) in the transaction that creates the approval.
 */
export function consumeIssuedRecord(consumed: ReadonlySet<string>, issued: IssuedRecord): { ok: true; consumed: ReadonlySet<string> } | Refusal {
  if (consumed.has(issued.digest)) return refuse("QUOTE_STALE", "already_consumed");
  return { ok: true, consumed: new Set([...consumed, issued.digest]) };
}

/** What the server keeps when it issues a quote: the digest and the instant of its own clock. Never read back from the quote. */
export type IssuedRecord = { readonly digest: Sha256Digest; readonly issuedAtMs: number };

/** Call at issue time, on the quote this module just returned, and store the record server-side beside the plan. */
export const issuedRecord = (quote: PlanQuote): IssuedRecord => ({ digest: quote.digest, issuedAtMs: Date.parse(quote.quotedAt) });

export type ApprovalInput = {
  readonly plan: BridgePlan;
  /** What the caller presented. Nothing in it is believed: it is rebuilt and compared with `issued`. */
  readonly quote: PlanQuote;
  /** The server-held record from issue time. */
  readonly issued: IssuedRecord;
  readonly currentAllowance: AllowanceSnapshot;
  readonly currentPricingFingerprint: string;
  /** The verifier's own trusted clock. */
  readonly now: Date;
  readonly approve: Approval;
};

const refuse = (code: RefusalCode, reason: string): Refusal => ({ ok: false, code, reason });
const sameAllowance = (a: AllowanceSnapshot, b: AllowanceSnapshot) =>
  a.revision === b.revision && a.pagesLeft === b.pagesLeft && a.filesLeft === b.filesLeft && a.envelopeCreditsLeft === b.envelopeCreditsLeft;

/*
  Refuses unless the quote is the one the server issued. Order: the issue window (server record + trusted clock + constant TTL), then
  the presented quote rebuilt from the plan at the issue time and required to equal the issued digest, then price changed, allowance
  changed, then what is being approved. Everything after the rebuild reads the rebuilt quote, not the presented one. Approval never
  goes past the allowance: the part that does not fit stays held.

  Window: issued - PLAN_QUOTE_CLOCK_SKEW_MS <= now < issued + PLAN_QUOTE_TTL_MS.
*/
export async function verifyPlanApproval(input: ApprovalInput): Promise<{ ok: true; approvedItemIds: readonly string[]; heldItemIds: readonly string[] } | Refusal> {
  const { plan, issued } = input;
  const nowMs = input.now.getTime();
  if (!Number.isFinite(nowMs) || !Number.isFinite(issued.issuedAtMs) || !/^sha256:[0-9a-f]{64}$/.test(issued.digest)) return refuse("INPUT_INVALID", "verifier_input_invalid");
  if (nowMs < issued.issuedAtMs - PLAN_QUOTE_CLOCK_SKEW_MS) return refuse("QUOTE_STALE", "issued_in_future");
  if (nowMs >= issued.issuedAtMs + PLAN_QUOTE_TTL_MS) return refuse("QUOTE_STALE", "expired");
  if (input.quote.digest !== issued.digest) return refuse("PROPOSAL_PREVIEW_CHANGED", "digest_mismatch");
  const built = await buildQuote({ plan, allowance: input.quote.allowance, pricingFingerprint: input.quote.pricingFingerprint, now: new Date(issued.issuedAtMs), order: input.quote.order }, new Date(issued.issuedAtMs));
  if ("ok" in built || built.digest !== issued.digest || canonical(built) !== canonical(input.quote)) return refuse("PROPOSAL_PREVIEW_CHANGED", "digest_mismatch");
  const quote = built;
  if (quote.pricingFingerprint !== input.currentPricingFingerprint) return refuse("QUOTE_STALE", "pricing_changed");
  if (!sameAllowance(quote.allowance, input.currentAllowance)) return refuse("QUOTE_STALE", "allowance_changed");

  const refusedBy = new Map(quote.refused.map((r) => [r.itemId, r.code]));
  const covered = new Set(quote.fit.coveredNow.itemIds);
  const heldAll = quote.fit.needsMore.itemIds;
  const overCode: RefusalCode = quote.fit.limitedBy === "envelope" ? "ENVELOPE_EXCEEDED" : "NEEDS_ALLOWANCE";
  if (input.approve.mode === "all") {
    const first = quote.refused[0];
    if (first) return refuse(first.code, "plan_has_refused_item");
    if (heldAll.length > 0) return refuse(overCode, "plan_exceeds_allowance");
    return { ok: true, approvedItemIds: quote.fit.coveredNow.itemIds, heldItemIds: [] };
  }
  const chosen = new Set(input.approve.itemIds);
  if (chosen.size === 0) return refuse("INPUT_INVALID", "empty_selection");
  const known = new Set(plan.items.map((i) => i.itemId));
  for (const id of [...chosen].sort()) {
    if (!known.has(id)) return refuse("INPUT_INVALID", "unknown_item");
    const code = refusedBy.get(id);
    if (code) return refuse(code, "item_refused");
    if (!covered.has(id)) return refuse(overCode, "item_exceeds_allowance");
  }
  const approvedItemIds = quote.fit.coveredNow.itemIds.filter((id) => chosen.has(id));
  return { ok: true, approvedItemIds, heldItemIds: [...quote.fit.coveredNow.itemIds.filter((id) => !chosen.has(id)), ...heldAll] };
}

// ---- plain language ---------------------------------------------------------------------------------------------

const n = (value: number) => value.toLocaleString("en-US");
const noun = (count: number, one: string, many = `${one}s`) => `${n(count)} ${count === 1 ? one : many}`;
const usd = (cents: number) => `$${(cents / 100).toFixed(2)}`;

const ROUTE_TITLE = { cloud_native: "TAVONEL cloud route", cloud_ocr: "TAVONEL cloud route with text recognition" } as const;

const SKIP_TEXT: Record<SkipReason, string> = {
  encrypted: "locked or encrypted",
  secret: "held back because they look like secrets",
  oversize: "over the size TAVONEL processes in one piece",
  empty: "empty",
  duplicate: "duplicates",
  excluded_by_policy: "excluded by your settings",
  type_not_accepted: "a type no route reads yet",
  needs_text_recognition_on_this_computer: "scans that need text recognition, which the cloud route does",
  cloud_route_not_chosen: "set aside until you choose the cloud route for them",
};

/** Sentences for a person. Counts and figures come from the quote; none is typed here, and no plan or price book is named. */
function planSummary(q: Omit<PlanQuote, "digest" | "summary">, plan: BridgePlan): string[] {
  const out: string[] = [];
  for (const key of ["cloud_native", "cloud_ocr"] as const) {
    const r = q.routes[key];
    if (r.items === 0) continue;
    const ceiling = r.ceilingItems > 0
      ? ` ${noun(r.ceilingItems, "file")} not counted yet ${r.ceilingItems === 1 ? "is" : "are"} quoted at the ${PROCESSING_CEILING.maxSourcePages}-page ceiling, so this is the most they can use.`
      : "";
    out.push(`${ROUTE_TITLE[key]}: ${noun(r.items, "file")}, up to ${noun(r.pages.measured + r.pages.declared + r.pages.unknown, "page")}, ${noun(r.credits.estimate, "credit")} reserved (up to ${n(r.credits.max)}), quoted at ${usd(r.usdCents.estimate)} (up to ${usd(r.usdCents.max)}).${ceiling}`);
  }
  if (q.routes.local_native.items > 0) {
    out.push(`On this computer: ${noun(q.routes.local_native.items, "file")} stay here and use no pages or credits.`);
  }
  const reasons = Object.entries(q.routes.skipped.byReason) as [SkipReason, number][];
  if (q.routes.skipped.items > 0) {
    out.push(`Skipped: ${reasons.map(([reason, count]) => `${noun(count, "file")} ${SKIP_TEXT[reason]}`).join("; ")}.`);
  }
  if (q.routes.needsDecision > 0) out.push(`${noun(q.routes.needsDecision, "file")} still need a route from you before they can be quoted.`);
  const noCloudYet = plan.items.some((i) => { const row = routesForMime(i.mime); return row ? cloudNotAvailableYet(row) : false; });
  if (noCloudYet) out.push(`${CLOUD_NOT_AVAILABLE_NOTE} Those files can be built on this computer.`);
  if (q.consent.missing.length > 0) out.push(`Some files are on a route you have not agreed to yet (${q.consent.missing.map((k) => ROUTE_TITLE[k]).join(", ")}), so they are left out of this quote until you do.`);
  if (q.totals.cloudItems > 0) {
    const f = q.fit;
    out.push(`You have ${noun(q.allowance.pagesLeft, "page")} left this period. ${noun(f.coveredNow.items, "file")} (${noun(f.coveredNow.pages, "page")}) ${f.coveredNow.items === 1 ? "is" : "are"} covered now.`);
    if (f.needsMore.items > 0) {
      const why = f.limitedBy === "envelope" ? "go past the limit you set for this computer" : f.limitedBy === "files" ? "go past the files your account covers" : "need more pages than you have left";
      out.push(`${noun(f.needsMore.items, "file")} (${noun(f.needsMore.pages, "page")}, ${noun(f.needsMore.credits, "credit")}) ${why}. Nothing is sent for them unless you choose: approve the files that fit and hold the rest, or add pages and get a new quote.`);
    }
  }
  return out;
}
