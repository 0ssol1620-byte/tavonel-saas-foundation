import { readSupabaseAdminConfig, supabaseAdminRequest } from "../supabase-admin";
import type { LargeIntakePlan } from "./plan";
import type { LargeIntakeQuote } from "./quote";
import { RUN_STATES, type RunRecord, type RunState } from "./run-state";

/*
  WO-LI-1: where a run row lives. Five RPCs of migration 20261130013000, reached with the server
  credential; the tables themselves grant nothing to any role.

  Fails closed and says why: a database that does not have the functions answers
  LARGE_INTAKE_STORE_UNAVAILABLE (503), never a made-up success and never an in-memory fallback, so a
  flag turned on before the migration cannot create a run that exists only in a process.
*/

export type StoreFailure = { ok: false; code: string; status: number };
export type StoreResult<T> = { ok: true; value: T } | StoreFailure;

export interface RunStore {
  /** Counts one call in the workspace's current minute; `allowed` is false once `limit` is reached. */
  consumeRate(input: {
    workspaceKey: string; action: "plan" | "run_create"; limit: number;
  }): Promise<StoreResult<{ allowed: boolean; retryAfterSeconds: number }>>;
  /** A retry of the same run id answers with that run. A NEW run is refused past the open-run and daily caps. */
  create(input: {
    workspaceKey: string; userId: string; runId: string; plan: LargeIntakePlan; quote: LargeIntakeQuote;
    maxOpenRuns: number; maxRunsPerDay: number;
  }): Promise<StoreResult<{ created: boolean; run: RunRecord }>>;
  read(workspaceKey: string, runId: string): Promise<StoreResult<RunRecord | null>>;
  approve(input: {
    workspaceKey: string; runId: string; key: string; quoteDigest: string; priceFingerprint: string;
    itemIds: readonly string[]; maximumCredits: number; creditsLeft: number;
  }): Promise<StoreResult<{ replayed: boolean; run: RunRecord }>>;
  transition(input: {
    workspaceKey: string; runId: string; key: string; to: RunState; code?: string | null;
  }): Promise<StoreResult<{ replayed: boolean; run: RunRecord }>>;
}

