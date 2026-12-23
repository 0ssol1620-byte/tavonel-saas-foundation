import { createHmac, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createCheckoutBinding } from "./billing-binding";
import { parsePaddleBillingAction } from "./paddle-billing-event";

const SECRET = "billing-test-secret-that-is-at-least-32-characters";
const OBSERVER_PRICE = `pri_${"o".repeat(26)}`;
const EVENT_AT = "2026-08-29T07:00:00.000Z";
const env = {
  FOUNDATION_BILLING_HMAC: SECRET,
  PADDLE_PRICE_OBSERVER_ACCESS: OBSERVER_PRICE,
};
const bindingInput = {
  userId: "969dc192-daa2-4119-969d-c192daa24119",
  workspaceId: "pilot-969dc192daa24119",
} as const;

function checkoutBinding(issuedAt = new Date(EVENT_AT)) {
  return createCheckoutBinding({ ...bindingInput, offerCode: "observer_access" }, SECRET, issuedAt);
}

function legacyCheckoutBinding() {
  const unsigned = {
    tavonel_binding_version: "v2",
    tavonel_user_id: bindingInput.userId,
    tavonel_workspace_id: bindingInput.workspaceId,
    tavonel_offer_code: "observer_access",
    tavonel_nonce: randomUUID(),
    tavonel_issued_at: EVENT_AT,
  };
  return {
    ...unsigned,
    tavonel_binding: createHmac("sha256", SECRET)
      .update(Object.values(unsigned).join("\0"), "utf8")
      .digest("hex"),
  };
}

function body(eventType: string, data: Record<string, unknown>, eventCharacter = "e") {
  return JSON.stringify({
    event_id: `evt_${eventCharacter.repeat(26)}`,
    event_type: eventType,
    occurred_at: EVENT_AT,
    data,
  });
}

