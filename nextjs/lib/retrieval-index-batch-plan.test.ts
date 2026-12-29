import { describe, expect, it } from "vitest";
import { COMPILE_MAX_DOCUMENTS } from "./compile-limits";
import {
  largeWorldCompileEnabled, RETRIEVAL_BUILD_BATCH_LIMITS, RETRIEVAL_BUILD_MAX_BATCHES_PER_TICK,
} from "./large-world-config";
import {
  cursorAfter, planRetrievalIndexBatches, readBatchSlice,
  type BatchCursor, type BatchPlanUnit, type RetrievalIndexBatchPlan,
} from "./retrieval-index-batch-plan";

const scope = {
  workspaceKey: "pilot-abc",
  collectionId: `collection-${"a".repeat(32)}`,
  worldManifestDigest: `sha256:${"b".repeat(64)}`,
  retrievalProfileDigest: `sha256:${"c".repeat(64)}`,
};

const units = (count: number, chars = 10): BatchPlanUnit[] => Array.from({ length: count }, (_item, i) => ({
  unitId: `retrieval-unit-${String(i).padStart(32, "0")}`,
  contentDigest: `sha256:${String(i).padStart(64, "0")}`,
  text: "x".repeat(chars),
}));

function plan(items: BatchPlanUnit[], limits = { maxUnits: 4, maxTextChars: 1000 }, at = scope): RetrievalIndexBatchPlan {
  const result = planRetrievalIndexBatches(at, items, limits);
  if (!result.ok) throw new Error(result.code);
  return result.plan;
}

/** Run a build to the end the way a worker would: read a slice, store each batch, move the cursor. */
function drain(built: RetrievalIndexBatchPlan, perTick: number) {
  const written: string[] = [];
  let cursor: BatchCursor | null = null;
  let ticks = 0;
  for (;;) {
    const slice = readBatchSlice(built, cursor, perTick);
    if (!slice.ok) throw new Error(slice.code);
    if (slice.done) return { written, ticks };
    ticks += 1;
    for (const batch of slice.batches) {
      written.push(...batch.unitIds);
      cursor = cursorAfter(built, batch);
    }
  }
}

describe("retrieval index batch plan", () => {
  it("is the same plan whatever order the units arrive in", () => {
    const items = units(11);
    expect(plan([...items].reverse())).toEqual(plan(items));
  });

  it("covers every unit exactly once, within the unit bound", () => {
    const items = units(11);
    const built = plan(items);
    expect(built.batches.map((batch) => batch.unitIds.length)).toEqual([4, 4, 3]);
    expect(built.batches.map((batch) => batch.offset)).toEqual([0, 4, 8]);
    expect(built.batches.flatMap((batch) => batch.unitIds)).toEqual(items.map((unit) => unit.unitId));
  });

  it("closes a batch at the character bound and gives an oversize unit its own batch", () => {
    const items = units(4, 40);
    items[1] = { ...items[1], text: "y".repeat(500) };
    const built = plan(items, { maxUnits: 10, maxTextChars: 100 });
    expect(built.batches.map((batch) => batch.unitIds.length)).toEqual([1, 1, 2]);
    expect(built.batches.map((batch) => batch.textChars)).toEqual([40, 500, 80]);
  });

  it("plans nothing for no units and reports done", () => {
    const built = plan([]);
    expect(built.batches).toEqual([]);
    expect(readBatchSlice(built, null, 1)).toEqual({ ok: true, batches: [], done: true });
  });

  it("refuses duplicate unit ids and non-positive bounds", () => {
    const items = units(2);
    expect(planRetrievalIndexBatches(scope, [items[0], items[0]], { maxUnits: 4, maxTextChars: 10 }))
      .toEqual({ ok: false, code: "BATCH_UNIT_ID_DUPLICATE" });
    for (const limits of [{ maxUnits: 0, maxTextChars: 10 }, { maxUnits: 1.5, maxTextChars: 10 }, { maxUnits: 1, maxTextChars: -1 }]) {
      expect(planRetrievalIndexBatches(scope, items, limits)).toEqual({ ok: false, code: "BATCH_LIMITS_INVALID" });
    }
    expect(readBatchSlice(plan(items), null, 0)).toEqual({ ok: false, code: "BATCH_SLICE_INVALID" });
  });

  it("changes the digest when the content, the scope or the bounds change", () => {
    const items = units(5);
    const base = plan(items).planDigest;
    const edited = items.map((unit, i) => (i === 2 ? { ...unit, contentDigest: `sha256:${"f".repeat(64)}` } : unit));
    expect(plan(edited).planDigest).not.toBe(base);
    expect(plan(items, { maxUnits: 3, maxTextChars: 1000 }).planDigest).not.toBe(base);
    for (const key of Object.keys(scope) as Array<keyof typeof scope>) {
      expect(plan(items, undefined, { ...scope, [key]: "other" }).planDigest).not.toBe(base);
    }
  });

  it("re-reads the same batch until the cursor moves (safe retry)", () => {
    const built = plan(units(11));
    const first = readBatchSlice(built, null, 1);
    expect(readBatchSlice(built, null, 1)).toEqual(first);
    if (!first.ok) throw new Error(first.code);
    const next = readBatchSlice(built, cursorAfter(built, first.batches[0]), 1);
    expect(next.ok && next.batches[0].offset).toBe(4);
  });

  it("refuses a cursor from another plan or off a batch boundary", () => {
    const built = plan(units(11));
    expect(readBatchSlice(built, { planDigest: plan(units(12)).planDigest, nextOffset: 4 }, 1))
      .toEqual({ ok: false, code: "BATCH_CURSOR_PLAN_MISMATCH" });
    for (const nextOffset of [-1, 3, 12]) {
      expect(readBatchSlice(built, { planDigest: built.planDigest, nextOffset }, 1))
        .toEqual({ ok: false, code: "BATCH_CURSOR_OFFSET_INVALID" });
    }
  });

  it("splits a World the size of the measured one into resumable turns", () => {
    const built = plan(units(6766), RETRIEVAL_BUILD_BATCH_LIMITS);
    expect(built.batches).toHaveLength(53);
    const { written, ticks } = drain(built, RETRIEVAL_BUILD_MAX_BATCHES_PER_TICK);
    expect(ticks).toBe(7);
    expect(written).toHaveLength(6766);
    expect(new Set(written).size).toBe(6766);
  });
});

describe("large World flag", () => {
  it("is off unless set to exactly true", () => {
    for (const value of [undefined, "", "false", "0", "1", "TRUE", " true"]) {
      expect(largeWorldCompileEnabled({ NODE_ENV: "test", TAVONEL_LARGE_WORLD_COMPILE: value })).toBe(false);
    }
    expect(largeWorldCompileEnabled({ NODE_ENV: "test", TAVONEL_LARGE_WORLD_COMPILE: "true" })).toBe(true);
  });

  it("leaves the one-compile document ceiling at 12", () => {
    expect(COMPILE_MAX_DOCUMENTS).toBe(12);
  });
});
