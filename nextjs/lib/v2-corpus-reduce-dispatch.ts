/*
  Which corpus_reduce shards to enqueue now (TAVONEL_CORPUS_REDUCE). Pure: it enqueues nothing, and no route or job
  runner calls it yet.

  A workspace may have WORKSPACE_RUNNABLE_COMPILE_LIMIT compiles moving at once and a large corpus has hundreds of
  shards, so a runner asks again as jobs settle. Each batch item is one
  enqueueCompileJob({ documentIds, buildKey }) call, which enforces the limit itself; this only avoids asking past it.
*/
import { WORKSPACE_RUNNABLE_COMPILE_LIMIT } from "./compile-job-store";
import { corpusReduceEnabled, type CorpusPlan } from "./v2-corpus-reduce";

export type ShardEnqueue = { shardKey: string; buildKey: string; documentIds: string[] };

export type ShardDispatch = {
  /** Enqueue these now, in slot order. */
  batch: ShardEnqueue[];
  /** Still waiting for capacity, in slot order. */
  remaining: ShardEnqueue[];
  /** Never enqueued: a shard over budget is refused, not truncated. The corpus is not whole while any exist. */
  rejected: { shardKey: string; buildKey: string; reason: "over_budget" }[];
};

/**
 * `runnableCount`: the workspace's compile jobs of any origin that hold capacity now (state outside
 * SCHEDULER_EXCLUDED_STATES). `submittedBuildKeys`: every buildKey that already has a job or a World, in whatever
 * state. A failed one is left out too, because enqueuing its buildKey again only returns the failed job.
 */
export function planShardEnqueue(
  input: { plan: CorpusPlan; submittedBuildKeys: ReadonlySet<string>; runnableCount: number },
  options: { env?: NodeJS.ProcessEnv } = {},
): ShardDispatch {
  if (!corpusReduceEnabled(options.env ?? process.env)) throw new Error("CORPUS_REDUCE_DISABLED");
  const { plan, submittedBuildKeys, runnableCount } = input;
  // An unreadable count must not read as an idle workspace.
  if (!Number.isSafeInteger(runnableCount) || runnableCount < 0) throw new TypeError("invalid_runnable_count");

  const pending: ShardEnqueue[] = [];
  const rejected: ShardDispatch["rejected"] = [];
  for (const shard of plan.shards) {
    const { shardKey, buildKey } = shard;
    if (shard.overBudget) rejected.push({ shardKey, buildKey, reason: "over_budget" });
    else if (!submittedBuildKeys.has(buildKey)) {
      pending.push({ shardKey, buildKey, documentIds: shard.documents.map((doc) => doc.documentId) });
    }
  }
  const free = Math.max(0, WORKSPACE_RUNNABLE_COMPILE_LIMIT - runnableCount);
  return { batch: pending.slice(0, free), remaining: pending.slice(free), rejected };
}