describe("Paddle billing event projection", () => {
  it("grants recurring allowance only for the signed binding and allow-listed price", () => {
    const binding = checkoutBinding();
    const action = parsePaddleBillingAction(body("transaction.completed", {
      id: `txn_${"t".repeat(26)}`,
      customer_id: `ctm_${"c".repeat(26)}`,
      subscription_id: `sub_${"s".repeat(26)}`,
      custom_data: binding,
      items: [{ quantity: 1, price: { id: OBSERVER_PRICE } }],
    }), env);
    expect(action).toMatchObject({
      action: "allowance",
      offerCode: "observer_access",
      priceId: OBSERVER_PRICE,
      configuredCreditDelta: 2_000,
      workspaceId: bindingInput.workspaceId,
      checkoutBindingNonce: binding.tavonel_nonce,
    });

    const tampered = parsePaddleBillingAction(body("transaction.completed", {
      id: `txn_${"t".repeat(26)}`,
      customer_id: `ctm_${"c".repeat(26)}`,
      subscription_id: `sub_${"s".repeat(26)}`,
      custom_data: { ...binding, tavonel_offer_code: "studio_access" },
      items: [{ quantity: 1, price: { id: OBSERVER_PRICE } }],
    }, "f"), env);
    expect(tampered).toMatchObject({ action: "ignored", reason: "binding_invalid" });
  });

  it("does not grant included usage before Paddle completes the transaction", () => {
    const binding = checkoutBinding();
    expect(parsePaddleBillingAction(body("transaction.paid", {
      id: `txn_${"t".repeat(26)}`,
      customer_id: `ctm_${"c".repeat(26)}`,
      custom_data: binding,
      items: [{ quantity: 1, price: { id: OBSERVER_PRICE } }],
    }), env)).toMatchObject({ action: "ignored", reason: "event_not_entitling" });
  });

  it("grants one included-usage allowance from each completed subscription transaction", () => {
    const binding = checkoutBinding();
    expect(parsePaddleBillingAction(body("transaction.completed", {
      id: `txn_${"r".repeat(26)}`,
      customer_id: `ctm_${"c".repeat(26)}`,
      subscription_id: `sub_${"s".repeat(26)}`,
      custom_data: binding,
      items: [{ quantity: 1, price: { id: OBSERVER_PRICE } }],
    }), env)).toMatchObject({
      action: "allowance",
      offerCode: "observer_access",
      configuredCreditDelta: 2_000,
      transactionId: `txn_${"r".repeat(26)}`,
    });
  });

  it("forwards a paid transaction whose price was rotated out of configuration after checkout", () => {
    const binding = checkoutBinding();
    const rotatedEnv = { ...env, PADDLE_PRICE_OBSERVER_ACCESS: `pri_${"n".repeat(26)}` };
    expect(parsePaddleBillingAction(body("transaction.completed", {
      id: `txn_${"t".repeat(26)}`,
      customer_id: `ctm_${"c".repeat(26)}`,
      subscription_id: `sub_${"s".repeat(26)}`,
      custom_data: binding,
      items: [{ quantity: 1, price: { id: OBSERVER_PRICE } }],
    }), rotatedEnv)).toMatchObject({
      action: "allowance",
      offerCode: "observer_access",
      priceId: OBSERVER_PRICE,
      configuredCreditDelta: null,
    });
  });

  it("does not credit another offer's configured price to the bound offer", () => {
    const studioPrice = `pri_${"s".repeat(26)}`;
    expect(parsePaddleBillingAction(body("transaction.completed", {
      id: `txn_${"t".repeat(26)}`,
      customer_id: `ctm_${"c".repeat(26)}`,
      subscription_id: `sub_${"s".repeat(26)}`,
      custom_data: checkoutBinding(),
      items: [{ quantity: 1, price: { id: studioPrice } }],
    }), { ...env, PADDLE_PRICE_STUDIO_ACCESS: studioPrice })).toMatchObject({
      action: "allowance",
      offerCode: "observer_access",
      priceId: studioPrice,
      configuredCreditDelta: null,
    });
  });

  it("ignores a transaction whose item is not a single well-formed price", () => {
    expect(parsePaddleBillingAction(body("transaction.completed", {
      id: `txn_${"t".repeat(26)}`,
      customer_id: `ctm_${"c".repeat(26)}`,
      subscription_id: `sub_${"s".repeat(26)}`,
      custom_data: checkoutBinding(),
      items: [{ quantity: 1, price: { id: "pri_not-a-price" } }],
    }), env)).toMatchObject({ action: "ignored", reason: "transaction_contract_invalid" });
  });

  it.each([
    ["subscription.activated", "active"],
    ["subscription.past_due", "past_due"],
    ["subscription.trialing", "trialing"],
    ["subscription.updated", "active"],
  ])("projects %s as access state without duplicating the transaction allowance", (eventType, status) => {
    const binding = checkoutBinding();
    expect(parsePaddleBillingAction(body(eventType, {
      id: `sub_${"s".repeat(26)}`,
      customer_id: `ctm_${"c".repeat(26)}`,
      status,
      custom_data: binding,
      items: [{ quantity: 1, price: { id: OBSERVER_PRICE } }],
    }), env)).toMatchObject({ action: "subscription", offerCode: "observer_access", subscriptionStatus: status });
  });

  it("projects a period-end cancellation without revoking active access", () => {
    const binding = checkoutBinding();
    expect(parsePaddleBillingAction(body("subscription.updated", {
      id: `sub_${"s".repeat(26)}`,
      customer_id: `ctm_${"c".repeat(26)}`,
      status: "active",
      scheduled_change: { action: "cancel", effective_at: "2026-09-29T10:04:40Z" },
      custom_data: binding,
      items: [{ quantity: 1, price: { id: OBSERVER_PRICE } }],
    }), env)).toMatchObject({
      action: "subscription",
      subscriptionStatus: "active",
      subscriptionCancelAt: "2026-09-29T10:04:40.000Z",
    });
  });

  it("rejects a malformed scheduled cancellation", () => {
    const binding = checkoutBinding();
    expect(parsePaddleBillingAction(body("subscription.updated", {
      id: `sub_${"s".repeat(26)}`,
      customer_id: `ctm_${"c".repeat(26)}`,
      status: "active",
      scheduled_change: { action: "cancel", effective_at: "not-a-date" },
      custom_data: binding,
      items: [{ quantity: 1, price: { id: OBSERVER_PRICE } }],
    }), env)).toMatchObject({ action: "ignored", reason: "subscription_contract_invalid" });
  });

  it("preserves an old authentic binding for stored-subscription reconciliation after a price rotation", () => {
    const binding = checkoutBinding(new Date("2026-06-29T06:44:59.999Z"));
    expect(parsePaddleBillingAction(body("subscription.canceled", {
      id: `sub_${"s".repeat(26)}`,
      customer_id: `ctm_${"c".repeat(26)}`,
      status: "canceled",
      custom_data: binding,
      items: [{ quantity: 1, price: { id: OBSERVER_PRICE } }],
    }), { ...env, PADDLE_PRICE_OBSERVER_ACCESS: `pri_${"n".repeat(26)}` })).toMatchObject({
      action: "subscription",
      subscriptionStatus: "canceled",
      checkoutBindingNonce: binding.tavonel_nonce,
      priceId: OBSERVER_PRICE,
      configuredCreditDelta: null,
    });
  });

  it("preserves authenticated v2 metadata for an existing subscription association only", () => {
    const binding = legacyCheckoutBinding();
    expect(parsePaddleBillingAction(body("subscription.updated", {
      id: `sub_${"s".repeat(26)}`,
      customer_id: `ctm_${"c".repeat(26)}`,
      status: "active",
      custom_data: binding,
      items: [{ quantity: 1, price: { id: OBSERVER_PRICE } }],
    }), env)).toMatchObject({
      action: "subscription",
      checkoutBindingPolicyVersion: "legacy-v2",
      checkoutBindingNonce: binding.tavonel_nonce,
    });
  });

  it("requires a subscription id before a completed subscription transaction can reach projection", () => {
    expect(parsePaddleBillingAction(body("transaction.completed", {
      id: `txn_${"t".repeat(26)}`,
      customer_id: `ctm_${"c".repeat(26)}`,
      custom_data: checkoutBinding(),
      items: [{ quantity: 1, price: { id: OBSERVER_PRICE } }],
    }), env)).toMatchObject({ action: "ignored", reason: "transaction_subscription_binding_invalid" });
  });

  it.each([
    ["adjustment.created", "refund"],
    ["adjustment.updated", "credit"],
    ["adjustment.created", "chargeback"],
    ["adjustment.created", "chargeback_warning"],
  ])("recognizes approved %s %s events for conservative credit reversal", (eventType, adjustmentAction) => {
    expect(parsePaddleBillingAction(body(eventType, {
      id: `adj_${"a".repeat(26)}`,
      transaction_id: `txn_${"t".repeat(26)}`,
      action: adjustmentAction,
      type: "full",
      status: "approved",
    }), env)).toMatchObject({ action: "reversal", transactionId: `txn_${"t".repeat(26)}` });
  });

  const adjustment = (extra: Record<string, unknown>) => parsePaddleBillingAction(body("adjustment.created", {
    id: `adj_${"a".repeat(26)}`,
    transaction_id: `txn_${"t".repeat(26)}`,
    action: "refund",
    status: "approved",
    ...extra,
  }), env);

  it("reverses a whole-line refund that Paddle labels partial at the top level", () => {
    expect(adjustment({ type: "partial", items: [{ type: "full" }] })).toMatchObject({ action: "reversal" });
  });

  it.each([
    ["a partial refund", { type: "partial", items: [{ type: "partial", amount: "100" }] }],
    ["a partial credit", { action: "credit", type: "partial" }],
    ["a partial chargeback warning", { action: "chargeback_warning", type: "partial" }],
    ["one full and one partial item", { items: [{ type: "full" }, { type: "partial" }] }],
    ["an adjustment that states no scope", {}],
  ])("sends %s to manual review instead of reversing and holding", (_name, extra) => {
    expect(adjustment(extra)).toMatchObject({
      action: "ignored", reason: "adjustment_partial_manual_review",
      adjustmentId: `adj_${"a".repeat(26)}`, transactionId: `txn_${"t".repeat(26)}`,
    });
  });

  it.each(["credit_reverse", "chargeback_reverse", "chargeback_warning_reverse"])(
    "sends %s to manual review, because nothing lifts the hold by itself",
    (action) => {
      expect(adjustment({ action, type: "full" })).toMatchObject({ action: "ignored", reason: "adjustment_undone_manual_review" });
    },
  );

  it("does not reverse rejected or reversal adjustments automatically", () => {
    expect(parsePaddleBillingAction(body("adjustment.updated", {
      id: `adj_${"a".repeat(26)}`,
      transaction_id: `txn_${"t".repeat(26)}`,
      action: "refund",
      status: "rejected",
    }), env)).toMatchObject({ action: "ignored" });
    expect(parsePaddleBillingAction(body("adjustment.created", {
      id: `adj_${"b".repeat(26)}`,
      transaction_id: `txn_${"t".repeat(26)}`,
      action: "chargeback_reverse",
      status: "approved",
    }, "r"), env)).toMatchObject({ action: "ignored" });
  });
});

