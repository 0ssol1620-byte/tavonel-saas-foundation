import { createHash, randomBytes } from "node:crypto";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";
import { CORPUS_ID_PATTERN, companyLabel, planCorpusBatches, type CorpusBatch } from "./corpus-batching";
import { corpusIdFor } from "./corpus-id";
import {
  globalCollectionCompileEnabled, judgeOneWorldSelection, type OneWorldSelection, type OneWorldVerdict,
} from "./global-collection-compile";
import { COMPILE_MAX_DOCUMENTS, CORPUS_MAX_DOCUMENTS } from "./compile-limits";
import { googleDriveAclMaxAgeSeconds } from "./connector-source-access";
import { compileJobAuthorityEnabled } from "./compile-job-authority";
import type { CoreReasonToken } from "./core-runtime-v2";
import { corpusReduceEnabled } from "./v2-corpus-reduce";

/*
  The application's view of durable compile orchestration (migration 0038).

  Every invariant that matters under concurrency -- idempotent enqueue, monotonic state,
  terminal-is-terminal -- lives in the database functions, for the same reason the queue in
  `job-store.ts` puts them there: two workers and a browser can all write at once, and only
  the database sees every writer. This module validates its inputs and does no reasoning
  about ordering.
*/

export const COMPILE_STATES = [
  "draft",
  "preflight",
  "awaiting_confirmation",
  "uploading",
  "sanitizing",
  "reading",
  "structuring",
  "resolving",
  "building_world",
  "review_required",
  "ready",
  "failed",
  "cancelled",
] as const;

export type CompileState = (typeof COMPILE_STATES)[number];

/** Reached, nothing further happens, and a redelivery may not move it. */
export const TERMINAL_COMPILE_STATES: readonly CompileState[] = ["ready", "failed", "cancelled"];

export function isTerminalCompileState(state: CompileState) {
  return TERMINAL_COMPILE_STATES.includes(state);
}

/*
  Unfinished, and yet there is nothing a worker can do about it.

  `review_required` is the compile handing the decision back to a person. The job is genuinely
  not finished -- it is not terminal, and the customer's list is right to keep showing it -- but
  no turn moves it, so a worker that picks it up puts it straight back down without touching
  `updated_at`.

  Two meanings of "open" were conflated and the scheduler took the customer's one: it asked for
  everything not settled, oldest `updated_at` first, and took the first few. A resting job never
  bumps that column, so it holds its place in that window permanently, and five of them -- in any
  workspaces at all -- stop every compile in the deployment: accepted, credited, still reporting
  `reading`, never looked at again. The two lists are kept apart here rather than filtered after
  the fetch, so a state added to one is visibly missing from the other.
*/
export const RESTING_COMPILE_STATES: readonly CompileState[] = ["review_required"];

export function isRestingCompileState(state: CompileState) {
  return RESTING_COMPILE_STATES.includes(state);
}

/** What a worker's queue excludes: settled, or waiting on somebody who is not a worker. */
export const SCHEDULER_EXCLUDED_STATES: readonly CompileState[] = [
  ...TERMINAL_COMPILE_STATES,
  ...RESTING_COMPILE_STATES,
];

export type CompileBlocker = {
  documentId: string;
  /*
    `reason` is a machine code, and the distinction between these two groups is load-bearing.

    A `security` blocker -- an encrypted archive, a nested archive, a file that failed
    sanitation -- is never included in a "continue with the rest" offer without the customer
    saying so explicitly, because quietly proceeding past a security stop is how a pipeline
    learns to ignore them. An `input` blocker (unsupported type, unreadable page) is ordinary
    and may be skipped.
  */
  kind: "input" | "security";
  reason: string;
};

export type CompileJob = {
  jobId: string;
  workspaceKey: string;
  /** Requesting member persisted at enqueue; never inferred from a connector owner. */
  createdByUserId: string | null;
  /** Membership authority epoch captured at enqueue; NULL means legacy and is denied. */
  authorizationRevision: number | null;
  documentIds: string[];
  state: CompileState;
  compilationMode?: "document_batch" | "global_collection";
  collectionId: string | null;
  errorCode: string | null;
  blocked: CompileBlocker[];
  blockedResolution: BlockerResolution | null;
  documentsTotal: number;
  documentsReady: number;
  /* Set only on a part of a corpus compile; null on an ordinary single compile (0040). */
  corpusId: string | null;
  batchIndex: number | null;
  batchCount: number | null;
  createdAt: string;
  updatedAt: string;
  settledAt: string | null;
  /** Set only on a job created from an approved Workflow plan (compileApprovedPlanIdempotencyKey): the only jobs the job ledger gates. */
  approvedPlan?: true;
};

export type CompileJobEvent = {
  sequence: number;
  jobId: string;
  eventType: string;
  state: CompileState;
  documentsTotal: number;
  documentsReady: number;
  errorCode: string | null;
  detail: Record<string, unknown>;
  occurredAt: string;
};

export type CompileJobFailure =
  | "COMPILE_JOB_STORE_NOT_CONFIGURED"
  | "COMPILE_JOB_STORE_READ_FAILED"
  | "COMPILE_JOB_STORE_WRITE_FAILED"
  | "COMPILE_JOB_SCOPE_INVALID"
  | "COMPILE_JOB_NOT_FOUND"
  /*
    The corpus slot asked for is already held by something else: a job over a different
    document set, or -- against a database that has not run 0041 -- a standalone job that the
    old key let a corpus adopt. Never repaired here. Whichever row is there was created by a
    writer this one cannot see, and overwriting it would be a compile deciding on its own that
    another compile's work does not count.
  */
  | "COMPILE_JOB_SLOT_CONFLICT"
  /*
    The workspace already has as many compiles in flight as it is allowed (blueprint §32, S-20).

    A trial workspace was capped at `lib/self-service-trial.ts`; a paid one was capped at
    nothing, and a paid credential in a retry loop could enqueue compiles until the worker pool
    was entirely its own. Distinct from SLOT_CONFLICT, which is about one corpus position being
    taken -- this is about how much of the deployment one tenant may be using at once, and it
    clears on its own as the running jobs finish.
  */
  | "COMPILE_JOB_WORKSPACE_LIMIT_REACHED"
  /*
    PostgREST could not find the function with the arguments this call named (PGRST202).

    Distinct from a write failure because it is not a transport problem and a retry of the same
    body can only fail the same way: the database does not have the function this code expects.
    The one case that actually happens is a deploy in the wrong order -- the worker ships before
    the migration that adds a parameter -- and it is recoverable by sending the call the deployed
    function does have, which is what `lib/compile-job-worker.ts` does once, loudly.
  */
  | "COMPILE_JOB_RPC_UNDEFINED"
  /*
    The database refused an event row for a job that is already terminal
    (`compile_job_post_terminal_event`, migration 20261105080000). Nothing was written.
  */
  | "COMPILE_JOB_ALREADY_SETTLED";

export type CompileJobResult<T> = { ok: true; value: T } | { ok: false; code: CompileJobFailure };

