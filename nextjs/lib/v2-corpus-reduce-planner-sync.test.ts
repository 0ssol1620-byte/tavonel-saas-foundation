import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { type CorpusDocument } from "./v2-corpus-reduce";
import { syncCorpusPlan, type CorpusSyncPorts } from "./v2-corpus-reduce-planner-sync";
import type { StoredCorpusPlan } from "./v2-corpus-reduce-store";

const env = { TAVONEL_CORPUS_REDUCE: "true" } as unknown as NodeJS.ProcessEnv;
const corpus = { workspaceKey: "pilot-abc", corpusId: "corpus-test" };
const id = (i: number) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const document = (i: number, version = 1): CorpusDocument => ({
  documentId: id(i), documentSha256: sha(`v${version}-${i}`), regionCount: 10, inputBytes: 1_000,
  sourceId: "source-a", issuer: "Issuer", fiscalPeriod: "FY2026",
});
const many = (n: number) => Array.from({ length: n }, (_, i) => document(i));

function harness(initial: CorpusDocument[]) {
  let row: StoredCorpusPlan | null = null;
  const state = { documents: initial, tombstones: new Set<string>(), tombstonesOk: true, saves: 0 };
  const ports: CorpusSyncPorts = {
    load: async () => ({ ok: true, value: structuredClone(row) }),
    save: async ({ plan, status, expectedVersion }) => {
      if (expectedVersion !== (row?.version ?? 0)) return { ok: false, code: "V2_STORE_CONFLICT" };
      state.saves += 1;
      row = { corpusId: plan.corpusId, version: expectedVersion + 1, updatedAt: "", status, plan: structuredClone(plan) };
      return { ok: true, value: { version: row.version } };
    },
    readDocuments: async () => ({ ok: true, value: state.documents }),
    readTombstones: async () => state.tombstonesOk
      ? { ok: true, value: state.tombstones }
      : { ok: false, code: "V2_STORE_FAILED" },
  };
  return {
    ports, state,
    sync: () => syncCorpusPlan(ports, corpus, { env }),
    row: () => row!,
    stored: () => row,
    setRow: (next: StoredCorpusPlan) => { row = next; },
    documentIds: () => row!.plan!.shards.flatMap((shard) => shard.documents.map((doc) => doc.documentId)),
  };
}

describe("corpus_reduce plan sync", () => {
  it("uses no port while the flag is off", async () => {
    const untouchable = new Proxy({} as CorpusSyncPorts, { get: () => { throw new Error("port used"); } });
    for (const off of [{}, { TAVONEL_CORPUS_REDUCE: "1" }]) {
      expect(await syncCorpusPlan(untouchable, corpus, { env: off as unknown as NodeJS.ProcessEnv }))
        .toEqual({ outcome: "disabled" });
    }
  });

  it("builds the first plan and then writes nothing for the same documents", async () => {
    const h = harness(many(25));
    const first = await h.sync();
    expect(first).toMatchObject({ outcome: "planned", version: 1, changedShardKeys: [], removedShardKeys: [] });
    expect(h.row().status).toBe("planned");
    expect(h.row().plan!.shards).toHaveLength(3);
    expect(await h.sync()).toEqual({ outcome: "unchanged", version: 1 });
    expect(h.state.saves).toBe(1);
  });

  it("leaves a ready plan alone when only the compile parts regrouped", async () => {
    const h = harness(many(14));
    await h.sync();
    h.setRow({ ...h.row(), status: "ready" } as StoredCorpusPlan);
    h.state.documents = many(14).map((doc, i) => ({ ...doc, compilePart: String(i % 2) }));
    expect(await h.sync()).toEqual({ outcome: "unchanged", version: 1 });
    expect(h.row().status).toBe("ready");
    // A measured change, a new version or a deletion still plans again.
    for (const changed of [{ inputBytes: 2_000 }, { regionCount: 11 }, { documentSha256: sha("v2") }]) {
      h.setRow({ ...h.row(), status: "ready" } as StoredCorpusPlan);
      h.state.documents = [{ ...h.state.documents[0]!, ...changed }, ...h.state.documents.slice(1)];
      expect(await h.sync()).toMatchObject({ outcome: "planned" });
    }
    h.setRow({ ...h.row(), status: "ready" } as StoredCorpusPlan);
    h.state.tombstones = new Set([id(3)]);
    expect(await h.sync()).toMatchObject({ outcome: "planned" });
    expect(h.documentIds()).not.toContain(id(3));
  });

  it("applies only the difference and keeps the other shards' build keys", async () => {
    const h = harness(many(24));
    await h.sync();
    const before = h.row().plan!.shards.map((shard) => shard.buildKey);
    h.state.documents = [...many(24).slice(1), document(0, 2), document(99)];
    const result = await h.sync();
    expect(result).toMatchObject({ outcome: "planned", version: 2, removedShardKeys: [] });
    if (result.outcome !== "planned") throw new Error("unreachable");
    expect(result.changedShardKeys).toHaveLength(1);
    expect(result.addedShardKeys).toHaveLength(1);
    const after = h.row().plan!.shards.map((shard) => shard.buildKey);
    expect(after[0]).not.toBe(before[0]);
    expect(after[1]).toBe(before[1]);
  });

  it("removes documents that left the corpus or were tombstoned, by document or source id", async () => {
    const h = harness(many(14));
    await h.sync();
    h.state.documents = many(14).slice(0, 13);
    h.state.tombstones = new Set([id(2).toUpperCase()]);
    expect(await h.sync()).toMatchObject({ outcome: "planned" });
    expect(h.documentIds()).not.toContain(id(2));
    expect(h.documentIds()).not.toContain(id(13));
    expect(h.documentIds()).toHaveLength(12);
    h.state.tombstones = new Set(["source-a"]);
    expect(await h.sync()).toMatchObject({ outcome: "planned" });
    expect(h.row().plan!.shards).toEqual([]);
  });

  it("never builds from a tombstoned document, and plans again over an invalidated row", async () => {
    const h = harness(many(3));
    h.setRow({ corpusId: corpus.corpusId, version: 4, updatedAt: "", status: "invalidated", plan: null });
    h.state.tombstones = new Set([id(1)]);
    expect(await h.sync()).toMatchObject({ outcome: "planned", version: 5 });
    expect(h.documentIds()).toEqual([id(0), id(2)]);
  });

  it("writes nothing when there is nothing to plan or a read fails", async () => {
    const empty = harness([]);
    expect(await empty.sync()).toEqual({ outcome: "empty" });

    const h = harness(many(2));
    h.state.tombstonesOk = false;
    expect(await h.sync()).toEqual({ outcome: "store_error", errorCode: "V2_STORE_FAILED" });
    h.state.tombstonesOk = true;
    h.state.documents = [{ ...document(1), documentSha256: "not-a-digest" }];
    expect(await h.sync()).toMatchObject({ outcome: "manifest_invalid" });
    expect(h.stored()).toBeNull();
    expect(empty.stored()).toBeNull();
  });

  it("reports a lost compare-and-set", async () => {
    const h = harness(many(2));
    const ports: CorpusSyncPorts = { ...h.ports, save: async () => ({ ok: false, code: "V2_STORE_CONFLICT" }) };
    expect(await syncCorpusPlan(ports, corpus, { env })).toEqual({ outcome: "conflict" });
  });
});
