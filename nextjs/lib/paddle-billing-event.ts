import { createHash } from "node:crypto";
import { BILLING_OFFERS, findOfferByPriceId, type BillingOfferCode } from "./billing-catalog";
import { authenticateCheckoutBinding, previousBillingHmac, type CheckoutBinding } from "./billing-binding";
import { billingSecret } from "./billing-secrets";

const EVENT_ID = /^evt_[a-z0-9]{26}$/;
const TRANSACTION_ID = /^txn_[a-z0-9]{26}$/;
const CUSTOMER_ID = /^ctm_[a-z0-9]{26}$/;
const SUBSCRIPTION_ID = /^sub_[a-z0-9]{26}$/;
const ADJUSTMENT_ID = /^adj_[a-z0-9]{26}$/;
const PRICE_ID = /^pri_[a-z0-9]{26}$/;
const SUBSCRIPTION_EVENTS = new Set([
  "subscription.activated",
  "subscription.created",
  "subscription.updated",
  "subscription.canceled",
  "subscription.past_due",
  "subscription.paused",
  "subscription.resumed",
  "subscription.trialing",
]);
const SUBSCRIPTION_STATUSES = new Set(["trialing", "active", "past_due", "paused", "canceled", "inactive"]);
const ADJUSTMENT_EVENTS = new Set(["adjustment.created", "adjustment.updated"]);
const ADVERSE_ADJUSTMENT_ACTIONS = new Set(["credit", "refund", "chargeback", "chargeback_warning"]);
// Paddle undoing an earlier adverse adjustment. Nothing restores credits or lifts a hold by itself.
const UNDOING_ADJUSTMENT_ACTIONS = new Set(["credit_reverse", "chargeback_reverse", "chargeback_warning_reverse"]);

type CommonAction = {
  eventId: string;
  eventType: string;
  occurredAt: string;
  payloadSha256: string;
};

/*
  The price and credits that decide an entitling event live in the durable checkout intent and
  binding consumption (20260927120000), not here. The parser only reports what the event carries:
  its single price id, and the credits current configuration gives that price for the bound offer
  (null when it is not the offer's configured price). Dropping an event because the deployment's
  price ids changed after checkout is how a paid transaction used to go missing.
*/
type CheckoutAuthorization = {
  checkoutBindingNonce: string;
  checkoutBindingIssuedAt: string;
  checkoutBindingPolicyVersion: string;
  priceId: string;
  configuredCreditDelta: number | null;
};

export type PaddleBillingAction =
  | (CommonAction & CheckoutAuthorization & {
      action: "purchase";
      userId: string;
      workspaceId: string;
      offerCode: BillingOfferCode;
      transactionId: string;
      subscriptionId: string | null;
      customerId: string;
    })
  | (CommonAction & CheckoutAuthorization & {
      action: "subscription";
      userId: string;
      workspaceId: string;
      offerCode: BillingOfferCode;
      subscriptionId: string;
      customerId: string;
      subscriptionStatus: string;
      subscriptionCancelAt: string | null;
    })
  | (CommonAction & CheckoutAuthorization & {
      action: "allowance";
      userId: string;
      workspaceId: string;
      offerCode: BillingOfferCode;
      transactionId: string;
      subscriptionId: string;
      customerId: string;
    })
  | (CommonAction & {
      action: "reversal";
      transactionId: string;
      adjustmentId: string;
    })
  | (CommonAction & { action: "ignored"; reason: string; transactionId?: string; adjustmentId?: string });

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function eventEnvelope(rawBody: string) {
  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (!isRecord(payload) || typeof payload.event_id !== "string" || !EVENT_ID.test(payload.event_id)) return null;
  if (typeof payload.event_type !== "string" || typeof payload.occurred_at !== "string") return null;
  if (!Number.isFinite(Date.parse(payload.occurred_at)) || !isRecord(payload.data)) return null;
  return {
    payload,
    data: payload.data,
    common: {
      eventId: payload.event_id,
      eventType: payload.event_type,
      occurredAt: new Date(payload.occurred_at).toISOString(),
      payloadSha256: `sha256:${createHash("sha256").update(rawBody, "utf8").digest("hex")}`,
    },
  };
}

function checkoutAuthorization(
  binding: CheckoutBinding,
  priceId: string,
  env: Readonly<Record<string, string | undefined>>,
): CheckoutAuthorization {
  const configured = findOfferByPriceId(priceId, env);
  return {
    checkoutBindingNonce: binding.tavonel_nonce,
    checkoutBindingIssuedAt: binding.tavonel_issued_at,
    checkoutBindingPolicyVersion: binding.tavonel_policy_version,
    priceId,
    configuredCreditDelta: configured?.code === binding.tavonel_offer_code ? configured.credits : null,
  };
}

function itemPriceIds(data: Record<string, unknown>) {
  if (!Array.isArray(data.items)) return [];
  return data.items.flatMap((item) => {
    if (!isRecord(item) || item.quantity !== 1 || !isRecord(item.price) || typeof item.price.id !== "string") return [];
    return [item.price.id];
  });
}

