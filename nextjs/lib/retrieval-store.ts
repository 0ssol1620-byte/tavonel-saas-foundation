import { isIsoDay } from "./iso-day";
import { NATIVE_TEXT_INPUTS_LIVE } from "../../shared/nativeTextInputs";
import { validateSourceAnchor } from "../../shared/sourceAnchor";
import type { NativeTextAnchor } from "./native-text-compile-input";
import { tokens, expandedTokens } from "./lexical-tokens";
import type { RetrievalUnit } from "./retrieval-units";
import type { RetrievalProfile } from "./retrieval-profile";
import type { DenseMetric } from "./dense-search";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";
import { COLLECTION_ID_PATTERN } from "./immutable-keys";
import { contentAddressedRetrievalProfileIdentity } from "./retrieval-profile-identity";
import { largeWorldCompileEnabled } from "./large-world-config";
import {
  chunkedBuildIsAbandoned, CHUNKED_VECTOR_INSERT, type BuildState,
} from "./v2-retrieval-index-resumer";

// The persistence and execution seam for the Retrieval Compiler. Wave 1/2 produced pure,
// database-free modules (retrieval-units.ts compiles units, lexical-search.ts and
// dense-search.ts build SQL, rank-fusion.ts fuses ranks); every one of them was reachable
// only from its own tests because nothing wrote a unit to a table or ran a search. This
// module is that missing half, and it is deliberately the ONLY place in the retrieval path
// that talks to the database.
//
// Transport is PostgREST over HTTP (supabase-admin.ts), the same path world-store.ts and
// every other foundation store uses -- not a `pg` connection. The two searches that genuinely
// need raw SQL go through the narrow RPCs added in 0023_retrieval_search_rpc.sql, whose
// bodies mirror buildLexicalSearchQuery/buildDenseSearchQuery exactly. Those two builder
// modules remain the specification of the query shape and keep their tests; this module is
// the executor.
//
// Every function here fails closed with a code, never throws into a request handler, and
// never widens tenant scope: workspaceKey is an explicit argument on every call and is
// carried into the RPC arguments, matching the posture of applyWorldGate and the RPCs'
// own required p_workspace_key.

const SHA256 = /^sha256:[a-f0-9]{64}$/;
const RUN_ID = /^retrieval-run-[a-f0-9]{32}$/;
// Deliberately the schema's own workspace_key pattern (0020_retrieval_foundation.sql), not
// the looser WORKSPACE_ID_PATTERN used for R2 object keys: a value that would be rejected by
// the table's CHECK must be rejected before the request is made, not after PostgREST returns
// a 400 the caller has to interpret.
const WORKSPACE_KEY = /^pilot-[A-Za-z0-9]{1,16}$/;
const UNIT_ID = /^retrieval-unit-[a-f0-9]{32}$/;

export type RetrievalStoreFailure =
  | "RETRIEVAL_STORE_NOT_CONFIGURED"
  | "RETRIEVAL_STORE_READ_FAILED"
  | "RETRIEVAL_STORE_WRITE_FAILED"
  | "RETRIEVAL_SCOPE_INVALID"
  | "RETRIEVAL_PROFILE_NOT_FOUND"
  | "RETRIEVAL_RUN_NOT_FOUND";

export type StoreResult<T> = { ok: true; value: T } | { ok: false; code: RetrievalStoreFailure };

function fail(code: RetrievalStoreFailure) {
  return { ok: false as const, code };
}

function validScope(workspaceKey: string, collectionId?: string) {
  return WORKSPACE_KEY.test(workspaceKey) && (collectionId === undefined || COLLECTION_ID_PATTERN.test(collectionId));
}

// PostgREST insert batching. Units are chunked rather than sent as one array because a
// collection's section+claim+entity views can run to thousands of rows, and a single
// oversized request body is the kind of thing that works in a pilot and fails at scale --
// exactly the class of problem the audit's §35 flags about in-memory whole-package handling.
const INSERT_BATCH = 200;
// Row count alone does not bound an insert: a section unit from a 10-K carries up to
// ~7.7k characters of text plus its expanded search_tokens, so 200 of them serialize
// to a multi-megabyte body whose generated search_vector + GIN maintenance blew the
// 15s per-request timeout and failed the whole index write (FinanceBench,
// 2026-12-13; chunk text was well under the 20,000-char storage cap, so the size of
// the batch -- not any single row -- was the problem). Batches are therefore packed
// by serialized byte budget as well as row count: small claim/entity units still
// travel 200 at a time, heavy section units travel a handful at a time, and no
// single statement has to chew through megabytes before it can commit.
const INSERT_BATCH_MAX_BYTES = 256 * 1024;
const INSERT_TIMEOUT_MS = 15_000;

type SupabaseAdminConfig = NonNullable<ReturnType<typeof readSupabaseAdminConfig>>;
type InsertRow = Record<string, unknown>;
type VerifyCommitted = (batch: InsertRow[]) => Promise<boolean>;

const utf8 = new TextEncoder();

