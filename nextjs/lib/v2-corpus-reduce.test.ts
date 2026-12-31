import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  applyCorpusDelta, corpusReduceEnabled, CORPUS_REDUCE_FANOUT, CORPUS_SHARD_BUDGET, planCorpusReduce,
  projectCorpusWorlds, type CorpusDocument, type CorpusPlan,
} from "./v2-corpus-reduce";

const ON = { env: { TAVONEL_CORPUS_REDUCE: "true" } as unknown as NodeJS.ProcessEnv };
const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** 40 issuers over 3 sources; 20 to 219 regions a document, so both the count and region budgets bind. */
function manifest(i: number): CorpusDocument {
  return {
    documentId: `doc-${String(i).padStart(6, "0")}`,
    documentSha256: sha(`v1-${i}`),
    regionCount: 20 + (i * 37) % 200,
    inputBytes: 10_000 + (i * 7919) % 300_000,
    sourceId: `source-${i % 3}`,
    issuer: `Issuer ${i % 40}`,
    fiscalPeriod: `FY${2020 + (i % 5)}`,
  };
}
const manifests = (count: number) => Array.from({ length: count }, (_, i) => manifest(i));
const plan = (documents: CorpusDocument[]) =>
  planCorpusReduce({ workspaceKey: "pilot-abc", corpusId: "corpus-test", documents }, ON);
const ids = (p: CorpusPlan) => p.shards.flatMap((shard) => shard.documents.map((doc) => doc.documentId));

function expectSound(p: CorpusPlan, count: number): void {
  expect(ids(p)).toHaveLength(count);
  expect(new Set(ids(p)).size).toBe(count);
  expect(new Set(p.shards.map((shard) => shard.shardKey)).size).toBe(p.shards.length);
  for (const shard of p.shards) {
    expect(shard.overBudget).toBe(false);
    expect(shard.documents.length).toBeLessThanOrEqual(CORPUS_SHARD_BUDGET.maxDocuments);
    expect(shard.regionCount).toBeLessThanOrEqual(CORPUS_SHARD_BUDGET.maxRegions);
    expect(shard.inputBytes).toBeLessThanOrEqual(CORPUS_SHARD_BUDGET.maxInputBytes);
    expect(shard.documents.every((doc) => doc.issuer === shard.issuer && doc.sourceId === shard.sourceId)).toBe(true);
  }
  for (const node of p.nodes) expect(node.childKeys.length).toBeLessThanOrEqual(CORPUS_REDUCE_FANOUT);
  // Every shard is reachable from the root exactly once.
  const byKey = new Map(p.nodes.map((node) => [node.nodeKey, node]));
  const leaves = (key: string): string[] => byKey.get(key)?.childKeys.flatMap(leaves) ?? [key];
  expect(leaves(p.root.nodeKey!).sort()).toEqual(p.shards.map((shard) => shard.shardKey).sort());
  expect(p.root).toMatchObject({ docCount: count, shardCount: p.shards.length });
}

describe("corpus reduce flag", () => {
  it("is off unless exactly true, and every entry point refuses while off", () => {
    for (const value of [undefined, "", "1", "TRUE", "false"]) {
      expect(corpusReduceEnabled({ TAVONEL_CORPUS_REDUCE: value } as unknown as NodeJS.ProcessEnv)).toBe(false);
    }
    const off = { env: {} as NodeJS.ProcessEnv };
    const built = plan(manifests(3));
    expect(() => planCorpusReduce({ workspaceKey: "pilot-abc", corpusId: "c", documents: [] }, off)).toThrow("CORPUS_REDUCE_DISABLED");
    expect(() => applyCorpusDelta(built, {}, off)).toThrow("CORPUS_REDUCE_DISABLED");
    expect(() => projectCorpusWorlds(built, new Map(), "2026-12-30T00:00:00Z", off)).toThrow("CORPUS_REDUCE_DISABLED");
  });
});