/*
  The reversal RPC takes back the whole grant of a transaction and sets `billing_hold`, which no
  function clears. So it runs only for an adjustment that says it covers the whole transaction:
  `type: "full"`, or items that are all `full` (our transactions have one line). Anything else,
  including a payload that says neither, goes to a person.
*/
function coversWholeTransaction(data: Record<string, unknown>) {
  if (data.type === "full") return true;
  return Array.isArray(data.items) && data.items.length > 0
    && data.items.every((item) => isRecord(item) && item.type === "full");
}

export function parsePaddleBillingAction(
  rawBody: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): PaddleBillingAction | null {
  const envelope = eventEnvelope(rawBody);
  if (!envelope) return null;
  const { data, common } = envelope;

  if (common.eventType === "transaction.completed") {
    const binding = authenticateCheckoutBinding(data.custom_data, billingSecret("FOUNDATION_BILLING_HMAC", env), previousBillingHmac(env));
    const transactionId = typeof data.id === "string" ? data.id : "";
    const customerId = typeof data.customer_id === "string" ? data.customer_id : "";
    const subscriptionId = typeof data.subscription_id === "string" ? data.subscription_id : "";
    const prices = itemPriceIds(data);
    if (!binding) return { ...common, action: "ignored", reason: "binding_invalid" };
    if (!TRANSACTION_ID.test(transactionId) || !CUSTOMER_ID.test(customerId) || prices.length !== 1 || !PRICE_ID.test(prices[0])) {
      return { ...common, action: "ignored", reason: "transaction_contract_invalid" };
    }
    const offerCode = binding.tavonel_offer_code;
    const recurring = BILLING_OFFERS[offerCode].kind === "subscription";
    if (recurring && !SUBSCRIPTION_ID.test(subscriptionId)) {
      return { ...common, action: "ignored", reason: "transaction_subscription_binding_invalid" };
    }
    const bound = {
      ...common,
      ...checkoutAuthorization(binding, prices[0], env),
      userId: binding.tavonel_user_id,
      workspaceId: binding.tavonel_workspace_id,
      offerCode,
      transactionId,
      customerId,
    };
    return recurring
      ? { ...bound, action: "allowance", subscriptionId }
      : { ...bound, action: "purchase", subscriptionId: SUBSCRIPTION_ID.test(subscriptionId) ? subscriptionId : null };
  }

  if (SUBSCRIPTION_EVENTS.has(common.eventType)) {
    const binding = authenticateCheckoutBinding(data.custom_data, billingSecret("FOUNDATION_BILLING_HMAC", env), previousBillingHmac(env));
    const subscriptionId = typeof data.id === "string" ? data.id : "";
    const customerId = typeof data.customer_id === "string" ? data.customer_id : "";
    const status = typeof data.status === "string" ? data.status : "";
    let subscriptionCancelAt: string | null = null;
    if (data.scheduled_change !== null && data.scheduled_change !== undefined) {
      if (!isRecord(data.scheduled_change) || typeof data.scheduled_change.action !== "string") {
        return { ...common, action: "ignored", reason: "subscription_contract_invalid" };
      }
      if (data.scheduled_change.action === "cancel") {
        const effectiveAt = data.scheduled_change.effective_at;
        if (typeof effectiveAt !== "string" || !Number.isFinite(Date.parse(effectiveAt))) {
          return { ...common, action: "ignored", reason: "subscription_contract_invalid" };
        }
        subscriptionCancelAt = new Date(effectiveAt).toISOString();
      }
    }
    const prices = itemPriceIds(data);
    if (!binding) return { ...common, action: "ignored", reason: "binding_invalid" };
    if (
      !SUBSCRIPTION_ID.test(subscriptionId) || !CUSTOMER_ID.test(customerId) || !SUBSCRIPTION_STATUSES.has(status) ||
      prices.length !== 1 || !PRICE_ID.test(prices[0]) || BILLING_OFFERS[binding.tavonel_offer_code].kind !== "subscription"
    ) {
      return { ...common, action: "ignored", reason: "subscription_contract_invalid" };
    }
    return {
      ...common,
      ...checkoutAuthorization(binding, prices[0], env),
      action: "subscription",
      userId: binding.tavonel_user_id,
      workspaceId: binding.tavonel_workspace_id,
      offerCode: binding.tavonel_offer_code,
      subscriptionId,
      customerId,
      subscriptionStatus: status,
      subscriptionCancelAt,
    };
  }

  if (ADJUSTMENT_EVENTS.has(common.eventType)) {
    const adjustmentId = typeof data.id === "string" ? data.id : "";
    const transactionId = typeof data.transaction_id === "string" ? data.transaction_id : "";
    const action = typeof data.action === "string" ? data.action : "";
    const status = typeof data.status === "string" ? data.status : "";
    if (ADJUSTMENT_ID.test(adjustmentId) && TRANSACTION_ID.test(transactionId) && status === "approved") {
      const adverse = ADVERSE_ADJUSTMENT_ACTIONS.has(action);
      if (adverse && coversWholeTransaction(data)) return { ...common, action: "reversal", adjustmentId, transactionId };
      if (adverse || UNDOING_ADJUSTMENT_ACTIONS.has(action)) {
        const reason = adverse ? "adjustment_partial_manual_review" : "adjustment_undone_manual_review";
        return { ...common, action: "ignored", reason, adjustmentId, transactionId };
      }
    }
  }

  return { ...common, action: "ignored", reason: "event_not_entitling" };
}
