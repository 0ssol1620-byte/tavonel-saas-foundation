import { randomBytes } from "node:crypto";
import type { CollectionCandidateArtifact } from "./collection-compiler";
import type { ReviewableCollectionArtifact } from "./collection-download";
import { collectionSourceDocumentIds } from "./collection-source-access";
import { checkConnectorSourceAccessForViewer } from "./connector-source-access";
import { derivedCustomerDataRefusal } from "./derived-data-admission";
import type { EmbedderAdapter } from "./embedder-adapter";
import { WORKER_MAX_DURATION_MS, WORKER_SETTLEMENT_RESERVE_MS } from "./execution-budget";
import { largeWorldCompileEnabled, RETRIEVAL_BUILD_BATCH_LIMITS } from "./large-world-config";
import { embedUnits } from "./retrieval-compile";
import { planRetrievalIndexBatches } from "./retrieval-index-batch-plan";
import type { RetrievalProfile } from "./retrieval-profile";
import {
  completeChunkedRun, countRunRows, createCompileRun, ensureRetrievalProfile, failRunningRun, insertBuildState,
  loadBuildState, loadStoredUnitDigests, persistRetrievalEmbeddings, persistRetrievalUnits, releaseSupersededRuns,
  saveBuildState,
} from "./retrieval-store";
import { compileRetrievalUnits, type RetrievalUnit } from "./retrieval-units";
import {
  buildPlanLimits, newBuildState, runBuildTurn,
  type BuildPorts, type PortResult, type TurnResult,
} from "./v2-retrieval-index-resumer";
import { getFoundationActiveWorld } from "./world-store";

/*
  The database, embedder and access-check side of v2-retrieval-index-resumer.ts.

  With TAVONEL_LARGE_WORLD_COMPILE off, createRetrievalBuild returns null and nothing here runs.
  v2-corpus-reduce-retrieval.ts (the corpus_reduce tick) is the one caller. Every other index is still built
  inline by retrieval-compile.ts.

  Primary profile only. The user-turn companion is not built here, and the inline path the product
  uses (ensureRetrievalIndexForActiveWorld) does not pass one either.
*/

export type RetrievalBuildInput = {
  workspaceKey: string;
  collectionId: string;
  worldManifestDigest: string;
  artifact: CollectionCandidateArtifact;
  profile: RetrievalProfile;
  /** Required: a chunked build finishes only when every unit has its vector. */
  embedder: EmbedderAdapter;
  actorUserId: string;
  now?: () => number;
  /**
   * The calling function's `maxDuration`, in ms. Defaults to the job worker's 60 s, the shortest a turn
   * is planned to run in: too small only ends a turn early, too large gets it killed.
   */
  runtimeLimitMs?: number;
  /** When that function's clock started, on the `now` clock. Defaults to this call. */
  invocationStartedAt?: number;
};

export type StartResult = { ok: true; runId: string } | { ok: false; code: string };