describe("corpus reduce planning", () => {
  it.each([1_000, 10_000])("covers %i documents exactly, within budget, under 2 s", (count) => {
    const documents = manifests(count);
    const heapBefore = process.memoryUsage().heapUsed;
    const started = performance.now();
    const built = plan(documents);
    const ms = performance.now() - started;
    const heapMiB = (process.memoryUsage().heapUsed - heapBefore) / 1024 / 1024;
    console.info(
      `[corpus-reduce] ${count} docs: ${ms.toFixed(0)} ms, ${built.shards.length} shards, ${built.nodes.length} nodes, `
      + `depth ${built.nodes.at(-1)!.level}, heap delta ${heapMiB.toFixed(1)} MiB, plan ${(JSON.stringify(built).length / 1024 / 1024).toFixed(1)} MiB`,
    );
    expect(ms).toBeLessThan(2_000);
    expectSound(built, count);
  });

  it("does not depend on input order, and a retry repeats every key", () => {
    const documents = manifests(10_000);
    const first = plan(documents);
    const again = plan([...documents].reverse().concat(documents.slice(0, 500)));
    expect(again).toEqual(first);
    const retried = applyCorpusDelta(first, { upsert: documents }, ON);
    expect([retried.addedShardKeys, retried.changedShardKeys, retried.removedShardKeys]).toEqual([[], [], []]);
    expect(retried.plan).toEqual(first);
  });

  it("isolates a document over the budget and refuses bad input", () => {
    const big = { ...manifest(1), regionCount: CORPUS_SHARD_BUDGET.maxRegions + 1 };
    const built = plan([big, manifest(121)]);
    expect(built.shards.map((shard) => [shard.documents.length, shard.overBudget])).toEqual([[1, true], [1, false]]);
    expect(() => plan([manifest(1), { ...manifest(1), documentSha256: sha("other") }])).toThrow("conflicting_corpus_document");
    expect(() => plan([{ ...manifest(1), regionCount: -1 }])).toThrow("invalid_corpus_document");
    expect(plan([]).root).toMatchObject({ nodeKey: null, shardCount: 0, docCount: 0 });
  });
});

describe("corpus reduce deltas over 10,000 documents", () => {
  const documents = manifests(10_000);
  const base = plan(documents);
  const depth = base.nodes.at(-1)!.level;
  const touched = (r: ReturnType<typeof applyCorpusDelta>) =>
    [...r.addedShardKeys, ...r.changedShardKeys, ...r.removedShardKeys];
  const untouched = (r: ReturnType<typeof applyCorpusDelta>) => {
    const before = new Set(base.shards);
    return r.plan.shards.filter((shard) => before.has(shard)).length;
  };

  it("adds one document by touching one shard and its ancestors", () => {
    const result = applyCorpusDelta(base, { upsert: [manifest(10_000)] }, ON);
    expect(touched(result)).toHaveLength(1);
    expect(untouched(result)).toBe(result.plan.shards.length - 1);
    expect(result.changedNodeKeys).toHaveLength(depth);
    expectSound(result.plan, 10_001);
  });

  it("removes one document by touching one shard", () => {
    const result = applyCorpusDelta(base, { remove: [manifest(5_000).documentId] }, ON);
    expect(touched(result)).toHaveLength(1);
    expect(untouched(result)).toBe(base.shards.length - 1);
    expect(result.changedNodeKeys).toHaveLength(depth);
    expectSound(result.plan, 9_999);
  });

  it("updates one document in place under the same shard key with a new build key", () => {
    const changed = { ...manifest(5_000), documentSha256: sha("v2") };
    const result = applyCorpusDelta(base, { upsert: [changed] }, ON);
    expect(result.changedShardKeys).toHaveLength(1);
    expect(touched(result)).toHaveLength(1);
    const key = result.changedShardKeys[0];
    const before = base.shards.find((shard) => shard.shardKey === key)!;
    expect(result.plan.shards.find((shard) => shard.shardKey === key)!.buildKey).not.toBe(before.buildKey);
    expectSound(result.plan, 10_000);
  });

  it("moves an updated document that no longer fits, touching two shards", () => {
    const result = applyCorpusDelta(base, { upsert: [{ ...manifest(5_000), issuer: "Another" }] }, ON);
    expect(touched(result)).toHaveLength(2);
    expectSound(result.plan, 10_000);
  });

  it("repeats a delta without any change, including after a JSON round trip", () => {
    const delta = { upsert: [manifest(10_000)], remove: [manifest(7).documentId] };
    const once = applyCorpusDelta(base, delta, ON);
    const stored = JSON.parse(JSON.stringify(once.plan)) as CorpusPlan;
    const twice = applyCorpusDelta(stored, delta, ON);
    expect(touched(twice)).toEqual([]);
    expect([twice.changedNodeKeys, twice.removedNodeKeys]).toEqual([[], []]);
    expect(twice.plan).toEqual(once.plan);
    expect(applyCorpusDelta(base, delta, ON).plan).toEqual(once.plan);
  });

  it("never reuses the key of an emptied shard", () => {
    const one = plan([manifest(1)]);
    const emptied = applyCorpusDelta(one, { remove: [manifest(1).documentId] }, ON);
    expect(emptied.removedShardKeys).toEqual([one.shards[0].shardKey]);
    expect(emptied.plan.root.nodeKey).toBeNull();
    const refilled = applyCorpusDelta(emptied.plan, { upsert: [manifest(1)] }, ON);
    expect(refilled.addedShardKeys).not.toContain(one.shards[0].shardKey);
  });
});

