import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";
import { createPostgrestRpcClient, registerSqlCompileLedgerDeps } from "./compile-job-ledger-sql-supabase";
import { type PolicyEpochReader, createPolicyEpochReader } from "./workspace-policy-epoch";

/*
  W35-08d: the production assembly of the compile money ledger, the piece W35-08c left open ("buildCompileRunLedgerConfig ... throws
  COMPILE_LEDGER_WIRING_INCOMPLETE").

  `registerProductionCompileLedger()` is called ONCE per cold start by the cron route that runs the compile worker
  (app/api/internal/jobs/run/route.ts), before `buildCompileRunLedgerConfig()`, and only when TAVONEL_COMPILE_LEDGER_MODE is shadow or enforce. It hands
  `provideCompileLedgerDeps` the two production pieces:

    - the durable SQL ledger over the server's Supabase configuration (W35-08b `createDefaultSqlLedger`, built lazily at the first build, fail closed
      with SQL_LEDGER_NOT_CONFIGURED), and
    - the workspace policy-epoch reader (`createDefaultPolicyEpochReader`): the same configuration, the one reader function, NO cache (the authority
      compares the epoch at every unit and at completion; the epoch is read live every time).

  Nothing here reads the environment until the first call that needs it, and a missing configuration never becomes a default: the ledger throws, the
  reader answers null (= revoked).
*/

export function createDefaultPolicyEpochReader(options: {
  env?: Readonly<Record<string, string | undefined>>; request?: (path: string, init?: RequestInit) => Promise<Response>; cacheMs?: number;
} = {}): PolicyEpochReader {
  let inner: PolicyEpochReader | null = null;
  return async (workspaceKey) => {
    if (!inner) {
      const config = readSupabaseAdminConfig(options.env ?? process.env);
      if (!config) { console.error(JSON.stringify({ event: "policy_epoch_read_failed", reason: "not_configured" })); return null; }
      const request = options.request ?? ((path: string, init?: RequestInit) => supabaseAdminRequest(config, path, init));
      inner = createPolicyEpochReader({ client: createPostgrestRpcClient(request), cacheMs: options.cacheMs ?? 0 });
    }
    return inner(workspaceKey);
  };
}

let registered = false;
/** Idempotent: the first call registers, later calls do nothing (a second registration would drop the memoised config, `provideCompileLedgerDeps`). */
export function registerProductionCompileLedger(options: Parameters<typeof createDefaultPolicyEpochReader>[0] = {}): void {
  if (registered) return;
  registerSqlCompileLedgerDeps({ policyEpoch: createDefaultPolicyEpochReader(options) });
  registered = true;
}