function packInsertBatches(rows: InsertRow[]): InsertRow[][] {
  const batches: InsertRow[][] = [];
  let batch: InsertRow[] = [];
  let batchBytes = 2; // the surrounding []
  for (const row of rows) {
    const rowBytes = utf8.encode(JSON.stringify(row)).length + 1; // + comma
    if (
      batch.length > 0 &&
      (batch.length >= INSERT_BATCH || batchBytes + rowBytes > INSERT_BATCH_MAX_BYTES)
    ) {
      batches.push(batch);
      batch = [];
      batchBytes = 2;
    }
    batch.push(row);
    batchBytes += rowBytes;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

// One batch insert, halving on timeout. A timed-out request is ambiguous -- the
// statement may have rolled back when the client went away, or it may have committed
// just after the abort -- so a halved retry can meet its own rows coming back as a
// 409 primary-key conflict. That conflict is only accepted when verifyCommitted
// proves the stored rows are exactly this batch (same run, same content digest);
// anything else fails closed exactly as a plain insert failure did. HTTP errors
// other than that verified 409 are never retried: a 400/403/500 will not heal by
// sending fewer rows, and retrying it would only obscure the refusal.
async function insertBatch(
  config: SupabaseAdminConfig,
  path: string,
  batch: InsertRow[],
  afterTimeout: boolean,
  verifyCommitted?: VerifyCommitted,
  headers: Readonly<Record<string, string>> = { Prefer: "return=minimal" },
): Promise<boolean> {
  let response: Response;
  try {
    response = await supabaseAdminRequest(config, path, {
      method: "POST",
      headers,
      body: JSON.stringify(batch),
      signal: AbortSignal.timeout(INSERT_TIMEOUT_MS),
    });
  } catch {
    if (batch.length <= 1) return verifyCommitted ? verifyCommitted(batch) : false;
    const mid = Math.ceil(batch.length / 2);
    if (!(await insertBatch(config, path, batch.slice(0, mid), true, verifyCommitted, headers))) return false;
    return insertBatch(config, path, batch.slice(mid), true, verifyCommitted, headers);
  }
  if (response.ok) return true;
  if (response.status === 409 && afterTimeout && verifyCommitted) return verifyCommitted(batch);
  return false;
}

async function insertRows(
  config: SupabaseAdminConfig,
  path: string,
  rows: InsertRow[],
  verifyCommitted?: VerifyCommitted,
  headers?: Readonly<Record<string, string>>,
): Promise<boolean> {
  for (const batch of packInsertBatches(rows)) {
    if (!(await insertBatch(config, path, batch, false, verifyCommitted, headers))) return false;
  }
  return true;
}

// Proof that a timed-out unit batch actually committed: every unit id in the batch
// is stored under THIS compile run with THIS content digest. A row left by an
// earlier failed run carries a different compile_run_id and is rejected -- accepting
// it would let the new run complete while search, scoped to the new run, cannot see
// those units: a silently incomplete index, which is the one outcome the run
// lifecycle exists to prevent.
async function verifyUnitsCommitted(
  config: SupabaseAdminConfig,
  workspaceKey: string,
  compileRunId: string,
  batch: InsertRow[],
): Promise<boolean> {
  const ids = batch.map((row) => String(row.unit_id));
  const query = new URLSearchParams({
    select: "unit_id,compile_run_id,content_digest",
    workspace_key: "eq." + workspaceKey,
    unit_id: "in.(" + ids.join(",") + ")",
  });
  let response: Response;
  try {
    response = await supabaseAdminRequest(
      config,
      "/rest/v1/foundation_retrieval_units?" + query.toString(),
    );
  } catch {
    return false;
  }
  if (!response.ok) return false;
  const stored = (await response.json().catch(() => null)) as Array<Record<string, unknown>> | null;
  if (!stored || stored.length !== batch.length) return false;
  const byId = new Map(stored.map((row) => [String(row.unit_id), row]));
  return batch.every((row) => {
    const found = byId.get(String(row.unit_id));
    return found?.compile_run_id === compileRunId && found?.content_digest === row.content_digest;
  });
}

export type PersistUnitsInput = {
  workspaceKey: string;
  compileRunId: string;
  units: RetrievalUnit[];
};

// Writes compiled units with their FTS tokens. search_tokens is computed HERE, from the
// same expandedTokens() the query side uses, because 0022's search_vector is generated from
// search_tokens: if this used a different tokenizer than the query path, the two would score
// the same text differently and the lexical path would silently under-match -- the exact
// class of drift Wave 0 fixed between the compiler and grounded-ask.
export async function persistRetrievalUnits(input: PersistUnitsInput): Promise<StoreResult<number>> {
  if (!validScope(input.workspaceKey) || !RUN_ID.test(input.compileRunId)) return fail("RETRIEVAL_SCOPE_INVALID");
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");
  if (input.units.length === 0) return { ok: true as const, value: 0 };

  // A bulk insert takes one column set, so a run with any native unit names the column on every row.
  // A run without one keeps the row shape it had, and needs no `source_anchor` column.
  const anchored = input.units.some((unit) => unit.sourceAnchor);
  const rows = input.units.map((unit) => ({
    unit_id: unit.unitId,
    workspace_key: input.workspaceKey,
    compile_run_id: input.compileRunId,
    unit_type: unit.unitType,
    document_id: unit.documentId,
    document_version_key: unit.documentVersionKey,
    text: unit.text,
    page_number1: unit.pageNumber1,
    bbox1000: unit.bbox1000,
    claim_ids: unit.claimIds,
    entity_ids: unit.entityIds,
    evidence_ids: unit.evidenceIds,
    authority: unit.authority,
    authority_score: unit.authorityScore,
    content_digest: unit.contentDigest,
    search_tokens: expandedTokens(unit.text).slice(0, 5000),
    // Omitted when absent so a unit without validity metadata keeps the exact row shape
    // it had before the temporal columns existed (the columns default to NULL).
    ...(unit.validFrom ? { valid_from: unit.validFrom } : {}),
    ...(unit.validTo ? { valid_to: unit.validTo } : {}),
    ...(anchored ? { source_anchor: unit.sourceAnchor ?? null } : {}),
  }));

  const written = await insertRows(config, "/rest/v1/foundation_retrieval_units", rows, (batch) =>
    verifyUnitsCommitted(config, input.workspaceKey, input.compileRunId, batch),
  );
  if (!written) return fail("RETRIEVAL_STORE_WRITE_FAILED");
  return { ok: true as const, value: rows.length };
}

export type PersistEmbeddingsInput = {
  workspaceKey: string;
  retrievalProfileId: string;
  dimension: number;
  vectors: Array<{ unitId: string; embedding: number[] }>;
  /** The chunked build and the vector backfill: a batch may be written again, and the stored vector is kept. */
  keepExisting?: boolean;
};

// Embeddings are profile-scoped (see 0020's primary key) so two profiles' vector spaces can
// coexist for the same unit without ever mixing. Dimension is validated against the
// profile's own declared dimension before the write -- the schema's
// check (vector_dims(embedding) = dimension) would catch a mismatch anyway, but returning a
// clear failure beats a 400 from PostgREST that a caller has to reverse-engineer.
export async function persistRetrievalEmbeddings(input: PersistEmbeddingsInput): Promise<StoreResult<number>> {
  if (!validScope(input.workspaceKey)) return fail("RETRIEVAL_SCOPE_INVALID");
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");
  if (input.vectors.length === 0) return { ok: true as const, value: 0 };
  if (input.vectors.some((vector) => vector.embedding.length !== input.dimension)) {
    return fail("RETRIEVAL_SCOPE_INVALID");
  }

  const rows = input.vectors.map((vector) => ({
    workspace_key: input.workspaceKey,
    unit_id: vector.unitId,
    retrieval_profile_id: input.retrievalProfileId,
    dimension: input.dimension,
    // pgvector accepts its literal text form; PostgREST carries it as a JSON string.
    embedding: `[${vector.embedding.join(",")}]`,
  }));

  // No verifyCommitted here: embedding rows carry no run id or content digest, so a
  // 409 on a halved retry cannot be proven to be this attempt's own commit rather
  // than a previous run's vector. It fails closed, as before; the byte budget is
  // what keeps a 200-vector batch (each vector serializes to kilobytes of text)
  // from reaching the timeout in the first place.
  const written = input.keepExisting
    ? await insertRows(config, CHUNKED_VECTOR_INSERT.path, rows, undefined, CHUNKED_VECTOR_INSERT.headers)
    : await insertRows(config, "/rest/v1/foundation_retrieval_embeddings", rows);
  if (!written) return fail("RETRIEVAL_STORE_WRITE_FAILED");
  return { ok: true as const, value: rows.length };
}

// Removes one profile's vectors for the given units. Exists for exactly one caller: a companion
// profile's all-or-nothing write (retrieval-compile.ts). embeddings are insert-only otherwise, and a
// companion that stopped half way must not stay behind -- a query would read it as the profile's whole
// index and rank only the units that happened to be written. Every delete is filtered by workspace_key
// AND retrieval_profile_id AND an explicit unit id list, so it can never touch another profile's
// vectors or another workspace's rows. service_role holds delete on this table (0020).
export async function deleteRetrievalEmbeddingsForUnits(input: {
  workspaceKey: string;
  retrievalProfileId: string;
  unitIds: string[];
}): Promise<StoreResult<number>> {
  if (
    !validScope(input.workspaceKey) ||
    input.retrievalProfileId.length === 0 || input.retrievalProfileId.length > 128 ||
    !input.unitIds.every((id) => UNIT_ID.test(id))
  ) return fail("RETRIEVAL_SCOPE_INVALID");
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");
  const unique = [...new Set(input.unitIds)];
  for (let start = 0; start < unique.length; start += 100) {
    const query = new URLSearchParams({
      workspace_key: `eq.${input.workspaceKey}`,
      retrieval_profile_id: `eq.${input.retrievalProfileId}`,
      unit_id: `in.(${unique.slice(start, start + 100).join(",")})`,
    });
    let response: Response;
    try {
      response = await supabaseAdminRequest(config, `/rest/v1/foundation_retrieval_embeddings?${query}`, {
        method: "DELETE",
        headers: { Prefer: "return=minimal" },
      });
    } catch {
      return fail("RETRIEVAL_STORE_WRITE_FAILED");
    }
    if (!response.ok) return fail("RETRIEVAL_STORE_WRITE_FAILED");
  }
  return { ok: true as const, value: unique.length };
}

export type CompileRunRecord = {
  runId: string;
  workspaceKey: string;
  collectionId: string;
  worldManifestDigest: string;
  retrievalProfileId: string;
  status: "pending" | "running" | "completed" | "failed";
  unitCount: number | null;
  embeddingCount: number | null;
};

export async function createCompileRun(record: {
  runId: string;
  workspaceKey: string;
  collectionId: string;
  worldManifestDigest: string;
  retrievalProfileId: string;
  /**
   * Set when the compile was refused before it ever started, so the row is written straight to
   * `failed` carrying that class instead of to `running`.
   *
   * A refusal that writes nothing is indistinguishable later from a world nobody has compiled:
   * `findLatestRun` reads an empty table, answers RETRIEVAL_RUN_NOT_FOUND, and
   * `readRetrievalIndexState` correctly reports `missing`. 0020's CHECK requires `completed_at`
   * and `error_reason` on a failed row, so both are written here; no unit, embedding or count
   * is written, because none was produced.
   */
  refusedReason?: string;
}): Promise<StoreResult<string>> {
  if (
    !validScope(record.workspaceKey, record.collectionId) ||
    !RUN_ID.test(record.runId) ||
    !SHA256.test(record.worldManifestDigest)
  ) {
    return fail("RETRIEVAL_SCOPE_INVALID");
  }
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");

  let response: Response;
  try {
    response = await supabaseAdminRequest(config, "/rest/v1/foundation_retrieval_compile_runs", {
      method: "POST",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        run_id: record.runId,
        workspace_key: record.workspaceKey,
        collection_id: record.collectionId,
        world_manifest_digest: record.worldManifestDigest,
        retrieval_profile_id: record.retrievalProfileId,
        status: record.refusedReason ? "failed" : "running",
        ...(record.refusedReason
          ? { error_reason: record.refusedReason.slice(0, 200), completed_at: new Date().toISOString() }
          : {}),
      }),
    });
  } catch {
    return fail("RETRIEVAL_STORE_WRITE_FAILED");
  }
  // A rejection here is frequently the 0021 trigger refusing a run against a superseded
  // world -- a correct refusal, surfaced as a write failure rather than swallowed.
  if (!response.ok) return fail("RETRIEVAL_STORE_WRITE_FAILED");
  return { ok: true as const, value: record.runId };
}

export async function finishCompileRun(
  workspaceKey: string,
  runId: string,
  outcome:
    | { status: "completed"; unitCount: number; embeddingCount: number }
    | { status: "failed"; errorReason: string },
): Promise<StoreResult<null>> {
  if (!validScope(workspaceKey) || !RUN_ID.test(runId)) return fail("RETRIEVAL_SCOPE_INVALID");
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");

  const patch =
    outcome.status === "completed"
      ? {
          status: "completed",
          unit_count: outcome.unitCount,
          embedding_count: outcome.embeddingCount,
          completed_at: new Date().toISOString(),
        }
      : {
          status: "failed",
          error_reason: outcome.errorReason.slice(0, 200),
          completed_at: new Date().toISOString(),
        };

  const query = new URLSearchParams({
    workspace_key: `eq.${workspaceKey}`,
    run_id: `eq.${runId}`,
  });
  let response: Response;
  try {
    response = await supabaseAdminRequest(config, `/rest/v1/foundation_retrieval_compile_runs?${query}`, {
      method: "PATCH",
      headers: { Prefer: "return=minimal" },
      body: JSON.stringify(patch),
    });
  } catch {
    return fail("RETRIEVAL_STORE_WRITE_FAILED");
  }
  if (!response.ok) return fail("RETRIEVAL_STORE_WRITE_FAILED");
  return { ok: true as const, value: null };
}

// Longer than any function that runs a compile may live (maxDuration 300 on both promote and
// retrieval-index), so a run still `running` after this has no process left to finish it.
const ABANDONED_RUN_AFTER_MS = 15 * 60_000;
// Deleting a large World's units cascades to their vectors and outlasts the 4s default.
const RECLAIM_TIMEOUT_MS = 60_000;