describe("corpus reduce projection", () => {
  it("lists only Worlds built from current content, in sets one cross-World ask can take", () => {
    const built = plan(manifests(1_000));
    const worlds = new Map(built.shards.map((shard) => [shard.buildKey, `collection-${sha(shard.buildKey).slice(0, 32)}`]));
    const full = projectCorpusWorlds(built, worlds, "2026-12-30T00:00:00Z", ON);
    expect(full.unboundShardKeys).toEqual([]);
    expect(full.catalog).toHaveLength(built.shards.length);
    expect(full.catalog.reduce((sum, row) => sum + row.docCount, 0)).toBe(1_000);
    expect(full.worldSets.flatMap((set) => set.collectionIds).sort()).toEqual([...worlds.values()].sort());
    for (const set of full.worldSets) {
      expect(set.collectionIds.length).toBeLessThanOrEqual(CORPUS_REDUCE_FANOUT);
      expect(set.worldSetId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }

    const next = applyCorpusDelta(built, { upsert: [{ ...manifest(5), documentSha256: sha("v2") }] }, ON);
    const stale = projectCorpusWorlds(next.plan, worlds, "2026-12-30T00:00:00Z", ON);
    expect(stale.unboundShardKeys).toEqual(next.changedShardKeys);
    expect(stale.worldSets.map((set) => set.worldSetId)).toEqual(full.worldSets.map((set) => set.worldSetId));
  });
});

describe("corpus_reduce compile parts", () => {
  const inPart = (i: number, regionCount: number): CorpusDocument => ({
    documentId: `doc-${String(i).padStart(6, "0")}`, documentSha256: sha(`${i}`), regionCount, inputBytes: 1_000,
    compilePart: String(Math.floor(i / 12)),
  });
  const membership = (p: CorpusPlan) => p.shards.map((shard) => shard.documents.map((doc) => Number(doc.documentId.slice(4))));
  const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);

  it("splits only the part that is over budget and leaves the later parts whole", () => {
    const p = plan(range(0, 36).map((i) => inPart(i, i < 12 ? 400 : 100)));
    expect(membership(p)).toEqual([range(0, 6), range(6, 12), range(12, 24), range(24, 36)]);
  });

  it("changes no identity for documents without a part", () => {
    const whole = plan(range(0, 12).map((i) => ({ ...inPart(i, 100), compilePart: undefined })));
    expect(whole.shards[0]).not.toHaveProperty("compilePart");
    expect(whole.shards[0]!.documents[0]).not.toHaveProperty("compilePart");
  });
});
