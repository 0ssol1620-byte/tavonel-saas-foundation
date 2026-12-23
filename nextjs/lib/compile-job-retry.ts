/*
  Which failed compiles may be tried again, and how many times.

  A compile that failed because the runtime timed out or the artifact could not be stored
  is not a verdict on the documents: nothing about the input changed, and the next attempt
  costs the customer nothing the first one did not already spend. A compile that failed
  because a document is defective, the runtime rejected the request, or the output was too
  large will fail the same way a second time, and retrying it would only burn the worker's
  ticks and the customer's patience.

  Two callers share this file because they must agree on the boundary. The worker retries a
  transient failure on its own, up to MAX_COMPILE_JOB_RETRIES times, and the manual endpoint
  retries a failed job the customer asks about -- including the failures the worker never
  retried on its own (a reading that was not ready yet, a release gate that was not there,
  an expired blocked decision). If the two lists drifted, a job the panel offered to retry
  would be refused by the route, or a job the route accepted would never have been retried
  automatically.
*/

/**
 * How many times the worker retries a transient Core failure on its own. Three retries is
 * four attempts in total, which at the five-minute lease pace is a twenty-minute worst case
 * before the job settles failed and the dead letter pages -- long enough for a cold runtime
 * to recover, short enough that a customer waiting on a compile is not left guessing.
 */
export const MAX_COMPILE_JOB_RETRIES = 3;

/**
 * The ledger reason every automatic Core retry is recorded under. One reason for all
 * transient codes, so the bound is on the compile, not on the code: a job alternating
 * between a timeout and an unavailable runtime is one failing compile, not two fresh ones.
 * The code that caused each attempt rides in the deferral's detail, not in the reason.
 */
export const COMPILE_CORE_RETRY_REASON = "COMPILE_CORE_RETRY";

/**
 * A Core failure the worker retries on its own, without asking the customer.
 *
 * CORE_V2_TIMEOUT and CORE_V2_UNAVAILABLE are the runtime not answering; a 5xx answer is
 * the runtime failing on its side; PUT_FAILED is the artifact write failing after the Core
 * call succeeded. All four say nothing about the documents. A 4xx answer is the runtime
 * refusing the request as written, and CORE_V2_REJECTED / CORE_V2_RECEIPT_INVALID are the
 * runtime refusing the result -- retrying either would send the same request and get the
 * same refusal.
 */
export function isTransientCoreCompileFailure(code: string): boolean {
  return code === "CORE_V2_TIMEOUT"
    || code === "CORE_V2_UNAVAILABLE"
    || code === "PUT_FAILED"
    || /^CORE_V2_HTTP_5\d\d$/.test(code);
}

/**
 * Failures the manual retry endpoint accepts, as a superset of the automatic ones.
 *
 * The worker never retried these on its own because they are not Core failures: a reading
 * that was not ready yet, a source whose version moved, an OCR result that could not be
 * fetched, a release gate that was not in the store, a listing that disagreed with the
 * worker's count, or a blocked decision whose seven days ran out. Each one is a condition
 * that can change between the failure and the retry, which is what makes the retry worth
 * asking for. A defective document, a rejected compile, an output too large to store, a
 * budget signal, or an ambiguous source version is not in this set: no retry changes it.
 */
const MANUAL_RETRY_CODES: ReadonlySet<string> = new Set([
  "OCR_NOT_READY",
  "SOURCE_VERSION_CHANGED",
  "OCR_RESULT_UNREADABLE",
  "SCOPED_RELEASE_NOT_FOUND",
  "SCOPED_GATE_STORE_FAILED",
  "READING_LISTING_DISAGREEMENT",
  "BLOCKED_DECISION_EXPIRED",
]);

export function isRetryableCompileFailure(code: string): boolean {
  return isTransientCoreCompileFailure(code) || MANUAL_RETRY_CODES.has(code);
}

/**
 * What the panel may offer for a settled job, read from the server's job row. It applies the same
 * refusals as `POST /api/compile-jobs/[jobId]/retry`: only a failed job with a retryable code, never
 * a corpus part or a global-collection job (`grouped`), and after an expired blocked decision only the
 * sources that were read (`readable_only`). Null means no retry. A cancelled job is refused by the route.
 */
export type CompileRetryOffer = "all" | "readable_only" | "grouped";

export function compileRetryOffer(job: {
  state: string;
  errorCode: string | null;
  corpusId: string | null;
  compilationMode?: string;
  documentIds: readonly string[];
  blocked: readonly { documentId: string }[];
}): CompileRetryOffer | null {
  if (job.state !== "failed" || !job.errorCode || !isRetryableCompileFailure(job.errorCode)) return null;
  if (job.corpusId !== null || job.compilationMode === "global_collection") return "grouped";
  if (job.errorCode !== "BLOCKED_DECISION_EXPIRED") return job.documentIds.length > 0 ? "all" : null;
  const blocked = new Set(job.blocked.map((entry) => entry.documentId));
  return job.documentIds.some((id) => !blocked.has(id)) ? "readable_only" : null;
}
