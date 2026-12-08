import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY_EPOCH, estimateRoutes, readPolicyEpoch, readRouteCard, scopeHandleFor, scopeSnapshotId } from "@/lib/v36/compile-routes";

/*
  The route card is configuration, and it is the only place a preflight can get routes from. Unset means no
  route qualifies — never a default route, never a made-up price. These tests hold that, and the cost interval.
*/

const CARD = JSON.stringify([
  { routeId: "route-b", provider: "provider-b", region: "eu", currency: "USD", unitsPerDocument: 9 },
  { routeId: "route-a", provider: "provider-a", region: "kr", currency: "USD", unitsPerDocument: 3 },
]);

describe("the route card", () => {
  it("is empty, not invalid, when unset", () => {
    expect(readRouteCard({})).toEqual({ ok: true, routes: [], currency: null });
  });

  it("reads a card of one currency and sorts it deterministically", () => {
    const card = readRouteCard({ TAVONEL_COMPILE_ROUTE_CARD: CARD });
    expect(card.ok).toBe(true);
    if (!card.ok) return;
    expect(card.currency).toBe("USD");
    expect(card.routes.map((route) => route.routeId)).toEqual(["route-b", "route-a"]);
  });

  it("refuses mixed currencies, a duplicate route, a negative price and malformed JSON", () => {
    const won = { routeId: "route-c", provider: "provider-c", region: "kr", currency: "KRW", unitsPerDocument: 1 };
    expect(readRouteCard({ TAVONEL_COMPILE_ROUTE_CARD: JSON.stringify([{ routeId: "route-a", provider: "provider-a", region: "kr", currency: "USD", unitsPerDocument: 1 }, won]) }))
      .toEqual({ ok: false, code: "ROUTE_CARD_INVALID" });
    const route = { routeId: "route-a", provider: "provider-a", region: "kr", currency: "USD", unitsPerDocument: 1 };
    expect(readRouteCard({ TAVONEL_COMPILE_ROUTE_CARD: JSON.stringify([route, route]) })).toEqual({ ok: false, code: "ROUTE_CARD_INVALID" });
    expect(readRouteCard({ TAVONEL_COMPILE_ROUTE_CARD: JSON.stringify([{ ...route, unitsPerDocument: -1 }]) })).toEqual({ ok: false, code: "ROUTE_CARD_INVALID" });
    expect(readRouteCard({ TAVONEL_COMPILE_ROUTE_CARD: "{" })).toEqual({ ok: false, code: "ROUTE_CARD_INVALID" });
  });
});

describe("the cost interval", () => {
  it("is the cheapest and dearest qualified route times the documents", () => {
    const estimate = estimateRoutes(readRouteCard({ TAVONEL_COMPILE_ROUTE_CARD: CARD }), 4);
    expect(estimate).toMatchObject({ costInterval: { currency: "USD", minUnits: 12, maxUnits: 36 } });
    expect(estimate?.routes).toHaveLength(2);
  });

  it("is null with no route, no currency, or an impossible count", () => {
    expect(estimateRoutes(readRouteCard({}), 2)).toBeNull();
    expect(estimateRoutes(readRouteCard({ TAVONEL_COMPILE_ROUTE_CARD: CARD }), 0)).toBeNull();
  });
});

describe("the epoch and the scope", () => {
  it("reads a policy epoch, and falls back to the default only for a malformed one", () => {
    expect(readPolicyEpoch({ TAVONEL_POLICY_EPOCH: "p7" })).toBe("p7");
    expect(readPolicyEpoch({})).toBe(DEFAULT_POLICY_EPOCH);
    expect(readPolicyEpoch({ TAVONEL_POLICY_EPOCH: "not a token" })).toBe(DEFAULT_POLICY_EPOCH);
  });

  it("names one scope for one document set, in any order, and another when the epoch moves", () => {
    const a = "11111111-1111-4111-8111-111111111111";
    const b = "22222222-2222-4222-8222-222222222222";
    const handle = scopeHandleFor("pilot-1", "collection-cccc", [a, b]);
    expect(handle).toBe(scopeHandleFor("pilot-1", "collection-cccc", [b, a]));
    expect(handle).toMatch(/^scope-[a-f0-9]{32}$/);
    expect(scopeSnapshotId("pilot-1", "collection-cccc", [a, b], 4)).toBe(scopeSnapshotId("pilot-1", "collection-cccc", [b, a], 4));
    expect(scopeSnapshotId("pilot-1", "collection-cccc", [a, b], 4)).not.toBe(scopeSnapshotId("pilot-1", "collection-cccc", [a, b], 5));
  });
});
