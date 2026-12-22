import { describe, expect, it } from "vitest";
import { billingActions } from "@/components/v34/routes/billing/billing";

describe("/billing hub", () => {
  it("links the four destinations a reader needs, in order", () => {
    expect(billingActions(true, false).map((a) => a.href)).toEqual([
      "/workspace/settings?view=plan", "/pricing", "/refunds", "/contact",
    ]);
  });

  it("never says checkout is open unless live charges are enabled", () => {
    for (const live of [true, false]) {
      expect(billingActions(live, false).find((a) => a.href === "/pricing")?.status).toMatch(/not open yet/);
      expect(billingActions(live, false).find((a) => a.href === "/refunds")?.status).toMatch(/No live charges/);
    }
    expect(billingActions(true, true).find((a) => a.href === "/pricing")?.status).toBe("Card checkout is open.");
  });
});
