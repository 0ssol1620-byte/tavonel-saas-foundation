import { describe, expect, it } from "vitest";
import { reservedSlotCount, selectContextUnits, type ContextCandidate } from "./context-selection";
import type { QueryShape } from "./query-expansion";

const SINGLE: QueryShape = { listLike: false, bothLike: false, countLike: false };
const LIST: QueryShape = { listLike: true, bothLike: false, countLike: false };
const BOTH: QueryShape = { listLike: true, bothLike: true, countLike: false };

function candidate(
  unitId: string,
  overrides: Partial<ContextCandidate> = {},
): ContextCandidate {
  return {
    unitId,
    text: `distinct evidence text for ${unitId} about topic ${unitId}`,
    facetRank: null,
    entityMentions: [],
    ...overrides,
  };
}

function pool(count: number, overrides: Record<number, Partial<ContextCandidate>> = {}) {
  return Array.from({ length: count }, (_, index) =>
    candidate(`u${index + 1}`, overrides[index + 1]));
}

describe("reservedSlotCount", () => {
  it("reserves more for list/count/shared questions and none for a tiny context", () => {
    expect(reservedSlotCount(10, LIST)).toBe(3);
    expect(reservedSlotCount(10, SINGLE)).toBe(1);
    expect(reservedSlotCount(25, LIST)).toBe(3);
    expect(reservedSlotCount(3, LIST)).toBe(0);
  });
});

describe("selectContextUnits", () => {
  it("returns the plain top-K when no facet winner exists below the cut", () => {
    const selection = selectContextUnits(pool(20), 10, LIST, []);
    expect(selection.unitIds).toEqual(pool(10).map((entry) => entry.unitId));
    expect(selection.reservedUnitIds).toEqual([]);
  });

  it("spends reserved slots on facet winners, displacing only the lowest base picks", () => {
    const selection = selectContextUnits(
      pool(20, { 14: { facetRank: 1 }, 16: { facetRank: 2 }, 18: { facetRank: 4 } }),
      10, LIST, [],
    );
    expect(selection.unitIds).toHaveLength(10);
    expect(selection.reservedUnitIds).toEqual(["u14", "u16", "u18"]);
    expect(selection.unitIds.slice(0, 7)).toEqual(["u1", "u2", "u3", "u4", "u5", "u6", "u7"]);
    expect(selection.unitIds).not.toContain("u8");
  });

  it("does not spend a reserved slot on weak facet support", () => {
    const selection = selectContextUnits(pool(20, { 15: { facetRank: 9 } }), 10, LIST, []);
    expect(selection.reservedUnitIds).toEqual([]);
    expect(selection.unitIds).toContain("u10");
  });

  it("backfills unspent reserved slots in ranked order", () => {
    const selection = selectContextUnits(pool(20, { 15: { facetRank: 1 } }), 10, LIST, []);
    expect(selection.unitIds).toHaveLength(10);
    expect(selection.reservedUnitIds).toEqual(["u15"]);
    expect(selection.unitIds).toContain("u8");
    expect(selection.unitIds).toContain("u9");
    expect(selection.unitIds).not.toContain("u10");
  });

  it("defers near-duplicates behind distinct evidence for a list question", () => {
    const duplicateText = "Joanna is allergic to most reptiles and animals with fur";
    const candidates = pool(12, {
      1: { text: duplicateText },
      2: { text: duplicateText },
      3: { text: duplicateText },
    });
    const selection = selectContextUnits(candidates, 10, LIST, []);
    expect(selection.unitIds.slice(0, 3)).toEqual(["u1", "u4", "u5"]);
    expect(selection.unitIds).toHaveLength(10);
  });

  it("keeps near-duplicates in ranked order for a single-fact question", () => {
    const duplicateText = "the notice period is forty five days from receipt";
    const candidates = pool(12, { 1: { text: duplicateText }, 2: { text: duplicateText } });
    const selection = selectContextUnits(candidates, 10, SINGLE, []);
    expect(selection.unitIds.slice(0, 2)).toEqual(["u1", "u2"]);
  });

  it("prefers the party the base picks cover least for a both question", () => {
    const candidates = pool(20, {
      1: { entityMentions: ["jean"] },
      2: { entityMentions: ["jean"] },
      3: { entityMentions: ["jean"] },
      12: { facetRank: 1, entityMentions: ["jean"] },
      14: { facetRank: 3, entityMentions: ["john"] },
    });
    const selection = selectContextUnits(candidates, 10, BOTH, ["jean", "john"]);
    expect(selection.reservedUnitIds[0]).toBe("u14");
  });

  it("never exceeds the limit and returns everything when the pool fits", () => {
    expect(selectContextUnits(pool(20), 10, LIST, []).unitIds).toHaveLength(10);
    const small = selectContextUnits(pool(4, { 4: { facetRank: 1 } }), 10, LIST, []);
    expect(small.unitIds).toEqual(["u1", "u2", "u3", "u4"]);
    expect(small.reservedUnitIds).toEqual([]);
  });
});