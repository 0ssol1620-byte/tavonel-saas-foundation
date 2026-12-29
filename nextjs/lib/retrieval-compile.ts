import { randomBytes } from "node:crypto";
import type { CollectionCandidateArtifact } from "./collection-compiler";
import {
  embedDocumentsForProfile, PROVIDER_CODE_CONTEXT_OVERFLOW, type EmbedderAdapter, type ProfileEmbeddingResult,
} from "./embedder-adapter";
import { checkUserTurnCompanion, type RetrievalProfile } from "./retrieval-profile";
import { projectUnitText } from "./retrieval-text-projection";
import { compileRetrievalUnits, type RetrievalUnit } from "./retrieval-units";
import {
  createCompileRun,
  deleteRetrievalEmbeddingsForUnits,
  ensureRetrievalProfile,
  finishCompileRun,
  persistRetrievalEmbeddings,
  persistRetrievalUnits,
  releaseSupersededRuns,
} from "./retrieval-store";

// The Retrieval Compiler's write side: turns one promoted Active World into the derived,
// rebuildable retrieval artifacts a query needs. This is the counterpart to
// retrieval-pipeline.ts (the read side) and closes the last gap in the Wave 1-2 stack --
// compileRetrievalUnits() produced units that nothing stored, and embedDocumentsForProfile()
// produced vectors that nothing wrote.
//
// Everything this creates is derived (audit §6): deleting every row for a run and running
// this again against the same (collection, worldManifestDigest, profile) must reproduce the
// same units, which is why RetrievalUnit carries a contentDigest. The Compiled World is the
// asset; these rows are a cache of one projection of it.
//
// Lifecycle, and why the run row is written FIRST:
//
//   create run (status=running)   <- 0021's trigger refuses a superseded world here
//     -> compile units            <- pure, from the artifact
//     -> persist units            <- FTS tokens computed at write time
//     -> embed + persist vectors  <- profile-scoped; guard failures fail the whole run
//     -> finish run (completed | failed)
//
// A crash between steps leaves a `running` run that findLatestCompletedRun will never
// select, so a partially-written run can never serve a query. That is the intended failure
// mode: an incomplete index must be invisible, not half-used.

export type RetrievalCompileFailure =
  | "RETRIEVAL_COMPILE_PROFILE_REGISTRATION_FAILED"
  | "RETRIEVAL_COMPILE_RUN_REJECTED"
  | "RETRIEVAL_COMPILE_NO_UNITS"
  | "RETRIEVAL_COMPILE_SOURCE_BINDING_UNRESOLVED"
  | "RETRIEVAL_COMPILE_UNIT_WRITE_FAILED"
  | "RETRIEVAL_COMPILE_EMBEDDING_INCOMPATIBLE"
  | "RETRIEVAL_COMPILE_EMBEDDING_PROVIDER_FAILED"
  | "RETRIEVAL_COMPILE_EMBEDDING_WRITE_FAILED";

export type RetrievalCompileResult =
  | {
      ok: true;
      runId: string;
      unitCount: number;
      embeddingCount: number;
      /** Companion (user-turn) vectors written. Present only when `userTurnProfile` was passed. */
      userTurnEmbeddingCount?: number;
      skippedViews: string[];
      degradations: string[];
    }
  | { ok: false; code: RetrievalCompileFailure; runId: string | null; reason: string };

export type RetrievalCompileInput = {
  workspaceKey: string;
  collectionId: string;
  worldManifestDigest: string;
  artifact: CollectionCandidateArtifact;
  profile: RetrievalProfile;
  actorUserId: string;
  // Optional: without an embedder the run still completes with units and zero embeddings,
  // and queries degrade to lexical+structure. That is a real, useful index -- refusing to
  // compile at all because a GPU endpoint is unconfigured would be worse.
  embedder: EmbedderAdapter | null;
  /*
    R1 companion profile (retrieval-profile.ts buildHostedUserTurnCompanionProfile). Absent or null:
    nothing below runs and the compile is exactly what it was before this field existed.

    When set, after the primary vectors are written the same run's section units that are
    conversations also get a second vector row, computed from the user's turns only, under the companion
    profile id. The companion is additive: any failure to produce it is recorded in `degradations` and
    leaves the finished primary index as it was. The one exception is a write that fails half way and
    cannot be rolled back -- that fails the run, because a partial companion would be read by queries as
    the profile's whole index.
  */
  userTurnProfile?: RetrievalProfile | null;
};

function newRunId(): string {
  return `retrieval-run-${randomBytes(16).toString("hex")}`;
}

