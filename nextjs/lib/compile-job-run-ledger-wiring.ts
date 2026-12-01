import { authorizeCompileJobSourceAccess } from "./compile-job-authority";
import { type AuthorityPort, type JobStorePort, type LedgerPort, createJobAuthority, defaultJobStorePort } from "./compile-job-v35";
import type { RunLedgerConfig } from "./compile-job-run-ledger";

/*
  W35-08c: assembling the job authority the compile worker reports to, from the pieces that exist.

  `assembleCompileRunLedger` is the in-lane, pure part: a LedgerPort, a policy-epoch reader, the deployed store port and the
  deployed source-access check go in, the worker's `RunLedgerConfig` comes out. Nothing here copies the SQL ledger: the
  LedgerPort is whatever W35-08b's `createSqlLedger` returns over its database adapter, handed in.

  `buildCompileRunLedgerConfig()` is what the cron route calls (only when the mode is not off). It memoises one config per
  cold start. Its production dependencies live in other lanes' scope and are NOT in this tree yet, so `loadProductionDeps`
  throws CompileLedgerWiringError naming exactly what is missing; the route logs it and the worker then compiles nothing
  (fail closed). See W35-08c_REQUEST_08b.md: when those two pieces exist, the body of `loadProductionDeps` is the only
  line that changes.
*/

/** The quote's unit per document: the Workflow MCP quotes documents x 10 (W35-03b WORKFLOW_UNITS_PER_DOCUMENT). A mismatch makes the quote and the charge disagree. */
export const COMPILE_UNITS_PER_DOCUMENT = 10;

export class CompileLedgerWiringError extends Error {
  constructor(readonly missing: readonly string[]) { super(`COMPILE_LEDGER_WIRING_INCOMPLETE: ${missing.join("; ")}`); }
}

export type WiringDeps = {
  /** The durable ledger (W35-08b `createSqlLedger(...)`). */
  ledger: LedgerPort;
  /** The workspace's current policy epoch, or null when it cannot be read. */
  policyEpoch: AuthorityPort["policyEpoch"];
  store?: JobStorePort;
  sourceAccess?: AuthorityPort["sourceAccess"];
  now?: () => number;
  unitsPerDocument?: number;
};

/** The deployed permission check as an AuthorityPort answer. An answer that is neither yes nor no is "unavailable", never "allow". */
export const sourceAccessFromDatabase: AuthorityPort["sourceAccess"] = async (ctx) => {
  // The database check judges a job that exists (it derives actor, scope and sources from the job row): before a job exists there is nothing to ask.
  if (ctx.jobId === null) return "unavailable";
  const result = await authorizeCompileJobSourceAccess({ jobId: ctx.jobId, workspaceKey: ctx.workspaceKey, documentIds: ctx.documentIds, phase: ctx.phase });
  if (result.ok) return "allow";
  return result.code === "COMPILE_JOB_AUTHORITY_DENIED" ? "deny" : "unavailable";
};

export function assembleCompileRunLedger(deps: WiringDeps): RunLedgerConfig {
  const unitsPerDocument = deps.unitsPerDocument ?? COMPILE_UNITS_PER_DOCUMENT;
  const authority = createJobAuthority({
    ledger: deps.ledger,
    store: deps.store ?? defaultJobStorePort,
    authority: { policyEpoch: deps.policyEpoch, sourceAccess: deps.sourceAccess ?? sourceAccessFromDatabase },
    now: deps.now,
  });
  return { authority, unitsPerDocument };
}

/**
 * The production dependencies. NOT AVAILABLE in this tree: the SQL ledger's database adapter belongs to W35-08b and the
 * workspace policy-epoch reader to the policy owner. Replace this body with their two imports once they exist.
 */
async function missingProductionDeps(): Promise<WiringDeps> {
  throw new CompileLedgerWiringError([
    "ledger: W35-08b createSqlLedger over a Supabase rpc adapter (exports not present in this branch)",
    "policyEpoch: a reader of the workspace policy epoch (no such reader exists in this repository)",
  ]);
}
let loadProductionDeps: () => Promise<WiringDeps> = missingProductionDeps;
/** The hook for the module that owns the production pieces (SQL ledger adapter, policy-epoch reader): register a loader once, no edit here. null restores "missing". */
export function provideCompileLedgerDeps(loader: (() => Promise<WiringDeps>) | null): void {
  loadProductionDeps = loader ?? missingProductionDeps;
  built = null;
}

let built: Promise<RunLedgerConfig> | null = null;
/** One config per cold start. A failed build is not remembered: the next tick tries again. */
export async function buildCompileRunLedgerConfig(deps?: WiringDeps): Promise<RunLedgerConfig> {
  if (deps) return assembleCompileRunLedger(deps);
  built ??= loadProductionDeps().then(assembleCompileRunLedger);
  try { return await built; } catch (error) { built = null; throw error; }
}