/*
  Removes the units that dead compile runs of one collection left behind.

  `unit_id` is deterministic over (collection, view, discriminator) and the primary key is
  (workspace_key, unit_id) -- not per run. So the units of a run that failed after writing them,
  or was killed while `running`, collide with every later compile's first insert batch, and the
  collection can never be indexed again (RETRIEVAL_STORE_WRITE_FAILED, then 409
  RETRIEVAL_RUN_NOT_FOUND on every search).

  Only `failed` runs and `running`/`pending` runs past ABANDONED_RUN_AFTER_MS are touched. No
  query selects either (findLatestCompletedRun), and a `completed` run's units are never named
  here. A recent `running` run is left alone: it may be a compile in progress.

  With the large-World flag on, a run that has a build-state row is a chunked build. It may be
  far older than ABANDONED_RUN_AFTER_MS and healthy, so its lease and last update decide
  (chunkedBuildIsAbandoned), and the state is closed before anything is removed so that a turn
  arriving at the same moment cannot resume it. With the flag off the table is not read.
*/
export async function reclaimAbandonedCompileRuns(params: {
  workspaceKey: string;
  collectionId: string;
}): Promise<StoreResult<number>> {
  if (!validScope(params.workspaceKey, params.collectionId)) return fail("RETRIEVAL_SCOPE_INVALID");
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");

  const scope = `workspace_key=eq.${params.workspaceKey}`;
  const query = `${scope}&collection_id=eq.${params.collectionId}&status=neq.completed&select=run_id,status,started_at`;
  let rows: unknown;
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/foundation_retrieval_compile_runs?${query}`);
    if (!response.ok) return fail("RETRIEVAL_STORE_READ_FAILED");
    rows = await response.json();
  } catch {
    return fail("RETRIEVAL_STORE_READ_FAILED");
  }
  if (!Array.isArray(rows)) return fail("RETRIEVAL_STORE_READ_FAILED");

  const builds = new Map<string, BuildState>();
  if (largeWorldCompileEnabled() && rows.length > 0) {
    // Fails closed: a build whose lease cannot be read is not one to delete.
    const read = await readBuildStates(config, {
      workspace_key: `eq.${params.workspaceKey}`,
      collection_id: `eq.${params.collectionId}`,
      state: "neq.ready",
    });
    if (!read.ok) return read;
    for (const build of read.value) builds.set(build.runId, build);
  }

  const now = Date.now();
  const cutoff = now - ABANDONED_RUN_AFTER_MS;
  let reclaimed = 0;
  for (const row of rows as Array<Record<string, unknown>>) {
    const runId = String(row.run_id ?? "");
    if (!RUN_ID.test(runId)) continue;
    const open = row.status === "running" || row.status === "pending";
    const build = builds.get(runId);
    const stale = open && (build
      ? chunkedBuildIsAbandoned(build, now)
      : Date.parse(String(row.started_at ?? "")) < cutoff);
    if (row.status !== "failed" && !stale) continue;
    if (stale && build && build.state !== "failed") {
      const closed = await saveBuildState(build, {
        ...build, state: "failed", errorCode: "RETRIEVAL_COMPILE_RUN_ABANDONED",
        leaseOwner: null, leaseExpiresAt: null, updatedAt: new Date(now).toISOString(),
      });
      if (!closed.ok) return closed;
      if (!closed.value) continue; // A turn took it between the read and this write.
    }

    try {
      if (stale) {
        const closed = await supabaseAdminRequest(
          config,
          `/rest/v1/foundation_retrieval_compile_runs?${scope}&run_id=eq.${runId}&status=in.(running,pending)`,
          {
            method: "PATCH",
            headers: { Prefer: "return=minimal" },
            body: JSON.stringify({
              status: "failed",
              error_reason: "RETRIEVAL_COMPILE_RUN_ABANDONED",
              completed_at: new Date().toISOString(),
            }),
          },
        );
        if (!closed.ok) return fail("RETRIEVAL_STORE_WRITE_FAILED");
      }
      const deleted = await supabaseAdminRequest(
        config,
        `/rest/v1/foundation_retrieval_units?${scope}&compile_run_id=eq.${runId}`,
        { method: "DELETE", headers: { Prefer: "return=minimal" }, signal: AbortSignal.timeout(RECLAIM_TIMEOUT_MS) },
      );
      if (!deleted.ok) return fail("RETRIEVAL_STORE_WRITE_FAILED");
    } catch {
      return fail("RETRIEVAL_STORE_WRITE_FAILED");
    }
    reclaimed += 1;
  }
  return { ok: true as const, value: reclaimed };
}

/*
  Makes room for the units of the active World's index.

  `unit_id` leaves the manifest digest out on purpose -- quarantine is keyed by it and has to
  survive a new World version -- while the units table's primary key is (workspace_key, unit_id).
  So a completed run of an earlier World version that repeats a chunk id blocks the next one.
  Such a run can no longer be queried (a query binds to the active manifest), and its rows are
  derived, so it is closed as `failed` and its units removed. A rollback to that version finds a
  failed run and rebuilds.

  Narrow on purpose: only when an id actually overlaps, only runs of this collection whose
  manifest is not the active one, and only while the caller's manifest is the active one. A whole
  run goes or none of it: a partly indexed run must never stay `completed`.
*/
export async function releaseSupersededRuns(params: {
  workspaceKey: string;
  collectionId: string;
  worldManifestDigest: string;
  unitIds: readonly string[];
}): Promise<StoreResult<number>> {
  if (
    !validScope(params.workspaceKey, params.collectionId) || !SHA256.test(params.worldManifestDigest)
    || !params.unitIds.every((id) => UNIT_ID.test(id))
  ) return fail("RETRIEVAL_SCOPE_INVALID");
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");

  const scope = `workspace_key=eq.${params.workspaceKey}`;
  const collection = `${scope}&collection_id=eq.${params.collectionId}`;
  const others = await readRows(config, `foundation_retrieval_compile_runs?${collection}`
    + `&status=eq.completed&world_manifest_digest=neq.${params.worldManifestDigest}&select=run_id`);
  if (!others.ok) return others;
  const candidates = new Set(others.value.map((row) => String(row.run_id ?? "")).filter((id) => RUN_ID.test(id)));
  if (candidates.size === 0) return { ok: true as const, value: 0 };

  const active = await readRows(config, `foundation_world_versions?${collection}`
    + "&lifecycle_status=eq.active&select=manifest_digest");
  if (!active.ok) return active;
  if (!active.value.some((row) => row.manifest_digest === params.worldManifestDigest)) {
    return { ok: true as const, value: 0 };
  }

  const blocking = new Set<string>();
  for (let start = 0; start < params.unitIds.length && blocking.size < candidates.size; start += 100) {
    const open = [...candidates].filter((id) => !blocking.has(id));
    const held = await readRows(config, `foundation_retrieval_units?${scope}`
      + `&compile_run_id=in.(${open.join(",")})`
      + `&unit_id=in.(${params.unitIds.slice(start, start + 100).join(",")})&select=compile_run_id`);
    if (!held.ok) return held;
    for (const row of held.value) {
      const runId = String(row.compile_run_id ?? "");
      if (candidates.has(runId)) blocking.add(runId);
    }
  }

  for (const runId of blocking) {
    // Closed first, so no query can select a run whose units are being removed.
    try {
      const closed = await supabaseAdminRequest(
        config,
        `/rest/v1/foundation_retrieval_compile_runs?${scope}&run_id=eq.${runId}&status=eq.completed`,
        {
          method: "PATCH",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({
            status: "failed",
            error_reason: "RETRIEVAL_COMPILE_RUN_SUPERSEDED",
            completed_at: new Date().toISOString(),
          }),
        },
      );
      if (!closed.ok) return fail("RETRIEVAL_STORE_WRITE_FAILED");
      const deleted = await supabaseAdminRequest(
        config,
        `/rest/v1/foundation_retrieval_units?${scope}&compile_run_id=eq.${runId}`,
        { method: "DELETE", headers: { Prefer: "return=minimal" }, signal: AbortSignal.timeout(RECLAIM_TIMEOUT_MS) },
      );
      if (!deleted.ok) return fail("RETRIEVAL_STORE_WRITE_FAILED");
    } catch {
      return fail("RETRIEVAL_STORE_WRITE_FAILED");
    }
  }
  return { ok: true as const, value: blocking.size };
}

async function readRows(config: SupabaseAdminConfig, path: string): Promise<StoreResult<Array<Record<string, unknown>>>> {
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/${path}`);
    if (!response.ok) return fail("RETRIEVAL_STORE_READ_FAILED");
    const rows: unknown = await response.json();
    return Array.isArray(rows)
      ? { ok: true as const, value: rows as Array<Record<string, unknown>> }
      : fail("RETRIEVAL_STORE_READ_FAILED");
  } catch {
    return fail("RETRIEVAL_STORE_READ_FAILED");
  }
}

// ---- Chunked build persistence (v2-retrieval-index-resumer.ts ports) -----------------
// Reached only behind largeWorldCompileEnabled(): by the flag check in reclaim above and by
// v2-retrieval-index-ports.ts, which builds nothing with the flag off.

const BUILD_STATE_PATH = "/rest/v1/retrieval_index_build_state";

function toBuildState(row: Record<string, unknown>): BuildState {
  const text = (value: unknown) => (typeof value === "string" ? value : null);
  return {
    workspaceKey: String(row.workspace_key),
    runId: String(row.run_id),
    collectionId: String(row.collection_id),
    cursor: row.cursor as BuildState["cursor"],
    totalUnits: Number(row.total_units),
    completedUnits: Number(row.completed_units),
    batchSize: Number(row.batch_size),
    leaseOwner: text(row.lease_owner),
    leaseExpiresAt: text(row.lease_expires_at),
    state: row.state as BuildState["state"],
    errorCode: text(row.error_code),
    attempts: Number(row.attempts),
    updatedAt: String(row.updated_at),
  };
}

function buildStateRow(state: BuildState) {
  return {
    workspace_key: state.workspaceKey,
    run_id: state.runId,
    collection_id: state.collectionId,
    cursor: state.cursor,
    total_units: state.totalUnits,
    completed_units: state.completedUnits,
    batch_size: state.batchSize,
    lease_owner: state.leaseOwner,
    lease_expires_at: state.leaseExpiresAt,
    state: state.state,
    error_code: state.errorCode,
    attempts: state.attempts,
    updated_at: state.updatedAt,
  };
}

async function readBuildStates(
  config: SupabaseAdminConfig,
  filters: Record<string, string>,
): Promise<StoreResult<BuildState[]>> {
  const query = new URLSearchParams({ select: "*", ...filters });
  const rows = await readRows(config, `retrieval_index_build_state?${query}`);
  return rows.ok ? { ok: true as const, value: rows.value.map(toBuildState) } : rows;
}

export async function loadBuildState(workspaceKey: string, runId: string): Promise<StoreResult<BuildState | null>> {
  if (!validScope(workspaceKey) || !RUN_ID.test(runId)) return fail("RETRIEVAL_SCOPE_INVALID");
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");
  const read = await readBuildStates(config, { workspace_key: `eq.${workspaceKey}`, run_id: `eq.${runId}` });
  return read.ok ? { ok: true as const, value: read.value[0] ?? null } : read;
}

