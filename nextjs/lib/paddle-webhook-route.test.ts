import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  verify: vi.fn(() => true),
  parse: vi.fn(),
  apply: vi.fn(),
  quarantine: vi.fn(),
  funnel: vi.fn(),
  alert: vi.fn(),
}));

vi.mock("@/lib/paddle-webhook", () => ({ verifyPaddleSignature: mocks.verify }));
vi.mock("@/lib/paddle-billing-event", () => ({ parsePaddleBillingAction: mocks.parse }));
vi.mock("@/lib/billing-store", () => ({
  applyFoundationBillingAction: mocks.apply,
  quarantineFoundationBillingEnvelope: mocks.quarantine,
}));
vi.mock("@/lib/operations-p0", () => ({ deliverOperationsAlert: mocks.alert }));
vi.mock("@/lib/funnel-events", () => ({ recordServerFunnel: mocks.funnel }));

const { POST } = await import("../app/api/paddle/webhook/route");
const eventId = `evt_${"a".repeat(26)}`;
const request = () => new Request("https://tavonel.com/api/paddle/webhook", {
  method: "POST", body: "{}", headers: { "paddle-signature": "signed" },
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("PADDLE_WEBHOOK_SECRET", "test-secret");
  // The route checks the binding key before parsing (billing integrity, lib/billing-secrets.ts).
  vi.stubEnv("FOUNDATION_BILLING_HMAC", "b".repeat(40));
  mocks.verify.mockReturnValue(true);
  mocks.alert.mockResolvedValue({ ok: true, code: "ALERT_DELIVERED", dedupeKey: "k" });
});
afterEach(() => vi.unstubAllEnvs());

describe("Paddle webhook acknowledgement", () => {
  it("requests redelivery when a subscription lifecycle event precedes checkout bootstrap", async () => {
    mocks.parse.mockReturnValue({ action: "subscription", eventId, eventType: "subscription.canceled" });
    mocks.apply.mockResolvedValue({ ok: true, result: {
      status: "binding_rejected", reason: "checkout_binding_bootstrap_event_invalid",
    } });
    const response = await POST(request());
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: "EVENT_DEPENDENCY_PENDING", eventId });
  });

  it("acknowledges a paid rejection only after the ledger has quarantined it", async () => {
    mocks.parse.mockReturnValue({ action: "allowance", eventId, eventType: "transaction.completed" });
    mocks.apply.mockResolvedValue({ ok: true, result: {
      status: "binding_rejected", reason: "checkout_intent_missing",
    } });
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ code: "EVENT_QUARANTINED", eventId });
  });

  it("does not acknowledge an unmappable paid event until its quarantine write succeeds", async () => {
    mocks.parse.mockReturnValue({ action: "ignored", eventId, eventType: "transaction.completed", reason: "binding_invalid" });
    mocks.quarantine.mockResolvedValueOnce({ ok: false, code: "BILLING_QUARANTINE_FAILED" })
      .mockResolvedValueOnce({ ok: true });
    expect((await POST(request())).status).toBe(503);
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ code: "EVENT_QUARANTINED", eventId });
    expect(mocks.quarantine).toHaveBeenCalledTimes(2);
  });

  it("pages for a quarantined envelope and still acknowledges when the alert path throws", async () => {
    mocks.parse.mockReturnValue({ action: "ignored", eventId, eventType: "transaction.completed", reason: "binding_invalid" });
    mocks.quarantine.mockResolvedValue({ ok: true });
    mocks.alert.mockRejectedValue(new Error("receiver down"));
    expect((await POST(request())).status).toBe(200);
    expect(mocks.alert).toHaveBeenCalledWith(expect.objectContaining({
      service: "billing", severity: "critical", summary: expect.stringContaining("binding_invalid"),
    }), expect.any(Number));
  });

  it("pages for a ledger refusal but not for the expected bootstrap ordering", async () => {
    mocks.parse.mockReturnValue({ action: "allowance", eventId, eventType: "transaction.completed" });
    mocks.apply.mockResolvedValueOnce({ ok: true, result: { status: "binding_rejected", reason: "checkout_intent_missing" } })
      .mockResolvedValueOnce({ ok: true, result: { status: "binding_rejected", reason: "checkout_binding_bootstrap_event_invalid" } });
    await POST(request());
    expect(mocks.alert).toHaveBeenCalledOnce();
    mocks.parse.mockReturnValue({ action: "subscription", eventId, eventType: "subscription.updated" });
    await POST(request());
    expect(mocks.alert).toHaveBeenCalledOnce();
  });

  it.each([
    [{ ok: true, code: "ALERT_DELIVERED" }, 200],
    [{ ok: false, code: "ALERT_RECEIVER_UNCONFIGURED" }, 200],
    [{ ok: false, code: "ALERT_DELIVERY_FAILED" }, 503],
  ])("answers a review-required adjustment after the alert %o with %i and applies nothing", async (delivery, status) => {
    mocks.parse.mockReturnValue({
      action: "ignored", eventId, eventType: "adjustment.created", reason: "adjustment_partial_manual_review",
      adjustmentId: `adj_${"a".repeat(26)}`, transactionId: `txn_${"t".repeat(26)}`,
    });
    mocks.alert.mockResolvedValue(delivery);
    expect((await POST(request())).status).toBe(status);
    expect(mocks.alert).toHaveBeenCalledOnce();
    // The summary must survive the 240-character cut with every identifier and the reason intact.
    expect(mocks.alert.mock.calls[0]![0].summary).toContain("adjustment_partial_manual_review");
    expect(mocks.apply).not.toHaveBeenCalled();
    expect(mocks.quarantine).not.toHaveBeenCalled();
  });

  it("counts only an applied activation, not a stale upgrade awaiting replay", async () => {
    mocks.parse.mockReturnValue({ action: "subscription", eventId, eventType: "subscription.activated", offerCode: "studio_access" });
    mocks.apply.mockResolvedValueOnce({ ok: true, result: { status: "stale_or_mismatched_subscription" } })
      .mockResolvedValueOnce({ ok: true, result: { status: "processed_subscription_upgrade" } });
    expect((await POST(request())).status).toBe(200);
    expect(mocks.funnel).not.toHaveBeenCalled();
    expect((await POST(request())).status).toBe(200);
    expect(mocks.funnel).toHaveBeenCalledOnce();
  });

  it("does not count a duplicate Paddle activation as a new subscription", async () => {
    mocks.parse.mockReturnValue({ action: "subscription", eventId, eventType: "subscription.activated", offerCode: "studio_access" });
    mocks.apply.mockResolvedValue({ ok: true, result: { status: "duplicate" } });
    expect((await POST(request())).status).toBe(200);
    expect(mocks.funnel).not.toHaveBeenCalled();
  });
});