const WORKSPACE_KEY = /^pilot-[A-Za-z0-9]{1,16}$/;
const COMPILE_JOB_ID = /^cjob-[a-f0-9]{32}$/;
/** `CorpusShard.buildKey`. */
const CORPUS_BUILD_KEY = /^build-[a-f0-9]{32}$/;
/** The machine-code shape the job row's own `error_code` check enforces (0038:62). */
const ERROR_CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/**
 * Lowercase, no `i` flag, deliberately.
 *
 * The source-deletion quiescence guard asks whether any unfinished compile still names a
 * document, and it asks by matching `foundation_compile_jobs.document_ids` (text[], from 0038)
 * against `connector_document_bindings.document_id::text`. PostgreSQL renders a uuid lowercase,
 * so a job row holding `A1B2...` -- or holding something that is not a uuid at all, which the
 * compile ingress pattern /^[A-Za-z0-9_-]{1,80}$/ accepts -- never matches, the guard sees no
 * running compile, and the source is physically deleted underneath a job that is still reading
 * it. The guard fails open, silently, on a value the API itself allowed in.
 *
 * Fixing the comparison in SQL was rejected: `document_ids` has no uuid CHECK, so casting that
 * column would turn one bad legacy row into an error that blocks deletion for every workspace.
 * The narrow fix is to stop writing ids the guard cannot see.
 */
const CANONICAL_DOCUMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function newCompileJobId() {
  return `cjob-${randomBytes(16).toString("hex")}`;
}

/**
 * The job's identity is its document set, not the moment it was requested -- and for a corpus
 * part, its slot as well.
 *
 * Sorted before hashing because the compiler is order-independent and the customer's
 * selection order is not meaningful. Two submissions of the same sources therefore collide on
 * purpose, which is what makes a double-clicked Compile button one job instead of two charges.
 *
 * The document set alone was wrong, and wrong in a way that only appears with real usage.
 * Compiling twelve documents on their own and then including those same twelve as the first
 * part of a 128-document corpus produced the same key, so the corpus enqueue found the earlier
 * standalone job -- `corpus_id` null, belonging to no corpus -- and adopted it as part 0. The
 * corpus then had ten parts where it believed it had eleven, `readCorpusParts` never returned
 * the adopted row, and the run could not finish. A standalone World is not a part of a corpus
 * even when it covers the same documents, so it must not satisfy a slot.
 *
 * Hence two namespaces that cannot collide, and a corpus key that carries all three of the
 * things that make a part what it is: which corpus, which position, and which documents. The
 * version prefix is there because these keys are stored: `0041` rewrites the existing ones,
 * and a key with no version is a key nobody can safely rewrite twice.
 */
export function compileIdempotencyKey(
  workspaceKey: string,
  documentIds: readonly string[],
  slot?: { corpusId: string; batchIndex: number },
  /* A corpus_reduce shard's content identity (CorpusShard.buildKey): same ids, changed content, another job. */
  buildKey?: string,
) {
  const canonical = [...new Set(documentIds)].sort().join("\n");
  const identity = slot
    ? `corpus-part\n${workspaceKey}\n${slot.corpusId}\n${slot.batchIndex}\n${canonical}`
    : `standalone\n${workspaceKey}\n${canonical}`;
  // Its own namespace; without a buildKey the string, and so every stored key, is what it was.
  const content = buildKey === undefined ? "" : `build\n${buildKey}\n`;
  return createHash("sha256").update(`compile-identity/2\n${content}${identity}`).digest("hex");
}

/**
 * The identity of a person-approved re-run of a document set (W-E2E-11).
 *
 * The standalone key above is the document set, so a set whose compile settled -- failed or ready --
 * answers every later enqueue with that same settled job and a re-run can never start. A re-run is
 * therefore its own namespace, keyed by the job it follows: two clicks on the same settled run are one
 * new job (same key, the database answers the first), and once that new job exists the next re-run
 * follows it, so a later explicit approval is a later run. It cannot collide with a standalone or a
 * corpus-part key: the identity string differs before it is hashed.
 */
export function compileRerunIdempotencyKey(workspaceKey: string, documentIds: readonly string[], followsJobId: string) {
  const canonical = [...new Set(documentIds)].sort().join("\n");
  return createHash("sha256").update(`compile-identity/2\nrerun\n${workspaceKey}\n${followsJobId}\n${canonical}`).digest("hex");
}

/**
 * The identity of a job created from an approved Workflow plan (W35-08), and the durable mark that it is one.
 *
 * The compile ledger gates these jobs and no others, and the mark has to exist from the insert: a creation that dies between
 * the enqueue and the ledger bind leaves a row the ledger does not know, and it must still not run uncapped. Its own
 * namespace also keeps a legacy compile of the same documents from sharing the row, in either direction.
 */
export function compileApprovedPlanIdempotencyKey(workspaceKey: string, documentIds: readonly string[]) {
  const canonical = [...new Set(documentIds)].sort().join("\n");
  return createHash("sha256").update(`compile-identity/2\napproved-plan\n${workspaceKey}\n${canonical}`).digest("hex");
}

function fail(code: CompileJobFailure) {
  return { ok: false as const, code };
}

function isCompileState(value: unknown): value is CompileState {
  return typeof value === "string" && (COMPILE_STATES as readonly string[]).includes(value);
}

async function admin(path: string, init?: RequestInit): Promise<Response | null> {
  const config = readSupabaseAdminConfig();
  if (!config) return null;
  try {
    return await supabaseAdminRequest(config, path, {
      ...init,
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return null;
  }
}

async function rpc(name: string, body: unknown): Promise<CompileJobResult<unknown>> {
  const config = readSupabaseAdminConfig();
  if (!config) return fail("COMPILE_JOB_STORE_NOT_CONFIGURED");
  const response = await admin(`/rest/v1/rpc/${name}`, { method: "POST", body: JSON.stringify(body) });
  if (!response) return fail("COMPILE_JOB_STORE_WRITE_FAILED");
  /*
    A unique violation reaches PostgREST as 409. From `enqueue_foundation_compile_job` that is
    never a transport problem -- it is the slot constraint refusing a second, different part in
    a position that is taken -- and reporting it as a write failure would invite a retry that
    can only fail the same way.
  */
  if (response.status === 409) return fail("COMPILE_JOB_SLOT_CONFLICT");
  /*
    404 + PGRST202 is "no function of that name takes these arguments", which on this deployment
    means the migration that added an argument has not been applied yet. Reported as its own code
    so the caller can send the older call rather than retrying the same one forever; every other
    404 stays a write failure.
  */
  if (response.status === 404) {
    const body = (await response.json().catch(() => null)) as { code?: unknown } | null;
    return fail(body?.code === "PGRST202" ? "COMPILE_JOB_RPC_UNDEFINED" : "COMPILE_JOB_STORE_WRITE_FAILED");
  }
  if (!response.ok) return fail("COMPILE_JOB_STORE_WRITE_FAILED");
  const payload = await response.json().catch(() => null);
  return { ok: true as const, value: payload };
}

type CompileJobRow = {
  job_id: string;
  workspace_key: string;
  created_by_user_id?: string | null;
  authorization_revision?: number | null;
  document_ids: string[];
  state: string;
  collection_id: string | null;
  error_code: string | null;
  blocked: unknown;
  blocked_resolution: string | null;
  documents_total: number;
  documents_ready: number;
  corpus_id: string | null;
  batch_index: number | null;
  batch_count: number | null;
  created_at: string;
  updated_at: string;
  settled_at: string | null;
  idempotency_key?: string;
};

function parseBlocked(value: unknown): CompileBlocker[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    if (typeof row.documentId !== "string" || typeof row.reason !== "string") return [];
    const kind = row.kind === "security" ? "security" : "input";
    return [{ documentId: row.documentId, kind, reason: row.reason } satisfies CompileBlocker];
  });
}