export function createRetrievalBuild(input: RetrievalBuildInput) {
  if (!largeWorldCompileEnabled()) return null;
  if (input.artifact.manifestDigest !== input.worldManifestDigest) return null;

  const { workspaceKey, collectionId, profile } = input;
  const now = input.now ?? Date.now;
  // Taken before the recompile below, which spends the same function's time.
  const startedAt = input.invocationStartedAt ?? now();
  const limitMs = input.runtimeLimitMs ?? WORKER_MAX_DURATION_MS;
  // Kept back for the turn's end: the last state write, or counting the rows and completing the run.
  const turnDeadline = startedAt + limitMs - Math.max(WORKER_SETTLEMENT_RESERVE_MS, limitMs / 10);
  // The same compile options as the inline build, so both store the same unit text.
  const compiled = compileRetrievalUnits(input.artifact, profile.views, {
    temporalNormalization: { annotateText: true },
  });
  if (compiled.refusal || compiled.units.length === 0) return null;
  const byId = new Map<string, RetrievalUnit>(compiled.units.map((unit) => [unit.unitId, unit]));
  const documentIds = collectionSourceDocumentIds(input.artifact as unknown as ReviewableCollectionArtifact) ?? [];

  const plan = (batchSize: number) => {
    const planned = planRetrievalIndexBatches({
      workspaceKey,
      collectionId,
      worldManifestDigest: input.worldManifestDigest,
      retrievalProfileDigest: profile.profileDigest,
    }, compiled.units, buildPlanLimits(batchSize));
    if (!planned.ok) throw new Error(planned.code);
    return planned.plan;
  };

  const unitsOf = (unitIds: readonly string[]) => unitIds.map((id) => {
    const unit = byId.get(id);
    if (!unit) throw new Error("RETRIEVAL_BUILD_UNIT_UNKNOWN");
    return unit;
  });

  const retryable = (code: string): PortResult => ({ ok: false, code, retryable: true });
  const terminal = (code: string): PortResult => ({ ok: false, code, retryable: false });

  const ports = (runId: string): BuildPorts => ({
    now,
    async load() {
      const read = await loadBuildState(workspaceKey, runId);
      // A read that failed is not "no such build": throwing leaves the lease to expire.
      if (!read.ok) throw new Error(read.code);
      return read.value?.collectionId === collectionId ? read.value : null;
    },
    async save(expected, next) {
      const saved = await saveBuildState(expected, next);
      if (!saved.ok) throw new Error(saved.code);
      return saved.value;
    },
    async admit() {
      const active = await getFoundationActiveWorld(workspaceKey, collectionId);
      if (!active.ok) {
        return active.code === "ACTIVE_WORLD_NOT_FOUND" ? terminal(active.code) : retryable(active.code);
      }
      if (active.world.manifestDigest !== input.worldManifestDigest) return terminal("RETRIEVAL_BUILD_WORLD_SUPERSEDED");
      const access = await checkConnectorSourceAccessForViewer(workspaceKey, documentIds, input.actorUserId);
      if (!access.ok) {
        return access.code === "CONNECTOR_SOURCE_ACCESS_DENIED" ? terminal(access.code) : retryable(access.code);
      }
      const refused = await derivedCustomerDataRefusal(workspaceKey, documentIds);
      if (refused) return refused.status === 503 ? retryable(refused.code) : terminal(refused.code);
      return { ok: true };
    },
    async writeUnits(unitIds) {
      const units = unitsOf(unitIds);
      const released = await releaseSupersededRuns({
        workspaceKey, collectionId, worldManifestDigest: input.worldManifestDigest, unitIds,
      });
      if (!released.ok) return retryable(released.code);
      const stored = await loadStoredUnitDigests(workspaceKey, unitIds);
      if (!stored.ok) return retryable(stored.code);
      const missing = units.filter((unit) => {
        const row = stored.value.get(unit.unitId);
        return !row || row.compileRunId !== runId || row.contentDigest !== unit.contentDigest;
      });
      // Another run's row, or other text under this id, is never adopted.
      if (missing.some((unit) => stored.value.has(unit.unitId))) return terminal("RETRIEVAL_BUILD_UNIT_CONFLICT");
      const written = await persistRetrievalUnits({ workspaceKey, compileRunId: runId, units: missing });
      return written.ok ? { ok: true } : retryable(written.code);
    },
    async writeVectors(unitIds) {
      const embedded = await embedUnits(
        input.embedder, profile, unitsOf(unitIds).map((unit) => ({ unitId: unit.unitId, text: unit.text })),
      );
      if (!embedded.ok) {
        return embedded.code === "RETRIEVAL_COMPILE_EMBEDDING_PROVIDER_FAILED"
          ? retryable(embedded.code) : terminal(embedded.code);
      }
      const written = await persistRetrievalEmbeddings({
        workspaceKey,
        retrievalProfileId: profile.id,
        dimension: profile.embedding.dimension,
        vectors: embedded.vectors,
        keepExisting: true,
      });
      return written.ok ? { ok: true } : retryable(written.code);
    },
    async countStored() {
      const counted = await countRunRows({ workspaceKey, compileRunId: runId, retrievalProfileId: profile.id });
      return counted.ok ? { ok: true, ...counted.value } : { ok: false, code: counted.code };
    },
    async completeRun(counts) {
      const completed = await completeChunkedRun(workspaceKey, runId, counts);
      if (!completed.ok) return retryable(completed.code);
      return completed.value ? { ok: true } : terminal("RETRIEVAL_BUILD_RUN_CLOSED");
    },
    async failRun(code) {
      const failed = await failRunningRun(workspaceKey, runId, code);
      return failed.ok ? { ok: true } : retryable(failed.code);
    },
  });

  return {
    /**
     * Create the compile run and its build-state row. The first turn does the first writes. A caller that derives
     * `runId` from the World gets one build however often it asks: the second insert is refused.
     */
    async start(
      batchSize: number = RETRIEVAL_BUILD_BATCH_LIMITS.maxUnits,
      runId = `retrieval-run-${randomBytes(16).toString("hex")}`,
    ): Promise<StartResult> {
      const registered = await ensureRetrievalProfile(profile, input.actorUserId);
      if (!registered.ok) return { ok: false, code: registered.code };
      const planned = plan(batchSize);
      const created = await createCompileRun({
        runId, workspaceKey, collectionId,
        worldManifestDigest: input.worldManifestDigest, retrievalProfileId: profile.id,
      });
      if (!created.ok) return { ok: false, code: created.code };
      const inserted = await insertBuildState(newBuildState({
        workspaceKey, collectionId, runId, plan: planned, batchSize, now: now(),
      }));
      if (!inserted.ok) {
        await failRunningRun(workspaceKey, runId, inserted.code);
        return { ok: false, code: inserted.code };
      }
      return { ok: true, runId };
    },
    /**
     * One worker turn. `owner` must be unique to the turn; `deadline` is as for runBuildTurn and
     * defaults to the one derived from runtimeLimitMs. Create the build once per invocation.
     */
    async turn(runId: string, owner: string, deadline: number = turnDeadline): Promise<TurnResult> {
      const build = ports(runId);
      const state = await build.load();
      if (!state) return { outcome: "not_found" };
      return runBuildTurn(build, plan(state.batchSize), owner, deadline);
    },
  };
}
