/*
  The parts a corpus is submitted in while TAVONEL_CORPUS_REDUCE is on (POST /api/compile-jobs).

  A shard takes a part's job only when both hold exactly the same documents (v2-corpus-reduce-ports). Parts of twelve by
  document id do not respect the shard budget, so the planner split them and compiled those documents a second time.
  Here the parts are the planner's own shards. Sync later plans with compilePart = the part's position, and a part is
  already within budget, so it plans as exactly one shard.

  Nothing is stored about how a corpus was partitioned but the part rows, so those decide a resubmission.
*/
import { readCorpusParts, type CompileJobResult } from "./compile-job-store";
import { COMPILE_MAX_DOCUMENTS } from "./compile-limits";
import { planCorpusBatches } from "./corpus-batching";
import { corpusIdFor } from "./corpus-id";
import { corpusReduceEnabled, planCorpusReduce } from "./v2-corpus-reduce";
import { measureCorpusDocuments } from "./v2-corpus-reduce-runtime";

/** The most of a submission the measuring may take; past it the corpus is submitted in the fixed parts. */
export const PART_MEASURE_BUDGET_MS = 20_000;

const sameIds = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/** The planner's shards of these documents, or `null` when not every one of them can be measured. */
async function shardParts(workspaceKey: string, documentIds: readonly string[], deadline: number): Promise<string[][] | null> {
  const candidate = { workspaceKey, corpusId: corpusIdFor(workspaceKey, documentIds) };
  try {
    const measured = await measureCorpusDocuments(candidate, documentIds, { deadline });
    // A deleted document is left out of the measurement: these would not be the parts of this selection.
    if (!measured.ok || measured.value.length !== documentIds.length) return null;
    return planCorpusReduce({ ...candidate, documents: measured.value })
      .shards.map((shard) => shard.documents.map((document) => document.documentId));
  } catch (error) {
    console.error(JSON.stringify({ event: "corpus_reduce_part_measure_failed", ...candidate,
      message: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
    return null;
  }
}

/**
 * The parts to pass to enqueueCorpusCompile, or `null` for its own fixed parts (always `null` with the flag off).
 *
 * A corpus that already has part rows keeps their partition: a different one would be other jobs for the same
 * documents. A partly enqueued corpus whose partition cannot be rebuilt is refused, never completed with another.
 */
export async function resolveCorpusParts(
  workspaceKey: string,
  documentIds: readonly string[],
  options: { now?: () => number } = {},
): Promise<CompileJobResult<string[][] | null>> {
  if (!corpusReduceEnabled()) return { ok: true, value: null };
  const { now = Date.now } = options;
  const ordered = [...new Set(documentIds)].sort();
  const read = await readCorpusParts(workspaceKey, corpusIdFor(workspaceKey, ordered));
  if (!read.ok && read.code !== "COMPILE_JOB_NOT_FOUND") return read;
  const existing = read.ok ? read.value : [];

  const count = existing[0]?.batchCount ?? 0;
  const stored = Array.from({ length: count }, (_, index) => existing.find((job) => job.batchIndex === index)?.documentIds);
  if (count > 0 && existing.length === count && stored.every((ids) => ids !== undefined)) {
    const parts = stored.map((ids) => [...ids!]);
    return sameIds(parts.flat(), ordered) && parts.every((ids) => ids.length <= COMPILE_MAX_DOCUMENTS)
      ? { ok: true, value: parts }
      : { ok: false, code: "COMPILE_JOB_SLOT_CONFLICT" };
  }

  const aligned = await shardParts(workspaceKey, ordered, now() + PART_MEASURE_BUDGET_MS);
  if (existing.length === 0) return { ok: true, value: aligned };

  const fixed = planCorpusBatches(ordered).map((batch) => batch.documentIds);
  const match = [aligned, fixed].find((parts) => parts && existing.every((job) =>
    job.batchCount === parts.length && job.batchIndex !== null && sameIds(job.documentIds, parts[job.batchIndex] ?? [])));
  if (match) return { ok: true, value: match };
  // Unmeasured: the same request may well rebuild it next time.
  return { ok: false, code: aligned ? "COMPILE_JOB_SLOT_CONFLICT" : "COMPILE_JOB_STORE_READ_FAILED" };
}
