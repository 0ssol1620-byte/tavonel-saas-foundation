/*
  One bounded turn of a corpus_reduce build (TAVONEL_CORPUS_REDUCE). The store, the compile queue, activation and the
  clock are ports; no route or job runner calls this yet.

  A turn reads the jobs of in-flight shards, enqueues what capacity allows, and writes what it saw back into the plan
  row with a compare-and-set. It holds no lease: a job's key is derived from the shard's content and attempt number, so
  a turn that died, lost the save, or ran beside another one submits the same key again and gets the same job.

  A revision (plan.root.digest) is activated only when every one of its shards is compiled. Until then whatever an
  earlier revision published is left as it was.
*/
import { createHash } from "node:crypto";
import type { CompileJob, CompileJobResult, CompileState } from "./compile-job-store";
import { COLLECTION_ID_PATTERN } from "./immutable-keys";
import {
  corpusReduceEnabled, projectCorpusWorlds,
  type CorpusPlan, type CorpusProjection, type ShardRun, type ShardRunStatus,
} from "./v2-corpus-reduce";
import { planShardEnqueue } from "./v2-corpus-reduce-dispatch";
import type { CorpusPlanWriteStatus, StoredCorpusPlan } from "./v2-corpus-reduce-store";
import type { V2Result } from "./v2-postgrest";

export const SHARD_MAX_ATTEMPTS = 3;
export const SHARD_RETRY_BASE_MS = 60_000;
export const SHARD_RETRY_MAX_MS = 15 * 60_000;
export const MAX_ENQUEUES_PER_TURN = 8;
export const MAX_JOB_READS_PER_TURN = 44;

/** Asked again with the same key, these answer the same way. */
const PERMANENT_ENQUEUE_CODES: readonly string[] = ["COMPILE_JOB_SCOPE_INVALID", "COMPILE_JOB_SLOT_CONFLICT"];

export type CorpusActivation = {
  revision: string;
  /** The plan row version the shards were seen compiled at: an adapter refuses if the row has moved. */
  planVersion: number;
  projection: CorpusProjection;
  /** Published by an earlier revision and not part of this one. */
  retiredWorldSetIds: string[];
  retiredCollectionIds: string[];
};

export type CorpusRunnerPorts = {
  /** loadCorpusReducePlan and saveCorpusReducePlan, bound to one workspace and corpus. */
  load(): Promise<V2Result<StoredCorpusPlan | null>>;
  save(input: { plan: CorpusPlan; status: CorpusPlanWriteStatus; expectedVersion: number }): Promise<V2Result<{ version: number }>>;
  /** The workspace's compile jobs holding capacity now (planShardEnqueue's runnableCount); null if unreadable. */
  countRunnable(): Promise<number | null>;
  /** enqueueCompileJob for this workspace. */
  enqueue(input: { documentIds: string[]; buildKey: string }): Promise<CompileJobResult<{ jobId: string }>>;
  /** readCompileJob for this workspace. */
  readJob(jobId: string): Promise<CompileJobResult<Pick<CompileJob, "state" | "collectionId" | "errorCode">>>;
  /**
   * Publish one complete revision. Must be all or nothing to readers, and safe to repeat: it is called again when
   * the turn could not record that it succeeded.
   */
  activate(input: CorpusActivation): Promise<{ ok: true } | { ok: false; code: string }>;
  now(): number;
};

export type ShardCounts = Record<"pending" | ShardRunStatus, number>;

export type CorpusTurnResult =
  | { outcome: "disabled" | "not_found" | "invalidated" }
  /** Someone else wrote the plan. Nothing to repair: run another turn. */
  | { outcome: "conflict" }
  | { outcome: "store_error"; errorCode: string }
  | { outcome: "progress"; counts: ShardCounts; enqueued: number }
  /** Nothing left to move, and at least one shard is dead-lettered. Not activated. */
  | { outcome: "blocked"; counts: ShardCounts }
  | { outcome: "activation_failed"; errorCode: string }
  | { outcome: "active"; revision: string };

export type CorpusTurnOptions = {
  env?: NodeJS.ProcessEnv;
  /** Same clock as ports.now(). No port call starts at or after it, except the save of what was already seen. */
  deadline?: number;
  maxEnqueues?: number;
  maxJobReads?: number;
};

