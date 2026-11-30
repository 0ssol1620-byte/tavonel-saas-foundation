import type { CompileJob } from "./compile-job-store";
import type { JobAuthority } from "./compile-job-v35";

/*
  W35-08c: how the durable compile worker (`compile-job-worker.ts`) takes part in the W35-08 job ledger.

  A job created by `createJobFromApprovedPlan` is a real row in the compile store, and the legacy worker runs it. Until
  the worker told the ledger what it was about to do, the approved cost cap was bookkeeping: nothing stopped, counted or
  settled the compile. This module is that conversation, and nothing else:

    - ONE compile run of a job is ONE unit, `run-<jobId>`. It is opened before the compile (the cap, the hold, the cancel
      and the permission check are decided there, before any work), closed after it with the measured cost, and the
      candidate is recorded (with the last permission check) before the worker moves the job to its finished state.
    - A deferral (the reading is not finished) leaves the unit open and charges nothing; the next turn reuses it, so a
      retry never opens a second unit. A restart replays the same calls: the ledger answers a replayed open, close and
      candidate idempotently, so a unit is charged once however often the turn is redelivered.
    - The ledger is the single money authority; the worker keeps writing the store exactly as it always did.

  THE MODE. Off unless TAVONEL_COMPILE_LEDGER_MODE is exactly "enforce". Off, none of this runs: the worker is the legacy
  worker. On, a job the ledger does not know (a legacy job, created without an approval) still runs the legacy path; a
  job the ledger knows is gated; and with no authority configured the worker refuses to run anything (fail closed): a
  money cap that silently does not apply is worse than a job that waits.

  What a unit costs. `unitsPerDocument` credits for each document of the run (the Workflow MCP quotes 10 per document).
  The ask is the whole approved scope (documents x unitsPerDocument); the charge is the documents the compile actually
  read. A compile that refuses is charged nothing.
*/

export const COMPILE_LEDGER_FLAG = "TAVONEL_COMPILE_LEDGER_MODE" as const;
export const compileLedgerEnforced = (): boolean => process.env[COMPILE_LEDGER_FLAG] === "enforce";

export type RunLedgerAuthority = Pick<JobAuthority, "beginUnit" | "completeUnit" | "recordCandidate" | "jobPhase">;
export type RunLedgerConfig = { authority: RunLedgerAuthority; unitsPerDocument: number };

let configured: RunLedgerConfig | null = null;
/** Wire (or, with null, unwire) the ledger the worker reports to. The deployment calls this once at start-up. */
export function configureCompileRunLedger(config: RunLedgerConfig | null): void {
  if (config !== null && (!Number.isSafeInteger(config.unitsPerDocument) || config.unitsPerDocument < 1)) throw new Error("unitsPerDocument must be a positive integer");
  configured = config;
}
export const compileRunLedgerConfigured = (): boolean => configured !== null;

export const runUnitId = (jobId: string): string => `run-${jobId}`;
const MANIFEST_DIGEST = /^sha256:[a-f0-9]{64}$/;

export type RunGate =
  | { mode: "legacy" }
  /** `replayOf` is the candidate the ledger already holds for this job (a restart after it was recorded). */
  | { mode: "ledger"; jobId: string; unitId: string; config: RunLedgerConfig; replayOf: string | null }
  | { mode: "stop"; code: string; retryable: boolean };

/** Before the compile: is this job the ledger's, and may it run? Opens the unit. Never throws for a refusal. */
export async function openRunUnit(job: CompileJob): Promise<RunGate> {
  if (!compileLedgerEnforced()) return { mode: "legacy" };
  const config = configured;
  if (!config) return { mode: "stop", code: "LEDGER_NOT_CONFIGURED", retryable: false };
  const phase = await config.authority.jobPhase(job.jobId);
  if (phase.phase === "unknown") return { mode: "legacy" };
  if (phase.phase === "unavailable") return { mode: "stop", code: "AUTHORITY_UNAVAILABLE", retryable: true };
  if (phase.phase === "stopped") return { mode: "stop", code: "JOB_NOT_RUNNING", retryable: false };
  const unitId = runUnitId(job.jobId);
  if (phase.phase === "candidate") return { mode: "ledger", jobId: job.jobId, unitId, config, replayOf: phase.candidateDigest };
  const begun = await config.authority.beginUnit({ jobId: job.jobId, unitId, maxUnits: job.documentIds.length * config.unitsPerDocument });
  // A unit that was already closed is a restart after its charge: the replay compiles again and is not charged again.
  if (begun.proceed || begun.code === "UNIT_ALREADY_CLOSED") return { mode: "ledger", jobId: job.jobId, unitId, config, replayOf: null };
  return { mode: "stop", code: begun.code, retryable: begun.code === "AUTHORITY_UNAVAILABLE" };
}

/** After the compile: close the unit with what it cost. `accepted: false` means the result must be discarded (cancelled, held, revoked, over the ask). */
export async function closeRunUnit(gate: RunGate, result: { documents: number } | { refused: true }): Promise<{ accepted: boolean; code: string }> {
  if (gate.mode !== "ledger" || gate.replayOf !== null) return { accepted: true, code: "OK" };
  const actualUnits = "refused" in result ? 0 : result.documents * gate.config.unitsPerDocument;
  return gate.config.authority.completeUnit({ jobId: gate.jobId, unitId: gate.unitId, actualUnits });
}

/** Before the job moves to its finished state: the last permission check, the candidate, the settlement. */
export async function recordRunCandidate(gate: RunGate, manifestDigest: unknown): Promise<{ ok: boolean; code: string }> {
  if (gate.mode !== "ledger") return { ok: true, code: "OK" };
  if (typeof manifestDigest !== "string" || !MANIFEST_DIGEST.test(manifestDigest)) return { ok: false, code: "LEDGER_CANDIDATE_DIGEST_INVALID" };
  if (gate.replayOf !== null && gate.replayOf !== manifestDigest) return { ok: false, code: "CANDIDATE_DIGEST_CONFLICT" };
  return gate.config.authority.recordCandidate({ jobId: gate.jobId, candidateDigest: manifestDigest });
}

/** After the worker wrote a terminal failure: let the ledger learn it and settle (the reservation that was not spent is released). */
export async function settleStoppedRun(gate: RunGate): Promise<void> {
  if (gate.mode === "ledger") await gate.config.authority.jobPhase(gate.jobId);
}