function toJob(row: CompileJobRow): CompileJob | null {
  if (!isCompileState(row.state)) return null;
  return {
    jobId: row.job_id,
    workspaceKey: row.workspace_key,
    createdByUserId: typeof row.created_by_user_id === "string" ? row.created_by_user_id : null,
    authorizationRevision: typeof row.authorization_revision === "number" && Number.isSafeInteger(row.authorization_revision) && row.authorization_revision > 0
      ? row.authorization_revision : null,
    documentIds: Array.isArray(row.document_ids) ? row.document_ids : [],
    state: row.state,
    compilationMode: (row as CompileJobRow & { compilation_mode?: string }).compilation_mode === "global_collection" ? "global_collection" : "document_batch",
    collectionId: row.collection_id,
    errorCode: row.error_code,
    blocked: parseBlocked(row.blocked),
    blockedResolution: BLOCKER_RESOLUTIONS.find((value) => value === row.blocked_resolution) ?? null,
    documentsTotal: row.documents_total,
    documentsReady: row.documents_ready,
    corpusId: typeof row.corpus_id === "string" ? row.corpus_id : null,
    batchIndex: typeof row.batch_index === "number" ? row.batch_index : null,
    batchCount: typeof row.batch_count === "number" ? row.batch_count : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    settledAt: row.settled_at,
    ...(Array.isArray(row.document_ids) && row.idempotency_key === compileApprovedPlanIdempotencyKey(row.workspace_key, row.document_ids)
      ? { approvedPlan: true as const } : {}),
  };
}

/*
  How many compiles one workspace may have moving at once (blueprint §32, S-20).

  The trial cap at `lib/self-service-trial.ts:271-282` counts world-BEARING jobs, because what a
  trial is limited to is one Compiled World. This counts RUNNABLE jobs, because what a paid
  workspace is limited to is how much of the worker pool it may occupy -- and those are different
  sets. A job parked in `review_required` is unfinished and world-bearing, and no worker will
  ever pick it up, so counting it here would let five parked reviews lock a paying customer out
  of compiling anything, which is the exact bug the scheduler window already had once.

  The number is derived rather than picked, and the derivation is the point: the largest run the
  product itself offers is a 128-document corpus, which is eleven parts. A fixed ceiling anywhere
  near eleven refuses the second half of a compile the customer was invited to submit -- the cap
  would then be enforcing a limit the product does not advertise, which is a worse failure than
  the one it exists to prevent. Two full runs in flight is the headroom above that. It is still a
  ceiling on one tenant's share of a shared pool, not a product limit.
*/
export const WORKSPACE_RUNNABLE_COMPILE_LIMIT =
  Math.ceil(CORPUS_MAX_DOCUMENTS / COMPILE_MAX_DOCUMENTS) * 2;

async function workspaceCompileCapacity(
  workspaceKey: string,
  idempotencyKey: string,
): Promise<CompileJobResult<{ allowed: boolean }>> {
  const query = new URLSearchParams({
    select: "job_id,idempotency_key",
    workspace_key: `eq.${workspaceKey}`,
    state: `not.in.(${SCHEDULER_EXCLUDED_STATES.join(",")})`,
    limit: String(WORKSPACE_RUNNABLE_COMPILE_LIMIT + 1),
  });
  const response = await admin(`/rest/v1/foundation_compile_jobs?${query}`);
  if (!response) return fail("COMPILE_JOB_STORE_NOT_CONFIGURED");
  if (!response.ok) return fail("COMPILE_JOB_STORE_READ_FAILED");
  const rows = await response.json().catch(() => null) as Array<{ idempotency_key?: unknown }> | null;
  // Fail closed. A read that did not come back as rows says nothing about how many compiles are
  // running, and admitting one more on the strength of an unreadable answer is the failure this
  // cap exists to prevent.
  if (!Array.isArray(rows)) return fail("COMPILE_JOB_STORE_READ_FAILED");
  // A retry of a compile that is already enqueued is not a new compile. Letting the cap refuse
  // it would turn at-least-once delivery into a customer-visible failure at exactly the moment
  // the workspace is busiest.
  const replay = rows.some((row) => row.idempotency_key === idempotencyKey);
  return { ok: true, value: { allowed: replay || rows.length < WORKSPACE_RUNNABLE_COMPILE_LIMIT } };
}

