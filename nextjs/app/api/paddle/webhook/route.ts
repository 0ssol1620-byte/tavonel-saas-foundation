import { NextResponse } from "next/server";
import { applyFoundationBillingAction, quarantineFoundationBillingEnvelope } from "@/lib/billing-store";
import { recordServerFunnel } from "@/lib/funnel-events";
import { alertBillingQuarantine } from "@/lib/operations-alert-triggers";
import { readBillingSecret } from "@/lib/billing-secrets";
import { parsePaddleBillingAction } from "@/lib/paddle-billing-event";
import { verifyPaddleSignature } from "@/lib/paddle-webhook";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export async function POST(request: Request) {
  const headers = { "Cache-Control": "no-store" };
  const secret = process.env.PADDLE_WEBHOOK_SECRET;
  if (!secret) return NextResponse.json({ code: "BILLING_NOT_CONFIGURED" }, { status: 503, headers });
  const declaredLength = Number(request.headers.get("content-length") ?? "0");
  if (!Number.isFinite(declaredLength) || declaredLength > 512 * 1024) {
    return NextResponse.json({ code: "WEBHOOK_TOO_LARGE" }, { status: 413, headers });
  }
  const rawBody = await request.text();
  if (Buffer.byteLength(rawBody, "utf8") > 512 * 1024) {
    return NextResponse.json({ code: "WEBHOOK_TOO_LARGE" }, { status: 413, headers });
  }
  if (!verifyPaddleSignature(rawBody, request.headers.get("paddle-signature"), secret)) {
    return NextResponse.json({ code: "INVALID_SIGNATURE" }, { status: 401, headers });
  }
  /*
    A binding key we cannot use is our misconfiguration, not the customer's bad binding. Without
    this every paid event would be quarantined as binding_invalid with a 200, which Paddle never
    retries: charged, and no allowance. A 503 makes Paddle redeliver once the value is fixed.
  */
  const bindingKey = readBillingSecret("FOUNDATION_BILLING_HMAC");
  if (!bindingKey.ok) {
    console.error("foundation_billing_binding_key_refused", { code: bindingKey.code });
    return NextResponse.json({ code: "BILLING_NOT_CONFIGURED", reason: bindingKey.code }, { status: 503, headers });
  }
  /*
    The same holds for the previous key of a rotation (review PR201-R1 B1). It is optional, so an
    absent one is fine. But one that is set and refused would drop every binding signed before the
    rotation -- renewals, in-flight checkouts -- into binding_invalid with a 200: charged, and no
    allowance. Refuse with 503 instead, so Paddle redelivers once the value is fixed.
  */
  if (process.env.FOUNDATION_BILLING_HMAC_PREVIOUS) {
    const previousKey = readBillingSecret("FOUNDATION_BILLING_HMAC_PREVIOUS");
    if (!previousKey.ok) {
      console.error("foundation_billing_previous_binding_key_refused", { code: previousKey.code });
      return NextResponse.json({ code: "BILLING_NOT_CONFIGURED", reason: previousKey.code }, { status: 503, headers });
    }
  }
  const action = parsePaddleBillingAction(rawBody);
  if (!action) return NextResponse.json({ code: "EVENT_ENVELOPE_INVALID" }, { status: 422, headers });
  if (action.action === "ignored") {
    if (action.eventType === "transaction.completed" || action.eventType.startsWith("subscription.")) {
      const quarantined = await quarantineFoundationBillingEnvelope(action);
      if (!quarantined.ok) return NextResponse.json({ code: quarantined.code }, { status: 503, headers });
      console.error("foundation_billing_envelope_quarantined", { eventType: action.eventType, reason: action.reason });
      await alertBillingQuarantine({
        eventId: action.eventId, eventType: action.eventType, reason: action.reason,
        paid: action.eventType === "transaction.completed",
      });
      return NextResponse.json({ code: "EVENT_QUARANTINED", eventId: action.eventId, reason: action.reason }, { status: 200, headers });
    }
    if (action.eventType.startsWith("adjustment.") && action.adjustmentId) {
      console.error("foundation_billing_adjustment_review_required", { eventType: action.eventType, reason: action.reason });
      const delivery = await alertBillingQuarantine({
        eventId: action.eventId, eventType: action.eventType, reason: action.reason, paid: true,
        transactionId: action.transactionId, adjustmentId: action.adjustmentId,
      });
      // No ledger table accepts an adjustment rejection, so the alert is the only notice: a failed
      // post asks Paddle to redeliver. An unconfigured receiver cannot be fixed by retrying.
      if (!delivery.ok && delivery.code === "ALERT_DELIVERY_FAILED") {
        return NextResponse.json({ code: "BILLING_REVIEW_ALERT_UNDELIVERED" }, { status: 503, headers });
      }
      return NextResponse.json({ code: "EVENT_REVIEW_REQUIRED", eventId: action.eventId, reason: action.reason }, { status: 200, headers });
    }
    return NextResponse.json({ code: "EVENT_IGNORED", eventId: action.eventId, reason: action.reason }, { status: 200, headers });
  }
  const applied = await applyFoundationBillingAction(action);
  if (!applied.ok) return NextResponse.json({ code: applied.code }, { status: 503, headers });
  if (applied.result.status === "binding_rejected") {
    /*
      Acknowledged, not dropped: v6 wrote this refusal to `foundation_billing_event_rejections`
      in the same transaction, so a redelivery cannot change the answer and a 5xx would only buy
      Paddle retries. A refused payment is money received without an entitlement, so it is an
      error-level signal for whoever reconciles or refunds it.
    */
    const reason = typeof applied.result.reason === "string" ? applied.result.reason : "checkout_binding_rejected";
    const log = action.action === "purchase" || action.action === "allowance" ? console.error : console.warn;
    log("foundation_billing_event_quarantined", { eventType: action.eventType, action: action.action, reason });
    if (action.action === "subscription" && reason === "checkout_binding_bootstrap_event_invalid") {
      // A lifecycle notification may arrive before the completed transaction. Ask Paddle to
      // redeliver after the bootstrap; the first refusal remains in the private review ledger.
      return NextResponse.json({ code: "EVENT_DEPENDENCY_PENDING", eventId: action.eventId }, { status: 503, headers });
    }
    await alertBillingQuarantine({
      eventId: action.eventId, eventType: action.eventType, reason,
      paid: action.action === "purchase" || action.action === "allowance",
    });
    return NextResponse.json({ code: "EVENT_QUARANTINED", eventId: action.eventId, reason }, { status: 200, headers });
  }
  /*
    The paid hop, from the receipt rather than from the browser that came back from checkout.
    `checkout_completed` already counts the return trip; this counts the subscription the
    provider says is active, which is the one that can be reconciled against revenue.

    Only `subscription.activated`. Paddle's renewal arrives as a transaction against an existing
    subscription, and this handler sees one event at a time with no history to compare it to, so
    §15.2's `subscription_retained` is not derivable here -- it is a cohort reading, and
    `lib/activation-cohorts.ts` is where repeat value is computed.

    Count only a status actually projected into the account. v6 returns `duplicate` for normal
    redelivery, while v3 can return `stale_or_mismatched_subscription` until an upgrade can be
    replayed. Neither represents a newly started subscription.
  */
  if (action.action === "subscription"
    && action.eventType === "subscription.activated"
    && (applied.result.status === "processed" || applied.result.status === "processed_subscription_upgrade")) {
    recordServerFunnel("subscription_started", { offer: action.offerCode });
  }
  console.info("foundation_billing_event_applied", {
    eventType: action.eventType,
    action: action.action,
    result: typeof applied.result.status === "string" ? applied.result.status : "unknown",
    /*
      20260911130000: the included-page credit this grant expired, 0 on every other event.

      The expiry is a durable ledger row with its own `kind`, so nothing depends on this line --
      but a month's pages disappearing from a balance is the kind of thing support hears about
      before anyone queries the ledger, and the RPC already returns the number. An integer about
      the workspace's own billing: no document name, question, locator or key, and nothing route-,
      score- or cost-matrix-shaped.
    */
    expiredIncludedUnits:
      typeof applied.result.expiredIncludedUnits === "number" ? applied.result.expiredIncludedUnits : 0,
  });
  return NextResponse.json({ code: "EVENT_APPLIED", eventId: action.eventId, result: applied.result }, { status: 200, headers });
}