/** One filtered write that says how many rows it touched. */
async function writeReturning(
  path: string,
  method: "POST" | "PATCH",
  body: unknown,
): Promise<StoreResult<number>> {
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");
  try {
    const response = await supabaseAdminRequest(config, path, {
      method, headers: { Prefer: "return=representation" }, body: JSON.stringify(body),
    });
    if (!response.ok) return fail("RETRIEVAL_STORE_WRITE_FAILED");
    const rows: unknown = await response.json();
    return Array.isArray(rows) ? { ok: true as const, value: rows.length } : fail("RETRIEVAL_STORE_WRITE_FAILED");
  } catch {
    return fail("RETRIEVAL_STORE_WRITE_FAILED");
  }
}

export async function insertBuildState(state: BuildState): Promise<StoreResult<null>> {
  if (!validScope(state.workspaceKey, state.collectionId) || !RUN_ID.test(state.runId)) {
    return fail("RETRIEVAL_SCOPE_INVALID");
  }
  const written = await writeReturning(BUILD_STATE_PATH, "POST", buildStateRow(state));
  return written.ok ? { ok: true as const, value: null } : written;
}

/** Compare-and-set on the lease owner and update time `expected` was read with. False: someone else wrote. */
export async function saveBuildState(expected: BuildState, next: BuildState): Promise<StoreResult<boolean>> {
  if (!validScope(expected.workspaceKey) || !RUN_ID.test(expected.runId)) return fail("RETRIEVAL_SCOPE_INVALID");
  const query = new URLSearchParams({
    workspace_key: `eq.${expected.workspaceKey}`,
    run_id: `eq.${expected.runId}`,
    updated_at: `eq.${expected.updatedAt}`,
    lease_owner: expected.leaseOwner === null ? "is.null" : `eq.${expected.leaseOwner}`,
  });
  const written = await writeReturning(`${BUILD_STATE_PATH}?${query}`, "PATCH", buildStateRow(next));
  return written.ok ? { ok: true as const, value: written.value === 1 } : written;
}

/** Which of these unit ids are stored already, and under which run and content. */
export async function loadStoredUnitDigests(
  workspaceKey: string,
  unitIds: readonly string[],
): Promise<StoreResult<Map<string, { compileRunId: string; contentDigest: string }>>> {
  if (!validScope(workspaceKey) || !unitIds.every((id) => UNIT_ID.test(id))) return fail("RETRIEVAL_SCOPE_INVALID");
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");
  const stored = new Map<string, { compileRunId: string; contentDigest: string }>();
  for (let start = 0; start < unitIds.length; start += 100) {
    const rows = await readRows(config, `foundation_retrieval_units?workspace_key=eq.${workspaceKey}`
      + `&unit_id=in.(${unitIds.slice(start, start + 100).join(",")})&select=unit_id,compile_run_id,content_digest`);
    if (!rows.ok) return rows;
    for (const row of rows.value) {
      stored.set(String(row.unit_id), {
        compileRunId: String(row.compile_run_id), contentDigest: String(row.content_digest),
      });
    }
  }
  return { ok: true as const, value: stored };
}

/** One page of a run's unit texts in unit_id order, starting after `afterUnitId`. For the vector backfill. */
export async function loadRunUnitTexts(params: {
  workspaceKey: string;
  compileRunId: string;
  afterUnitId: string | null;
  limit: number;
}): Promise<StoreResult<Array<{ unitId: string; text: string }>>> {
  if (
    !validScope(params.workspaceKey) || !RUN_ID.test(params.compileRunId)
    || (params.afterUnitId !== null && !UNIT_ID.test(params.afterUnitId))
  ) return fail("RETRIEVAL_SCOPE_INVALID");
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");
  const rows = await readRows(config, `foundation_retrieval_units?workspace_key=eq.${params.workspaceKey}`
    + `&compile_run_id=eq.${params.compileRunId}`
    + (params.afterUnitId ? `&unit_id=gt.${params.afterUnitId}` : "")
    + `&select=unit_id,text&order=unit_id.asc&limit=${params.limit}`);
  return rows.ok
    ? { ok: true as const, value: rows.value.map((row) => ({ unitId: String(row.unit_id), text: String(row.text ?? "") })) }
    : rows;
}

/** Which of these units already have a vector under this profile. Reads ids only, not the vectors. */
export async function loadVectorUnitIds(params: {
  workspaceKey: string;
  retrievalProfileId: string;
  unitIds: readonly string[];
}): Promise<StoreResult<Set<string>>> {
  if (!validScope(params.workspaceKey) || !params.unitIds.every((id) => UNIT_ID.test(id))) {
    return fail("RETRIEVAL_SCOPE_INVALID");
  }
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");
  const held = new Set<string>();
  for (let start = 0; start < params.unitIds.length; start += 100) {
    const query = new URLSearchParams({
      select: "unit_id",
      workspace_key: `eq.${params.workspaceKey}`,
      retrieval_profile_id: `eq.${params.retrievalProfileId}`,
      unit_id: `in.(${params.unitIds.slice(start, start + 100).join(",")})`,
    });
    const rows = await readRows(config, `foundation_retrieval_embeddings?${query}`);
    if (!rows.ok) return rows;
    for (const row of rows.value) held.add(String(row.unit_id));
  }
  return { ok: true as const, value: held };
}

/** Exact stored counts of one run; vectors of one profile only. */
export async function countRunRows(params: {
  workspaceKey: string;
  compileRunId: string;
  retrievalProfileId: string;
}): Promise<StoreResult<{ units: number; vectors: number }>> {
  if (!validScope(params.workspaceKey) || !RUN_ID.test(params.compileRunId)) return fail("RETRIEVAL_SCOPE_INVALID");
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");
  const count = async (table: string, query: Record<string, string>) => {
    try {
      const response = await supabaseAdminRequest(config,
        `/rest/v1/${table}?${new URLSearchParams({ ...query, limit: "1" })}`,
        { headers: { Prefer: "count=exact" }, signal: AbortSignal.timeout(INSERT_TIMEOUT_MS) });
      const total = response.ok ? /\/(\d+)$/.exec(response.headers.get("content-range") ?? "")?.[1] : undefined;
      return total === undefined ? null : Number(total);
    } catch {
      return null;
    }
  };
  const [units, vectors] = await Promise.all([
    count("foundation_retrieval_units", {
      select: "unit_id",
      workspace_key: `eq.${params.workspaceKey}`,
      compile_run_id: `eq.${params.compileRunId}`,
    }),
    // A vector row has no run id; it belongs to the run of the unit it cascades from.
    count("foundation_retrieval_embeddings", {
      select: "unit_id,foundation_retrieval_units!inner(compile_run_id)",
      workspace_key: `eq.${params.workspaceKey}`,
      retrieval_profile_id: `eq.${params.retrievalProfileId}`,
      "foundation_retrieval_units.compile_run_id": `eq.${params.compileRunId}`,
    }),
  ]);
  return units === null || vectors === null
    ? fail("RETRIEVAL_STORE_READ_FAILED")
    : { ok: true as const, value: { units, vectors } };
}

/** `completed`, from `running` or again from `completed`. A failed run is never revived. */
export async function completeChunkedRun(
  workspaceKey: string,
  runId: string,
  counts: { unitCount: number; embeddingCount: number },
): Promise<StoreResult<boolean>> {
  if (!validScope(workspaceKey) || !RUN_ID.test(runId)) return fail("RETRIEVAL_SCOPE_INVALID");
  const written = await writeReturning(
    `/rest/v1/foundation_retrieval_compile_runs?workspace_key=eq.${workspaceKey}&run_id=eq.${runId}`
      + "&status=in.(running,completed)",
    "PATCH",
    {
      status: "completed", unit_count: counts.unitCount, embedding_count: counts.embeddingCount,
      completed_at: new Date().toISOString(),
    },
  );
  return written.ok ? { ok: true as const, value: written.value === 1 } : written;
}

/** Marks a run `failed` only while it is still running. */
export async function failRunningRun(workspaceKey: string, runId: string, errorReason: string): Promise<StoreResult<null>> {
  if (!validScope(workspaceKey) || !RUN_ID.test(runId)) return fail("RETRIEVAL_SCOPE_INVALID");
  const written = await writeReturning(
    `/rest/v1/foundation_retrieval_compile_runs?workspace_key=eq.${workspaceKey}&run_id=eq.${runId}&status=eq.running`,
    "PATCH",
    { status: "failed", error_reason: errorReason.slice(0, 200), completed_at: new Date().toISOString() },
  );
  return written.ok ? { ok: true as const, value: null } : written;
}

// Resolves the compile run a query should search: the most recent completed run for the
// (collection, active world manifest, profile) triple. Binding to the manifest digest -- not
// just the collection -- is what stops a query from silently reading units compiled against
// a world that has since been superseded or rolled back; those rows correctly remain in the
// table as history, and the World Gate would reject them anyway, but not selecting them in
// the first place keeps a rollback from degrading into an all-rejected empty answer.
export async function findLatestCompletedRun(params: {
  workspaceKey: string;
  collectionId: string;
  worldManifestDigest: string;
  retrievalProfileId: string;
  retrievalProfileDigest: string;
}): Promise<StoreResult<CompileRunRecord>> {
  if (!validScope(params.workspaceKey, params.collectionId) || !SHA256.test(params.worldManifestDigest)
    || !SHA256.test(params.retrievalProfileDigest)) {
    return fail("RETRIEVAL_SCOPE_INVALID");
  }
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");
  const profile = await requireExactRetrievalProfile(config, params.workspaceKey,
    params.retrievalProfileId, params.retrievalProfileDigest);
  if (!profile.ok) return profile;

  const query = new URLSearchParams({
    select: "run_id,workspace_key,collection_id,world_manifest_digest,retrieval_profile_id,status,unit_count,embedding_count",
    workspace_key: `eq.${params.workspaceKey}`,
    collection_id: `eq.${params.collectionId}`,
    world_manifest_digest: `eq.${params.worldManifestDigest}`,
    retrieval_profile_id: `eq.${params.retrievalProfileId}`,
    status: "eq.completed",
    order: "started_at.desc",
    limit: "1",
  });

  let response: Response;
  try {
    response = await supabaseAdminRequest(config, `/rest/v1/foundation_retrieval_compile_runs?${query}`);
  } catch {
    return fail("RETRIEVAL_STORE_READ_FAILED");
  }
  if (!response.ok) return fail("RETRIEVAL_STORE_READ_FAILED");
  const rows = (await response.json().catch(() => null)) as Array<Record<string, unknown>> | null;
  const row = rows?.[0];
  if (!row) return fail("RETRIEVAL_RUN_NOT_FOUND");

  const runId = String(row.run_id ?? "");
  if (!RUN_ID.test(runId)) return fail("RETRIEVAL_RUN_NOT_FOUND");
  return {
    ok: true as const,
    value: {
      runId,
      workspaceKey: String(row.workspace_key ?? ""),
      collectionId: String(row.collection_id ?? ""),
      worldManifestDigest: String(row.world_manifest_digest ?? ""),
      retrievalProfileId: String(row.retrieval_profile_id ?? ""),
      status: "completed",
      unitCount: row.unit_count === null ? null : Number(row.unit_count),
      embeddingCount: row.embedding_count === null ? null : Number(row.embedding_count),
    },
  };
}

