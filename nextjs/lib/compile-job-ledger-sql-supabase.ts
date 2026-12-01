import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";
import { type LedgerRpc, type TombstoneRpc, createSqlLedger } from "./compile-job-ledger-sql";
import type { KeyedLedgerPort, OpenIntentKeysPage, OpenIntentKeysQuery } from "./compile-job-ledger-keys";
import { provideCompileLedgerDeps } from "./compile-job-run-ledger-wiring";
import type { AuthorityPort, JobStorePort, LedgerPort } from "./compile-job-v35";

/*
  W35-08b: the production assembly of the SQL ledger, as far as it is this lane's (W35-08c request A1 and B).

    createPostgrestRpcClient(request)     a database CLIENT INTERFACE over PostgREST: `rpc(fn, namedArgs)` -> { data, error }. `request` is any
                                          `(path, init) => Promise<Response>` (in production `supabaseAdminRequest` with the server configuration; in
                                          tests a fake). It never reads the environment itself.
    createSupabaseLedgerRpc(client)       the migration's functions behind the ledger's three RPC ports (ledger, tombstones, open-intent keys), with the
                                          SQLSTATE of a database error kept in \`error.code\` so the ledger's own retry rule (40001, 40P01, 23505) works.
    createSqlLedgerFromClient(client)     createSqlLedger over it, with the bounded intent enumeration ON, so the worker's own housekeeping
                                          (\`sweepOrphans({ nowMs })\`, no keys) works on the durable ledger unchanged.
    createDefaultSqlLedger({ env })       the same over the server's Supabase configuration; throws SQL_LEDGER_NOT_CONFIGURED without it. Nothing is called
                                          until the ledger is used.
    registerSqlCompileLedgerDeps(...)     registers ledger + policy-epoch reader with \`provideCompileLedgerDeps\`, which is what
                                          \`buildCompileRunLedgerConfig()\` loads. No edit of the worker or of W35-08c code is needed; the module that owns
                                          the deployment imports and calls this once on the cron route's path.

  The policy-epoch reader is NOT in this repository (no reader of the workspace policy epoch exists). Its interface is \`PolicyEpochReader\`
  (= AuthorityPort["policyEpoch"]): given a workspace key, the CURRENT epoch as a positive integer, or null when it cannot be read (null revokes: the
  job authority holds a job whose epoch cannot be confirmed). It must read the policy owner's source of truth on every call (the job authority compares
  it with the epoch the approval was bound to, at every unit and at completion); caching it for more than a few seconds weakens revocation.
  See W35-08b_REQUEST_policy_epoch_reader.md.
*/

export const SQL_LEDGER_NOT_CONFIGURED = "SQL_LEDGER_NOT_CONFIGURED";

/** The shape of supabase-js's `rpc`: a database error is an ANSWER (`error`), not a throw. */
export type PostgrestRpcClient = {
  rpc(fn: string, args: Record<string, unknown>): Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;
};

/** A database error as the ledger sees it: `code` is the SQLSTATE (or HTTP_<status> when the answer was not a database error). */
export class SqlRpcError extends Error {
  constructor(readonly code: string | undefined, message: string) { super(message); this.name = "SqlRpcError"; }
}

export type PolicyEpochReader = AuthorityPort["policyEpoch"];

const text = (value: unknown, max = 300): string => (typeof value === "string" ? value.slice(0, max) : "");

/**
 * PostgREST over a `request`. A 2xx answer is `data` (an empty body is null). A 4xx/5xx answer is `error`: PostgREST puts the SQLSTATE of a database error in
 * the body's `code` (40001, 23505, P0001 ...); an answer that is not that (a gateway page, an empty body) is `HTTP_<status>`. A transport failure (timeout,
 * connection reset) THROWS: it carries no SQLSTATE, so the ledger does not retry it blindly (the write may or may not have committed; the caller's own
 * idempotent retry settles that).
 */
