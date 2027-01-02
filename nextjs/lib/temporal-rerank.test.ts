import { describe, expect, it } from "vitest";
import { isIsoDay, parseIsoDay } from "./iso-day";
import {
  applyTemporalBoost,
  buildRerankText,
  computeRangeProximity,
  orderForReader,
  parseQueryTimeRange,
  TEMPORAL_BOOST_MAX,
  TEMPORAL_BOOST_MIN,
} from "./temporal-rerank";

const NOW = new Date("2026-12-19T00:00:00Z");

describe("iso-day", () => {
  it("accepts only real YYYY-MM-DD calendar dates", () => {
    expect(parseIsoDay("2023-03-05")).toBe(Date.UTC(2023, 2, 5));
    expect(parseIsoDay("2024-02-29")).not.toBeNull();
    expect(parseIsoDay("2023-02-29")).toBeNull();
    expect(parseIsoDay("2023-02-30")).toBeNull();
    expect(parseIsoDay("2023-3-5")).toBeNull();
    expect(parseIsoDay(null)).toBeNull();
    expect(isIsoDay("2023-03-05")).toBe(true);
    expect(isIsoDay("not a date")).toBe(false);
  });
});

describe("buildRerankText", () => {
  it("leaves an undated unit text byte-identical", () => {
    expect(buildRerankText({ text: "Payment terms are net 30 days." })).toBe("Payment terms are net 30 days.");
    expect(buildRerankText({ text: "Payment terms are net 30 days.", validFrom: null, validTo: null }))
      .toBe("Payment terms are net 30 days.");
  });

  it("prepends the date header with the long and ISO forms", () => {
    expect(buildRerankText({ text: "Payment terms are net 30 days.", validFrom: "2023-03-05" }))
      .toBe("[Date: March 05, 2023 (2023-03-05)] Payment terms are net 30 days.");
  });

  it("marks a superseded interval with SUPERSEDED_AT inside the date header", () => {
    expect(buildRerankText({
      text: "Payment terms are net 30 days.",
      validFrom: "2023-03-05",
      validTo: "2024-01-01",
    })).toBe("[Date: March 05, 2023 (2023-03-05) | SUPERSEDED_AT:2024-01-01] Payment terms are net 30 days.");
  });

  it("fails closed on invalid or inverted dates instead of fabricating a header", () => {
    expect(buildRerankText({ text: "x", validFrom: "2023-02-30" })).toBe("x");
    expect(buildRerankText({ text: "x", validFrom: "2024-01-01", validTo: "2023-01-01" }))
      .toBe("[Date: January 01, 2024 (2024-01-01)] x");
  });
});

describe("parseQueryTimeRange", () => {
  it("resolves an absolute date already in the question without an anchor", () => {
    expect(parseQueryTimeRange("What was the fee on 2023-06-01?")).toEqual({
      start: "2023-06-01",
      endExclusive: "2023-06-02",
    });
  });

  it("resolves a relative expression against the question date when provided", () => {
    expect(parseQueryTimeRange("What did I do last week?", "2023-05-15")).toEqual({
      start: "2023-05-08",
      endExclusive: "2023-05-15",
    });
  });

  it("returns null when nothing resolves or the anchor is malformed, never today", () => {
    expect(parseQueryTimeRange("What is the notice period?")).toBeNull();
    expect(parseQueryTimeRange("What did I do last week?", "not-a-date")).toBeNull();
    expect(parseQueryTimeRange("What did I do last week?", "2023-02-30")).toBeNull();
  });
});

describe("computeRangeProximity", () => {
  it("is 1 inside the half-open range and decays to 0 one year outside it", () => {
    const range = { start: "2023-06-01", endExclusive: "2023-06-02" };
    expect(computeRangeProximity("2023-06-01", range)).toBe(1);
    expect(computeRangeProximity("2023-06-01T00:00:00Z", range)).toBe(0.5);
    expect(computeRangeProximity(null, range)).toBe(0.5);
    expect(computeRangeProximity("2023-06-01", null)).toBe(0.5);
    expect(computeRangeProximity("2024-06-01", range)).toBe(0);
    const halfway = computeRangeProximity("2022-12-01", range);
    expect(halfway).toBeGreaterThan(0);
    expect(halfway).toBeLessThan(1);
  });
});