/*
  `source_anchor` is named in a read only while the native route is live. Its migration
  (20270101090000) is a precondition of turning the gate on; PostgREST refuses the whole select for a
  column that does not exist, so naming it earlier would break every PDF read too.
*/
const anchorColumn = () => (NATIVE_TEXT_INPUTS_LIVE ? ",source_anchor" : "");

/** A stored anchor, or nothing: a value that is not a native text anchor locates no evidence. */
function storedAnchor(value: unknown): { sourceAnchor?: NativeTextAnchor } {
  if (value === null || value === undefined) return {};
  const checked = validateSourceAnchor(value);
  return checked.valid && checked.anchor.kind !== "pdf_region" ? { sourceAnchor: checked.anchor } : {};
}

export type StoredUnitRow = {
  unitId: string;
  unitType: string;
  documentId: string;
  documentVersionKey: string;
  text: string;
  pageNumber1: number | null;
  bbox1000: [number, number, number, number] | null;
  claimIds: string[];
  entityIds: string[];
  evidenceIds: string[];
  authority: string | null;
  /** Only on native text evidence, which has no page and no box; absent elsewhere. */
  sourceAnchor?: NativeTextAnchor;
  /** Valid-time interval [validFrom, validTo), YYYY-MM-DD; null when the unit records none. */
  validFrom: string | null;
  validTo: string | null;
  /** True when a stored interval was inverted (validTo <= validFrom) and ignored at hydration. */
  invertedValidityInterval: boolean;
};

function toStoredUnit(row: Record<string, unknown>): StoredUnitRow | null {
  const unitId = String(row.unit_id ?? "");
  if (unitId.length === 0) return null;
  const bbox = Array.isArray(row.bbox1000) && row.bbox1000.length === 4 ? row.bbox1000.map(Number) : null;
  const rawValidFrom = isIsoDay(row.valid_from) ? row.valid_from : null;
  const rawValidTo = isIsoDay(row.valid_to) ? row.valid_to : null;
  const inverted = rawValidFrom !== null && rawValidTo !== null && rawValidTo <= rawValidFrom;
  return {
    unitId,
    unitType: String(row.unit_type ?? ""),
    documentId: String(row.document_id ?? ""),
    documentVersionKey: String(row.document_version_key ?? ""),
    text: String(row.text ?? ""),
    pageNumber1: row.page_number1 === null || row.page_number1 === undefined ? null : Number(row.page_number1),
    bbox1000: bbox as [number, number, number, number] | null,
    claimIds: Array.isArray(row.claim_ids) ? row.claim_ids.map(String) : [],
    entityIds: Array.isArray(row.entity_ids) ? row.entity_ids.map(String) : [],
    evidenceIds: Array.isArray(row.evidence_ids) ? row.evidence_ids.map(String) : [],
    authority: row.authority === null || row.authority === undefined ? null : String(row.authority),
    validFrom: inverted ? null : rawValidFrom,
    validTo: inverted ? null : rawValidTo,
    invertedValidityInterval: inverted,
    ...storedAnchor(row.source_anchor),
  };
}

/** First-page section text of one indexed World, for a listing label. Documents in id order. */
export type WorldHead = {
  documents: Array<{ documentId: string; text: string }>;
  complete: boolean;
  /** The completed run the text came from, and the units it must not be read from. */
  runId?: string;
  quarantined?: ReadonlySet<string>;
};

const WORLD_HEAD_ROWS = 200;

/**
 * Page 1 of every document in each World's latest completed compile run, quarantine-filtered.
 * A World with no run for its active manifest, or whose read fails, is absent from the map.
 */
export async function loadWorldHeads(
  workspaceKey: string,
  worlds: ReadonlyArray<{ collectionId: string; manifestDigest: string }>,
): Promise<Map<string, WorldHead>> {
  const heads = new Map<string, WorldHead>();
  const config = readSupabaseAdminConfig();
  if (!config || worlds.length === 0 || !validScope(workspaceKey)
    || worlds.some((world) => !validScope(workspaceKey, world.collectionId))) return heads;
  const read = async (table: string, query: Record<string, string>) => {
    const response = await supabaseAdminRequest(config, `/rest/v1/${table}?${new URLSearchParams(query)}`,
      { signal: AbortSignal.timeout(5_000) });
    const rows: unknown = response.ok ? await response.json() : null;
    return Array.isArray(rows) ? rows as Array<Record<string, unknown>> : null;
  };
  try {
    const [quarantined, runs] = await Promise.all([
      loadQuarantinedUnitIds(workspaceKey),
      read("foundation_retrieval_compile_runs", {
        select: "run_id,collection_id,world_manifest_digest",
        workspace_key: `eq.${workspaceKey}`,
        collection_id: `in.(${worlds.map((world) => world.collectionId).join(",")})`,
        status: "eq.completed",
        order: "started_at.desc",
        limit: "1000",
      }),
    ]);
    if (!quarantined.ok || !runs) return heads;
    await Promise.all(worlds.map(async (world) => {
      const runId = String(runs.find((run) => run.collection_id === world.collectionId
        && run.world_manifest_digest === world.manifestDigest)?.run_id ?? "");
      if (!RUN_ID.test(runId)) return;
      const rows = await read("foundation_retrieval_units", {
        select: "unit_id,document_id,text,bbox1000",
        workspace_key: `eq.${workspaceKey}`,
        compile_run_id: `eq.${runId}`,
        unit_type: "eq.section",
        page_number1: "eq.1",
        order: "document_id.asc,unit_id.asc",
        limit: String(WORLD_HEAD_ROWS),
      }).catch(() => null);
      if (!rows) return;
      // Reading order is top-to-bottom, left-to-right; unit ids are hashes and carry none.
      const at = (row: Record<string, unknown>, index: number) => Number((row.bbox1000 as number[] | null)?.[index] ?? 0);
      const texts = new Map<string, string[]>();
      for (const row of [...rows].sort((a, b) => at(a, 1) - at(b, 1) || at(a, 0) - at(b, 0))) {
        if (typeof row.document_id !== "string" || typeof row.text !== "string" || quarantined.value.has(String(row.unit_id))) continue;
        texts.set(row.document_id, [...(texts.get(row.document_id) ?? []), row.text]);
      }
      heads.set(world.collectionId, {
        documents: [...texts].map(([documentId, parts]) => ({ documentId, text: parts.join("\n") }))
          .sort((a, b) => a.documentId.localeCompare(b.documentId)),
        complete: rows.length < WORLD_HEAD_ROWS,
        runId,
        quarantined: quarantined.value,
      });
    }));
  } catch {
    // A label is a convenience: the listing answers without one rather than failing.
  }
  return heads;
}

/**
 * Which of `words` some unit of the run holds, on any page: one lexical search each. A failed search is "not held".
 * ponytail: words x Worlds round trips; a set-returning RPC is the upgrade if a listing page gets slow.
 */
export async function wordsHeldByRun(
  workspaceKey: string,
  head: Pick<WorldHead, "runId" | "quarantined">,
  words: readonly string[],
): Promise<string[]> {
  const compileRunId = head.runId;
  if (!compileRunId) return [];
  const held = await Promise.all(words.map(async (word) => {
    // tokens(), not expandedTokens(): a synonym is not the word asked for.
    const found = await runLexicalSearch({ workspaceKey, compileRunId, queryTokens: tokens(word), limit: 5 });
    return found.ok && found.value.some((unitId) => !head.quarantined?.has(unitId)) ? word : null;
  }));
  return held.filter((word): word is string => word !== null);
}

// ---- Unit quarantine (BACKLOG #23, option B) ---------------------------------------
//
// An operator can quarantine one deterministic unit_id (migration
// 20261212140000_retrieval_unit_quarantine.sql) so it stops being a retrieval candidate
// on every surface, without deleting or editing stored evidence. Candidate generation
// already excludes quarantined units inside the lexical/dense RPCs; the reads below are
// the defense-in-depth half for the paths PostgREST shapes here (structure seeding,
// document admission, final hydration), so a unit quarantined after ranking still never
// reaches an answer. The registry read fails closed: if it cannot be read, the caller
// gets a failure rather than a result set that might contain a quarantined unit. That is
// why the migration must land before this code deploys (RELEASE_ORDER.md).

export async function loadQuarantinedUnitIds(
  workspaceKey: string,
): Promise<StoreResult<Set<string>>> {
  if (!validScope(workspaceKey)) return fail("RETRIEVAL_SCOPE_INVALID");
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");

  const query = new URLSearchParams({
    select: "unit_id",
    workspace_key: `eq.${workspaceKey}`,
    cleared_at: "is.null",
    // Quarantines are operator actions on individual units, expected to stay a handful.
    // The cap is a fail-closed bound, not a page size: hitting it means the registry is
    // not what this code assumes, and serving a partial exclusion set would be worse
    // than failing the read.
    limit: "10000",
  });

  let response: Response;
  try {
    response = await supabaseAdminRequest(
      config,
      `/rest/v1/foundation_retrieval_unit_quarantines?${query}`,
    );
  } catch {
    return fail("RETRIEVAL_STORE_READ_FAILED");
  }
  if (!response.ok) return fail("RETRIEVAL_STORE_READ_FAILED");
  const rows = (await response.json().catch(() => null)) as Array<Record<string, unknown>> | null;
  if (!Array.isArray(rows) || rows.length >= 10000) return fail("RETRIEVAL_STORE_READ_FAILED");
  const unitIds = new Set<string>();
  for (const row of rows) {
    if (typeof row.unit_id === "string" && row.unit_id.length > 0) unitIds.add(row.unit_id);
  }
  return { ok: true as const, value: unitIds };
}

