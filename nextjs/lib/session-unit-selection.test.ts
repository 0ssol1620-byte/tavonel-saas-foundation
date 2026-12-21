import { describe, expect, it } from "vitest";
import { selectOneUnitPerSession } from "./session-unit-selection";

const c = (id: string, sessionId: string | null | undefined) => ({ id, sessionId });

describe("selectOneUnitPerSession", () => {
  it("keeps the best-ranked unit of each session and stops at the limit", () => {
    const ranked = [c("a1", "A"), c("a2", "A"), c("b1", "B"), c("a3", "A"), c("c1", "C"), c("d1", "D")];
    expect(selectOneUnitPerSession(ranked, 3)).toEqual({ selectedIds: ["a1", "b1", "c1"], backfilledCount: 0 });
  });

  it("lets a lower-ranked session displace the extra units of a strong session (the point of the rule)", () => {
    const ranked = [c("a1", "A"), c("a2", "A"), c("a3", "A"), c("a4", "A"), c("a5", "A"), c("b1", "B"), c("c1", "C")];
    expect(selectOneUnitPerSession(ranked, 5).selectedIds).toEqual(["a1", "b1", "c1", "a2", "a3"]);
    expect(selectOneUnitPerSession(ranked, 3).selectedIds).toEqual(["a1", "b1", "c1"]);
  });

  it("backfills skipped duplicates in ranked order when there are fewer distinct sessions than the limit", () => {
    const ranked = [c("a1", "A"), c("a2", "A"), c("b1", "B"), c("a3", "A")];
    expect(selectOneUnitPerSession(ranked, 4)).toEqual({ selectedIds: ["a1", "b1", "a2", "a3"], backfilledCount: 2 });
    expect(selectOneUnitPerSession(ranked, 10)).toEqual({ selectedIds: ["a1", "b1", "a2", "a3"], backfilledCount: 2 });
  });

  it("is identical to the plain top-K when every candidate is its own session", () => {
    const ranked = [c("u1", "S1"), c("u2", "S2"), c("u3", "S3"), c("u4", "S4")];
    expect(selectOneUnitPerSession(ranked, 3)).toEqual({ selectedIds: ["u1", "u2", "u3"], backfilledCount: 0 });
  });

  it("treats a unit without a session as its own session", () => {
    const ranked = [c("x1", null), c("x2", undefined), c("x3", ""), c("a1", "A"), c("a2", "A")];
    expect(selectOneUnitPerSession(ranked, 4).selectedIds).toEqual(["x1", "x2", "x3", "a1"]);
  });

  it("returns nothing for an empty list or a non-positive / non-finite limit, and does not mutate the input", () => {
    const ranked = [c("a1", "A"), c("a2", "A")];
    const copy = JSON.stringify(ranked);
    expect(selectOneUnitPerSession([], 5)).toEqual({ selectedIds: [], backfilledCount: 0 });
    for (const limit of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(selectOneUnitPerSession(ranked, limit)).toEqual({ selectedIds: [], backfilledCount: 0 });
    }
    expect(JSON.stringify(ranked)).toBe(copy);
  });

  it("floors a fractional limit", () => {
    const ranked = [c("a1", "A"), c("b1", "B"), c("c1", "C")];
    expect(selectOneUnitPerSession(ranked, 2.9).selectedIds).toEqual(["a1", "b1"]);
  });
});
