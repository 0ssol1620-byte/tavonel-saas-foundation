import type { EmbedderAdapter } from "./embedder-adapter";
import { embedUnits } from "./retrieval-compile";
import type { RetrievalProfile } from "./retrieval-profile";
import {
  countRunRows,
  ensureRetrievalProfile,
  findLatestCompletedRun,
  loadRunUnitTexts,
  loadVectorUnitIds,
  persistRetrievalEmbeddings,
} from "./retrieval-store";

/*
  Adds a second profile's vectors to the units an earlier compile run already stored (s62 plan, PR-5).

  A World indexed under one profile cannot be compiled again under another: unit_id carries no profile
  and (workspace_key, unit_id) is the units table's primary key, so the second compile's unit insert is
  refused. Embeddings are keyed (workspace, unit, profile), so the new vectors go beside the old ones.
  No unit, compile run or existing vector is written or deleted here.

  Off and unwired: no route imports this module. It does not switch search over either. The units stay
  under the SOURCE profile's run, so a later switch has to pick the target profile for the dense channel
  only, and only for a World this reports `complete`. A new World version needs its own backfill.
*/

/** Off unless the value is exactly `true`. */
export function retrievalVectorBackfillEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TAVONEL_RETRIEVAL_VECTOR_BACKFILL === "true";
}

const PAGE_UNITS = 200;

export type VectorBackfillResult =
  | {
      ok: true;
      runId: string;
      /** Vectors sent to the store by this call. */
      embedded: number;
      /** Every unit of the run has a target-profile vector. */
      complete: boolean;
    }
  | { ok: false; code: string; reason?: string };

/**
 * Safe to call again: units that already have a target vector are skipped, and a stored vector is kept.
 * `maxUnits` bounds one call; call again until `complete`.
 */
export async function backfillProfileVectors(input: {
  workspaceKey: string;
  collectionId: string;
  worldManifestDigest: string;
  sourceProfile: RetrievalProfile;
  targetProfile: RetrievalProfile;
  embedder: EmbedderAdapter;
  actorUserId: string;
  maxUnits?: number;
}): Promise<VectorBackfillResult> {
  if (!retrievalVectorBackfillEnabled()) return { ok: false, code: "RETRIEVAL_BACKFILL_DISABLED" };
  const { sourceProfile: source, targetProfile: target, workspaceKey } = input;
  const maxUnits = input.maxUnits ?? Number.POSITIVE_INFINITY;
  if (
    target.id === source.id
    || source.workspaceKey !== workspaceKey || target.workspaceKey !== workspaceKey
    // A companion profile embeds a projection of some units, not every unit's text.
    || target.embedding.textProjection !== undefined
    || [...target.views].sort().join() !== [...source.views].sort().join()
    || !(maxUnits >= 1)
  ) return { ok: false, code: "RETRIEVAL_BACKFILL_PROFILE_INCOMPATIBLE" };

  const find = () => findLatestCompletedRun({
    workspaceKey,
    collectionId: input.collectionId,
    worldManifestDigest: input.worldManifestDigest,
    retrievalProfileId: source.id,
    retrievalProfileDigest: source.profileDigest,
  });
  const run = await find();
  if (!run.ok) return { ok: false, code: run.code };
  const runId = run.value.runId;
  const registered = await ensureRetrievalProfile(target, input.actorUserId);
  if (!registered.ok) return { ok: false, code: registered.code };

  let embedded = 0;
  let after: string | null = null;
  while (embedded < maxUnits) {
    const page = await loadRunUnitTexts({ workspaceKey, compileRunId: runId, afterUnitId: after, limit: PAGE_UNITS });
    if (!page.ok) return { ok: false, code: page.code };
    // Until an empty page, not a short one: the server may cap rows below the limit asked for.
    if (page.value.length === 0) break;
    after = page.value[page.value.length - 1].unitId;

    const held = await loadVectorUnitIds({
      workspaceKey, retrievalProfileId: target.id, unitIds: page.value.map((unit) => unit.unitId),
    });
    if (!held.ok) return { ok: false, code: held.code };
    const missing = page.value.filter((unit) => !held.value.has(unit.unitId)).slice(0, maxUnits - embedded);
    if (missing.length === 0) continue;

    const vectors = await embedUnits(input.embedder, target, missing);
    if (!vectors.ok) return { ok: false, code: vectors.code, reason: vectors.reason };
    const written = await persistRetrievalEmbeddings({
      workspaceKey,
      retrievalProfileId: target.id,
      dimension: target.embedding.dimension,
      vectors: vectors.vectors,
      keepExisting: true,
    });
    if (!written.ok) return { ok: false, code: written.code };
    embedded += written.value;
  }

  // The run is read again: a newer World version removes a superseded run's units (releaseSupersededRuns),
  // and zero units with zero vectors must not read as a finished backfill.
  const still = await find();
  if (!still.ok) return { ok: false, code: still.code };
  const counts = await countRunRows({ workspaceKey, compileRunId: runId, retrievalProfileId: target.id });
  if (!counts.ok) return { ok: false, code: counts.code };
  const { units, vectors } = counts.value;
  return {
    ok: true,
    runId,
    embedded,
    complete: still.value.runId === runId && units > 0 && units === still.value.unitCount && vectors === units,
  };
}