// Hydrates the full unit rows for a set of IDs the ranking stages selected. Ranking works on
// IDs alone (that is the whole point of RRF over ranks), so text and provenance are fetched
// once, at the end, for only the units that survived -- not for every candidate every source
// returned.
export async function loadUnitsByIds(
  workspaceKey: string,
  compileRunId: string,
  unitIds: string[],
): Promise<StoreResult<StoredUnitRow[]>> {
  if (!validScope(workspaceKey) || !RUN_ID.test(compileRunId)) return fail("RETRIEVAL_SCOPE_INVALID");
  if (unitIds.length === 0) return { ok: true as const, value: [] };
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");
  const quarantined = await loadQuarantinedUnitIds(workspaceKey);
  if (!quarantined.ok) return quarantined;
  const admittedIds = [...new Set(unitIds)].filter((unitId) => !quarantined.value.has(unitId));
  if (admittedIds.length === 0) return { ok: true as const, value: [] };

  const query = new URLSearchParams({
    select: "unit_id,unit_type,document_id,document_version_key,text,page_number1,bbox1000,claim_ids,entity_ids,evidence_ids,authority,valid_from,valid_to" + anchorColumn(),
    workspace_key: `eq.${workspaceKey}`,
    compile_run_id: `eq.${compileRunId}`,
    unit_id: `in.(${admittedIds.join(",")})`,
  });

  let response: Response;
  try {
    response = await supabaseAdminRequest(config, `/rest/v1/foundation_retrieval_units?${query}`);
  } catch {
    return fail("RETRIEVAL_STORE_READ_FAILED");
  }
  if (!response.ok) return fail("RETRIEVAL_STORE_READ_FAILED");
  const rows = (await response.json().catch(() => null)) as Array<Record<string, unknown>> | null;
  if (!rows) return fail("RETRIEVAL_STORE_READ_FAILED");
  return { ok: true as const, value: rows.map(toStoredUnit).filter((unit): unit is StoredUnitRow => unit !== null) };
}

/** One stored section chunk as a reference-date lookup needs it (no claims/entities/vectors). */
export type StoredSectionChunk = {
  unitId: string;
  documentId: string;
  text: string;
  pageNumber1: number | null;
  bbox1000: [number, number, number, number] | null;
  sourceAnchor?: NativeTextAnchor;
};

/** Upper bound on how many section chunks a reference-date lookup may return. */
export const MAX_SECTION_LOOKBACK_ROWS = 64;

/**
 * Section chunks of one document in the same compile run on pages up to `upToPageNumber1`, newest
 * page first and bounded by `limit` (a page can hold several chunks, so the target's own page is
 * included and the caller orders/filters within it). Used only to recover the governing session
 * heading for a selected chunk that carries an unannotated relative date expression ("last week"):
 * a world compiled before #496 keeps the heading in a separate chunk from the turn. Scoped to
 * workspace + compile run + document, bounded, and quarantine-filtered like every other read.
 */
export async function loadSectionChunksForDocument(params: {
  workspaceKey: string;
  compileRunId: string;
  documentId: string;
  upToPageNumber1: number;
  limit?: number;
}): Promise<StoreResult<StoredSectionChunk[]>> {
  const { workspaceKey, compileRunId, documentId, upToPageNumber1 } = params;
  const limit = params.limit ?? MAX_SECTION_LOOKBACK_ROWS;
  if (
    !validScope(workspaceKey)
    || !RUN_ID.test(compileRunId)
    || documentId.trim().length === 0
    || documentId.length > 256
    || !Number.isInteger(upToPageNumber1)
    || upToPageNumber1 < 1
    || !Number.isInteger(limit)
    || limit < 1
    || limit > MAX_SECTION_LOOKBACK_ROWS
  ) return fail("RETRIEVAL_SCOPE_INVALID");
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");
  const quarantined = await loadQuarantinedUnitIds(workspaceKey);
  if (!quarantined.ok) return quarantined;

  const query = new URLSearchParams({
    select: "unit_id,unit_type,document_id,text,page_number1,bbox1000" + anchorColumn(),
    workspace_key: `eq.${workspaceKey}`,
    compile_run_id: `eq.${compileRunId}`,
    document_id: `eq.${documentId}`,
    unit_type: "eq.section",
    page_number1: `lte.${upToPageNumber1}`,
    order: "page_number1.desc",
    limit: String(limit),
  });

  let response: Response;
  try {
    response = await supabaseAdminRequest(config, `/rest/v1/foundation_retrieval_units?${query}`);
  } catch {
    return fail("RETRIEVAL_STORE_READ_FAILED");
  }
  if (!response.ok) return fail("RETRIEVAL_STORE_READ_FAILED");
  const rows = (await response.json().catch(() => null)) as Array<Record<string, unknown>> | null;
  if (!Array.isArray(rows)) return fail("RETRIEVAL_STORE_READ_FAILED");

  // Re-check every filter locally as well: the server query is the bound, and a proxy or stub that
  // ignored a filter must not hand back another document's or unit type's text.
  const chunks: StoredSectionChunk[] = [];
  for (const row of rows) {
    const unitId = typeof row.unit_id === "string" ? row.unit_id : "";
    const rowDocumentId = typeof row.document_id === "string" ? row.document_id : "";
    const text = typeof row.text === "string" ? row.text : "";
    const page = row.page_number1 === null || row.page_number1 === undefined ? null : Number(row.page_number1);
    if (
      unitId.length === 0
      || row.unit_type !== "section"
      || rowDocumentId !== documentId
      || text.length === 0
      || page === null
      || !Number.isInteger(page)
      || page < 1
      || page > upToPageNumber1
      || quarantined.value.has(unitId)
    ) continue;
    const rawBbox = Array.isArray(row.bbox1000) && row.bbox1000.length === 4 ? row.bbox1000.map(Number) : null;
    const bbox1000 = rawBbox !== null && rawBbox.every((value) => Number.isFinite(value))
      ? rawBbox as [number, number, number, number]
      : null;
    chunks.push({ unitId, documentId: rowDocumentId, text, pageNumber1: page, bbox1000, ...storedAnchor(row.source_anchor) });
  }
  chunks.sort((left, right) => (right.pageNumber1 ?? 0) - (left.pageNumber1 ?? 0) || left.unitId.localeCompare(right.unitId));
  return { ok: true as const, value: chunks.slice(0, limit) };
}

/** Upper bound on how many same-page section chunks a list-continuation lookup may return. */
export const MAX_SECTION_PAGE_ROWS = 32;

/**
 * Section chunks of one document in the same compile run on exactly one page, bounded by `limit`
 * and quarantine-filtered. Used only to stitch a selected list lead-in fragment ending with a
 * colon ("Cost of products sold increased as a percent to sales driven by:") to the bullet chunk
 * directly after it in reading order when the compiler stored them as separate units (Wave 2 R4
 * q-d02). Scoped to workspace + compile run + document + page; every filter is re-checked locally.
 */
export async function loadSectionChunksOnPage(params: {
  workspaceKey: string;
  compileRunId: string;
  documentId: string;
  pageNumber1: number;
  limit?: number;
}): Promise<StoreResult<StoredSectionChunk[]>> {
  const { workspaceKey, compileRunId, documentId, pageNumber1 } = params;
  const limit = params.limit ?? MAX_SECTION_PAGE_ROWS;
  if (
    !validScope(workspaceKey)
    || !RUN_ID.test(compileRunId)
    || documentId.trim().length === 0
    || documentId.length > 256
    || !Number.isInteger(pageNumber1)
    || pageNumber1 < 1
    || !Number.isInteger(limit)
    || limit < 1
    || limit > MAX_SECTION_PAGE_ROWS
  ) return fail("RETRIEVAL_SCOPE_INVALID");
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");
  const quarantined = await loadQuarantinedUnitIds(workspaceKey);
  if (!quarantined.ok) return quarantined;

  const query = new URLSearchParams({
    select: "unit_id,unit_type,document_id,text,page_number1,bbox1000" + anchorColumn(),
    workspace_key: `eq.${workspaceKey}`,
    compile_run_id: `eq.${compileRunId}`,
    document_id: `eq.${documentId}`,
    unit_type: "eq.section",
    page_number1: `eq.${pageNumber1}`,
    order: "page_number1.asc",
    limit: String(limit),
  });

  let response: Response;
  try {
    response = await supabaseAdminRequest(config, `/rest/v1/foundation_retrieval_units?${query}`);
  } catch {
    return fail("RETRIEVAL_STORE_READ_FAILED");
  }
  if (!response.ok) return fail("RETRIEVAL_STORE_READ_FAILED");
  const rows = (await response.json().catch(() => null)) as Array<Record<string, unknown>> | null;
  if (!Array.isArray(rows)) return fail("RETRIEVAL_STORE_READ_FAILED");

  const chunks: StoredSectionChunk[] = [];
  for (const row of rows) {
    const unitId = typeof row.unit_id === "string" ? row.unit_id : "";
    const rowDocumentId = typeof row.document_id === "string" ? row.document_id : "";
    const text = typeof row.text === "string" ? row.text : "";
    const page = row.page_number1 === null || row.page_number1 === undefined ? null : Number(row.page_number1);
    if (
      unitId.length === 0
      || row.unit_type !== "section"
      || rowDocumentId !== documentId
      || text.length === 0
      || page !== pageNumber1
      || quarantined.value.has(unitId)
    ) continue;
    const rawBbox = Array.isArray(row.bbox1000) && row.bbox1000.length === 4 ? row.bbox1000.map(Number) : null;
    const bbox1000 = rawBbox !== null && rawBbox.every((value) => Number.isFinite(value))
      ? rawBbox as [number, number, number, number]
      : null;
    chunks.push({ unitId, documentId: rowDocumentId, text, pageNumber1: page, bbox1000, ...storedAnchor(row.source_anchor) });
  }
  chunks.sort((left, right) => left.unitId.localeCompare(right.unitId));
  return { ok: true as const, value: chunks.slice(0, limit) };
}

