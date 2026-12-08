/*
  W36-11 — the durable sequence a job's progress stream resumes from.

  `foundation_compile_job_events` is append-only and its `event_sequence` is the number the SSE route echoes
  as `Last-Event-ID`. The Workflow MCP's `get_job` answers with the highest one, so a caller can tell "nothing
  new" from "never read" and resume from a cursor it was given rather than one it made up.

  The read lives here, not in lib/compile-job-store.ts, so this work order does not widen the compile job
  store's public surface (and its owner) for one query. It is the same table and the same columns; the store
  itself is unchanged.
*/

import { readSupabaseAdminConfig, supabaseAdminRequest } from "../supabase-admin";

const WORKSPACE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const JOB_ID = /^cjob-[a-f0-9]{32}$/;

export type SequenceResult = { ok: true; sequence: number } | { ok: false; code: "UNREADABLE" };

/**
 * The highest `event_sequence` for one job, or 0 when the ledger holds no row for it.
 *
 * A store that is not configured, refuses, or answers a value that is not a count is UNREADABLE — never 0.
 * The caller must not report a job whose progress it could not read as a job with no progress.
 */
export async function readLatestCompileJobSequence(workspaceKey: string, jobId: string): Promise<SequenceResult> {
  if (!WORKSPACE.test(workspaceKey) || !JOB_ID.test(jobId)) return { ok: false, code: "UNREADABLE" };
  const config = readSupabaseAdminConfig();
  if (!config) return { ok: false, code: "UNREADABLE" };
  const query = new URLSearchParams({
    job_id: `eq.${jobId}`, workspace_key: `eq.${workspaceKey}`, order: "event_sequence.desc", limit: "1", select: "event_sequence",
  });
  let response: Response;
  try {
    response = await supabaseAdminRequest(config, `/rest/v1/foundation_compile_job_events?${query}`);
  } catch {
    return { ok: false, code: "UNREADABLE" };
  }
  if (!response.ok) return { ok: false, code: "UNREADABLE" };
  const rows = await response.json().catch(() => null) as Array<Record<string, unknown>> | null;
  if (!Array.isArray(rows)) return { ok: false, code: "UNREADABLE" };
  const highest = rows[0]?.event_sequence;
  if (highest === undefined) return { ok: true, sequence: 0 };
  if (typeof highest !== "number" || !Number.isSafeInteger(highest) || highest < 0) return { ok: false, code: "UNREADABLE" };
  return { ok: true, sequence: highest };
}