// U6 (journey map §8.3, A6): a renewal of a subscription bound before FOUNDATION_BILLING_HMAC was
// rotated. Without FOUNDATION_BILLING_HMAC_PREVIOUS it is quarantined as binding_invalid, exactly
// as before A6; with the replaced key configured as previous it projects.
describe("Paddle billing events across a binding key rotation", () => {
  const OLD = "billing-old-secret-that-is-at-least-32-characters";
  const boundBeforeRotation = createCheckoutBinding({ ...bindingInput, offerCode: "observer_access" }, OLD,
    new Date("2026-07-29T07:00:00.000Z"));
  const renewal = body("transaction.completed", {
    id: `txn_${"r".repeat(26)}`,
    customer_id: `ctm_${"c".repeat(26)}`,
    subscription_id: `sub_${"s".repeat(26)}`,
    custom_data: boundBeforeRotation,
    items: [{ quantity: 1, price: { id: OBSERVER_PRICE } }],
  });
  const lifecycle = body("subscription.updated", {
    id: `sub_${"s".repeat(26)}`,
    customer_id: `ctm_${"c".repeat(26)}`,
    status: "active",
    custom_data: boundBeforeRotation,
    items: [{ quantity: 1, price: { id: OBSERVER_PRICE } }],
  }, "u");

  it("quarantines a renewal signed under the replaced key while no previous key is configured", () => {
    expect(parsePaddleBillingAction(renewal, env)).toMatchObject({ action: "ignored", reason: "binding_invalid" });
    expect(parsePaddleBillingAction(lifecycle, env)).toMatchObject({ action: "ignored", reason: "binding_invalid" });
    for (const blank of ["", "   ", "p".repeat(31)]) {
      expect(parsePaddleBillingAction(renewal, { ...env, FOUNDATION_BILLING_HMAC_PREVIOUS: blank }))
        .toMatchObject({ action: "ignored", reason: "binding_invalid" });
    }
  });

  it("projects the same renewal once the replaced key is configured as previous", () => {
    const rotated = { ...env, FOUNDATION_BILLING_HMAC_PREVIOUS: OLD };
    expect(parsePaddleBillingAction(renewal, rotated)).toMatchObject({
      action: "allowance",
      offerCode: "observer_access",
      checkoutBindingNonce: boundBeforeRotation.tavonel_nonce,
      priceId: OBSERVER_PRICE,
    });
    expect(parsePaddleBillingAction(lifecycle, rotated)).toMatchObject({
      action: "subscription",
      subscriptionStatus: "active",
      checkoutBindingNonce: boundBeforeRotation.tavonel_nonce,
    });
    // A current-key binding projects identically with or without the previous key.
    const current = body("transaction.completed", {
      id: `txn_${"t".repeat(26)}`,
      customer_id: `ctm_${"c".repeat(26)}`,
      subscription_id: `sub_${"s".repeat(26)}`,
      custom_data: checkoutBinding(),
      items: [{ quantity: 1, price: { id: OBSERVER_PRICE } }],
    });
    expect(parsePaddleBillingAction(current, rotated)).toEqual(parsePaddleBillingAction(current, env));
  });

  it("does not accept a key that never signed, nor the previous key in place of a missing current key", () => {
    expect(parsePaddleBillingAction(renewal, {
      ...env, FOUNDATION_BILLING_HMAC_PREVIOUS: "unrelated-secret-that-is-at-least-32-characters",
    })).toMatchObject({ action: "ignored", reason: "binding_invalid" });
    expect(parsePaddleBillingAction(renewal, {
      PADDLE_PRICE_OBSERVER_ACCESS: OBSERVER_PRICE, FOUNDATION_BILLING_HMAC_PREVIOUS: OLD,
    })).toMatchObject({ action: "ignored", reason: "binding_invalid" });
  });
});