/**
 * WO-PROJ-K2: the document behind each unit id, and nothing else -- no text, so a unit the viewer
 * may not see is never read into this process to be filtered out. Batched so the `in.(...)`
 * filter stays a short URL. A unit with no row is absent from the map, and the caller treats
 * absent as not admitted.
 */
export async function loadUnitDocumentIds(
  workspaceKey: string,
  compileRunId: string,
  unitIds: string[],
): Promise<StoreResult<Map<string, string>>> {
  if (!validScope(workspaceKey) || !RUN_ID.test(compileRunId)) return fail("RETRIEVAL_SCOPE_INVALID");
  const unique = [...new Set(unitIds)];
  const documentOf = new Map<string, string>();
  if (unique.length === 0) return { ok: true as const, value: documentOf };
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");
  const quarantined = await loadQuarantinedUnitIds(workspaceKey);
  if (!quarantined.ok) return quarantined;
  const admitted = unique.filter((unitId) => !quarantined.value.has(unitId));
  for (let start = 0; start < admitted.length; start += 100) {
    const query = new URLSearchParams({
      select: "unit_id,document_id",
      workspace_key: `eq.${workspaceKey}`,
      compile_run_id: `eq.${compileRunId}`,
      unit_id: `in.(${admitted.slice(start, start + 100).join(",")})`,
    });
    let response: Response;
    try {
      response = await supabaseAdminRequest(config, `/rest/v1/foundation_retrieval_units?${query}`);
    } catch {
      return fail("RETRIEVAL_STORE_READ_FAILED");
    }
    if (!response.ok) return fail("RETRIEVAL_STORE_READ_FAILED");
    const rows = (await response.json().catch(() => null)) as Array<Record<string, unknown>> | null;
    if (!Array.isArray(rows)) return fail("RETRIEVAL_STORE_READ_FAILED");
    for (const row of rows) {
      if (typeof row.unit_id === "string" && typeof row.document_id === "string") documentOf.set(row.unit_id, row.document_id);
    }
  }
  return { ok: true as const, value: documentOf };
}

// Parses a pgvector value as returned by PostgREST: normally the literal text form
// "[0.1,0.2,...]", but accept an already-decoded number array as well. Malformed rows
// return null so the caller can fall back to text similarity instead of poisoning a
// cosine comparison with NaN.
function parseEmbeddingVector(value: unknown): number[] | null {
  let parts: unknown[];
  if (Array.isArray(value)) {
    parts = value;
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) return null;
    const body = trimmed.slice(1, -1).trim();
    if (body.length === 0) return null;
    parts = body.split(",");
  } else {
    return null;
  }
  const vector = parts.map((part) => (typeof part === "number" ? part : Number(String(part).trim())));
  if (vector.length === 0 || vector.some((component) => !Number.isFinite(component))) return null;
  return vector;
}

/**
 * Loads profile-scoped unit embeddings for the already-admitted candidate ids so the
 * Anchor-3 packing stage can suppress cosine near-duplicates without a new RPC. The
 * caller passes only units that survived projection, source-access and World Gate; the
 * query is scoped to (workspace_key, retrieval_profile_id, unit_id in (...)). A row
 * whose vector is unreadable is omitted rather than failing the request, and packing
 * falls back to token-similarity for missing vectors.
 */
export async function loadRetrievalEmbeddings(params: {
  workspaceKey: string;
  retrievalProfileId: string;
  unitIds: string[];
}): Promise<StoreResult<Map<string, number[]>>> {
  if (
    !validScope(params.workspaceKey)
    || typeof params.retrievalProfileId !== "string"
    || params.retrievalProfileId.length === 0
    || params.retrievalProfileId.length > 128
  ) return fail("RETRIEVAL_SCOPE_INVALID");
  const unique = [...new Set(params.unitIds)];
  const vectors = new Map<string, number[]>();
  if (unique.length === 0) return { ok: true as const, value: vectors };
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");
  for (let start = 0; start < unique.length; start += 100) {
    const query = new URLSearchParams({
      select: "unit_id,embedding",
      workspace_key: `eq.${params.workspaceKey}`,
      retrieval_profile_id: `eq.${params.retrievalProfileId}`,
      unit_id: `in.(${unique.slice(start, start + 100).join(",")})`,
    });
    let response: Response;
    try {
      response = await supabaseAdminRequest(config, `/rest/v1/foundation_retrieval_embeddings?${query}`);
    } catch {
      return fail("RETRIEVAL_STORE_READ_FAILED");
    }
    if (!response.ok) return fail("RETRIEVAL_STORE_READ_FAILED");
    const rows = (await response.json().catch(() => null)) as Array<Record<string, unknown>> | null;
    if (!Array.isArray(rows)) return fail("RETRIEVAL_STORE_READ_FAILED");
    for (const row of rows) {
      if (typeof row.unit_id !== "string" || row.unit_id.length === 0) continue;
      const vector = parseEmbeddingVector(row.embedding);
      if (vector) vectors.set(row.unit_id, vector);
    }
  }
  return { ok: true as const, value: vectors };
}

// Loads the claim/entity ids of the units a query already matched, to seed the structure
// path (structure-search.ts ranks by overlap against these). Kept separate from
// loadUnitsByIds because it runs BEFORE fusion, on a small seed set, and needs no text.
// `withDocumentId` (WO-PROJ-K2, projection only) adds the document so the caller can drop units
// outside the viewer's projection before ranking; without it the request is unchanged.
export async function loadStructureCandidates(
  workspaceKey: string,
  compileRunId: string,
  limit: number,
  withDocumentId = false,
): Promise<StoreResult<Array<{ unitId: string; claimIds: string[]; entityIds: string[]; documentId?: string }>>> {
  if (!validScope(workspaceKey) || !RUN_ID.test(compileRunId)) return fail("RETRIEVAL_SCOPE_INVALID");
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");
  const quarantined = await loadQuarantinedUnitIds(workspaceKey);
  if (!quarantined.ok) return quarantined;

  const query = new URLSearchParams({
    select: withDocumentId ? "unit_id,claim_ids,entity_ids,document_id" : "unit_id,claim_ids,entity_ids",
    workspace_key: `eq.${workspaceKey}`,
    compile_run_id: `eq.${compileRunId}`,
    // Without an order the 2,000 are an arbitrary subset of a larger run, so two identical questions can rank
    // differently. Repeatable, not relevant: units past the limit are still never candidates.
    order: "unit_id.asc",
    limit: String(Math.min(Math.max(limit, 1), 2000)),
  });

  let response: Response;
  try {
    response = await supabaseAdminRequest(config, `/rest/v1/foundation_retrieval_units?${query}`);
  } catch {
    return fail("RETRIEVAL_STORE_READ_FAILED");
  }
  if (!response.ok) return fail("RETRIEVAL_STORE_READ_FAILED");
  const rows = (await response.json().catch(() => null)) as Array<Record<string, unknown>> | null;
  if (!rows) return fail("RETRIEVAL_STORE_READ_FAILED");
  return {
    ok: true as const,
    value: rows
      .filter((row) => !quarantined.value.has(String(row.unit_id ?? "")))
      .map((row) => ({
        unitId: String(row.unit_id ?? ""),
        claimIds: Array.isArray(row.claim_ids) ? row.claim_ids.map(String) : [],
        entityIds: Array.isArray(row.entity_ids) ? row.entity_ids.map(String) : [],
        ...(withDocumentId ? { documentId: typeof row.document_id === "string" ? row.document_id : "" } : {}),
      })),
  };
}

// ---- Search execution (the two 0023 RPCs) -------------------------------------------