const MESSAGE_CODES: ReadonlyArray<readonly [string, string, number]> = [
  ["foundation_intake_run_conflict", "RUN_CONFLICT", 409],
  ["foundation_intake_run_not_found", "RUN_NOT_FOUND", 404],
  ["foundation_intake_run_digest_mismatch", "QUOTE_DIGEST_MISMATCH", 409],
  ["foundation_intake_run_quote_stale", "QUOTE_STALE", 409],
  ["foundation_intake_run_item_not_covered", "ITEM_NOT_COVERED", 409],
  ["foundation_intake_run_credits_mismatch", "APPROVAL_CREDITS_MISMATCH", 409],
  ["foundation_intake_run_allowance_exceeded", "NEEDS_ALLOWANCE", 402],
  ["foundation_intake_run_allowance_committed", "ALLOWANCE_COMMITTED", 402],
  ["foundation_intake_run_open_cap", "LARGE_INTAKE_TOO_MANY_OPEN_RUNS", 429],
  ["foundation_intake_run_daily_cap", "LARGE_INTAKE_DAILY_RUN_CAP", 429],
  ["foundation_intake_run_key_conflict", "RUN_KEY_CONFLICT", 409],
  ["foundation_intake_run_transition_refused", "RUN_TRANSITION_REFUSED", 409],
  ["foundation_intake_run_approval_required", "RUN_TRANSITION_REFUSED", 409],
  ["foundation_intake_run_failure_code", "LARGE_INTAKE_REQUEST_INVALID", 400],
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

/** Rows come back as the database wrote them; anything that is not the shape written is refused, not repaired. */
export function parseRunRecord(value: unknown): RunRecord | null {
  if (!isRecord(value)) return null;
  const state = value.state;
  const approved = value.approved_item_ids;
  if (typeof state !== "string" || !(RUN_STATES as readonly string[]).includes(state)) return null;
  if (typeof value.run_id !== "string" || typeof value.workspace_key !== "string" || typeof value.user_id !== "string") return null;
  if (!Number.isSafeInteger(value.version) || !isRecord(value.plan) || !isRecord(value.quote)) return null;
  if (typeof value.plan_digest !== "string" || typeof value.quote_digest !== "string" || typeof value.price_fingerprint !== "string") return null;
  if (!Number.isFinite(value.quote_issued_at_ms)) return null;
  if (approved !== null && !(Array.isArray(approved) && approved.every((id) => typeof id === "string"))) return null;
  return {
    runId: value.run_id,
    workspaceKey: value.workspace_key,
    userId: value.user_id,
    state: state as RunState,
    version: value.version as number,
    failureClass: value.failure_class === "operational" || value.failure_class === "semantic" ? value.failure_class : null,
    failureCode: typeof value.failure_code === "string" ? value.failure_code : null,
    planDigest: value.plan_digest,
    quoteDigest: value.quote_digest,
    priceFingerprint: value.price_fingerprint,
    plan: value.plan as unknown as LargeIntakePlan,
    quote: value.quote as unknown as LargeIntakeQuote,
    quoteIssuedAtMs: value.quote_issued_at_ms as number,
    approvedItemIds: approved === null ? null : (approved as string[]),
    approvedMaximumCredits: typeof value.approved_maximum_credits === "number" ? value.approved_maximum_credits : null,
    createdAt: String(value.created_at ?? ""),
    updatedAt: String(value.updated_at ?? ""),
  };
}

const TIMEOUT_MS = 8_000;

export function supabaseRunStore(): RunStore {
  async function call(name: string, args: Record<string, unknown>): Promise<StoreResult<unknown>> {
    const config = readSupabaseAdminConfig();
    if (!config) return { ok: false, code: "LARGE_INTAKE_STORE_UNAVAILABLE", status: 503 };
    let response: Response;
    try {
      response = await supabaseAdminRequest(config, `/rest/v1/rpc/${name}`, {
        method: "POST", body: JSON.stringify(args), signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      return { ok: false, code: "LARGE_INTAKE_STORE_UNAVAILABLE", status: 503 };
    }
    if (!response.ok) return failureOf(response);
    return { ok: true, value: await response.json().catch(() => undefined) };
  }
  const withRun = <T extends { run: RunRecord }>(shape: (raw: Record<string, unknown>, run: RunRecord) => T) =>
    (result: StoreResult<unknown>): StoreResult<T> => {
      if (!result.ok) return result;
      const raw = isRecord(result.value) ? result.value : null;
      const run = raw ? parseRunRecord(raw.run) : null;
      return raw && run ? { ok: true, value: shape(raw, run) } : { ok: false, code: "LARGE_INTAKE_STORE_RESPONSE_INVALID", status: 503 };
    };

  return {
    async consumeRate(input) {
      const result = await call("consume_foundation_intake_rate", { p_workspace_key: input.workspaceKey, p_action: input.action, p_limit: input.limit });
      if (!result.ok) return result;
      const raw = isRecord(result.value) ? result.value : null;
      if (!raw || typeof raw.allowed !== "boolean" || !Number.isSafeInteger(raw.retry_after_seconds)) {
        return { ok: false, code: "LARGE_INTAKE_STORE_RESPONSE_INVALID", status: 503 };
      }
      return { ok: true, value: { allowed: raw.allowed, retryAfterSeconds: raw.retry_after_seconds as number } };
    },
    async create(input) {
      return withRun((raw, run) => ({ created: raw.created === true, run }))(await call("create_foundation_intake_run", {
        p_workspace_key: input.workspaceKey, p_user_id: input.userId, p_run_id: input.runId,
        p_plan: input.plan, p_quote: input.quote, p_plan_digest: input.plan.digest, p_quote_digest: input.quote.digest,
        p_price_fingerprint: input.quote.pricingFingerprint, p_max_open_runs: input.maxOpenRuns, p_max_runs_per_day: input.maxRunsPerDay,
      }));
    },
    async read(workspaceKey, runId) {
      const result = await call("read_foundation_intake_run", { p_workspace_key: workspaceKey, p_run_id: runId });
      if (!result.ok) return result;
      if (result.value === null) return { ok: true, value: null };
      const run = parseRunRecord(result.value);
      return run ? { ok: true, value: run } : { ok: false, code: "LARGE_INTAKE_STORE_RESPONSE_INVALID", status: 503 };
    },
    async approve(input) {
      return withRun((raw, run) => ({ replayed: raw.replayed === true, run }))(await call("approve_foundation_intake_run", {
        p_workspace_key: input.workspaceKey, p_run_id: input.runId, p_key: input.key, p_quote_digest: input.quoteDigest,
        p_price_fingerprint: input.priceFingerprint, p_item_ids: input.itemIds, p_maximum_credits: input.maximumCredits,
        p_credits_left: input.creditsLeft,
      }));
    },
    async transition(input) {
      return withRun((raw, run) => ({ replayed: raw.replayed === true, run }))(await call("transition_foundation_intake_run", {
        p_workspace_key: input.workspaceKey, p_run_id: input.runId, p_key: input.key, p_to: input.to, p_code: input.code ?? null,
      }));
    },
  };
}
