/*
  WO-CN-08 — what has to be true before the "Approve" button works, and the request it sends, both pure. The screen shows a
  quote; this decides from the quote alone whether the person may approve it as it stands, and builds the one request the server
  will check again (the server's verifyPlanApproval is the authority; this only keeps a person from sending what it must refuse).

  The rules, each held by approval.test.ts:
   - every route the quote needs agreement for must be ticked, one tick per route, never one tick for all;
   - an expired quote cannot be approved; the person asks for a new one and reviews it;
   - approving everything needs the whole plan inside the allowance and the person's limits; otherwise the only approval offered
     is the part the quote says is covered now, and it is a separate, named choice, never the default;
   - nothing is approved on the person's behalf: no function here ticks, selects or sends.
*/

import { consentTextVersionFor, type ConnectLocale } from "./consent-locale";
import type { RoutePolicy, ShareWithAgent } from "./contracts";
import type { DeviceDecision, EnvelopeValues, PlanApprovalRequest, PlanDetail } from "./ui-port";
import type { PlanConsents, PlanQuote } from "./plan-quote";

export type ConsentKey = "cloud_native" | "cloud_ocr" | "local_only_items";
export const CONSENT_KEYS_IN_ORDER: readonly ConsentKey[] = ["cloud_native", "cloud_ocr", "local_only_items"];

export type ApprovalScope = "all" | "covered_now";
export type ApprovalDraft = { readonly ticked: Readonly<Record<ConsentKey, boolean>>; readonly scope: ApprovalScope | null };
export const EMPTY_APPROVAL_DRAFT: ApprovalDraft = { ticked: { cloud_native: false, cloud_ocr: false, local_only_items: false }, scope: null };

export type Blocker =
  | { readonly kind: "no_quote" }
  | { readonly kind: "quote_expired" }
  | { readonly kind: "consent_missing"; readonly route: ConsentKey }
  /** The person ticked a route but the quote on screen was made before that: ask for a new quote that counts it. */
  | { readonly kind: "requote_needed" }
  | { readonly kind: "choose_scope" }
  | { readonly kind: "scope_not_allowed" }
  | { readonly kind: "nothing_to_send" }
  | { readonly kind: "plan_not_open"; readonly state: string };

/** The routes this quote needs an agreement for. Cloud routes come from the quote itself; the local route when it holds files. */
export function requiredConsentKeys(quote: PlanQuote): readonly ConsentKey[] {
  const keys: ConsentKey[] = [...quote.consent.required];
  if (quote.routes.local_native.items > 0) keys.push("local_only_items");
  return CONSENT_KEYS_IN_ORDER.filter((key) => keys.includes(key));
}

export const quoteExpired = (quote: PlanQuote, now: Date): boolean => !(Date.parse(quote.expiresAt) > now.getTime());

/** Whether the whole plan fits; when it does not, the person must choose the covered part (or leave without approving). */
export const planFitsAsWhole = (quote: PlanQuote): boolean => quote.fit.withinAllowance && quote.fit.withinEnvelope;

export function approvalBlockers(detail: PlanDetail, draft: ApprovalDraft, now: Date): readonly Blocker[] {
  const out: Blocker[] = [];
  if (detail.plan.state !== "proposed") out.push({ kind: "plan_not_open", state: detail.plan.state });
  const quote = detail.quote;
  if (!quote) return [...out, { kind: "no_quote" }];
  if (quoteExpired(quote, now)) out.push({ kind: "quote_expired" });
  for (const route of requiredConsentKeys(quote)) if (!draft.ticked[route]) out.push({ kind: "consent_missing", route });
  if (requiredConsentKeys(quote).some((key) => key !== "local_only_items" && draft.ticked[key] && quote.consent.missing.includes(key))) out.push({ kind: "requote_needed" });
  const whole = planFitsAsWhole(quote);
  if (draft.scope === null && !whole) out.push({ kind: "choose_scope" });
  if (draft.scope === "all" && !whole) out.push({ kind: "scope_not_allowed" });
  if (draft.scope === "covered_now" && (whole || quote.fit.coveredNow.items === 0)) out.push({ kind: "scope_not_allowed" });
  const sendsSomething = quote.totals.cloudItems > 0 || quote.routes.local_native.items > 0;
  if (!sendsSomething || (draft.scope === "covered_now" && quote.fit.coveredNow.items === 0)) out.push({ kind: "nothing_to_send" });
  return out;
}

/** The request for the server, or the reasons there is none. The consents sent are exactly the ones required and ticked. */
export function buildApprovalRequest(
  detail: PlanDetail,
  draft: ApprovalDraft,
  now: Date,
  textVersion: string,
): { readonly ok: true; readonly request: PlanApprovalRequest } | { readonly ok: false; readonly blockers: readonly Blocker[] } {
  const blockers = approvalBlockers(detail, draft, now);
  const quote = detail.quote;
  if (blockers.length > 0 || !quote) return { ok: false, blockers };
  const required = requiredConsentKeys(quote);
  const given = (key: ConsentKey) => required.includes(key) && draft.ticked[key] === true;
  const consents: PlanConsents = {
    textVersion,
    cloud_native: given("cloud_native"),
    cloud_ocr: given("cloud_ocr"),
    local_only_items: given("local_only_items"),
  };
  const whole = planFitsAsWhole(quote);
  return {
    ok: true,
    request: {
      planId: detail.plan.planId,
      quoteDigest: quote.digest,
      approve: whole ? { mode: "all" } : { mode: "subset", itemIds: quote.fit.coveredNow.itemIds },
      consents,
    },
  };
}

/**
 * The decision the sign-in screen sends when the person allows a computer. `shareConsent` is the person's separate yes to the
 * sentence printed beside the sharing level they picked (design 4.4): true exactly when that level is more than counts, so it
 * is never a constant. The server refuses a wider level without it (parseEnvelope), and so does the sample port.
 */
export function buildDeviceApproveDecision(input: {
  readonly envelope: EnvelopeValues;
  readonly share: ShareWithAgent;
  readonly routePolicy: RoutePolicy;
  readonly locale: ConnectLocale;
}): Extract<DeviceDecision, { decision: "approve" }> {
  return {
    decision: "approve",
    envelope: input.envelope,
    shareWithAgent: input.share,
    routePolicy: input.routePolicy,
    textVersion: consentTextVersionFor(input.locale),
    shareConsent: input.share !== "aggregates",
  };
}
