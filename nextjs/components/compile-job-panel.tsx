"use client";

import type { BlockerResolution, CompileBlocker, CompileState } from "@/lib/compile-job-store";
import type { CorpusProgress } from "@/lib/corpus-batching";
import type { CompileSizeLimit } from "@/lib/compile-job-client";
import { CompileSourceStages } from "@/components/compile-source-stages";
import type { CompileRetryOffer } from "@/lib/compile-job-retry";
import { blockedPanelCopy, failureSentence, isSizeLimitFailure, retryPanelCopy, REUPLOAD_ONLY_BLOCKER_REASONS, sizeLimitFailureCopy, type PageLocale } from "@/lib/workspace-failure-copy";

/*
  What the server is doing with a compile, and what the customer is allowed to do about it.

  This panel replaces a sentence. The old workspace reported progress in `notice` -- one line
  of prose, rewritten on every poll -- which worked while the browser owned the run and stopped
  making sense the moment it did not. A compile now outlives the tab, so the tab needs a view
  of something it is not driving: where the job is, how much of it has been read, what is stuck
  and who has to decide.

  It states the durable fact plainly, because that is the reassurance that matters here:
  closing the page does not stop the compile.
*/

export type CompileJobView = {
  jobId: string;
  state: CompileState;
  documentsTotal: number;
  documentsReady: number;
  blocked: CompileBlocker[];
  blockedResolution: BlockerResolution | null;
  errorCode: string | null;
  collectionId: string | null;
  /* Set when this job is one part of a corpus compile (migration 0040). */
  corpusId?: string | null;
  batchIndex?: number | null;
  /* The size refusal behind a JSON_TOO_LARGE / CORE_OUTPUT_TOO_LARGE, from the job's events. */
  sizeLimit?: CompileSizeLimit | null;
  /* The set this tab submitted, when it submitted it: a size refusal is not retried on the same set. */
  documentIds?: readonly string[];
  /* Set from the server's job row once a job has failed (`compileRetryOffer`). */
  retryOffer?: CompileRetryOffer | null;
};

const formatCount = (value: number) => value.toLocaleString("en-US");

/*
  One line per state, in the customer's terms.

  `sanitizing` is here even though the worker never claims it, because the upload path can:
  the vocabulary is the product's, not one component's view of it.
*/
const STATE_COPY: Record<CompileState, string> = {
  draft: "Not started.",
  preflight: "Checking the selection.",
  awaiting_confirmation: "Waiting for you to confirm.",
  uploading: "Waiting for every file to arrive.",
  sanitizing: "Preparing sources safely.",
  reading: "Reading the sources.",
  structuring: "Structuring what was read.",
  resolving: "Resolving entities across documents.",
  building_world: "Building the World.",
  review_required: "A review package is ready for a person to inspect.",
  ready: "Compilation finished.",
  failed: "This compile stopped.",
  cancelled: "Cancelled.",
};

const BLOCKER_COPY: Record<string, string> = {
  DOCUMENT_NEVER_ARRIVED: "never finished uploading",
  READING_DID_NOT_FINISH: "did not finish being read",
  READING_NEEDS_OPERATOR_REVIEW: "needs operator review before it can be read",
  NATIVE_TEXT_COMPILE_UNSUPPORTED: "is a text file, which cannot be compiled yet",
  NATIVE_TEXT_SOURCE_UNQUALIFIED: "is a text file that could not be read for compiling",
};

const SETTLED: readonly CompileState[] = ["ready", "failed", "cancelled"];

/*
  A corpus is a run of several compiles, and the panel says so above the part it is showing.

  Deliberately not a second progress bar for the whole corpus. The bar below tracks the part
  the customer is looking at, and averaging eleven parts into one number would hide the thing
  they actually need -- which part is stuck, and on what.
*/
const CORPUS_COPY: Record<CorpusProgress["state"], string> = {
  running: "compiling",
  ready: "all parts compiled",
  partial: "some parts did not compile",
  failed: "no part compiled",
  /*
    Not a failure of a part, but of the run: a position the corpus declares has no row at all,
    so nothing is compiling it and nothing will report on it. Said here because this line is
    where a customer meets the state of the whole run.
  */
  incomplete: "parts of this run are missing and are not compiling",
};

