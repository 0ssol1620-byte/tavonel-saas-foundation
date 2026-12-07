import { readSupabaseAdminConfig, supabaseAdminRequest } from "../supabase-admin";
import type { StoreFailure, StoreResult } from "./run-store";
import { PAUSE_REASONS, type BatchRecord, type BatchState, type PauseReason, type RunProgressRecord, type WorkerStore } from "./run-worker";

/*
  WO-LI-6: where the batch ledger lives. Six RPCs of migration 20261207020000, reached with the server
  credential; the tables grant nothing to any role. Same rules as run-store.ts: a database without the
  functions answers LARGE_INTAKE_STORE_UNAVAILABLE (503), never a made-up success and never an in-memory fallback.
*/

const MESSAGE_CODES: ReadonlyArray<readonly [string, string, number]> = [
  ["foundation_intake_run_batch_conflict", "BATCH_CONFLICT", 409],
  ["foundation_intake_run_item_reserved", "BATCH_ITEM_RESERVED", 409],
  ["foundation_intake_run_item_not_approved", "BATCH_ITEM_NOT_APPROVED", 409],
  ["foundation_intake_run_envelope_exceeded", "ENVELOPE_EXCEEDED", 409],
  ["foundation_intake_run_batch_allowance", "NEEDS_ALLOWANCE", 402],
  ["foundation_intake_run_paused", "RUN_PAUSED", 409],
  ["foundation_intake_run_not_running", "RUN_NOT_RUNNING", 409],
  ["foundation_intake_run_not_paused", "RUN_NOT_PAUSED", 409],
  ["foundation_intake_run_hold", "RUN_HELD", 409],
  ["foundation_intake_run_batch_settled", "BATCH_SETTLED", 409],
  ["foundation_intake_run_batch_released", "BATCH_RELEASED", 409],
  ["foundation_intake_run_batch_not_found", "BATCH_NOT_FOUND", 404],
  ["foundation_intake_run_key_conflict", "RUN_KEY_CONFLICT", 409],
  ["foundation_intake_run_not_found", "RUN_NOT_FOUND", 404],
  ["foundation_intake_run_invalid", "LARGE_INTAKE_REQUEST_INVALID", 400],
];

async function failureOf(response: Response): Promise<StoreFailure> {
  const body = await response.json().catch(() => null) as { code?: unknown; message?: unknown } | null;
  if (body?.code === "PGRST202" || body?.code === "42883") return { ok: false, code: "LARGE_INTAKE_STORE_UNAVAILABLE", status: 503 };
  const message = typeof body?.message === "string" ? body.message : "";
  const hit = MESSAGE_CODES.find(([token]) => message.includes(token));
  return hit ? { ok: false, code: hit[1], status: hit[2] } : { ok: false, code: "LARGE_INTAKE_STORE_FAILED", status: 503 };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const BATCH_STATES: readonly string[] = ["reserved", "settled", "released"];

/** Rows come back as the database wrote them; anything that is not the shape written is refused, not repaired. */
export function parseBatch(value: unknown): BatchRecord | null {
  if (!isRecord(value)) return null;
  const ids = value.item_ids;
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) return null;
  if (!count(value.ordinal) || value.ordinal < 1 || !count(value.files) || !count(value.bytes) || !count(value.pages) || !count(value.credits)) return null;
  if (typeof value.state !== "string" || !BATCH_STATES.includes(value.state) || typeof value.exceeded !== "boolean") return null;
  const settledCredits = value.settled_credits === null ? null : value.settled_credits;
  const settledPages = value.settled_pages === null ? null : value.settled_pages;
  if ((settledCredits !== null && !count(settledCredits)) || (settledPages !== null && !count(settledPages))) return null;
  return {
    ordinal: value.ordinal, itemIds: ids as string[], files: value.files, bytes: value.bytes, pages: value.pages, credits: value.credits,
    state: value.state as BatchState, settledCredits: settledCredits as number | null, settledPages: settledPages as number | null, exceeded: value.exceeded,
  };
}