export async function enqueueCompileJob(input: {
  workspaceKey: string;
  createdByUserId: string;
  authorizationRevision: number;
  connectorViewerEnabled: boolean;
  documentIds: readonly string[];
  /* Present when this job is one part of a corpus compile. */
  corpus?: { corpusId: string; batchIndex: number; batchCount: number };
  globalCollection?: boolean;
  /* A person-approved re-run of the set, following this settled job (compileRerunIdempotencyKey). Never with a corpus. */
  rerunOfJobId?: string;
  /* Set only by the job ledger's creation from an approved plan. Never with a corpus or a re-run. */
  approvedPlan?: true;
  /* A corpus_reduce shard build (TAVONEL_CORPUS_REDUCE). Never with a re-run, an approved plan or a global collection. */
  buildKey?: string;
}): Promise<CompileJobResult<{ jobId: string; state: CompileState; created: boolean }>> {
  if (!WORKSPACE_KEY.test(input.workspaceKey)) return fail("COMPILE_JOB_SCOPE_INVALID");
  if (!UUID.test(input.createdByUserId)) return fail("COMPILE_JOB_SCOPE_INVALID");
  const documentIds = [...new Set(input.documentIds)];
  if (documentIds.length === 0 || documentIds.length > CORPUS_MAX_DOCUMENTS) return fail("COMPILE_JOB_SCOPE_INVALID");
  if (input.globalCollection && (!globalCollectionCompileEnabled() || !input.corpus || input.corpus.batchIndex !== 0 || input.corpus.batchCount !== 1)) return fail("COMPILE_JOB_SCOPE_INVALID");
  // See CANONICAL_DOCUMENT_ID: an id the deletion guard cannot match is worse than a rejected
  // compile, so it is rejected here, where every caller converges, rather than at the route.
  if (documentIds.some((id) => !CANONICAL_DOCUMENT_ID.test(id))) return fail("COMPILE_JOB_SCOPE_INVALID");
  if (input.corpus && !CORPUS_ID_PATTERN.test(input.corpus.corpusId)) return fail("COMPILE_JOB_SCOPE_INVALID");

  const slot = input.corpus
    ? { corpusId: input.corpus.corpusId, batchIndex: input.corpus.batchIndex }
    : undefined;

  if (input.rerunOfJobId !== undefined && (input.corpus || input.globalCollection || !COMPILE_JOB_ID.test(input.rerunOfJobId))) return fail("COMPILE_JOB_SCOPE_INVALID");
  if (input.approvedPlan && (input.corpus || input.globalCollection || input.rerunOfJobId !== undefined)) return fail("COMPILE_JOB_SCOPE_INVALID");
  // Refused, never ignored: dropping the buildKey would answer with the job of the shard's older content.
  if (input.buildKey !== undefined && (!corpusReduceEnabled() || !CORPUS_BUILD_KEY.test(input.buildKey)
    || input.rerunOfJobId !== undefined || input.approvedPlan || input.globalCollection)) return fail("COMPILE_JOB_SCOPE_INVALID");
  const idempotencyKey = input.approvedPlan
    ? compileApprovedPlanIdempotencyKey(input.workspaceKey, documentIds)
    : input.rerunOfJobId !== undefined
      ? compileRerunIdempotencyKey(input.workspaceKey, documentIds, input.rerunOfJobId)
      : compileIdempotencyKey(input.workspaceKey, documentIds, slot, input.buildKey);

  const capacity = await workspaceCompileCapacity(input.workspaceKey, idempotencyKey);
  if (!capacity.ok) return capacity;
  if (!capacity.value.allowed) return fail("COMPILE_JOB_WORKSPACE_LIMIT_REACHED");

  const authorityEnabled = compileJobAuthorityEnabled();
  if (authorityEnabled && (!Number.isSafeInteger(input.authorizationRevision) || input.authorizationRevision <= 0 || typeof input.connectorViewerEnabled !== "boolean")) return fail("COMPILE_JOB_SCOPE_INVALID");

  // Default-off keeps the deployed enqueue RPC contract intact. Once enabled, the additive RPC
  // must exist and bind actor epoch plus connector evidence in one transaction; never fall back.
  const enqueueRpc = authorityEnabled
    ? await rpc("enqueue_foundation_compile_job_with_authority", {
        p_job_id: newCompileJobId(), p_workspace_key: input.workspaceKey,
        p_created_by_user_id: input.createdByUserId, p_authorization_revision: input.authorizationRevision,
        p_connector_viewer_enabled: input.connectorViewerEnabled, p_document_ids: documentIds,
        p_idempotency_key: idempotencyKey, p_corpus_id: input.corpus?.corpusId ?? null,
        p_batch_index: input.corpus?.batchIndex ?? null, p_batch_count: input.corpus?.batchCount ?? null,
        p_global_collection: input.globalCollection === true,
        // This is server configuration, never accepted from the enqueue request.
        p_max_age_seconds: googleDriveAclMaxAgeSeconds(),
      })
    : await rpc(input.globalCollection ? "enqueue_foundation_global_collection_job" : "enqueue_foundation_compile_job", {
        p_job_id: newCompileJobId(), p_workspace_key: input.workspaceKey,
        p_created_by_user_id: input.createdByUserId, p_document_ids: documentIds,
        p_idempotency_key: idempotencyKey, p_corpus_id: input.corpus?.corpusId ?? null,
        p_batch_index: input.corpus?.batchIndex ?? null, p_batch_count: input.corpus?.batchCount ?? null,
      });
  const result = enqueueRpc;
  if (!result.ok) return result;

  const row = Array.isArray(result.value) ? result.value[0] : result.value;
  const record = row as {
    job_id?: unknown; state?: unknown; created?: unknown;
    corpus_id?: unknown; batch_index?: unknown; idempotency_key?: unknown;
    created_by_user_id?: unknown; authorization_revision?: unknown;
  } | null;
  if (!record || typeof record.job_id !== "string" || !isCompileState(record.state)) {
    return fail("COMPILE_JOB_STORE_WRITE_FAILED");
  }
  if (authorityEnabled && (record.created_by_user_id !== input.createdByUserId || record.authorization_revision !== input.authorizationRevision)) {
    return fail("COMPILE_JOB_SLOT_CONFLICT");
  }

  /*
    Check what came back, rather than trusting that it is what was asked for.

    `created: false` is the only case worth checking -- a row this call inserted carries the
    arguments it was given -- but for that case the answer is a row somebody else wrote, and the
    reasons it might be the wrong one are not all closed on the server:

      * A database that has not run 0041 answers a corpus enqueue with whatever row the old,
        un-namespaced key matched, which could be a standalone job.
      * A database that has not run 0042 answers a *lost race* on a slot with the winner's row
        without checking it is the same job, so two callers with different documents both get
        told their part is enqueued.

    So the identity is verified here too. 0042 returns the stored idempotency key for this;
    against a database without it the field is absent, which reads as a mismatch and fails
    closed rather than silently skipping the check.
  */
  if (record.created !== true) {
    if (typeof record.idempotency_key !== "string" || record.idempotency_key !== idempotencyKey) {
      return fail("COMPILE_JOB_SLOT_CONFLICT");
    }
    if (input.corpus
      && (record.corpus_id !== input.corpus.corpusId || record.batch_index !== input.corpus.batchIndex)) {
      return fail("COMPILE_JOB_SLOT_CONFLICT");
    }
  }

  return { ok: true, value: { jobId: record.job_id, state: record.state, created: record.created === true } };
}

export async function readCompileJob(
  workspaceKey: string,
  jobId: string,
): Promise<CompileJobResult<CompileJob>> {
  if (!WORKSPACE_KEY.test(workspaceKey) || !COMPILE_JOB_ID.test(jobId)) {
    return fail("COMPILE_JOB_SCOPE_INVALID");
  }
  const query = new URLSearchParams({
    job_id: `eq.${jobId}`,
    workspace_key: `eq.${workspaceKey}`,
    select: "*",
    limit: "1",
  });
  const response = await admin(`/rest/v1/foundation_compile_jobs?${query}`);
  if (!response) return fail("COMPILE_JOB_STORE_NOT_CONFIGURED");
  if (!response.ok) return fail("COMPILE_JOB_STORE_READ_FAILED");
  const rows = await response.json().catch(() => null) as CompileJobRow[] | null;
  if (!Array.isArray(rows) || rows.length === 0) return fail("COMPILE_JOB_NOT_FOUND");
  const job = toJob(rows[0]);
  return job ? { ok: true, value: job } : fail("COMPILE_JOB_STORE_READ_FAILED");
}

/**
 * Events strictly after `afterSequence`, oldest first.
 *
 * This is the replay a reconnecting SSE consumer asks for with `Last-Event-ID`. Returning
 * them in sequence order is the whole contract: a client that missed events 4 through 9
 * receives exactly those, and never has to re-derive state from a snapshot.
 */
export async function readCompileJobEvents(
  workspaceKey: string,
  jobId: string,
  afterSequence = 0,
  limit = 200,
): Promise<CompileJobResult<CompileJobEvent[]>> {
  if (!WORKSPACE_KEY.test(workspaceKey) || !COMPILE_JOB_ID.test(jobId)) {
    return fail("COMPILE_JOB_SCOPE_INVALID");
  }
  const query = new URLSearchParams({
    job_id: `eq.${jobId}`,
    workspace_key: `eq.${workspaceKey}`,
    event_sequence: `gt.${Math.max(0, Math.floor(afterSequence))}`,
    order: "event_sequence.asc",
    limit: String(Math.min(Math.max(1, limit), 500)),
    select: "*",
  });
  const response = await admin(`/rest/v1/foundation_compile_job_events?${query}`);
  if (!response) return fail("COMPILE_JOB_STORE_NOT_CONFIGURED");
  if (!response.ok) return fail("COMPILE_JOB_STORE_READ_FAILED");
  const rows = await response.json().catch(() => null) as Array<Record<string, unknown>> | null;
  if (!Array.isArray(rows)) return fail("COMPILE_JOB_STORE_READ_FAILED");
  const events = rows.flatMap((row) => {
    if (!isCompileState(row.state) || typeof row.event_sequence !== "number") return [];
    return [{
      sequence: row.event_sequence,
      jobId: String(row.job_id ?? jobId),
      eventType: String(row.event_type ?? "state_changed"),
      state: row.state,
      documentsTotal: Number(row.documents_total ?? 0),
      documentsReady: Number(row.documents_ready ?? 0),
      errorCode: typeof row.error_code === "string" ? row.error_code : null,
      detail: (row.detail && typeof row.detail === "object" ? row.detail : {}) as Record<string, unknown>,
      occurredAt: String(row.occurred_at ?? new Date().toISOString()),
    } satisfies CompileJobEvent];
  });
  return { ok: true, value: events };
}