/** The first attempt is the shard's own buildKey; a later one must differ, or the queue returns the failed job. */
export function shardAttemptKey(buildKey: string, attempt: number): string {
  if (attempt <= 1) return buildKey;
  return `build-${createHash("sha256").update(JSON.stringify([buildKey, attempt])).digest("hex").slice(0, 32)}`;
}

export const shardRetryDelayMs = (attempts: number): number =>
  Math.min(SHARD_RETRY_MAX_MS, SHARD_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));

const failedAttempt = (run: ShardRun, errorCode: string, now: number): ShardRun =>
  run.attempts < SHARD_MAX_ATTEMPTS
    ? { status: "retryable_failed", attempts: run.attempts, errorCode, nextAttemptAt: now + shardRetryDelayMs(run.attempts) }
    : { status: "dead_letter", attempts: run.attempts, errorCode };

const deadLetter = (attempts: number, errorCode: string): ShardRun => ({ status: "dead_letter", attempts, errorCode });

const QUEUED_STATES: readonly CompileState[] = ["draft", "preflight", "awaiting_confirmation"];

function observed(run: ShardRun, job: Pick<CompileJob, "state" | "collectionId" | "errorCode">, now: number): ShardRun {
  if (job.state === "failed") return failedAttempt(run, job.errorCode ?? "SHARD_COMPILE_FAILED", now);
  // Somebody cancelled it: submitting it again would undo that.
  if (job.state === "cancelled") return deadLetter(run.attempts, "SHARD_COMPILE_CANCELLED");
  if (job.state === "ready") {
    return job.collectionId && COLLECTION_ID_PATTERN.test(job.collectionId)
      ? { status: "compiled", attempts: run.attempts, jobId: run.jobId, collectionId: job.collectionId }
      : deadLetter(run.attempts, "SHARD_READY_WITHOUT_WORLD");
  }
  // review_required lands here too: not compiled until a person settles it.
  return { ...run, status: QUEUED_STATES.includes(job.state) ? "enqueued" : "running" };
}

export function countShards(plan: CorpusPlan): ShardCounts {
  const counts: ShardCounts = { pending: 0, enqueued: 0, running: 0, compiled: 0, retryable_failed: 0, dead_letter: 0 };
  for (const shard of plan.shards) counts[plan.run?.shards[shard.buildKey]?.status ?? "pending"] += 1;
  return counts;
}

