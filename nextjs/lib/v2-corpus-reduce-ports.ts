/*
  The corpus_reduce ports bound to the existing store and compile queue, for one workspace and corpus
  (TAVONEL_CORPUS_REDUCE). Activation defaults to the atomic RPC (activateCorpusReducePlan).
  v2-corpus-reduce-runtime builds them for the cron route.

  A corpus is submitted as parts (enqueueCorpusCompile), and those jobs compile whether or not the flag is on. Until a
  corpus is first published, a shard holding exactly one part's documents takes that job instead of creating a second.
*/
import {
  enqueueCompileJob, readCompileJob, readCorpusParts, SCHEDULER_EXCLUDED_STATES, type CompileJob,
} from "./compile-job-store";
import { collectionCandidateKey } from "./immutable-keys";
import { getWorkspaceCollectionCandidate } from "./r2-objects";
import { readR2SignerEnv } from "./r2-synthetic-canary";
import { gateStoredCandidate } from "./review-clearance-store";
import { corpusReduceEnabled } from "./v2-corpus-reduce";
import { activateCorpusReducePlan } from "./v2-corpus-reduce-activate";
import { freeCorpusSlots } from "./v2-corpus-reduce-dispatch";
import type { CorpusRunnerPorts, ShardReviewVerdict } from "./v2-corpus-reduce-runner";
import { loadCorpusReducePlan, saveCorpusReducePlan } from "./v2-corpus-reduce-store";
import type { CorpusSyncPorts } from "./v2-corpus-reduce-planner-sync";
import { fail, selectAll, v2Transport, validWorkspace, type V2Result, type V2StoreOptions } from "./v2-postgrest";

export { RESERVE_INTERACTIVE_SLOTS } from "./v2-corpus-reduce-dispatch";

/** The member a shard's compile job is created for; the worker authorizes the sources against it. */
export type CorpusCompileActor = {
  createdByUserId: string;
  authorizationRevision: number;
  connectorViewerEnabled: boolean;
};

function open(workspaceKey: string, options: V2StoreOptions) {
  if (!corpusReduceEnabled((options.env ?? process.env) as NodeJS.ProcessEnv)) return fail("V2_STORE_DISABLED");
  if (!validWorkspace(workspaceKey)) return fail("V2_STORE_INPUT_INVALID");
  return v2Transport(options);
}

/**
 * The workspace's compile jobs of any origin that hold capacity now, counted as the enqueue cap counts them
 * (WORKSPACE_RUNNABLE_COMPILE_LIMIT). `null` if unreadable, which the runner takes as "enqueue nothing".
 */
export async function countRunnable(workspaceKey: string, options: V2StoreOptions = {}): Promise<number | null> {
  const request = open(workspaceKey, options);
  if (!request.ok) return null;
  const rows = await selectAll<{ job_id: string }>(request.value, "foundation_compile_jobs", {
    workspace_key: `eq.${workspaceKey}`,
    state: `not.in.(${SCHEDULER_EXCLUDED_STATES.join(",")})`,
    select: "job_id",
    order: "job_id.asc",
  });
  return rows.ok ? rows.value.length : null;
}

/** Compiles a corpus build may still add, short of the interactive reserve. Unreadable is none. */
export async function freeCompileSlots(workspaceKey: string, options: V2StoreOptions = {}): Promise<number> {
  const runnable = await countRunnable(workspaceKey, options);
  return runnable === null ? 0 : freeCorpusSlots(runnable);
}

/**
 * Every id a deletion tombstone of this workspace names: its source_id, its document_id (uploads) and the documents
 * bound to a deleted connector source. The same set the deletion sweep matches (20261230020000).
 */
export async function readCorpusTombstones(
  workspaceKey: string,
  options: V2StoreOptions = {},
): Promise<V2Result<ReadonlySet<string>>> {
  const request = open(workspaceKey, options);
  if (!request.ok) return request;
  const tombstones = await selectAll<{ source_id: string; document_id: string | null }>(
    request.value, "source_deletion_tombstones",
    { workspace_key: `eq.${workspaceKey}`, select: "source_id,document_id", order: "deletion_id.asc" },
  );
  if (!tombstones.ok) return tombstones;
  const ids = new Set<string>();
  for (const { source_id, document_id } of tombstones.value) {
    ids.add(source_id);
    if (document_id) ids.add(document_id);
  }
  // A connector tombstone names only its source; its documents are in the bindings.
  if (tombstones.value.some((row) => !row.document_id)) {
    const bindings = await selectAll<{ source_id: string; document_id: string }>(
      request.value, "connector_document_bindings",
      { workspace_key: `eq.${workspaceKey}`, select: "source_id,document_id", order: "source_version_id.asc" },
      100_000,
    );
    if (!bindings.ok) return bindings;
    for (const { source_id, document_id } of bindings.value) if (ids.has(source_id)) ids.add(document_id);
  }
  return { ok: true, value: ids };
}