/*
  A turn that ended where it started, written down.

  The ledger is filled by a trigger on the job row, and that trigger writes nothing when an
  update changes none of the columns it watches (0038:140-167). A deferral -- the worker looked,
  could not proceed, and left the job in the state it was already in -- moves `updated_at` and
  nothing else, so it left no trace at all. That is how a compile could re-list and re-read every
  turn for ever behind an empty history, with nothing to count and therefore nothing to bound.

  So the deferral is appended here, to the same table: `service_role` holds `insert` on it
  (0038:427) and the append-only trigger refuses update and delete, not insert. The row it writes
  is the trigger's row -- same columns, same `detail` keys, all of them taken from the job -- with
  the reason and the attempt number added, so the ledger records how long a disagreement has been
  running rather than only that it happened once. Mirroring matters because this table is read as
  a stream: the workspace rebuilds its panel from each frame (`app/workspace/page.tsx:838-848`),
  so a frame missing `detail.blocked` would blank the list of documents a customer has already
  been shown.

  `error_code` is deliberately left null for the same reason. That field is copied straight onto
  the panel, and a deferral is not a failure: a code there would report an error on a compile that
  is still running. The job's own `error_code` is written once, by the advance that settles it.

  The type must be one of the eight the table's check constraint allows, and `state_changed` is
  the one that describes the write that did happen: a state write to the state the row is already
  in. A `deferred` type -- and an attempt counter on the row itself -- belong to the migration
  that gives this table the bound its sibling queue has (0024), which is not this lane's to write.
*/
export async function recordCompileJobDeferral(input: {
  /** The row as the turn read it: the ledger's own columns come from here, never from a guess. */
  job: CompileJob;
  /** Where the row is now -- the lease may have moved it after `job` was read. */
  state: CompileState;
  /** What this turn observed. */
  documentsReady: number;
  blocked: CompileBlocker[];
  reason: string;
  attempt: number;
  /**
   * The failure code this deferral answers, when the deferral is a retry of one. The ledger
   * counts by `reason`, so a retry that shares one reason across several codes carries the
   * code that caused this attempt here, where an operator reading the stream can see it.
   */
  code?: string;
}): Promise<CompileJobResult<{ recorded: true }>> {
  return insertCompileJobEvent(input, {
    reason: input.reason,
    attempt: input.attempt,
    ...(input.code !== undefined ? { code: input.code } : {}),
  });
}

/**
 * The size refusal behind a JSON_TOO_LARGE, written as its own event just before the failure.
 *
 * The failure itself goes through `advance_foundation_compile_job`, whose detail is fixed at
 * `{blocked, collectionId, blockedResolution}`; without this row the database said only that
 * something was too large, never what or by how much. The detail is the object's name, its byte
 * count and the bound -- no key and no document text.
 */
export async function recordCompileJobSizeLimit(input: {
  job: CompileJob;
  state: CompileState;
  documentsReady: number;
  blocked: CompileBlocker[];
  reason: string;
  sizeLimit: Record<string, unknown>;
}): Promise<CompileJobResult<{ recorded: true }>> {
  return insertCompileJobEvent(input, { reason: input.reason, sizeLimit: input.sizeLimit });
}

/**
 * Core's refusal reason, written as its own event just before the failure (same shape as the size
 * limit above), in the detail of its own `structuring` event, not of the `failed` one. Operator-only: the
 * events route drops every `coreReason*` detail key from the customer stream. Class, length and hash only
 * (`describeCoreReason`), never Core's text; plus, for the five fixed CanonicalKnowledgeModel graph errors only, an
 * enumerated `coreReasonToken`.
 */
export async function recordCompileJobCoreReason(input: {
  job: CompileJob;
  state: CompileState;
  documentsReady: number;
  blocked: CompileBlocker[];
  code: string;
  coreReason: { class: string; chars: number; sha256: string; token?: CoreReasonToken };
}): Promise<CompileJobResult<{ recorded: true }>> {
  return insertCompileJobEvent({ ...input, reason: input.code }, { reason: input.code, coreReason: input.coreReason.class,
    coreReasonChars: input.coreReason.chars, coreReasonSha256: input.coreReason.sha256,
    ...(input.coreReason.token ? { coreReasonToken: input.coreReason.token } : {}) });
}

async function insertCompileJobEvent(
  input: { job: CompileJob; state: CompileState; documentsReady: number; blocked: CompileBlocker[]; reason: string },
  observed: Record<string, unknown>,
): Promise<CompileJobResult<{ recorded: true }>> {
  const { job } = input;
  if (!WORKSPACE_KEY.test(job.workspaceKey) || !COMPILE_JOB_ID.test(job.jobId)) {
    return fail("COMPILE_JOB_SCOPE_INVALID");
  }
  if (!ERROR_CODE.test(input.reason)) return fail("COMPILE_JOB_SCOPE_INVALID");
  if (!readSupabaseAdminConfig()) return fail("COMPILE_JOB_STORE_NOT_CONFIGURED");

  const response = await admin("/rest/v1/foundation_compile_job_events", {
    method: "POST",
    body: JSON.stringify({
      job_id: job.jobId,
      workspace_key: job.workspaceKey,
      event_type: "state_changed",
      state: input.state,
      documents_total: job.documentsTotal,
      documents_ready: input.documentsReady,
      detail: {
        collectionId: job.collectionId,
        blocked: input.blocked,
        blockedResolution: job.blockedResolution,
        ...observed,
      },
    }),
  });
  if (!response) return fail("COMPILE_JOB_STORE_WRITE_FAILED");
  if (!response.ok) {
    // Terminal is the last word (cjob-157f2f23 seq 159: `structuring` after `failed`). The
    // database refuses the row; this says so once, by the stable name an operator greps for.
    const body = await response.text().catch(() => "");
    if (body.includes("compile_job_post_terminal_event")) {
      console.warn(JSON.stringify({ event: "compile_job_post_terminal_event", jobId: job.jobId, state: input.state,
        reason: input.reason }));
      return fail("COMPILE_JOB_ALREADY_SETTLED");
    }
    return fail("COMPILE_JOB_STORE_WRITE_FAILED");
  }
  return { ok: true, value: { recorded: true } };
}

/**
 * How many deferrals this job has recorded for `reason`, counted no further than `limit`.
 *
 * Capped on purpose: the caller wants to know whether a bound has been reached, not the total,
 * and asking for one row more than the bound answers that in a single small read.
 *
 * The filter is jsonb containment on `detail`, which is the same machine code the writer put
 * there; `ERROR_CODE` is what keeps the value a bare code rather than anything that has to be
 * escaped into the JSON this builds.
 */
export async function countCompileJobDeferrals(
  workspaceKey: string,
  jobId: string,
  reason: string,
  limit = 32,
): Promise<CompileJobResult<number>> {
  if (!WORKSPACE_KEY.test(workspaceKey) || !COMPILE_JOB_ID.test(jobId)) {
    return fail("COMPILE_JOB_SCOPE_INVALID");
  }
  if (!ERROR_CODE.test(reason)) return fail("COMPILE_JOB_SCOPE_INVALID");
  const query = new URLSearchParams({
    job_id: `eq.${jobId}`,
    workspace_key: `eq.${workspaceKey}`,
    detail: `cs.{"reason":"${reason}"}`,
    select: "event_sequence",
    limit: String(Math.min(Math.max(1, limit), 500)),
  });
  const response = await admin(`/rest/v1/foundation_compile_job_events?${query}`);
  if (!response) return fail("COMPILE_JOB_STORE_NOT_CONFIGURED");
  if (!response.ok) return fail("COMPILE_JOB_STORE_READ_FAILED");
  const rows = await response.json().catch(() => null) as unknown[] | null;
  if (!Array.isArray(rows)) return fail("COMPILE_JOB_STORE_READ_FAILED");
  return { ok: true, value: rows.length };
}