export function createPostgrestRpcClient(request: (path: string, init?: RequestInit) => Promise<Response>): PostgrestRpcClient {
  return {
    async rpc(fn, args) {
      const response = await request(`/rest/v1/rpc/${fn}`, { method: "POST", body: JSON.stringify(args) });
      const raw = await response.text();
      let body: unknown = null;
      if (raw.trim() !== "") { try { body = JSON.parse(raw); } catch { body = undefined; } }
      if (response.ok) return { data: body === undefined ? null : body, error: null };
      const obj = body && typeof body === "object" ? (body as Record<string, unknown>) : null;
      const code = obj && typeof obj.code === "string" && obj.code !== "" ? obj.code : `HTTP_${response.status}`;
      return { data: null, error: { code, message: text(obj?.message) || text(raw, 200) || `HTTP ${response.status}` } };
    },
  };
}

export type SqlRpcPorts = LedgerRpc & TombstoneRpc & { openIntentKeys(query: OpenIntentKeysQuery): Promise<OpenIntentKeysPage> };

export function createSupabaseLedgerRpc(client: PostgrestRpcClient): SqlRpcPorts {
  const call = async (fn: string, args: Record<string, unknown>): Promise<unknown> => {
    const { data, error } = await client.rpc(fn, args);
    if (error) throw new SqlRpcError(error.code, `${fn}: ${error.message ?? error.code ?? "database error"}`);
    return data;
  };
  return {
    load: async (request) => (await call("load_foundation_job_ledger_rows", { p_request: request })) as Awaited<ReturnType<LedgerRpc["load"]>>,
    apply: (reads, diff) => call("apply_foundation_job_ledger", { p_reads: reads, p_diff: diff }),
    record: async (kind, refHash, workspaceKey, reason) => (await call("record_foundation_job_tombstone", { p_kind: kind, p_ref_hash: refHash, p_workspace_key: workspaceKey, p_reason: reason })) === true,
    exists: async (kind, refHash) => (await call("foundation_job_tombstoned", { p_kind: kind, p_ref_hash: refHash })) === true,
    openIntentKeys: async (query) => (await call("list_foundation_job_open_intent_keys", { p_request: query })) as OpenIntentKeysPage,
  };
}

export function createSqlLedgerFromClient(client: PostgrestRpcClient, options: Parameters<typeof createSqlLedger>[1] = {}): KeyedLedgerPort {
  return createSqlLedger(createSupabaseLedgerRpc(client), { boundedIntentEnumeration: true, ...options });
}

/** The server's own Supabase configuration (read from `env`, default process.env). Throws SQL_LEDGER_NOT_CONFIGURED when it is absent. No network until used. */
export function createDefaultSqlLedger(options: { env?: Readonly<Record<string, string | undefined>>; request?: (path: string, init?: RequestInit) => Promise<Response> } = {}): KeyedLedgerPort {
  const config = readSupabaseAdminConfig(options.env ?? process.env);
  if (!config) throw new Error(`${SQL_LEDGER_NOT_CONFIGURED}: NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required`);
  const request = options.request ?? ((path: string, init?: RequestInit) => supabaseAdminRequest(config, path, init));
  return createSqlLedgerFromClient(createPostgrestRpcClient(request));
}

/**
 * Hand the two production pieces to `buildCompileRunLedgerConfig()`: the durable ledger (given, or built from `client`, or the default server
 * configuration, lazily at the first build so a missing configuration fails closed there) and the policy-epoch reader (required: the job authority cannot
 * run without it). Call once at start-up from the module that owns the deployment; calling it again replaces the registration.
 */
export function registerSqlCompileLedgerDeps(input: {
  ledger?: LedgerPort; client?: PostgrestRpcClient; policyEpoch: PolicyEpochReader; store?: JobStorePort; sourceAccess?: AuthorityPort["sourceAccess"]; now?: () => number; unitsPerDocument?: number;
}): void {
  if (typeof input.policyEpoch !== "function") throw new Error("registerSqlCompileLedgerDeps: policyEpoch (a reader of the workspace policy epoch) is required");
  provideCompileLedgerDeps(async () => ({
    ledger: input.ledger ?? (input.client ? createSqlLedgerFromClient(input.client) : createDefaultSqlLedger()),
    policyEpoch: input.policyEpoch, store: input.store, sourceAccess: input.sourceAccess, now: input.now, unitsPerDocument: input.unitsPerDocument,
  }));
}
