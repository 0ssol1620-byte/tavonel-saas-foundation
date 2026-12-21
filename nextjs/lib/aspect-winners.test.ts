import { describe, expect, it } from "vitest";
import { ASPECT_WINNER_RRF_K, pickAspectWinners } from "./aspect-winners";

const set = (...ids: string[]) => new Set(ids);

describe("pickAspectWinners", () => {
  it("picks, per aspect, the unit its own lists agree on most", () => {
    const winners = pickAspectWinners(
      [
        [["income", "segment"], ["income", "notes"]],
        [["segment", "balance"], ["balance", "notes"]],
      ],
      set("income", "segment", "balance", "notes"),
    );
    expect(winners).toEqual(["income", "balance"]);
  });

  it("is rank-sensitive: agreement on a lower rank beats a single top-ranked list entry", () => {
    const [winner] = pickAspectWinners([[["a", "b"], ["c", "b"]]], set("a", "b", "c"));
    expect(winner).toBe("b");
    expect(1 / (ASPECT_WINNER_RRF_K + 2) * 2).toBeGreaterThan(1 / (ASPECT_WINNER_RRF_K + 1));
  });

  it("ignores ineligible and excluded ids and falls to the next best", () => {
    expect(pickAspectWinners([[["gone", "anchor", "ok"]]], set("anchor", "ok"), { exclude: set("anchor") })).toEqual(["ok"]);
  });

  it("gives each aspect its own slot: a unit that already won an earlier aspect is skipped", () => {
    expect(pickAspectWinners([[["x", "y"]], [["x", "z"]]], set("x", "y", "z"))).toEqual(["x", "z"]);
  });

  it("contributes nothing for an aspect with no eligible unit, and is deterministic on ties", () => {
    expect(pickAspectWinners([[["nope"]], []], set("a"))).toEqual([]);
    expect(pickAspectWinners([[["b"], ["a"]]], set("a", "b"))).toEqual(["b"]);
    expect(pickAspectWinners([[["b"], ["a"]]], set("a", "b"))).toEqual(pickAspectWinners([[["b"], ["a"]]], set("a", "b")));
  });
});