export async function advanceCompileJob(input: {
  workspaceKey: string;
  jobId: string;
  state: CompileState;
  documentsReady?: number;
  collectionId?: string | null;
  errorCode?: string | null;
  blocked?: CompileBlocker[] | null;
  queueJobId?: string | null;
  /**
   * The digest of the candidate artifact this compile produced, once it has produced one.
   *
   * Recorded so `candidateAwaitingActivation` is a fact in the database rather than something
   * only the request that already loaded the candidate can see: `foundation_world_versions`
   * learns a digest at promotion, which is the event that flag exists to wait for. The RPC
   * coalesces, so an advance that omits it does not erase what an earlier one recorded.
   *
   * `undefined` and `null` are different here, and the difference is the deploy-order fallback:
   * `undefined` omits the argument from the request body entirely, which is the eight-argument
   * call a database without migration 20260911120200 still has a function for. A `null` still
   * names the ninth argument and would still answer PGRST202 there.
   */
  candidateManifestDigest?: string | null;
}): Promise<CompileJobResult<{ state: CompileState; changed: boolean }>> {
  if (!WORKSPACE_KEY.test(input.workspaceKey) || !COMPILE_JOB_ID.test(input.jobId)) {
    return fail("COMPILE_JOB_SCOPE_INVALID");
  }
  const result = await rpc("advance_foundation_compile_job", {
    p_job_id: input.jobId,
    p_workspace_key: input.workspaceKey,
    p_state: input.state,
    p_documents_ready: input.documentsReady ?? null,
    p_collection_id: input.collectionId ?? null,
    p_error_code: input.errorCode ?? null,
    p_blocked: input.blocked ?? null,
    p_queue_job_id: input.queueJobId ?? null,
    // Omitted, not nulled, when the caller passes nothing: see the field's own note above.
    ...(input.candidateManifestDigest === undefined
      ? {}
      : { p_candidate_manifest_digest: input.candidateManifestDigest }),
  });
  if (!result.ok) return result;
  const row = Array.isArray(result.value) ? result.value[0] : result.value;
  const record = row as { state?: unknown; changed?: unknown } | null;
  if (!record || !isCompileState(record.state)) return fail("COMPILE_JOB_STORE_WRITE_FAILED");
  return { ok: true, value: { state: record.state, changed: record.changed === true } };
}

/**
 * Take the compile lease: a compare-and-set against the row exactly as this turn read it.
 *
 * `updated_at` is the lease token -- the touch trigger moves it on every write -- so of any
 * number of runners holding the same read, one PATCH matches and the rest match nothing. The
 * advance RPC cannot do this: it accepts a same-rank write and answers `changed: true` to every
 * caller, which is how cjob-157f2f23 ran Core twice after its lease went stale. The state filter
 * keeps the RPC's no-backwards rule: only a job at or before `structuring` can be leased.
 */
export async function claimCompileJobLease(input: {
  job: CompileJob;
  documentsReady: number;
  blocked?: CompileBlocker[];
}): Promise<CompileJobResult<{ claimed: boolean }>> {
  const { job } = input;
  if (!WORKSPACE_KEY.test(job.workspaceKey) || !COMPILE_JOB_ID.test(job.jobId)) {
    return fail("COMPILE_JOB_SCOPE_INVALID");
  }
  if (COMPILE_STATES.indexOf(job.state) > COMPILE_STATES.indexOf("structuring")) return { ok: true, value: { claimed: false } };
  if (!readSupabaseAdminConfig()) return fail("COMPILE_JOB_STORE_NOT_CONFIGURED");
  const query = new URLSearchParams({
    job_id: `eq.${job.jobId}`,
    workspace_key: `eq.${job.workspaceKey}`,
    state: `eq.${job.state}`,
    updated_at: `eq.${job.updatedAt}`,
    select: "job_id",
  });
  const response = await admin(`/rest/v1/foundation_compile_jobs?${query}`, {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({
      state: "structuring",
      documents_ready: input.documentsReady,
      ...(input.blocked ? { blocked: input.blocked } : {}),
    }),
  });
  if (!response || !response.ok) return fail("COMPILE_JOB_STORE_WRITE_FAILED");
  const rows = await response.json().catch(() => null) as unknown[] | null;
  if (!Array.isArray(rows)) return fail("COMPILE_JOB_STORE_WRITE_FAILED");
  return { ok: true, value: { claimed: rows.length === 1 } };
}

/**
 * The workspace's own jobs, newest first.
 *
 * This is what makes "close the tab and come back" work without the browser having kept a
 * job id: the customer's unfinished compiles are a server-side fact, and the workspace asks
 * for them on load rather than restoring them from local storage that a different device,
 * a cleared profile or a private window would not have.
 */
export async function listWorkspaceCompileJobs(
  workspaceKey: string,
  limit = 10,
): Promise<CompileJobResult<CompileJob[]>> {
  if (!WORKSPACE_KEY.test(workspaceKey)) return fail("COMPILE_JOB_SCOPE_INVALID");
  const query = new URLSearchParams({
    workspace_key: `eq.${workspaceKey}`,
    order: "created_at.desc",
    limit: String(Math.min(Math.max(1, limit), 50)),
    select: "*",
  });
  const response = await admin(`/rest/v1/foundation_compile_jobs?${query}`);
  if (!response) return fail("COMPILE_JOB_STORE_NOT_CONFIGURED");
  if (!response.ok) return fail("COMPILE_JOB_STORE_READ_FAILED");
  const rows = await response.json().catch(() => null) as CompileJobRow[] | null;
  if (!Array.isArray(rows)) return fail("COMPILE_JOB_STORE_READ_FAILED");
  return { ok: true, value: rows.flatMap((row) => { const job = toJob(row); return job ? [job] : []; }) };
}

export type BlockerResolution = "continue" | "remove_blocked" | "retry_eligible";

export const BLOCKER_RESOLUTIONS: readonly BlockerResolution[] = ["continue", "remove_blocked", "retry_eligible"];

/**
 * Record the customer's answer to a partial failure.
 *
 * `refusal` is not an error condition -- it is the database declining a choice that is not
 * available for this job, and the wording of the offer is the UI's business. The one that
 * matters is `SECURITY_BLOCKER_REQUIRES_EXPLICIT_REMOVAL`: a one-click continue may not step
 * over a file that failed sanitation.
 */
export async function resolveCompileJobBlockers(input: {
  workspaceKey: string;
  jobId: string;
  actorUserId: string;
  resolution: BlockerResolution;
}): Promise<CompileJobResult<{ applied: boolean; refusal: string | null; blocked: CompileBlocker[] }>> {
  if (!WORKSPACE_KEY.test(input.workspaceKey) || !COMPILE_JOB_ID.test(input.jobId)) {
    return fail("COMPILE_JOB_SCOPE_INVALID");
  }
  if (!UUID.test(input.actorUserId)) return fail("COMPILE_JOB_SCOPE_INVALID");
  if (!BLOCKER_RESOLUTIONS.includes(input.resolution)) return fail("COMPILE_JOB_SCOPE_INVALID");

  const result = await rpc("resolve_foundation_compile_job_blockers", {
    p_job_id: input.jobId,
    p_workspace_key: input.workspaceKey,
    p_actor_user_id: input.actorUserId,
    p_resolution: input.resolution,
  });
  if (!result.ok) return result;
  const row = Array.isArray(result.value) ? result.value[0] : result.value;
  if (!row) return fail("COMPILE_JOB_NOT_FOUND");
  const record = row as { applied?: unknown; refusal?: unknown; blocked?: unknown };
  return {
    ok: true,
    value: {
      applied: record.applied === true,
      refusal: typeof record.refusal === "string" ? record.refusal : null,
      blocked: parseBlocked(record.blocked),
    },
  };
}

