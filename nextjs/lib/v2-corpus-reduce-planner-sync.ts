/*
  Creates and updates one corpus's stored corpus_reduce plan from its document metadata (TAVONEL_CORPUS_REDUCE).

  It reads documents, then tombstones, builds the manifest, and writes the plan with a compare-and-set. The first build,
  and a rebuild over an invalidated row, plan from scratch; otherwise the difference to the stored plan is applied, so
  only the shards that changed are compiled again. Nothing is compiled or published here.

  There is no corpus membership table yet, so both reads are ports.
*/
import {
  applyCorpusDelta, buildCorpusManifest, corpusReduceEnabled, planCorpusReduce,
  type CorpusDocument, type CorpusManifest, type CorpusPlan, type PlannedDocument,
} from "./v2-corpus-reduce";
import type { CorpusRunnerPorts } from "./v2-corpus-reduce-runner";
import type { V2Result } from "./v2-postgrest";

export type CorpusSyncPorts = Pick<CorpusRunnerPorts, "load" | "save"> & {
  /**
   * Every document of the corpus, or a refusal. A document absent from the answer is removed from the plan, so a
   * partial list must never be returned as ok.
   */
  readDocuments(): Promise<V2Result<CorpusDocument[]>>;
  /** Every deleted source id and document id of the workspace, or a refusal. */
  readTombstones(): Promise<V2Result<ReadonlySet<string>>>;
};

export type CorpusSyncResult =
  | { outcome: "disabled" }
  /** Someone else wrote the plan. Nothing to repair: sync again. */
  | { outcome: "conflict" }
  | { outcome: "store_error"; errorCode: string }
  /** A document's metadata is incomplete or contradictory. Nothing was written. */
  | { outcome: "manifest_invalid"; errorCode: string }
  /** No live documents and no plan to update. */
  | { outcome: "empty" }
  | { outcome: "unchanged"; version: number }
  | {
    outcome: "planned";
    version: number;
    addedShardKeys: string[];
    changedShardKeys: string[];
    removedShardKeys: string[];
  };

/**
 * Whether the plan already holds exactly these documents as they were measured. `compilePart` is left out: it only
 * lets a first build reuse the compile parts' jobs, so a published corpus is not rebuilt because its parts regrouped.
 */
function sameDocuments(plan: CorpusPlan, documents: readonly PlannedDocument[]): boolean {
  const content = (doc: PlannedDocument) => JSON.stringify([
    doc.documentId, doc.documentSha256, doc.regionCount, doc.inputBytes, doc.sourceId, doc.issuer, doc.fiscalPeriod,
  ]);
  const stored = new Set(plan.shards.flatMap((shard) => shard.documents).map(content));
  return stored.size === documents.length && documents.every((doc) => stored.has(content(doc)));
}

export async function syncCorpusPlan(
  ports: CorpusSyncPorts,
  corpus: { workspaceKey: string; corpusId: string },
  options: { env?: NodeJS.ProcessEnv } = {},
): Promise<CorpusSyncResult> {
  const env = options.env ?? process.env;
  if (!corpusReduceEnabled(env)) return { outcome: "disabled" };

  const loaded = await ports.load();
  if (!loaded.ok) return { outcome: "store_error", errorCode: loaded.code };
  const stored = loaded.value;
  const documents = await ports.readDocuments();
  if (!documents.ok) return { outcome: "store_error", errorCode: documents.code };
  // Read after the documents and right before the write: a deletion between the two reads is still seen.
  const tombstones = await ports.readTombstones();
  if (!tombstones.ok) return { outcome: "store_error", errorCode: tombstones.code };

  let manifest: CorpusManifest;
  try {
    manifest = buildCorpusManifest({ documents: documents.value, tombstonedIds: tombstones.value }, { env });
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    return { outcome: "manifest_invalid", errorCode: error.message };
  }

  const previous = stored?.plan ?? null;
  if (!previous && manifest.documents.length === 0) return { outcome: "empty" };
  if (stored?.status === "ready" && previous && sameDocuments(previous, manifest.documents)) {
    return { outcome: "unchanged", version: stored.version };
  }

  const live = new Set(manifest.documents.map((doc) => doc.documentId));
  const next = previous
    ? applyCorpusDelta(previous, {
      upsert: manifest.documents,
      remove: previous.shards.flatMap((shard) => shard.documents)
        .map((doc) => doc.documentId).filter((documentId) => !live.has(documentId)),
    }, { env })
    : null;
  if (next && next.addedShardKeys.length + next.changedShardKeys.length + next.removedShardKeys.length === 0) {
    return { outcome: "unchanged", version: stored!.version };
  }
  const plan = next?.plan ?? planCorpusReduce({ ...corpus, documents: manifest.documents }, { env });

  const saved = await ports.save({ plan, status: "planned", expectedVersion: stored?.version ?? 0 });
  if (!saved.ok) {
    return saved.code === "V2_STORE_CONFLICT" ? { outcome: "conflict" } : { outcome: "store_error", errorCode: saved.code };
  }
  return {
    outcome: "planned",
    version: saved.value.version,
    addedShardKeys: next?.addedShardKeys ?? plan.shards.map((shard) => shard.shardKey),
    changedShardKeys: next?.changedShardKeys ?? [],
    removedShardKeys: next?.removedShardKeys ?? [],
  };
}