// Embedding batch size. The pinned TEI container accepts batched inputs, and one request per
// unit would be pathologically slow on a real corpus; a bounded batch also keeps a single
// failure from discarding an entire collection's work.
const EMBED_BATCH = 32;
// A batch is also bounded by size: 32 dense units overflowed bge-m3's 60,000-token context on
// Workers AI (error 8007). The token counts it reported were exact multiples of 32, i.e. every
// input appears to be padded to the longest one, so "count x longest" is bounded as well as the sum.
const EMBED_BATCH_CHARS = 10_000;
const EMBED_BATCH_PADDED_CHARS = 60_000;

export async function compileRetrievalArtifacts(input: RetrievalCompileInput): Promise<RetrievalCompileResult> {
  const degradations: string[] = [];

  // The profile must exist before a run can reference it (0020's FK). Re-registering an
  // identical profile is a no-op; a different profile reusing the id fails, as it should.
  const profileRegistered = await ensureRetrievalProfile(input.profile, input.actorUserId);
  if (!profileRegistered.ok) {
    return {
      ok: false,
      code: "RETRIEVAL_COMPILE_PROFILE_REGISTRATION_FAILED",
      runId: null,
      reason: profileRegistered.code,
    };
  }

  // Compile before creating the run: if the artifact yields nothing, there is no reason to
  // leave a failed run row behind.
  // Compile-time temporal normalization: relative expressions ("last week", "yesterday") in any
  // chunk governed by a session/document date header are annotated inline with their resolved
  // ISO dates, so retrieval can match them without a lexical "last week" hit. Pure and
  // idempotent (retrieval-units.ts); chunks without a governing reference date pass through
  // byte-for-byte, so enabling it changes nothing for undated corpora.
  const compiled = compileRetrievalUnits(input.artifact, input.profile.views, {
    temporalNormalization: { annotateText: true },
  });
  if (compiled.refusal) {
    /*
      A Core V2 package whose sources cannot be named in the product's namespace. Indexing it
      anyway would publish citations pointing at documents `/api/documents/<id>/source` cannot
      open, so it refuses under its own code instead of being reported as an empty corpus --
      an unresolvable binding and a corpus with nothing in it need different answers.
    */
    return {
      ok: false,
      code: "RETRIEVAL_COMPILE_SOURCE_BINDING_UNRESOLVED",
      runId: null,
      reason: "the package's source manifest does not resolve to this workspace's documents",
    };
  }
  if (compiled.units.length === 0) {
    return {
      ok: false,
      code: "RETRIEVAL_COMPILE_NO_UNITS",
      runId: null,
      reason: "the artifact produced no retrieval units for the profile's views",
    };
  }
  if (compiled.skippedViews.length > 0) {
    // Honest reporting, not silence: a profile asking for TableView today gets nothing,
    // because the Reader layer has no table detection yet (see retrieval-units.ts).
    degradations.push(`views with no compiler yet: ${compiled.skippedViews.join(", ")}`);
  }

  const runId = newRunId();
  const runCreated = await createCompileRun({
    runId,
    workspaceKey: input.workspaceKey,
    collectionId: input.collectionId,
    worldManifestDigest: input.worldManifestDigest,
    retrievalProfileId: input.profile.id,
  });
  if (!runCreated.ok) {
    // The most common cause is 0021's trigger refusing a run against a world that is not
    // active -- a correct refusal, surfaced rather than retried.
    return { ok: false, code: "RETRIEVAL_COMPILE_RUN_REJECTED", runId: null, reason: runCreated.code };
  }

  // An earlier World version's completed run may hold the same unit ids. Not a gate: if it could
  // not be released, the unit insert refuses and the run records that.
  await releaseSupersededRuns({
    workspaceKey: input.workspaceKey,
    collectionId: input.collectionId,
    worldManifestDigest: input.worldManifestDigest,
    unitIds: compiled.units.map((unit) => unit.unitId),
  });

  const unitsWritten = await persistRetrievalUnits({
    workspaceKey: input.workspaceKey,
    compileRunId: runId,
    units: compiled.units,
  });
  if (!unitsWritten.ok) {
    await finishCompileRun(input.workspaceKey, runId, { status: "failed", errorReason: unitsWritten.code });
    return { ok: false, code: "RETRIEVAL_COMPILE_UNIT_WRITE_FAILED", runId, reason: unitsWritten.code };
  }

  // --- Embeddings ----------------------------------------------------------------------
  let embeddingCount = 0;
  if (!input.embedder) {
    degradations.push("no embeddings compiled: no embedder configured (queries will use lexical + structure only)");
  } else {
    const embedded = await embedUnits(
      input.embedder,
      input.profile,
      compiled.units.map((unit) => ({ unitId: unit.unitId, text: unit.text })),
    );
    if (!embedded.ok) {
      await finishCompileRun(input.workspaceKey, runId, { status: "failed", errorReason: embedded.reason });
      return { ok: false, code: embedded.code, runId, reason: embedded.reason };
    }
    const written = await persistRetrievalEmbeddings({
      workspaceKey: input.workspaceKey,
      retrievalProfileId: input.profile.id,
      dimension: input.profile.embedding.dimension,
      vectors: embedded.vectors,
    });
    if (!written.ok) {
      await finishCompileRun(input.workspaceKey, runId, { status: "failed", errorReason: written.code });
      return { ok: false, code: "RETRIEVAL_COMPILE_EMBEDDING_WRITE_FAILED", runId, reason: written.code };
    }
    embeddingCount = written.value;
  }

  let userTurnEmbeddingCount: number | undefined;
  if (input.userTurnProfile) {
    const companion = await compileUserTurnCompanion({
      workspaceKey: input.workspaceKey,
      actorUserId: input.actorUserId,
      primary: input.profile,
      companion: input.userTurnProfile,
      embedder: input.embedder,
      units: compiled.units,
      degradations,
    });
    if (!companion.ok) {
      await finishCompileRun(input.workspaceKey, runId, { status: "failed", errorReason: companion.reason });
      return { ok: false, code: "RETRIEVAL_COMPILE_EMBEDDING_WRITE_FAILED", runId, reason: companion.reason };
    }
    userTurnEmbeddingCount = companion.count;
  }

  const finished = await finishCompileRun(input.workspaceKey, runId, {
    status: "completed",
    unitCount: unitsWritten.value,
    embeddingCount,
  });
  if (!finished.ok) {
    // Units and vectors are written but the run never reaches `completed`, so
    // findLatestCompletedRun will not select it. Reporting success here would claim a
    // queryable index that no query can actually reach.
    return { ok: false, code: "RETRIEVAL_COMPILE_UNIT_WRITE_FAILED", runId, reason: finished.code };
  }

  return {
    ok: true,
    runId,
    unitCount: unitsWritten.value,
    embeddingCount,
    ...(userTurnEmbeddingCount !== undefined ? { userTurnEmbeddingCount } : {}),
    skippedViews: compiled.skippedViews,
    degradations,
  };
}