export async function runCorpusReduceTurn(
  ports: CorpusRunnerPorts,
  options: CorpusTurnOptions = {},
): Promise<CorpusTurnResult> {
  const env = options.env ?? process.env;
  if (!corpusReduceEnabled(env)) return { outcome: "disabled" };
  const { deadline = Number.POSITIVE_INFINITY, maxEnqueues = MAX_ENQUEUES_PER_TURN, maxJobReads = MAX_JOB_READS_PER_TURN } = options;

  const loaded = await ports.load();
  if (!loaded.ok) return { outcome: "store_error", errorCode: loaded.code };
  const stored = loaded.value;
  if (!stored) return { outcome: "not_found" };
  if (stored.status === "invalidated") return { outcome: "invalidated" };
  const { plan } = stored;
  const revision = plan.root.digest;
  const active = plan.run?.active;
  if (stored.status === "ready" && active?.revision === revision) return { outcome: "active", revision };

  // Entries of content the plan no longer holds are dropped here.
  const runs = new Map<string, ShardRun>();
  for (const shard of plan.shards) {
    const run = plan.run?.shards[shard.buildKey];
    if (run) runs.set(shard.buildKey, run);
  }
  let changed = false;
  const set = (buildKey: string, run: ShardRun) => {
    if (JSON.stringify(runs.get(buildKey)) === JSON.stringify(run)) return;
    runs.set(buildKey, run);
    changed = true;
  };
  const expired = () => ports.now() >= deadline;

  const inFlight = [...runs].filter(([, run]) => run.status === "enqueued" || run.status === "running")
    .sort(([, a], [, b]) => (a.checkedAt ?? 0) - (b.checkedAt ?? 0));
  // checkedAt is only needed to take turns, so an ordinary turn does not rewrite the row for nothing.
  const rotate = inFlight.length > maxJobReads;
  for (const [buildKey, run] of inFlight.slice(0, maxJobReads)) {
    if (expired()) break;
    const job = await ports.readJob(run.jobId!);
    const now = ports.now();
    const checked = rotate ? { ...run, checkedAt: now } : run;
    if (job.ok) set(buildKey, observed(checked, job.value, now));
    else if (job.code === "COMPILE_JOB_NOT_FOUND") set(buildKey, failedAttempt(run, job.code, now));
    else set(buildKey, checked);
  }

  let enqueued = 0;
  const runnableCount = expired() ? null : await ports.countRunnable();
  if (runnableCount !== null) {
    const now = ports.now();
    const due = (run: ShardRun | undefined) =>
      !run || (run.status === "retryable_failed" && (run.nextAttemptAt ?? 0) <= now);
    const { batch, rejected } = planShardEnqueue({
      plan,
      submittedBuildKeys: new Set(plan.shards.filter((shard) => !due(runs.get(shard.buildKey))).map((shard) => shard.buildKey)),
      runnableCount,
    }, { env });
    for (const { buildKey } of rejected) set(buildKey, deadLetter(0, "SHARD_OVER_BUDGET"));
    for (const { buildKey, documentIds } of batch.slice(0, maxEnqueues)) {
      if (expired()) break;
      const attempts = (runs.get(buildKey)?.attempts ?? 0) + 1;
      const job = await ports.enqueue({ documentIds, buildKey: shardAttemptKey(buildKey, attempts) });
      if (job.ok) {
        set(buildKey, { status: "enqueued", attempts, jobId: job.value.jobId });
        enqueued += 1;
      } else if (PERMANENT_ENQUEUE_CODES.includes(job.code)) {
        set(buildKey, deadLetter(attempts, job.code));
      } else break; // Full queue or a store fault: no attempt was used.
    }
  }

  const next: CorpusPlan = { ...plan, run: { shards: Object.fromEntries(runs), ...(active ? { active } : {}) } };
  const counts = countShards(next);
  const whole = counts.compiled === plan.shards.length;
  const blocked = counts.dead_letter > 0 && counts.dead_letter + counts.compiled === plan.shards.length;
  const status: CorpusPlanWriteStatus = blocked ? "failed" : "building";

  let version = stored.version;
  const save = async (toSave: CorpusPlan, as: CorpusPlanWriteStatus): Promise<CorpusTurnResult | null> => {
    const saved = await ports.save({ plan: toSave, status: as, expectedVersion: version });
    if (saved.ok) {
      version = saved.value.version;
      return null;
    }
    return saved.code === "V2_STORE_CONFLICT" ? { outcome: "conflict" } : { outcome: "store_error", errorCode: saved.code };
  };
  if (changed || status !== stored.status) {
    const refused = await save(next, status);
    if (refused) return refused;
  }
  if (blocked) return { outcome: "blocked", counts };
  if (!whole || expired()) return { outcome: "progress", counts, enqueued };

  const projection = projectCorpusWorlds(
    next,
    new Map(plan.shards.map((shard) => [shard.buildKey, runs.get(shard.buildKey)!.collectionId!])),
    new Date(ports.now()).toISOString(),
    { env },
  );
  const worldSetIds = projection.worldSets.map((worldSet) => worldSet.worldSetId);
  const collectionIds = projection.catalog.map((entry) => entry.collectionId);
  const activated = await ports.activate({
    revision,
    planVersion: version,
    projection,
    retiredWorldSetIds: (active?.worldSetIds ?? []).filter((id) => !worldSetIds.includes(id)),
    retiredCollectionIds: (active?.collectionIds ?? []).filter((id) => !collectionIds.includes(id)),
  });
  if (!activated.ok) return { outcome: "activation_failed", errorCode: activated.code };
  const refused = await save({ ...next, run: { ...next.run!, active: { revision, worldSetIds, collectionIds } } }, "ready");
  return refused ?? { outcome: "active", revision };
}