export function parseProgress(value: unknown): RunProgressRecord | null {
  if (!isRecord(value) || !count(value.control_count) || !Array.isArray(value.batches)) return null;
  const reason = value.pause_reason;
  if (reason !== null && !(typeof reason === "string" && (PAUSE_REASONS as readonly string[]).includes(reason))) return null;
  const batches = value.batches.map(parseBatch);
  if (batches.some((batch) => batch === null)) return null;
  return { pauseReason: reason as PauseReason | null, controlCount: value.control_count, batches: batches as BatchRecord[] };
}

const TIMEOUT_MS = 8_000;
const INVALID: StoreFailure = { ok: false, code: "LARGE_INTAKE_STORE_RESPONSE_INVALID", status: 503 };

export function supabaseWorkerStore(): WorkerStore {
  async function call(name: string, args: Record<string, unknown>): Promise<StoreResult<unknown>> {
    const config = readSupabaseAdminConfig();
    if (!config) return { ok: false, code: "LARGE_INTAKE_STORE_UNAVAILABLE", status: 503 };
    let response: Response;
    try {
      response = await supabaseAdminRequest(config, `/rest/v1/rpc/${name}`, { method: "POST", body: JSON.stringify(args), signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      return { ok: false, code: "LARGE_INTAKE_STORE_UNAVAILABLE", status: 503 };
    }
    if (!response.ok) return failureOf(response);
    return { ok: true, value: await response.json().catch(() => undefined) };
  }
  const withBatch = <T>(shape: (raw: Record<string, unknown>, batch: BatchRecord) => T) =>
    (result: StoreResult<unknown>): StoreResult<T> => {
      if (!result.ok) return result;
      const raw = isRecord(result.value) ? result.value : null;
      const batch = raw ? parseBatch(raw.batch) : null;
      return raw && batch ? { ok: true, value: shape(raw, batch) } : INVALID;
    };

  return {
    async claimTurn(input) {
      const result = await call("claim_foundation_intake_turn", { p_workspace_key: input.workspaceKey, p_run_id: input.runId, p_holder: input.holder, p_ttl_seconds: input.ttlSeconds });
      if (!result.ok) return result;
      return isRecord(result.value) && typeof result.value.granted === "boolean" ? { ok: true, value: { granted: result.value.granted } } : INVALID;
    },
    async readProgress(workspaceKey, runId) {
      const result = await call("read_foundation_intake_run_progress", { p_workspace_key: workspaceKey, p_run_id: runId });
      if (!result.ok) return result;
      if (result.value === null) return { ok: true, value: null };
      const progress = parseProgress(result.value);
      return progress ? { ok: true, value: progress } : INVALID;
    },
    async reserveBatch(input) {
      return withBatch((raw, batch) => ({ replayed: raw.replayed === true, batch }))(await call("reserve_foundation_intake_batch", {
        p_workspace_key: input.workspaceKey, p_run_id: input.runId, p_ordinal: input.ordinal, p_item_ids: input.itemIds, p_credits_left: input.creditsLeft,
      }));
    },
    async settleBatch(input) {
      return withBatch((raw, batch) => ({ replayed: raw.replayed === true, held: raw.held === true, batch }))(await call("settle_foundation_intake_batch", {
        p_workspace_key: input.workspaceKey, p_run_id: input.runId, p_ordinal: input.ordinal, p_observed_credits: input.observedCredits, p_observed_pages: input.observedPages,
      }));
    },
    async releaseBatch(input) {
      return withBatch((raw, batch) => ({ replayed: raw.replayed === true, batch }))(await call("release_foundation_intake_batch", {
        p_workspace_key: input.workspaceKey, p_run_id: input.runId, p_ordinal: input.ordinal,
      }));
    },
    async control(input) {
      const result = await call("control_foundation_intake_run", { p_workspace_key: input.workspaceKey, p_run_id: input.runId, p_key: input.key, p_action: input.action, p_reason: input.reason });
      if (!result.ok) return result;
      const raw = isRecord(result.value) ? result.value : null;
      const reason = raw?.pause_reason ?? null;
      if (!raw || (reason !== null && !(typeof reason === "string" && (PAUSE_REASONS as readonly string[]).includes(reason)))) return INVALID;
      return { ok: true, value: { replayed: raw.replayed === true, pauseReason: reason as PauseReason | null } };
    },
  };
}