describe("applyTemporalBoost", () => {
  it("keeps every temporal multiplier inside [0.81, 1.21], including extremes", () => {
    const boosted = applyTemporalBoost(
      [
        { id: "ancient-superseded", rerankerScore: 0, validFrom: "2000-01-01", validTo: "2001-01-01" },
        { id: "distant-future", rerankerScore: 1, validFrom: "2099-01-01", validTo: null },
        { id: "in-range-recent", rerankerScore: 2, validFrom: "2026-12-19", validTo: null },
        { id: "undated", rerankerScore: 3 },
      ],
      { now: NOW, queryTimeRange: { start: "2026-12-19", endExclusive: "2026-12-20" } },
    );
    for (const item of boosted) {
      expect(item.temporalMultiplier).toBeGreaterThanOrEqual(TEMPORAL_BOOST_MIN);
      expect(item.temporalMultiplier).toBeLessThanOrEqual(TEMPORAL_BOOST_MAX);
    }
    expect(boosted.find((item) => item.id === "in-range-recent")!.temporalMultiplier).toBeCloseTo(1.21, 6);
    expect(boosted.find((item) => item.id === "undated")!.temporalMultiplier).toBeCloseTo(1.0, 6);
  });

  it("breaks an equal-score knowledge update toward the newer, open claim", () => {
    const boosted = applyTemporalBoost(
      [
        { id: "old", rerankerScore: 0, validFrom: "2024-01-01", validTo: "2025-01-01" },
        { id: "new", rerankerScore: 0, validFrom: "2025-01-01", validTo: null },
      ],
      { now: NOW },
    );
    expect(boosted.map((item) => item.id)).toEqual(["new", "old"]);
    expect(boosted[0]!.temporalMultiplier).toBeGreaterThan(boosted[1]!.temporalMultiplier);
    expect(boosted[1]!.temporalMultiplier).toBeCloseTo(0.81, 6); // clamped: old recency * 0.85 superseded
  });

  it("lifts the superseded fact for a question whose time range points at it", () => {
    const candidates = [
      { id: "old", rerankerScore: 0, validFrom: "2023-01-15", validTo: "2025-02-01" },
      { id: "new", rerankerScore: 0, validFrom: "2025-02-01", validTo: null },
    ];
    const range = parseQueryTimeRange("What was the fee on 2023-06-01?");
    const boosted = applyTemporalBoost(candidates, { now: NOW, queryTimeRange: range });
    expect(boosted.map((item) => item.id)).toEqual(["old", "new"]);
  });

  it("is the identity on order and multiplier when no unit carries validity metadata", () => {
    const boosted = applyTemporalBoost(
      [
        { id: "a", rerankerScore: 0.2 },
        { id: "b", rerankerScore: 1.4 },
        { id: "c", rerankerScore: 0.2 },
      ],
      { now: NOW },
    );
    expect(boosted.map((item) => item.id)).toEqual(["b", "a", "c"]);
    expect(boosted.every((item) => item.temporalMultiplier === 1)).toBe(true);
    expect(boosted[0]!.finalScore).toBeCloseTo(1 / (1 + Math.exp(-1.4)), 10);
    expect(boosted[1]!.finalScore).toBeCloseTo(1 / (1 + Math.exp(-0.2)), 10);
  });
});

describe("orderForReader", () => {
  it("packs dated units oldest-first and puts undated units last in their original order", () => {
    const input = [
      { id: "undated-1", validFrom: null },
      { id: "newer", validFrom: "2025-02-01" },
      { id: "undated-2" },
      { id: "older", validFrom: "2023-01-15" },
      { id: "tie-a", validFrom: "2024-05-05" },
      { id: "tie-b", validFrom: "2024-05-05" },
    ];
    expect(orderForReader(input).map((item) => item.id)).toEqual([
      "older", "tie-a", "tie-b", "newer", "undated-1", "undated-2",
    ]);
    // Pure: the input array is not reordered.
    expect(input.map((item) => item.id)).toEqual([
      "undated-1", "newer", "undated-2", "older", "tie-a", "tie-b",
    ]);
  });

  it("is the identity when every unit is undated", () => {
    const input = [{ id: "a" }, { id: "b", validFrom: null }, { id: "c" }];
    expect(orderForReader(input).map((item) => item.id)).toEqual(["a", "b", "c"]);
  });
});

describe("applyTemporalBoost with probability scores", () => {
  // A clearly relevant but superseded unit against a barely relevant current one.
  const candidates = [
    { id: "relevant-old", rerankerScore: 0.6, validFrom: "2024-01-01", validTo: "2025-01-01" },
    { id: "irrelevant-new", rerankerScore: 0.05, validFrom: "2026-12-01", validTo: null },
  ];

  it("does not apply a second sigmoid: finalScore is the probability times the multiplier", () => {
    const boosted = applyTemporalBoost(candidates, { now: NOW, probabilityScores: true });
    expect(boosted.map((item) => item.id)).toEqual(["relevant-old", "irrelevant-new"]);
    for (const item of boosted) {
      expect(item.finalScore).toBeCloseTo(item.rerankerScore * item.temporalMultiplier, 12);
    }
  });

  it("keeps the earlier double-sigmoid ordering by default", () => {
    const boosted = applyTemporalBoost(candidates, { now: NOW });
    expect(boosted.map((item) => item.id)).toEqual(["irrelevant-new", "relevant-old"]);
    for (const item of boosted) {
      expect(item.finalScore).toBe(1 / (1 + Math.exp(-item.rerankerScore)) * item.temporalMultiplier);
    }
  });

  it("still maps a raw logit outside [0, 1] through the sigmoid once", () => {
    const [item] = applyTemporalBoost([{ id: "logit", rerankerScore: 3 }], { now: NOW, probabilityScores: true });
    expect(item!.finalScore).toBeCloseTo(1 / (1 + Math.exp(-3)), 12);
  });
});
