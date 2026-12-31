/*
  Starts and continues the chunked retrieval-index build for the Worlds a corpus_reduce revision published
  (TAVONEL_CORPUS_REDUCE and TAVONEL_LARGE_WORLD_COMPILE). The plain cron tick calls it.

  Activating a corpus revision publishes catalog rows and World sets. It makes no World active, and a compile run can
  only exist for an active World (migration 0021), so a shard World gets its index after a person has activated it.
  Until then it is counted as `awaiting_activation` and nothing is written for it.

  Bounds: one build turn a tick, batches embedded one after another, no compile slot used.

  Repeat safety: the run id is derived from the World, the profile and an attempt number, so two ticks starting the
  same build collide on the run's primary key and one of them writes nothing.
*/
import { createHash, randomBytes } from "node:crypto";
import type { CollectionCandidateArtifact } from "./collection-compiler";
import type { ReviewableCollectionArtifact } from "./collection-download";
import { collectionSourceDocumentIds } from "./collection-source-access";
import { admitsDerivedCustomerData } from "./derived-data-admission";
import { largeWorldCompileEnabled } from "./large-world-config";
import { getWorkspaceCollectionCandidate } from "./r2-objects";
import { readR2SignerEnv } from "./r2-synthetic-canary";
import { buildProductionRetrievalProfile, selectProductionRetrievalRuntime } from "./retrieval-runtime-config";
import { loadBuildState, reclaimAbandonedCompileRuns } from "./retrieval-store";
import { corpusReduceEnabled } from "./v2-corpus-reduce";
import type { CorpusCandidate } from "./v2-corpus-reduce-job";
import { selectAll, v2Transport, validWorkspace, type V2Request } from "./v2-postgrest";
import { createRetrievalBuild } from "./v2-retrieval-index-ports";
import { getFoundationActiveWorld, type ActiveWorld } from "./world-store";

/** Worlds looked at in one tick, beside the unfinished builds. */
export const MAX_INDEX_CHECKS_PER_TICK = 8;
export const MAX_UNFINISHED_PER_TICK = 4;
/** A turn always runs its first batch, so none is begun with less than this left. */
export const MIN_BUILD_BUDGET_MS = 10_000;
/** The promote route builds inline for up to its maxDuration after activating; a tick does not race it. */
export const ACTIVATION_GRACE_MS = 5 * 60_000;
export const MAX_BUILD_ATTEMPT_RUNS = 3;
const ROTATE_MS = 5 * 60_000;

/**
 * Failures that say nothing about the World: the run was left behind, closed to make room for a newer one, or its
 * build-state row could not be written.
 */
const RESTARTABLE = new Set([
  "RETRIEVAL_COMPILE_RUN_ABANDONED", "RETRIEVAL_COMPILE_RUN_SUPERSEDED", "RETRIEVAL_STORE_WRITE_FAILED",
]);

export function corpusIndexRunId(
  workspaceKey: string, collectionId: string, manifestDigest: string, profileDigest: string, attempt: number,
): string {
  return `retrieval-run-${createHash("sha256")
    .update(JSON.stringify(["corpus-reduce-index", workspaceKey, collectionId, manifestDigest, profileDigest, attempt]))
    .digest("hex").slice(0, 32)}`;
}

export type CorpusIndexState =
  /** Not an active World yet: nothing may be indexed. */
  | "awaiting_activation"
  /** Activated just now; the promote route may still be building. */
  | "settling"
  | "compiled"
  /** A run or a lease somebody else holds. */
  | "busy"
  /** Buildable, but this tick has taken its one turn. */
  | "queued"
  /** A build failed for a reason a retry would repeat. A person rebuilds it (POST /v1/collections/{id}/retrieval-index). */
  | "failed"
  | "unavailable"
  | "progress";

export type CorpusIndexReport =
  | { outcome: "store_error" }
  | {
    outcome: "ran";
    counts: Partial<Record<CorpusIndexState, number>>;
    /** The one build turn this tick took, if any. */
    built?: { workspaceKey: string; collectionId: string; outcome: string };
  };

