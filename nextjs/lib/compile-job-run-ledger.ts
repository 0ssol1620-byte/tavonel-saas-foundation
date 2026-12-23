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
    - A compile the compiler refused is closed only AFTER the store holds the failure, and as a discard at zero (the
      ledger refuses to accept a unit at zero): if the failure write is refused the unit stays open and the next tick's
      compile is charged in full.
    - The ledger is the single money authority; the worker keeps writing the store exactly as it always did.

  THE MODE, TAVONEL_COMPILE_LEDGER_MODE (owner decision 2026-12-01):
    off      (default; unset or empty) none of this runs, the worker is the original worker, byte for byte.
    shadow   the ledger is only READ and what enforce would have done is logged; the worker behaves as when off.
             For staging canaries: it never opens a unit, never charges, never refuses.
    enforce  only a job created from an approved plan (`job.approvedPlan`) is gated. Such a job the ledger does NOT know is
             refused (never run uncapped: it may be a creation that died between the enqueue and the bind, and the client's
             retry binds it); with no authority configured, or a ledger that cannot be read, it is not compiled and nothing is
             charged. Every other job (web UI and the other legacy lanes) runs as with the mode off: the ledger is never asked.
  Any other non-empty value is treated as enforce and says so once: a typo must never turn a money control off.

  What a unit costs. \`unitsPerDocument\` credits for each document of the run (the Workflow MCP quotes 10 per document).
  The ask is the whole approved scope (documents x unitsPerDocument); the charge is the documents the compile actually
  read. A compile that refuses is charged nothing.
*/

export const COMPILE_LEDGER_FLAG = "TAVONEL_COMPILE_LEDGER_MODE" as const;
export type CompileLedgerMode = "off" | "shadow" | "enforce";

const warnedValues = new Set<string>();
export function compileLedgerMode(): CompileLedgerMode {
  const value = (process.env[COMPILE_LEDGER_FLAG] ?? "").trim().toLowerCase();
  if (value === "" || value === "off") return "off";
  if (value === "shadow") return "shadow";
  if (value !== "enforce" && !warnedValues.has(value)) {
    warnedValues.add(value);
    console.error(JSON.stringify({ event: "compile_ledger_mode_unrecognised", value: value.slice(0, 32), treatedAs: "enforce" }));
  }
  return "enforce";
}
export const compileLedgerEnforced = (): boolean => compileLedgerMode() === "enforce";

/** A job the ledger does not know that has waited this long for its creation to be retried is failed, not kept for ever. */
export const UNBOUND_JOB_FAIL_MS = 30 * 60_000;
/** The settlement sweeper runs from the batch, at most this often. */
export const SWEEP_INTERVAL_MS = 5 * 60_000;

export type RunLedgerAuthority = Pick<JobAuthority, "beginUnit" | "completeUnit" | "recordCandidate" | "jobPhase" | "sweepOrphans">;
export type RunLedgerConfig = { authority: RunLedgerAuthority; unitsPerDocument: number };

let configured: RunLedgerConfig | null = null;
let lastSweepAt = 0;
/** Wire (or, with null, unwire) the ledger the worker reports to. The deployment calls this once at start-up. */
export function configureCompileRunLedger(config: RunLedgerConfig | null): void {
  if (config !== null && (!Number.isSafeInteger(config.unitsPerDocument) || config.unitsPerDocument < 1)) throw new Error("unitsPerDocument must be a positive integer");
  configured = config;
  lastSweepAt = 0;
}
export const compileRunLedgerConfigured = (): boolean => configured !== null;

export const runUnitId = (jobId: string): string => `run-${jobId}`;
const MANIFEST_DIGEST = /^sha256:[a-f0-9]{64}$/;

/** A ledger that throws (connection lost, contention) is "unavailable", for this job and this turn only. */
const LEDGER_DOWN = "LEDGER_UNAVAILABLE";
const transient = (code: string): boolean => code === "AUTHORITY_UNAVAILABLE" || code === LEDGER_DOWN;
export const isTransientLedgerCode = transient;
function logDown(where: string, error: unknown): void {
  console.error(JSON.stringify({ event: "compile_ledger_unavailable", where, message: error instanceof Error ? error.message.slice(0, 120) : "unknown" }));
}

export type RunGate =
  | { mode: "legacy" }
  /** `replayOf` is the candidate the ledger already holds for this job (a restart after it was recorded). */
  | { mode: "ledger"; jobId: string; unitId: string; config: RunLedgerConfig; replayOf: string | null }
  | { mode: "stop"; code: string; retryable: boolean };

type Phase = Awaited<ReturnType<RunLedgerAuthority["jobPhase"]>>;
async function phaseOf(config: RunLedgerConfig, jobId: string): Promise<Phase> {
  try { return await config.authority.jobPhase(jobId); } catch (error) { logDown("jobPhase", error); return { phase: "unavailable", candidateDigest: null }; }
}

export type PreflightStop = { code: string; retryable: boolean; unbound: boolean };

/**
 * Before anything is read, listed, leased or compiled: may this job run at all? Read-only toward the store. Shadow only
 * observes; enforce refuses a job the ledger does not know, cannot read, or has stopped. `null` means go on.
 */
export async function preflightRun(job: CompileJob): Promise<PreflightStop | null> {
  const mode = compileLedgerMode();
  if (mode === "off" || !job.approvedPlan) return null;
  const config = configured;
  if (mode === "shadow") {
    if (!config) { console.error(JSON.stringify({ event: "compile_ledger_shadow_unconfigured" })); return null; }
    const seen = await phaseOf(config, job.jobId);
    const enforceWould = seen.phase === "unknown" ? "refuse_unbound" : seen.phase === "unavailable" ? "wait_ledger_down" : seen.phase === "stopped" ? "refuse_stopped" : seen.phase === "candidate" ? "replay" : "run_under_cap";
    console.log(JSON.stringify({ event: "compile_ledger_shadow", jobId: job.jobId, phase: seen.phase, enforceWould }));
    return null;
  }
  if (!config) {
    console.error("compile ledger mode is enforce but no job authority is configured: the worker runs no compile", { jobId: job.jobId });
    return { code: "LEDGER_NOT_CONFIGURED", retryable: false, unbound: false };
  }
  const seen = await phaseOf(config, job.jobId);
  if (seen.phase === "unavailable") return { code: LEDGER_DOWN, retryable: true, unbound: false };
  if (seen.phase === "unknown") return { code: "LEDGER_JOB_UNBOUND", retryable: true, unbound: true };
  if (seen.phase === "stopped") return { code: "JOB_NOT_RUNNING", retryable: false, unbound: false };
  return null;
}

/** After the lease: the ledger decides (cap, hold, cancel, permission) and opens the unit. Never throws; a refusal is a stop gate. */
export async function openRunUnit(job: CompileJob): Promise<RunGate> {
  if (compileLedgerMode() !== "enforce" || !job.approvedPlan) return { mode: "legacy" };
  const config = configured;
  if (!config) return { mode: "stop", code: "LEDGER_NOT_CONFIGURED", retryable: false };
  const phase = await phaseOf(config, job.jobId);
  if (phase.phase === "unknown") return { mode: "stop", code: "LEDGER_JOB_UNBOUND", retryable: true };
  if (phase.phase === "unavailable") return { mode: "stop", code: LEDGER_DOWN, retryable: true };
  if (phase.phase === "stopped") return { mode: "stop", code: "JOB_NOT_RUNNING", retryable: false };
  const unitId = runUnitId(job.jobId);
  if (phase.phase === "candidate") return { mode: "ledger", jobId: job.jobId, unitId, config, replayOf: phase.candidateDigest };
  try {
    const begun = await config.authority.beginUnit({ jobId: job.jobId, unitId, maxUnits: job.documentIds.length * config.unitsPerDocument });
    // A unit that was already closed is a restart after its charge: the replay compiles again and is not charged again.
    if (begun.proceed || begun.code === "UNIT_ALREADY_CLOSED") return { mode: "ledger", jobId: job.jobId, unitId, config, replayOf: null };
    return { mode: "stop", code: begun.code, retryable: transient(begun.code) };
  } catch (error) {
    logDown("beginUnit", error);
    return { mode: "stop", code: LEDGER_DOWN, retryable: true };
  }
}

/**
 * After the compile: close the unit with what it cost. `accepted: false` means the result must be discarded (cancelled, held,
 * revoked, over the ask, or the ledger could not be reached). \`refused\` is for a compile that produced nothing: it is a discard
 * at zero and only valid once the store holds the failure.
 */
export async function closeRunUnit(gate: RunGate, result: { documents: number } | { refused: true }): Promise<{ accepted: boolean; code: string }> {
  if (gate.mode !== "ledger" || gate.replayOf !== null) return { accepted: true, code: "OK" };
  const actualUnits = "refused" in result ? 0 : result.documents * gate.config.unitsPerDocument;
  try { return await gate.config.authority.completeUnit({ jobId: gate.jobId, unitId: gate.unitId, actualUnits }); } catch (error) { logDown("completeUnit", error); return { accepted: false, code: LEDGER_DOWN }; }
}

/** Before the job moves to its finished state: the last permission check, the candidate, the settlement. */
export async function recordRunCandidate(gate: RunGate, manifestDigest: unknown): Promise<{ ok: boolean; code: string }> {
  if (gate.mode !== "ledger") return { ok: true, code: "OK" };
  if (typeof manifestDigest !== "string" || !MANIFEST_DIGEST.test(manifestDigest)) return { ok: false, code: "LEDGER_CANDIDATE_DIGEST_INVALID" };
  if (gate.replayOf !== null && gate.replayOf !== manifestDigest) return { ok: false, code: "CANDIDATE_DIGEST_CONFLICT" };
  try { return await gate.config.authority.recordCandidate({ jobId: gate.jobId, candidateDigest: manifestDigest }); } catch (error) { logDown("recordCandidate", error); return { ok: false, code: LEDGER_DOWN }; }
}

/** After the worker wrote a terminal failure: let the ledger learn it and settle (the reservation that was not spent is released). Never throws. */
export async function settleStoppedRun(gate: RunGate): Promise<void> {
  if (gate.mode !== "ledger") return;
  await phaseOf(gate.config, gate.jobId);
}

/** Housekeeping, at most once per SWEEP_INTERVAL_MS (the batch calls it in enforce only). Never throws. */
export async function sweepRunLedger(nowMs = Date.now()): Promise<Awaited<ReturnType<RunLedgerAuthority["sweepOrphans"]>> | null> {
  if (!configured || nowMs - lastSweepAt < SWEEP_INTERVAL_MS) return null;
  lastSweepAt = nowMs;
  try { return await configured.authority.sweepOrphans({ nowMs }); } catch (error) { logDown("sweepOrphans", error); return null; }
}