/**
 * The activation gate on the candidate a review_required shard job produced: the stored artifact of that job's own
 * manifest digest and the decisions recorded for it. Anything that cannot be read is `unreadable`, never `cleared`.
 */
export async function readShardReviewGate(
  workspaceKey: string,
  job: { jobId: string; collectionId: string },
  options: V2StoreOptions = {},
): Promise<ShardReviewVerdict> {
  const request = open(workspaceKey, options);
  if (!request.ok) return "unreadable";
  const rows = await selectAll<{ candidate_manifest_digest: string | null }>(request.value, "foundation_compile_jobs", {
    workspace_key: `eq.${workspaceKey}`,
    job_id: `eq.${job.jobId}`,
    select: "candidate_manifest_digest",
    order: "job_id.asc",
  });
  const digest = rows.ok ? /^sha256:([a-f0-9]{64})$/.exec(rows.value[0]?.candidate_manifest_digest ?? "")?.[1] : undefined;
  const signer = readR2SignerEnv();
  if (!digest || !signer) return "unreadable";
  const key = collectionCandidateKey(workspaceKey, job.collectionId, digest);
  if (!key) return "unreadable";
  const loaded = await getWorkspaceCollectionCandidate(signer, workspaceKey, key);
  if (!loaded.ok) return "unreadable";
  const { artifact, verdict } = await gateStoredCandidate(workspaceKey, job.collectionId, loaded.json);
  if (artifact && artifact.manifestDigest !== `sha256:${digest}`) return "unreadable";
  if (verdict.open) return "cleared";
  if (verdict.code === "WORLD_CANDIDATE_REVIEW_OPEN") return "open";
  // A candidate that is not coherent is as closed to a person as a defect.
  return verdict.code === "WORLD_CANDIDATE_REVIEW_UNAVAILABLE" ? "unreadable" : "defect";
}

export function createCorpusReducePorts(input: {
  workspaceKey: string;
  corpusId: string;
  actor: CorpusCompileActor;
  /** For tests; the default is the atomic RPC, over the same `options`. */
  activate?: CorpusRunnerPorts["activate"];
  now?: () => number;
  options?: V2StoreOptions;
}): CorpusRunnerPorts {
  const { workspaceKey, corpusId, actor, now = Date.now, options = {} } = input;
  const activate: CorpusRunnerPorts["activate"] = input.activate
    ?? ((activation) => activateCorpusReducePlan(workspaceKey, corpusId, activation, options));
  // A part's World is of the content it was submitted with, so only a never-published corpus may take it.
  let firstBuild = false;
  let parts: CompileJob[] | undefined;
  return {
    async load() {
      const loaded = await loadCorpusReducePlan(workspaceKey, corpusId, options);
      firstBuild = loaded.ok && !!loaded.value?.plan && !loaded.value.plan.run?.active;
      return loaded;
    },
    async save(write) {
      // The store takes the corpus from the plan; these ports are bound to one.
      if (write.plan.corpusId !== corpusId) return fail("V2_STORE_INPUT_INVALID");
      return saveCorpusReducePlan(workspaceKey, write, options);
    },
    countRunnable: () => countRunnable(workspaceKey, options),
    async enqueue({ documentIds, buildKey }) {
      if (firstBuild) {
        if (!parts) {
          const read = await readCorpusParts(workspaceKey, corpusId);
          // Unread parts must not become a second compile: the runner asks again next turn.
          if (!read.ok && read.code !== "COMPILE_JOB_NOT_FOUND") return read;
          parts = read.ok ? read.value : [];
        }
        const wanted = new Set(documentIds);
        // A failed part has no World to take: the shard compiles under its own key. A cancelled one stays cancelled.
        const part = parts.find((job) => job.state !== "failed" && job.compilationMode !== "global_collection"
          && job.documentIds.length === wanted.size && job.documentIds.every((id) => wanted.has(id)));
        if (part) return { ok: true, value: { jobId: part.jobId } };
      }
      return enqueueCompileJob({ ...actor, workspaceKey, documentIds, buildKey });
    },
    readJob: (jobId) => readCompileJob(workspaceKey, jobId),
    reviewGate: (job) => readShardReviewGate(workspaceKey, job, options),
    activate,
    now,
  };
}

/** `readDocuments` is passed in: see readCorpusDocuments in v2-corpus-reduce-runtime. */
export function createCorpusSyncPorts(input: {
  workspaceKey: string;
  corpusId: string;
  readDocuments: CorpusSyncPorts["readDocuments"];
  options?: V2StoreOptions;
}): CorpusSyncPorts {
  const { workspaceKey, corpusId, readDocuments, options = {} } = input;
  return {
    load: () => loadCorpusReducePlan(workspaceKey, corpusId, options),
    async save(write) {
      if (write.plan.corpusId !== corpusId) return fail("V2_STORE_INPUT_INVALID");
      return saveCorpusReducePlan(workspaceKey, write, options);
    },
    readDocuments,
    readTombstones: () => readCorpusTombstones(workspaceKey, options),
  };
}