type CompanionOutcome = { ok: true; count: number } | { ok: false; reason: string };

// Writes the user-turn companion vectors for one run. Returns ok with a count (0 when skipped) for
// every outcome that leaves the primary index valid, and ok:false only for the unrecoverable one.
async function compileUserTurnCompanion(params: {
  workspaceKey: string;
  actorUserId: string;
  primary: RetrievalProfile;
  companion: RetrievalProfile;
  embedder: EmbedderAdapter | null;
  units: Array<Pick<RetrievalUnit, "unitId" | "unitType" | "text">>;
  degradations: string[];
}): Promise<CompanionOutcome> {
  const { degradations } = params;
  if (!params.embedder) {
    degradations.push("user-turn companion skipped: no embedder configured");
    return { ok: true, count: 0 };
  }
  const compatible = checkUserTurnCompanion(params.primary, params.companion);
  if (!compatible.ok) {
    degradations.push(`user-turn companion skipped: ${compatible.reason}`);
    return { ok: true, count: 0 };
  }
  const projected: Array<{ unitId: string; text: string }> = [];
  for (const unit of params.units) {
    const text = projectUnitText(unit, params.companion.embedding.textProjection);
    if (text !== null) projected.push({ unitId: unit.unitId, text });
  }
  if (projected.length === 0) {
    degradations.push("user-turn companion skipped: no conversational section units");
    return { ok: true, count: 0 };
  }
  const registered = await ensureRetrievalProfile(params.companion, params.actorUserId);
  if (!registered.ok) {
    degradations.push(`user-turn companion skipped: profile registration failed (${registered.code})`);
    return { ok: true, count: 0 };
  }
  // Embed everything before writing anything, so a provider failure leaves no rows to clean up.
  const embedded = await embedUnits(params.embedder, params.companion, projected);
  if (!embedded.ok) {
    degradations.push(`user-turn companion skipped: ${embedded.reason}`);
    return { ok: true, count: 0 };
  }
  const written = await persistRetrievalEmbeddings({
    workspaceKey: params.workspaceKey,
    retrievalProfileId: params.companion.id,
    dimension: params.companion.embedding.dimension,
    vectors: embedded.vectors,
  });
  if (written.ok) return { ok: true, count: written.value };

  const rolledBack = await deleteRetrievalEmbeddingsForUnits({
    workspaceKey: params.workspaceKey,
    retrievalProfileId: params.companion.id,
    unitIds: projected.map((item) => item.unitId),
  });
  if (!rolledBack.ok) return { ok: false, reason: "user_turn_companion_write_not_rolled_back" };
  degradations.push(`user-turn companion skipped: write failed and was rolled back (${written.code})`);
  return { ok: true, count: 0 };
}