/*
  Every job a worker could still move, oldest first so nothing starves.

  "Could still move" is the scheduler's question, not the customer's: `SCHEDULER_EXCLUDED_STATES`
  drops the settled states and the resting ones together, because a job nobody can advance in a
  window ordered by `updated_at` is a slot nothing ever leaves.

  The partial index behind this query still names only the terminal three
  (`foundation_compile_jobs_open_idx`, migration 0038:114), so it no longer matches the predicate
  exactly and the resting rows are filtered rather than skipped. That is correct but not free.
  The index this wants is the same one over `SCHEDULER_EXCLUDED_STATES` --

    create index foundation_compile_jobs_runnable_idx
      on public.foundation_compile_jobs (state, updated_at)
      where state not in ('ready', 'failed', 'cancelled', 'review_required');

  -- and it belongs in the migration that owns this table's chain, not here. Recorded rather than
  written: this lane writes no migration, and the query is correct without it.

  The same reasoning drops a job waiting on the customer's blocker decision (D0, 2026-11-08):
  `blocked` non-empty and `blocked_resolution` null. The worker keeps every existing blocker
  (`classify`) and writes nothing for an unchanged one, so such a job never bumps `updated_at`,
  and five of them held the oldest-first window for every workspace. It comes back on its own:
  the blockers RPC writes the row (a resolution, or `retry_eligible` clearing the ordinary
  blockers), the touch trigger moves `updated_at`, and this filter matches again. It is a
  residual filter over the same partial index; no index is needed at today's row counts.
*/
export const SCHEDULER_AWAITING_CUSTOMER_FILTER = "(blocked.eq.[],blocked_resolution.not.is.null)";

export async function readOpenCompileJobs(limit = 20): Promise<CompileJobResult<CompileJob[]>> {
  const query = new URLSearchParams({
    state: `not.in.(${SCHEDULER_EXCLUDED_STATES.join(",")})`,
    or: SCHEDULER_AWAITING_CUSTOMER_FILTER,
    order: "updated_at.asc",
    limit: String(Math.min(Math.max(1, limit), 100)),
    select: "*",
  });
  const response = await admin(`/rest/v1/foundation_compile_jobs?${query}`);
  if (!response) return fail("COMPILE_JOB_STORE_NOT_CONFIGURED");
  if (!response.ok) return fail("COMPILE_JOB_STORE_READ_FAILED");
  const rows = await response.json().catch(() => null) as CompileJobRow[] | null;
  if (!Array.isArray(rows)) return fail("COMPILE_JOB_STORE_READ_FAILED");
  return { ok: true, value: rows.flatMap((row) => { const job = toJob(row); return job ? [job] : []; }) };
}

/**
 * The other half of that filter (F2, 2026-11-09): jobs still waiting on the customer's blocker
 * decision whose row has not moved since `cutoffIso`. Oldest first, across workspaces, because the
 * caller is the cron; each settle it makes is scoped to the row's own workspace.
 *
 * `updated_at` is the right clock: the worker writes nothing for an unchanged blocker, and every
 * customer answer (a resolution, or `retry_eligible` clearing the blockers) moves it.
 */
export async function readExpiredBlockedCompileJobs(cutoffIso: string, limit = 20): Promise<CompileJobResult<CompileJob[]>> {
  if (Number.isNaN(Date.parse(cutoffIso))) return fail("COMPILE_JOB_SCOPE_INVALID");
  const query = new URLSearchParams({
    state: `not.in.(${SCHEDULER_EXCLUDED_STATES.join(",")})`,
    blocked: "neq.[]",
    blocked_resolution: "is.null",
    updated_at: `lt.${cutoffIso}`,
    order: "updated_at.asc",
    limit: String(Math.min(Math.max(1, limit), 100)),
    select: "*",
  });
  const response = await admin(`/rest/v1/foundation_compile_jobs?${query}`);
  if (!response) return fail("COMPILE_JOB_STORE_NOT_CONFIGURED");
  if (!response.ok) return fail("COMPILE_JOB_STORE_READ_FAILED");
  const rows = await response.json().catch(() => null) as CompileJobRow[] | null;
  if (!Array.isArray(rows)) return fail("COMPILE_JOB_STORE_READ_FAILED");
  return { ok: true, value: rows.flatMap((row) => { const job = toJob(row); return job ? [job] : []; }) };
}

/**
 * Unanswered jobs holding a READING_DID_NOT_FINISH blocker: the one reason a later listing can
 * withdraw. Least recently moved first, across workspaces, for the cron.
 */
export async function readStallBlockedCompileJobs(limit = 5): Promise<CompileJobResult<CompileJob[]>> {
  const query = new URLSearchParams({
    state: `not.in.(${SCHEDULER_EXCLUDED_STATES.join(",")})`,
    blocked: `cs.[{"reason":"READING_DID_NOT_FINISH"}]`,
    blocked_resolution: "is.null",
    order: "updated_at.asc",
    limit: String(Math.min(Math.max(1, limit), 100)),
    select: "*",
  });
  const response = await admin(`/rest/v1/foundation_compile_jobs?${query}`);
  if (!response) return fail("COMPILE_JOB_STORE_NOT_CONFIGURED");
  if (!response.ok) return fail("COMPILE_JOB_STORE_READ_FAILED");
  const rows = await response.json().catch(() => null) as CompileJobRow[] | null;
  if (!Array.isArray(rows)) return fail("COMPILE_JOB_STORE_READ_FAILED");
  return { ok: true, value: rows.flatMap((row) => { const job = toJob(row); return job ? [job] : []; }) };
}

/**
 * Settle one job whose blocker decision expired, as `failed BLOCKED_DECISION_EXPIRED`.
 *
 * A compare-and-set like `claimCompileJobLease`, not the advance RPC: the RPC would fail a job the
 * customer answered a moment after it was read. Here the row must still be in the state, at the
 * `updated_at`, and without the resolution this read saw, or nothing changes. The event trigger
 * writes the `failed` row with the code, and `settled_at` satisfies the terminal check.
 */
export async function expireBlockedCompileJob(job: CompileJob, now = Date.now()): Promise<CompileJobResult<{ expired: boolean }>> {
  if (!WORKSPACE_KEY.test(job.workspaceKey) || !COMPILE_JOB_ID.test(job.jobId)) return fail("COMPILE_JOB_SCOPE_INVALID");
  if (SCHEDULER_EXCLUDED_STATES.includes(job.state) || job.blocked.length === 0 || job.blockedResolution !== null) {
    return { ok: true, value: { expired: false } };
  }
  if (!readSupabaseAdminConfig()) return fail("COMPILE_JOB_STORE_NOT_CONFIGURED");
  const query = new URLSearchParams({
    job_id: `eq.${job.jobId}`,
    workspace_key: `eq.${job.workspaceKey}`,
    state: `eq.${job.state}`,
    updated_at: `eq.${job.updatedAt}`,
    blocked_resolution: "is.null",
    select: "job_id",
  });
  const response = await admin(`/rest/v1/foundation_compile_jobs?${query}`, {
    method: "PATCH",
    headers: { Prefer: "return=representation" },
    body: JSON.stringify({ state: "failed", error_code: "BLOCKED_DECISION_EXPIRED", settled_at: new Date(now).toISOString() }),
  });
  if (!response || !response.ok) return fail("COMPILE_JOB_STORE_WRITE_FAILED");
  const rows = await response.json().catch(() => null) as unknown[] | null;
  if (!Array.isArray(rows)) return fail("COMPILE_JOB_STORE_WRITE_FAILED");
  return { ok: true, value: { expired: rows.length === 1 } };
}