describe("catalog v2 leaves the retired offers' webhooks resolvable", () => {
  const v2Env = {
    ...env,
    PADDLE_PRICE_STUDIO_ACCESS: `pri_${"s".repeat(26)}`,
    PADDLE_PRICE_PERSONAL: `pri_${"p".repeat(26)}`,
    PADDLE_PRICE_DEVELOPER: `pri_${"d".repeat(26)}`,
    PADDLE_PRICE_TEAM: `pri_${"t".repeat(26)}`,
    PADDLE_PRICE_BUSINESS: `pri_${"b".repeat(26)}`,
  };
  const renewal = (custom_data: unknown, priceId = OBSERVER_PRICE) => body("transaction.completed", {
    id: `txn_${"t".repeat(26)}`,
    customer_id: `ctm_${"c".repeat(26)}`,
    subscription_id: `sub_${"s".repeat(26)}`,
    custom_data,
    items: [{ quantity: 1, price: { id: priceId } }],
  });

  it("parses an observer_access renewal (checkout-v1 and legacy-v2) to allowance with the v2 env set", () => {
    expect(parsePaddleBillingAction(renewal(checkoutBinding()), v2Env)).toMatchObject({
      action: "allowance", offerCode: "observer_access", priceId: OBSERVER_PRICE, configuredCreditDelta: 2_000,
      checkoutBindingPolicyVersion: "checkout-v1",
    });
    expect(parsePaddleBillingAction(renewal(legacyCheckoutBinding()), v2Env)).toMatchObject({
      action: "allowance", offerCode: "observer_access", priceId: OBSERVER_PRICE, configuredCreditDelta: 2_000,
      checkoutBindingPolicyVersion: "legacy-v2",
    });
  });

  it("does not let PADDLE_PRICE_PERSONAL pointed at the legacy price re-label that renewal (failure path)", () => {
    const pointed = { ...v2Env, PADDLE_PRICE_PERSONAL: OBSERVER_PRICE };
    expect(parsePaddleBillingAction(renewal(legacyCheckoutBinding()), pointed)).toMatchObject({
      offerCode: "observer_access", configuredCreditDelta: 2_000,
    });
  });

  /*
    WO-REL-1: opening the V22 sale is an env change on the same SHA. A legacy subscriber's renewal parses to the same
    projection with the sale closed (no V22 price), open (both set) and misconfigured (one set, or one malformed).
  */
  it("projects a legacy renewal identically whether the V22 sale is closed, open or misconfigured", () => {
    const closed = { ...env, PADDLE_PRICE_STUDIO_ACCESS: `pri_${"s".repeat(26)}` };
    const states = [
      closed,
      { ...closed, PADDLE_PRICE_PERSONAL: `pri_${"p".repeat(26)}`, PADDLE_PRICE_DEVELOPER: `pri_${"d".repeat(26)}` },
      { ...closed, PADDLE_PRICE_PERSONAL: `pri_${"p".repeat(26)}` },
      { ...closed, PADDLE_PRICE_PERSONAL: `pri_${"p".repeat(26)}`, PADDLE_PRICE_DEVELOPER: "pri_not_a_price" },
    // WO-REL-5: and in every page-meter cohort state (unset, canary list, rollout, malformed).
    ].flatMap((state) => [state, ...["pilot-canary01", "*", " *"].map((cohort) => ({ ...state, TAVONEL_PAGE_METER_COHORT: cohort }))]);
    for (const binding of [checkoutBinding(), legacyCheckoutBinding()]) {
      const event = renewal(binding);
      const projections = states.map((state) => parsePaddleBillingAction(event, state));
      expect(projections[0]).toMatchObject({ action: "allowance", offerCode: "observer_access", configuredCreditDelta: 2_000 });
      for (const projection of projections) expect(projection).toEqual(projections[0]);
    }
  });

  it("still parses a subscription.updated for studio_access", () => {
    const studioPrice = `pri_${"s".repeat(26)}`;
    const binding = createCheckoutBinding({ ...bindingInput, offerCode: "studio_access" }, SECRET, new Date(EVENT_AT));
    expect(parsePaddleBillingAction(body("subscription.updated", {
      id: `sub_${"s".repeat(26)}`,
      customer_id: `ctm_${"c".repeat(26)}`,
      status: "active",
      custom_data: binding,
      items: [{ quantity: 1, price: { id: studioPrice } }],
    }), v2Env)).toMatchObject({ action: "subscription", offerCode: "studio_access", configuredCreditDelta: 10_000 });
  });
});