export type EmbedUnitsResult =
  | { ok: true; vectors: Array<{ unitId: string; embedding: number[] }> }
  | { ok: false; code: RetrievalCompileFailure; reason: string };

// An embedding failure fails the RUN rather than degrading it, unlike a query-time embedder
// failure which degrades to lexical+structure. The asymmetry is deliberate: at query time a
// missing dense source still yields a real answer, but a run that silently completed with
// half its vectors written would leave a permanently, invisibly incomplete index that every
// later query reads without knowing.
export async function embedUnits(
  embedder: EmbedderAdapter,
  profile: RetrievalProfile,
  units: Array<{ unitId: string; text: string }>,
): Promise<EmbedUnitsResult> {
  const vectors: Array<{ unitId: string; embedding: number[] }> = [];

  for (const batch of embedBatches(units)) {
    // Sequential, so vectors stay in unit order.
    for (const { part, result } of await embedSplittingOnOverflow(embedder, profile, batch)) {
      if (result.status === "error") {
        // profile_mismatch and runtime_dimension_mismatch are integrity failures (an
        // incompatible embedding space must never be written); provider_error is availability.
        // Both stop the run, but they are reported distinctly so an operator can tell a
        // misconfiguration from an outage.
        const code =
          result.failure.kind === "provider_error"
            ? "RETRIEVAL_COMPILE_EMBEDDING_PROVIDER_FAILED"
            : "RETRIEVAL_COMPILE_EMBEDDING_INCOMPATIBLE";
        const oversized = result.failure.kind === "provider_error"
          && result.failure.providerCode === PROVIDER_CODE_CONTEXT_OVERFLOW;
        const reason = oversized
          ? `one unit alone exceeds the embedding model's context window (provider code ${PROVIDER_CODE_CONTEXT_OVERFLOW})`
          : result.failure.reason;
        return { ok: false, code, reason };
      }
      if (result.vectors.length !== part.length) {
        return {
          ok: false,
          code: "RETRIEVAL_COMPILE_EMBEDDING_PROVIDER_FAILED",
          reason: `embedder returned ${result.vectors.length} vectors for ${part.length} units`,
        };
      }
      part.forEach((unit, index) => {
        vectors.push({ unitId: unit.unitId, embedding: result.vectors[index] });
      });
    }
  }

  return { ok: true, vectors };
}

type EmbedUnit = { unitId: string; text: string };

// Consecutive units, at most EMBED_BATCH of them and within both size budgets. A unit that is over
// a budget by itself travels alone.
function embedBatches(units: EmbedUnit[]): EmbedUnit[][] {
  const batches: EmbedUnit[][] = [];
  let batch: EmbedUnit[] = [];
  let chars = 0;
  let longest = 0;
  for (const unit of units) {
    const length = unit.text.length;
    if (
      batch.length > 0 && (
        batch.length === EMBED_BATCH
        || chars + length > EMBED_BATCH_CHARS
        || (batch.length + 1) * Math.max(longest, length) > EMBED_BATCH_PADDED_CHARS
      )
    ) {
      batches.push(batch);
      batch = [];
      chars = 0;
      longest = 0;
    }
    batch.push(unit);
    chars += length;
    longest = Math.max(longest, length);
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

// Characters only estimate tokens, so the provider may still refuse a batch as too large. That batch
// is halved until it fits; the recursion ends at a single unit, whose refusal is returned as it is.
// Parts come back in unit order, and nothing after a failed part is sent.
async function embedSplittingOnOverflow(
  embedder: EmbedderAdapter,
  profile: RetrievalProfile,
  part: EmbedUnit[],
): Promise<Array<{ part: EmbedUnit[]; result: ProfileEmbeddingResult }>> {
  const result = await embedDocumentsForProfile(embedder, profile, part.map((unit) => unit.text));
  const overflow = result.status === "error"
    && result.failure.kind === "provider_error"
    && result.failure.providerCode === PROVIDER_CODE_CONTEXT_OVERFLOW;
  if (!overflow || part.length === 1) return [{ part, result }];

  const middle = Math.ceil(part.length / 2);
  const first = await embedSplittingOnOverflow(embedder, profile, part.slice(0, middle));
  if (first.some((item) => item.result.status === "error")) return first;
  return [...first, ...await embedSplittingOnOverflow(embedder, profile, part.slice(middle))];
}