type Target = { workspaceKey: string; collectionId: string };
type Step = { state: CorpusIndexState; turn?: string };

export type CorpusIndexInput = {
  deadline?: number;
  /** Corpora this tick just activated: looked at before the rotating window. */
  prefer?: readonly CorpusCandidate[];
  /** The member whose source access a build is checked against; null leaves the World alone. */
  resolveActor(workspaceKey: string): Promise<{ createdByUserId: string } | null>;
};

const targetKey = (target: Target) => `${target.workspaceKey}/${target.collectionId}`;

async function targets(request: V2Request, prefer: readonly CorpusCandidate[]): Promise<Target[] | null> {
  const unfinished = await selectAll<{ workspace_key: string; collection_id: string }>(
    request, "retrieval_index_build_state",
    { state: "in.(pending,building)", select: "workspace_key,collection_id", order: "updated_at.asc" },
  );
  const plans = await selectAll<{ workspace_key: string; corpus_id: string; active: { collectionIds?: string[] } | null }>(
    request, "v2_corpus_reduce_plans",
    { "plan->run->active": "not.is.null", select: "workspace_key,corpus_id,active:plan->run->active",
      order: "workspace_key.asc,corpus_id.asc" },
  );
  if (!unfinished.ok || !plans.ok) return null;

  const published = plans.value.flatMap((row) => (row.active?.collectionIds ?? []).map((collectionId) => ({
    workspaceKey: row.workspace_key, corpusId: row.corpus_id, collectionId,
  })));
  const preferred = new Set(prefer.map((corpus) => `${corpus.workspaceKey}/${corpus.corpusId}`));
  const first = published.filter((entry) => preferred.has(`${entry.workspaceKey}/${entry.corpusId}`));
  // A window that moves with the clock, so every published World is reached over successive ticks.
  const start = published.length
    ? (Math.floor(Date.now() / ROTATE_MS) * MAX_INDEX_CHECKS_PER_TICK) % published.length : 0;
  const window = [...published.slice(start), ...published.slice(0, start)];

  const unique = new Map<string, Target>();
  for (const entry of [
    ...unfinished.value.slice(0, MAX_UNFINISHED_PER_TICK)
      .map((row) => ({ workspaceKey: row.workspace_key, collectionId: row.collection_id })),
    ...first, ...window,
  ]) {
    if (validWorkspace(entry.workspaceKey)) {
      unique.set(targetKey(entry), { workspaceKey: entry.workspaceKey, collectionId: entry.collectionId });
    }
  }
  return [...unique.values()].slice(0, MAX_UNFINISHED_PER_TICK + MAX_INDEX_CHECKS_PER_TICK);
}

