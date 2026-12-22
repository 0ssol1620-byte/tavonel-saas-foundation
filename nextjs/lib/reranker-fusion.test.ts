import { describe, expect, it } from "vitest";
import { fuseRerankerRrf1, RERANKER_FUSION_DEFAULT_DEPTH, RERANKER_FUSION_RRF_K } from "./reranker-fusion";

describe("fuseRerankerRrf1", () => {
  it("pins the measured constants (k = 60, depth 30)", () => {
    expect(RERANKER_FUSION_RRF_K).toBe(60);
    expect(RERANKER_FUSION_DEFAULT_DEPTH).toBe(30);
  });

  it("the same order on both sides is the identity", () => {
    expect(fuseRerankerRrf1(["a", "b", "c", "d"], ["a", "b", "c", "d"])).toEqual(["a", "b", "c", "d"]);
  });

  it("the reranker is an equal voice, not the final word: a candidate it moves from 3rd to 1st passes only the one it overtakes in both lists", () => {
    // a: 1/61+1/62, c: 1/63+1/61, b: 1/62+1/63, d: 1/64+1/64. A reranker-only sort would give c,a,b,d.
    expect(fuseRerankerRrf1(["a", "b", "c", "d"], ["c", "a", "b", "d"])).toEqual(["a", "c", "b", "d"]);
  });

  it("a candidate the reranker puts first and the first pass puts second wins over the one the first pass put first", () => {
    // a: 1/61+1/63 ; b: 1/62+1/61 -> b ahead
    expect(fuseRerankerRrf1(["a", "b", "c"], ["b", "c", "a"])).toEqual(["b", "a", "c"]);
  });

  it("an exact tie keeps the first-pass order", () => {
    expect(fuseRerankerRrf1(["a", "b"], ["b", "a"])).toEqual(["a", "b"]);
  });

  it("only the first `depth` first-pass candidates are fused; the rest follow in first-pass order", () => {
    const firstPass = ["a", "b", "c", "d", "e", "f"];
    // The reranker loves f, but f is past depth 3, so it stays at the back. Within the head the reranker
    // reads c, b, a: a (1/61+1/63) and c (1/63+1/61) tie exactly and keep first-pass order, b trails.
    expect(fuseRerankerRrf1(firstPass, ["f", "c", "b", "a", "e", "d"], 3)).toEqual(["a", "c", "b", "d", "e", "f"]);
  });

  it("a candidate the reranker order lacks ranks after every one it has, in first-pass order", () => {
    // reranker knows only c: c=1, a=2, b=3 -> a: 1/61+1/62, b: 1/62+1/63, c: 1/63+1/61
    expect(fuseRerankerRrf1(["a", "b", "c"], ["c"])).toEqual(["a", "c", "b"]);
    expect(fuseRerankerRrf1(["a", "b", "c"], [])).toEqual(["a", "b", "c"]);
  });

  it("ids unknown to the first pass are ignored and never added; duplicates collapse", () => {
    expect(fuseRerankerRrf1(["a", "b", "a", "c"], ["x", "c", "c", "b", "a"])).toEqual(["a", "c", "b"]);
  });

  it("a non-positive or non-finite depth fuses nothing", () => {
    for (const depth of [0, -3, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(fuseRerankerRrf1(["a", "b", "c"], ["c", "b", "a"], depth)).toEqual(["a", "b", "c"]);
    }
  });

  it("empty input is empty", () => {
    expect(fuseRerankerRrf1([], ["a"])).toEqual([]);
  });

  it("matches the offline study's policy on a hand-computed 5-candidate case", () => {
    // Study: fs[i] = 1/(60 + i + 1) + 1/(60 + rerankRank[i]), sorted by (-fs, i).
    const firstPass = ["u1", "u2", "u3", "u4", "u5"];
    const reranked = ["u4", "u5", "u1", "u3", "u2"];
    const rank = new Map(reranked.map((id, index) => [id, index + 1]));
    const expected = firstPass
      .map((id, index) => ({ id, index, fs: 1 / (60 + index + 1) + 1 / (60 + rank.get(id)!) }))
      .sort((left, right) => right.fs - left.fs || left.index - right.index)
      .map((entry) => entry.id);
    expect(fuseRerankerRrf1(firstPass, reranked, 5)).toEqual(expected);
    // u1 .032266, u4 .032018, then u2 and u5 tie at .031514 (first-pass order), u3 .031498.
    expect(expected).toEqual(["u1", "u4", "u2", "u5", "u3"]);
  });
});