async function callRpc(name: string, body: unknown): Promise<StoreResult<Array<Record<string, unknown>>>> {
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");
  let response: Response;
  try {
    response = await supabaseAdminRequest(config, `/rest/v1/rpc/${name}`, {
      method: "POST",
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return fail("RETRIEVAL_STORE_READ_FAILED");
  }
  if (!response.ok) return fail("RETRIEVAL_STORE_READ_FAILED");
  const rows = (await response.json().catch(() => null)) as Array<Record<string, unknown>> | null;
  if (!Array.isArray(rows)) return fail("RETRIEVAL_STORE_READ_FAILED");
  return { ok: true as const, value: rows };
}

// Executes the lexical search. Returns unit IDs already in best-first order, which is
// exactly what toRankedList (rank-fusion.ts) consumes -- the native ts_rank_cd score is
// deliberately dropped here, because only rank position may enter RRF.
export async function runLexicalSearch(params: {
  workspaceKey: string;
  compileRunId: string;
  queryTokens: string[];
  limit: number;
}): Promise<StoreResult<string[]>> {
  if (!validScope(params.workspaceKey) || !RUN_ID.test(params.compileRunId)) return fail("RETRIEVAL_SCOPE_INVALID");
  if (params.queryTokens.length === 0) return { ok: true as const, value: [] };
  const result = await callRpc("search_foundation_retrieval_units_lexical", {
    p_workspace_key: params.workspaceKey,
    p_compile_run_id: params.compileRunId,
    p_query_tokens: params.queryTokens,
    p_limit: params.limit,
  });
  if (!result.ok) return result;
  return { ok: true as const, value: result.value.map((row) => String(row.unit_id ?? "")).filter((id) => id.length > 0) };
}

// Executes the dense search. Same contract as runLexicalSearch: best-first IDs, distance
// dropped. A profile with no embeddings compiled yet returns [] (the RPC's documented
// empty-not-error case), so the caller degrades to lexical+structure instead of failing.
export async function runDenseSearch(params: {
  workspaceKey: string;
  compileRunId: string;
  retrievalProfileId: string;
  queryEmbedding: number[];
  metric: DenseMetric;
  limit: number;
}): Promise<StoreResult<string[]>> {
  if (!validScope(params.workspaceKey) || !RUN_ID.test(params.compileRunId)) return fail("RETRIEVAL_SCOPE_INVALID");
  if (params.queryEmbedding.length === 0) return { ok: true as const, value: [] };
  const result = await callRpc("search_foundation_retrieval_units_dense", {
    p_workspace_key: params.workspaceKey,
    p_compile_run_id: params.compileRunId,
    p_retrieval_profile_id: params.retrievalProfileId,
    p_query_embedding: params.queryEmbedding,
    p_metric: params.metric,
    p_limit: params.limit,
  });
  if (!result.ok) return result;
  return { ok: true as const, value: result.value.map((row) => String(row.unit_id ?? "")).filter((id) => id.length > 0) };
}

// Operator-only quarantine writes. These call the security-definer RPCs from migration
// 20261212140000, which record the audit event in the same transaction as the state
// change. The only application caller is the shared-secret internal operator route;
// there is no customer-facing path here, and both operations are idempotent so an
// operator retry is safe. Quarantine never deletes or edits the unit or its evidence:
// clearing restores the unit to retrieval exactly as it was.
export type UnitQuarantineInput = {
  workspaceKey: string;
  unitId: string;
  reason: string;
  actor: string;
};

function validQuarantineInput(input: UnitQuarantineInput): boolean {
  return (
    validScope(input.workspaceKey) &&
    UNIT_ID.test(input.unitId) &&
    input.reason.trim().length >= 1 &&
    input.reason.length <= 500 &&
    input.actor.trim().length >= 1 &&
    input.actor.length <= 200
  );
}

export async function quarantineRetrievalUnit(
  input: UnitQuarantineInput,
): Promise<StoreResult<{ quarantineId: string; alreadyActive: boolean }>> {
  if (!validQuarantineInput(input)) return fail("RETRIEVAL_SCOPE_INVALID");
  const result = await callRpc("quarantine_foundation_retrieval_unit", {
    p_workspace_key: input.workspaceKey,
    p_unit_id: input.unitId,
    p_reason: input.reason,
    p_actor: input.actor,
  });
  if (!result.ok) return result;
  const row = result.value[0];
  if (!row || typeof row.quarantine_id !== "string") return fail("RETRIEVAL_STORE_WRITE_FAILED");
  return {
    ok: true as const,
    value: { quarantineId: row.quarantine_id, alreadyActive: row.already_active === true },
  };
}

export async function clearRetrievalUnitQuarantine(
  input: UnitQuarantineInput,
): Promise<StoreResult<{ quarantineId: string | null; alreadyCleared: boolean }>> {
  if (!validQuarantineInput(input)) return fail("RETRIEVAL_SCOPE_INVALID");
  const result = await callRpc("clear_foundation_retrieval_unit_quarantine", {
    p_workspace_key: input.workspaceKey,
    p_unit_id: input.unitId,
    p_reason: input.reason,
    p_actor: input.actor,
  });
  if (!result.ok) return result;
  const row = result.value[0];
  if (!row) return fail("RETRIEVAL_STORE_WRITE_FAILED");
  return {
    ok: true as const,
    value: {
      quarantineId: typeof row.quarantine_id === "string" ? row.quarantine_id : null,
      alreadyCleared: row.already_cleared === true,
    },
  };
}

// ---- Profile persistence -------------------------------------------------------------

async function requireExactRetrievalProfile(
  config: NonNullable<ReturnType<typeof readSupabaseAdminConfig>>,
  workspaceKey: string,
  profileId: string,
  profileDigest: string,
): Promise<StoreResult<null>> {
  const query = new URLSearchParams({
    select: "id",
    workspace_key: `eq.${workspaceKey}`,
    id: `eq.${profileId}`,
    profile_digest: `eq.${profileDigest}`,
    limit: "1",
  });
  let response: Response;
  try {
    response = await supabaseAdminRequest(config, `/rest/v1/foundation_retrieval_profiles?${query}`);
  } catch {
    return fail("RETRIEVAL_STORE_READ_FAILED");
  }
  if (!response.ok) return fail("RETRIEVAL_STORE_READ_FAILED");
  const rows = await response.json().catch(() => null) as Array<Record<string, unknown>> | null;
  return Array.isArray(rows) && rows.length === 1 && rows[0]?.id === profileId
    ? { ok: true, value: null }
    : fail("RETRIEVAL_PROFILE_NOT_FOUND");
}

export async function ensureRetrievalProfile(
  profile: RetrievalProfile,
  createdByUserId: string,
): Promise<StoreResult<string>> {
  if (!validScope(profile.workspaceKey)) return fail("RETRIEVAL_SCOPE_INVALID");
  try {
    contentAddressedRetrievalProfileIdentity(profile);
  } catch {
    return fail("RETRIEVAL_SCOPE_INVALID");
  }
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");

  const row = {
    id: profile.id,
    workspace_key: profile.workspaceKey,
    views: profile.views,
    embedding: {
      provider: profile.embedding.provider,
      model: profile.embedding.model,
      revision: profile.embedding.revision,
      dimension: profile.embedding.dimension,
      normalize: profile.embedding.normalize,
    },
    lexical: profile.lexical,
    fusion: profile.fusion,
    reranker: profile.reranker,
    index_backend: profile.indexBackend,
    index_metric: profile.indexMetric,
    profile_digest: profile.profileDigest,
    created_by: createdByUserId,
  };

  let response: Response;
  try {
    response = await supabaseAdminRequest(config, "/rest/v1/foundation_retrieval_profiles", {
      method: "POST",
      // Never update an existing profile row. Compile runs reference the stable (workspace,id)
      // key, so mutating its digest would make an old run appear to belong to a new embedding
      // space. Ignore an identical duplicate, then verify the exact digest below.
      headers: { Prefer: "resolution=ignore-duplicates,return=minimal" },
      body: JSON.stringify([row]),
    });
  } catch {
    return fail("RETRIEVAL_STORE_WRITE_FAILED");
  }
  if (!response.ok) return fail("RETRIEVAL_STORE_WRITE_FAILED");
  const exact = await requireExactRetrievalProfile(config, profile.workspaceKey, profile.id, profile.profileDigest);
  return exact.ok ? { ok: true as const, value: profile.id } : fail("RETRIEVAL_STORE_WRITE_FAILED");
}

// The latest run for the triple, whatever state it reached -- the observability counterpart to
// findLatestCompletedRun, which deliberately sees only runs a query may read.
//
// A promotion that could not compile its retrieval index leaves a `failed` row here, and this
// is what lets /ask and the World read model say so instead of silently serving the fallback
// forever (audit R4-01). `error_reason` is a machine class written by finishCompileRun, never a
// sentence and never a provider payload.
export type LatestRunRecord = {
  runId: string;
  status: "pending" | "running" | "completed" | "failed";
  errorReason: string | null;
};

export async function findLatestRun(params: {
  workspaceKey: string;
  collectionId: string;
  worldManifestDigest: string;
  retrievalProfileId: string;
  retrievalProfileDigest: string;
}): Promise<StoreResult<LatestRunRecord>> {
  if (!validScope(params.workspaceKey, params.collectionId) || !SHA256.test(params.worldManifestDigest)
    || !SHA256.test(params.retrievalProfileDigest)) {
    return fail("RETRIEVAL_SCOPE_INVALID");
  }
  const config = readSupabaseAdminConfig();
  if (!config) return fail("RETRIEVAL_STORE_NOT_CONFIGURED");
  const profile = await requireExactRetrievalProfile(config, params.workspaceKey,
    params.retrievalProfileId, params.retrievalProfileDigest);
  if (!profile.ok) return profile;

  // Precedence is written here, not inferred from how the status strings happen to sort.
  //
  // The rule has two rungs and only two: a `completed` run wins outright, because once an index
  // is queryable a later failed retry does not make it un-queryable; with no completed run, the
  // most recent attempt is the one that describes the current state. An earlier version of this
  // function got the same answer from `order=status.asc`, which worked only because the four
  // values in 0020's CHECK constraint (`pending`, `running`, `completed`, `failed`) happen to
  // sort `completed` first. A fifth value -- `aborted`, `canceled`, `blocked` -- would have
  // silently outranked a queryable index. Two explicit reads cost one extra round trip, and
  // only on the path where no completed run exists.
  const filters = {
    select: "run_id,status,error_reason",
    workspace_key: `eq.${params.workspaceKey}`,
    collection_id: `eq.${params.collectionId}`,
    world_manifest_digest: `eq.${params.worldManifestDigest}`,
    retrieval_profile_id: `eq.${params.retrievalProfileId}`,
    order: "started_at.desc",
    limit: "1",
  };

  const read = async (status: string | null): Promise<StoreResult<LatestRunRecord>> => {
    const query = new URLSearchParams(status ? { ...filters, status: `eq.${status}` } : filters);
    let response: Response;
    try {
      response = await supabaseAdminRequest(config, `/rest/v1/foundation_retrieval_compile_runs?${query}`);
    } catch {
      return fail("RETRIEVAL_STORE_READ_FAILED");
    }
    if (!response.ok) return fail("RETRIEVAL_STORE_READ_FAILED");
    const rows = (await response.json().catch(() => null)) as Array<Record<string, unknown>> | null;
    const row = rows?.[0];
    if (!row) return fail("RETRIEVAL_RUN_NOT_FOUND");
    const runId = String(row.run_id ?? "");
    const runStatus = String(row.status ?? "");
    if (!RUN_ID.test(runId) || !["pending", "running", "completed", "failed"].includes(runStatus)) {
      return fail("RETRIEVAL_RUN_NOT_FOUND");
    }
    return {
      ok: true as const,
      value: {
        runId,
        status: runStatus as LatestRunRecord["status"],
        errorReason: typeof row.error_reason === "string" && row.error_reason.length > 0 ? row.error_reason : null,
      },
    };
  };

  const completed = await read("completed");
  if (completed.ok) return completed;
  // A read that failed is not "no completed run": it is a state we could not determine, and
  // answering with the newest attempt instead would hide a store outage behind a plausible
  // status. Fail closed -- readRetrievalIndexState turns anything but RUN_NOT_FOUND into
  // `failed`, never `compiled`.
  if (completed.code !== "RETRIEVAL_RUN_NOT_FOUND") return completed;
  return read(null);
}