export function CompileJobPanel({
  job,
  corpus,
  names,
  busy,
  onResolve,
  onCancel,
  onRetry,
  onOpenPart,
  locale = "en",
}: {
  job: CompileJobView;
  /** The page's language (`pageLocale()`), never the browser's: the size and blocked copy follow it. */
  locale?: PageLocale;
  corpus?: (CorpusProgress & { parts: Array<{ jobId: string; batchIndex: number | null; state: CompileState }> }) | null;
  names?: Record<string, string>;
  busy?: boolean;
  onResolve: (resolution: BlockerResolution) => void;
  onCancel: () => void;
  onRetry?: () => void;
  onOpenPart?: (jobId: string) => void;
}) {
  const knownState = Object.prototype.hasOwnProperty.call(STATE_COPY, job.state);
  const settled = !knownState || SETTLED.includes(job.state);
  const awaitingReview = job.state === "review_required";
  const undecided = job.blocked.length > 0 && !job.blockedResolution && !settled;
  const security = job.blocked.filter((entry) => entry.kind === "security");
  const clean = Math.max(0, job.documentsTotal - job.blocked.length);
  const sizeCopy = sizeLimitFailureCopy(locale);
  const blockedCopy = blockedPanelCopy(locale);
  const retryCopy = retryPanelCopy(locale);
  const retryOffer = job.state === "failed" ? job.retryOffer : null;
  /*
    F1 (2026-11-09): `retry_eligible` clears the blockers and the worker looks again, which helps a
    file that was late. A file the reader sent to operator review has an immutable review result,
    so the same blocker comes straight back. Retry is offered only when some file can change.
  */
  const reuploadOnly = job.blocked.filter((entry) => REUPLOAD_ONLY_BLOCKER_REASONS.includes(entry.reason));
  const retryable = job.blocked.some((entry) => entry.kind !== "security" && !REUPLOAD_ONLY_BLOCKER_REASONS.includes(entry.reason));

  return (
    <section className="workspace-compile-job" aria-labelledby="workspace-compile-job-title" data-state={job.state}>
      <p className="eyebrow">{corpus ? `Part ${(job.batchIndex ?? 0) + 1} of ${corpus.batchCount}` : "Compile"}</p>
      <h2 id="workspace-compile-job-title">{!knownState ? "Run state unavailable." : undecided ? blockedCopy.title : STATE_COPY[job.state]}</h2>
      {corpus ? (
        <>
          <p className="fine">
            {corpus.documentsTotal} sources in {corpus.batchCount} parts, {CORPUS_COPY[corpus.state]} ·
            {" "}{corpus.partsReady} ready{corpus.partsFailed > 0 ? `, ${corpus.partsFailed} stopped` : ""}
          </p>
          {/*
            Said in the interface, not only in the code.

            A run of a hundred and twenty-eight sources produces eleven Worlds. Every screen
            here calls them parts, which is accurate and is also exactly the word a customer
            will read as "pieces of one thing". Deciding that an object in part three and an
            object in part seven are the same object is identity resolution with a calibration
            requirement, and it does not exist -- so the parts are not merged, and the customer
            is told that in the place where they would otherwise assume it.
          */}
          <p className="fine">
            {corpus.batchCount} separate Worlds, one per part. They are not merged: an object in
            one part is not matched against an object in another.
          </p>
          {/*
            Each part is its own World and its own state machine, so each is its own control.
            Rolling them into one status would make "part 7 needs a decision" invisible.
          */}
          <ol className="workspace-corpus-parts">
            {corpus.parts.map((part) => (
              <li key={part.jobId}>
                <button
                  type="button"
                  data-state={part.state}
                  aria-pressed={part.jobId === job.jobId}
                  onClick={() => onOpenPart?.(part.jobId)}
                >
                  {(part.batchIndex ?? 0) + 1}
                </button>
              </li>
            ))}
          </ol>
        </>
      ) : null}
      <p className="fine">{job.documentsReady} of {job.documentsTotal} read</p>
      <CompileSourceStages jobId={job.jobId} state={job.state} names={names} blockedIds={job.blocked.map((entry) => entry.documentId)} />
      {job.errorCode && isSizeLimitFailure(job.errorCode) ? (
        /*
          A size refusal is deterministic: the generic "our servers could not complete this" line
          invited a retry that recompiles the same output and fails the same way (REVIEW-PR192-R1
          MAJOR-2). The sentence carries no numbers; what was measured is shown beneath it.
        */
        <div className="workspace-compile-job-size" role="alert">
          <p className="fine workspace-preflight-blocked">{sizeCopy.sentence}</p>
          {job.sizeLimit ? (
            <dl className="fine" data-sensitive="content">
              {job.sizeLimit.bytes !== null || job.sizeLimit.bound !== null ? (
                <>
                  <dt>{sizeCopy.measured}</dt>
                  <dd>
                    {job.sizeLimit.bytes !== null
                      ? `${formatCount(job.sizeLimit.bytes)}${job.sizeLimit.bound !== null ? ` / ${formatCount(job.sizeLimit.bound)}` : ""} bytes`
                      : job.sizeLimit.bound !== null ? sizeCopy.exceeded(formatCount(job.sizeLimit.bound)) : null}
                  </dd>
                </>
              ) : null}
              {job.sizeLimit.largestPackageFiles.length > 0 ? (
                <>
                  <dt>{sizeCopy.largest}</dt>
                  {job.sizeLimit.largestPackageFiles.map((file, index) => (
                    <dd key={index}><code>{file.path}</code> {formatCount(file.sizeBytes)} bytes</dd>
                  ))}
                </>
              ) : null}
              {/* Counts are said in words; a key with no word is internal and is not printed (founder 2026-11-10). */}
              {Object.keys(job.sizeLimit.counts).some((name) => Object.hasOwn(sizeCopy.countLabels, name)) ? (
                <>
                  <dt>{sizeCopy.counts}</dt>
                  <dd>{Object.entries(job.sizeLimit.counts).filter(([name]) => Object.hasOwn(sizeCopy.countLabels, name))
                    .map(([name, value]) => `${sizeCopy.countLabels[name]} ${formatCount(value)}`).join(" · ")}</dd>
                </>
              ) : null}
            </dl>
          ) : null}
          <p className="fine">Reference {job.errorCode} · {job.jobId}</p>
        </div>
      ) : job.errorCode ? <p className="fine workspace-preflight-blocked" role="alert">{failureSentence(job.errorCode, 500)}</p> : null}
      {/*
        The sentence this whole change exists to make true. It is worth saying out loud, in the
        place where somebody is deciding whether they can close the laptop.
      */}
      {!knownState ? (
        <p className="fine" role="status">The server returned an unrecognized run state. Refresh the run details before taking another action.</p>
      ) : job.state === "ready" ? (
        <p className="fine">Completion does not activate knowledge for AI use. Inspect the result and its activation state before using it.</p>
      ) : awaitingReview ? (
        <p className="fine">Processing has paused for your review. Inspect the evidence package and its review reasons before deciding what to do next.</p>
      ) : settled ? null : (
        <p className="fine">This runs on our servers. You can close this page and come back to it.</p>
      )}
      {awaitingReview && job.collectionId && /^collection-[a-f0-9]{32}$/.test(job.collectionId) ? (
        <div className="workspace-intake-actions">
          <a className="btn" href={`/workspace?collection=${encodeURIComponent(job.collectionId)}`}>Review evidence package</a>
        </div>
      ) : null}
      {job.state === "ready" && job.collectionId && /^collection-[a-f0-9]{32}$/.test(job.collectionId) ? (
        <div className="workspace-intake-actions">
          <a className="btn" href={`/workspace?collection=${encodeURIComponent(job.collectionId)}`}>Inspect compiled result</a>
          {/* FUNNEL-SIGNED-IN #4: the activation form sat behind Home, Review and a scroll. */}
          <a href={`/workspace/review?collection=${encodeURIComponent(job.collectionId)}#activate`}>Review and activate</a>
        </div>
      ) : null}
      <progress
        className="workspace-compile-job-progress"
        max={job.documentsTotal}
        value={job.documentsReady}
        aria-label={`${job.documentsReady} of ${job.documentsTotal} sources read`}
      />

      {job.blocked.length > 0 ? (
        <div className="workspace-compile-job-blocked" role="group" aria-label="Sources that could not be read">
          <p className="fine">
            {job.blocked.length} of {job.documentsTotal} could not be read.
          </p>
          <ul>
            {job.blocked.map((entry) => (
              <li key={entry.documentId}>
                <strong>{names?.[entry.documentId] ?? entry.documentId}</strong>
                {" "}
                {BLOCKER_COPY[entry.reason] ?? entry.reason.toLowerCase().replace(/_/g, " ")}
                {entry.kind === "security" ? <em> · stopped by a safety check</em> : null}
              </li>
            ))}
          </ul>
          {undecided ? (
            <>
              {/*
                Four offers, and nothing happens until one is chosen. A worker that compiled
                the readable ones by itself would hand back a World quietly missing documents
                the customer still believes are in it.
              */}
              <div className="workspace-intake-actions">
                <button
                  type="button"
                  disabled={busy || security.length > 0}
                  onClick={() => onResolve("continue")}
                >
                  Continue with {clean}
                </button>
                <button type="button" disabled={busy} onClick={() => onResolve("remove_blocked")}>
                  Remove the {job.blocked.length} blocked
                </button>
                <button
                  type="button"
                  disabled={busy || !retryable}
                  onClick={() => onResolve("retry_eligible")}
                >
                  Retry what can be retried
                </button>
                <button type="button" disabled={busy} onClick={onCancel}>Cancel</button>
              </div>
              {reuploadOnly.length > 0 ? <p className="fine" role="note">{blockedCopy.reupload(reuploadOnly.length)}</p> : null}
              <p className="fine">{blockedCopy.expiry}</p>
              {security.length > 0 ? (
                <p className="fine workspace-preflight-blocked" role="alert">
                  {security.length === 1 ? "One file was" : `${security.length} files were`} stopped by a safety
                  check. Continuing past {security.length === 1 ? "it" : "them"} is not a one-click choice — remove
                  {security.length === 1 ? " it" : " them"} from this compile explicitly, or cancel.
                </p>
              ) : null}
            </>
          ) : null}
        </div>
      ) : null}

      {retryOffer === "grouped" ? <p className="fine" role="note">{retryCopy.grouped}</p> : null}
      {onRetry && (retryOffer === "all" || retryOffer === "readable_only") ? (
        <>
          {retryOffer === "readable_only" ? <p className="fine" role="note">{retryCopy.readableOnly}</p> : null}
          <div className="workspace-intake-actions">
            <button type="button" disabled={busy} onClick={onRetry}>{retryCopy.action}</button>
          </div>
        </>
      ) : null}

      {!settled && !undecided ? (
        <div className="workspace-intake-actions">
          <button type="button" disabled={busy} onClick={onCancel}>Cancel this compile</button>
        </div>
      ) : null}
    </section>
  );
}