async function advance(
  request: V2Request, target: Target, input: CorpusIndexInput, mayBuild: boolean,
): Promise<Step> {
  const { workspaceKey, collectionId } = target;
  const active = await getFoundationActiveWorld(workspaceKey, collectionId);
  if (!active.ok) return { state: active.code === "ACTIVE_WORLD_NOT_FOUND" ? "awaiting_activation" : "unavailable" };
  const world: ActiveWorld = active.world;
  const profile = buildProductionRetrievalProfile(workspaceKey);

  const runs = await selectAll<{ run_id: string; status: string; error_reason: string | null }>(
    request, "foundation_retrieval_compile_runs", {
      workspace_key: `eq.${workspaceKey}`,
      collection_id: `eq.${collectionId}`,
      world_manifest_digest: `eq.${world.manifestDigest}`,
      retrieval_profile_id: `eq.${profile.id}`,
      select: "run_id,status,error_reason",
      order: "run_id.asc",
    },
  );
  if (!runs.ok) return { state: "unavailable" };
  if (runs.value.some((run) => run.status === "completed")) return { state: "compiled" };

  const ids = Array.from({ length: MAX_BUILD_ATTEMPT_RUNS }, (_, i) =>
    corpusIndexRunId(workspaceKey, collectionId, world.manifestDigest, profile.profileDigest, i + 1));
  const open = runs.value.filter((run) => run.status === "running" || run.status === "pending");
  let resume: string | null = null;
  if (open.length > 0) {
    const ours = open.find((run) => ids.includes(run.run_id));
    const state = ours ? await loadBuildState(workspaceKey, ours.run_id) : null;
    if (ours && state?.ok && state.value) resume = ours.run_id;
    else {
      // An inline compile, or one that died before it had a build state. Only an abandoned one is closed.
      await reclaimAbandonedCompileRuns({ workspaceKey, collectionId });
      return { state: "busy" };
    }
  } else if (runs.value.some((run) => !RESTARTABLE.has(run.error_reason ?? ""))) {
    return { state: "failed" };
  }
  const fresh = resume ? null : ids.find((id) => !runs.value.some((run) => run.run_id === id));
  if (!resume && !fresh) return { state: "failed" };
  if (!resume && Date.now() - Date.parse(world.updatedAt) < ACTIVATION_GRACE_MS) return { state: "settling" };
  if (!mayBuild) return { state: "queued" };

  const actor = await input.resolveActor(workspaceKey);
  const signer = readR2SignerEnv();
  const embedder = selectProductionRetrievalRuntime(workspaceKey).embedder;
  if (!actor || !signer || !embedder) return { state: "unavailable" };
  const loaded = await getWorkspaceCollectionCandidate(signer, workspaceKey, world.candidateObjectKey);
  if (!loaded.ok) return { state: "unavailable" };
  const artifact = loaded.json as CollectionCandidateArtifact;
  // Asked before a run exists: a refusal here must not leave a failed run behind that blocks a later build.
  const documentIds = collectionSourceDocumentIds(artifact as unknown as ReviewableCollectionArtifact) ?? [];
  if (!await admitsDerivedCustomerData(workspaceKey, documentIds)) return { state: "unavailable" };

  const build = createRetrievalBuild({
    workspaceKey, collectionId, worldManifestDigest: world.manifestDigest, artifact, profile, embedder,
    actorUserId: actor.createdByUserId,
  });
  if (!build) return { state: "unavailable" };
  if (fresh) {
    // Units a dead run left behind would collide with this one's.
    await reclaimAbandonedCompileRuns({ workspaceKey, collectionId });
    const started = await build.start(undefined, fresh);
    if (!started.ok) return { state: "unavailable" };
  }
  const turn = await build.turn((resume ?? fresh)!, `corpus-reduce-${randomBytes(8).toString("hex")}`, input.deadline);
  if (turn.outcome === "busy" || turn.outcome === "lease_lost") return { state: "busy" };
  const state = turn.outcome === "ready" ? "compiled" : turn.outcome === "failed" ? "failed" : "progress";
  return { state, turn: turn.outcome };
}

/** `null` while either flag is off: nothing is read. */
export async function runCorpusRetrievalIndex(input: CorpusIndexInput): Promise<CorpusIndexReport | null> {
  if (!corpusReduceEnabled() || !largeWorldCompileEnabled()) return null;
  const { deadline = Number.POSITIVE_INFINITY, prefer = [] } = input;
  const report: Extract<CorpusIndexReport, { outcome: "ran" }> = { outcome: "ran", counts: {} };
  const hasBudget = () => deadline - Date.now() >= MIN_BUILD_BUDGET_MS;
  if (!hasBudget()) return report;
  const transport = v2Transport({});
  if (!transport.ok) return { outcome: "store_error" };
  const found = await targets(transport.value, prefer);
  if (!found) return { outcome: "store_error" };

  for (const target of found) {
    if (!hasBudget()) break;
    // One World that throws must not stop the others.
    try {
      const step = await advance(transport.value, target, input, !report.built);
      report.counts[step.state] = (report.counts[step.state] ?? 0) + 1;
      if (step.turn) report.built = { ...target, outcome: step.turn };
    } catch (error) {
      report.counts.unavailable = (report.counts.unavailable ?? 0) + 1;
      console.error(JSON.stringify({ event: "corpus_reduce_index_failed", ...target,
        message: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
    }
  }
  return report;
}