/** The one company every document shares, or null when they do not all share one. */
function singleCompany(
  documentIds: readonly string[],
  companies?: ReadonlyMap<string, string>,
): string | null {
  let found: string | null = null;
  for (const documentId of documentIds) {
    const company = companyLabel(companies?.get(documentId));
    if (company === null) return null;
    if (found === null) found = company;
    else if (found !== company) return null;
  }
  return found;
}

/*
  Enqueue a corpus: one compile job per part, sequentially, into a corpus derived from the set.

  Sequential rather than parallel on purpose. Each part carries its own idempotency key, so a
  parallel burst is safe against duplication, but a workspace submitting a hundred documents
  would open eleven Supabase round trips at once for a run whose first part will not start any
  sooner for it. Enqueue is the cheap half; the compile is not.

  Partial enqueue is a normal outcome, not an error to unwind. If part 7 of 11 fails to write,
  parts 0..6 exist and are already being worked; the caller is told how far it got, and
  resubmitting the same selection lands in the same corpus and fills in the rest -- which is
  why the corpus id is derived from the document set rather than generated.
*/
export async function enqueueCorpusCompile(input: {
  workspaceKey: string;
  createdByUserId: string;
  authorizationRevision: number;
  connectorViewerEnabled: boolean;
  documentIds: readonly string[];
  /** Company per document id, when the caller knows it; a part never mixes companies. */
  companies?: ReadonlyMap<string, string>;
  /**
   * The partition to enqueue instead of the fixed parts (v2-corpus-reduce-parts). It must hold every selected document
   * exactly once, at most COMPILE_MAX_DOCUMENTS to a part. A whole-collection job takes precedence.
   */
  parts?: readonly (readonly string[])[];
  /** Figures for exactly these documents; read only behind the global-collection flag. */
  selection?: OneWorldSelection;
}): Promise<CompileJobResult<{
  corpusId: string;
  batchCount: number;
  parts: Array<{ jobId: string; batchIndex: number; state: CompileState; created: boolean }>;
  incompleteReason: CompileJobFailure | null;
  /** Present only with the global-collection flag on. Internal: only `sentence` may reach a public DTO. */
  oneWorld?: OneWorldVerdict;
}>> {
  if (!WORKSPACE_KEY.test(input.workspaceKey)) return fail("COMPILE_JOB_SCOPE_INVALID");
  const ordered = [...new Set(input.documentIds)].sort();
  if (ordered.length > CORPUS_MAX_DOCUMENTS) return fail("COMPILE_JOB_SCOPE_INVALID");
  /*
    The enqueue choice (ADR 0011 §4 C). Flag off: today's parts, nothing judged. Flag on: one
    whole-collection job only when every bound is shown to fit; `does_not_fit` and `unknown` keep
    the parts, and the verdict's sentence says why they are separate Worlds. Figures that name other
    documents than the selection are refused, never judged as if they were this selection's.
  */
  let oneWorld: OneWorldVerdict | undefined;
  if (globalCollectionCompileEnabled()) {
    const named = input.selection?.documents;
    if (named !== undefined && (!Array.isArray(named) || named.length !== ordered.length
      || [...named.map((d) => d?.documentId)].sort().some((id, index) => id !== ordered[index]))) {
      return fail("COMPILE_JOB_SCOPE_INVALID");
    }
    oneWorld = judgeOneWorldSelection(ordered, input.selection);
  }
  const globalCollection = oneWorld?.verdict === "fits";
  const batches: CorpusBatch[] = globalCollection
    ? [{
      index: 0,
      count: 1,
      // One World holds the whole selection; it names a company only when every document
      // in it is that company's.
      company: singleCompany(ordered, input.companies),
      documentIds: ordered,
    }]
    : input.parts
      ? input.parts.map((documentIds, index) => ({
        index, count: input.parts!.length, company: singleCompany(documentIds, input.companies), documentIds: [...documentIds],
      }))
      : planCorpusBatches(input.documentIds, input.companies);
  if (!globalCollection && input.parts) {
    const held = input.parts.flat().sort();
    if (held.length !== ordered.length || held.some((id, index) => id !== ordered[index])
      || input.parts.some((ids) => ids.length === 0 || ids.length > COMPILE_MAX_DOCUMENTS)) {
      return fail("COMPILE_JOB_SCOPE_INVALID");
    }
  }
  if (batches.length === 0) return fail("COMPILE_JOB_SCOPE_INVALID");
  if (ordered.length === 0) return fail("COMPILE_JOB_SCOPE_INVALID");
  const baseCorpusId = corpusIdFor(input.workspaceKey, input.documentIds);
  // A new namespace prevents adopting a legacy batch slot as a whole-collection job.
  const corpusId = globalCollection
    ? `corpus-${createHash("sha256").update(`global-collection/1\n${baseCorpusId}`).digest("hex").slice(0, 32)}`
    : baseCorpusId;

  const parts: Array<{ jobId: string; batchIndex: number; state: CompileState; created: boolean }> = [];
  for (const batch of batches) {
    const enqueued = await enqueueCompileJob({
      workspaceKey: input.workspaceKey,
      createdByUserId: input.createdByUserId,
      authorizationRevision: input.authorizationRevision,
      connectorViewerEnabled: input.connectorViewerEnabled,
      documentIds: batch.documentIds,
      corpus: { corpusId, batchIndex: batch.index, batchCount: batch.count },
      ...(globalCollection ? { globalCollection: true } : {}),
    });
    if (!enqueued.ok) {
      if (parts.length === 0) return enqueued;
      return {
        ok: true,
        value: { corpusId, batchCount: batches.length, parts, incompleteReason: enqueued.code, ...(oneWorld ? { oneWorld } : {}) },
      };
    }
    parts.push({ ...enqueued.value, batchIndex: batch.index });
  }
  return { ok: true, value: { corpusId, batchCount: batches.length, parts, incompleteReason: null, ...(oneWorld ? { oneWorld } : {}) } };
}

/** Every part of one corpus, in position order. */
export async function readCorpusParts(
  workspaceKey: string,
  corpusId: string,
): Promise<CompileJobResult<CompileJob[]>> {
  if (!WORKSPACE_KEY.test(workspaceKey) || !CORPUS_ID_PATTERN.test(corpusId)) {
    return fail("COMPILE_JOB_SCOPE_INVALID");
  }
  const query = new URLSearchParams({
    workspace_key: `eq.${workspaceKey}`,
    corpus_id: `eq.${corpusId}`,
    select: "*",
    order: "batch_index.asc",
    // A part holds at least one document, and company grouping can make every part that small.
    limit: String(CORPUS_MAX_DOCUMENTS),
  });
  const response = await admin(`/rest/v1/foundation_compile_jobs?${query}`);
  if (!response) return fail("COMPILE_JOB_STORE_NOT_CONFIGURED");
  if (!response.ok) return fail("COMPILE_JOB_STORE_READ_FAILED");
  const rows = await response.json().catch(() => null) as CompileJobRow[] | null;
  if (!Array.isArray(rows)) return fail("COMPILE_JOB_STORE_READ_FAILED");
  if (rows.length === 0) return fail("COMPILE_JOB_NOT_FOUND");
  const jobs = rows.map(toJob);
  if (jobs.some((job) => job === null)) return fail("COMPILE_JOB_STORE_READ_FAILED");
  return { ok: true, value: jobs as CompileJob[] };
}
