"use client";

import { useEffect, useMemo, useState } from "react";
import type { PipelineRow } from "@/lib/pipeline";
import type { OcrProgress } from "@/lib/ocr-progress";
import ReadingView from "./reading-view";
import SourceReprocessControl, { type ReprocessStartedBody } from "./source-reprocess-control";
import SourceDeleteControl from "./source-delete-control";
import { displayName, documentReference, type DocumentNames } from "@/lib/document-names";
import { trackFunnel } from "@/lib/funnel-events";
// The rejection sentence names the formats the server actually accepts, so it cannot fall
// behind the whitelist that produced the rejection. Both come from the Capability Manifest.
import { acceptedFormatSentence } from "@/lib/qualified-input";
import { PIPELINE_STAGES } from "@/lib/pipeline-vocabulary";
import { failureSentence } from "@/lib/workspace-failure-copy";
import { countNoun } from "@/lib/plural";
import type { BlockerResolution, CompileBlocker } from "@/lib/compile-job-store";
import { censusLine, censusOf, deriveFileStates, heldReasons, reconciles, type CensusBucket, type NextAction } from "@/lib/file-states";
// One UTC face for every device, so the time in a support conversation is the time on the screen.
import { formatTimestamp } from "@/lib/format";

type Filter = "all" | "attention" | "processing" | "ready" | "failed";
type CustomerDataAccess = "checking" | "open" | "closed" | "unavailable";
/*
  "Ready for compilation" is a resting state, not a running one.

  `compileStage` in `lib/pipeline.ts` marks the COMPILE stage `active` for every source that
  finished reading and has not been compiled yet — its detail is literally "ready for
  compilation" — so counting all four stages filed a finished source under Processing while
  `statusLabel` two lines down was already calling the same row "Ready to compile". The Ready
  bucket could not reach it and the Processing count was the number of sources plus the number
  waiting to be chosen. `17b3883` made this correction for the workspace's own state hero
  (`stages.slice(0, 3)` in app/workspace/page.tsx); the board is the sibling it missed.
*/
function statusOf(row: PipelineRow): Exclude<Filter, "all"> { if (row.stages.some((stage) => stage.state === "failed")) return "failed"; if (row.needsPerson) return "attention"; if (row.transfer || row.stages.slice(0, 3).some((stage) => stage.state === "active")) return "processing"; return "ready"; }
function compileAvailabilityLabel(access: CustomerDataAccess): string {
  if (access === "open") return "Ready to compile";
  if (access === "closed") return "Source ready";
  return access === "checking" ? "Checking access" : "Access unavailable";
}
function statusLabel(row: PipelineRow, reading: Record<string, OcrProgress>, access: CustomerDataAccess): string { const status = statusOf(row); if (status === "attention") return "Needs review"; if (status === "failed") return "Failed"; if (row.transfer) return "Uploading"; if (row.stages[2].state === "active") return reading[row.id]?.pagesRead ? `Reading page ${reading[row.id].pagesRead}` : "Reading"; if (row.stages[1].state === "active") return "Preparing"; if (row.stages[3].state === "active") return compileAvailabilityLabel(access); if (row.stages[3].state === "done") return "Compiled"; return status === "processing" ? "Processing" : "Ready"; }
/* Which chapter this source is in. The board's four internal stage keys collapse onto the
   four the rest of the product says out loud. */
function stageLabel(row: PipelineRow): string {
  if (row.stages[3].state === "done") return PIPELINE_STAGES[3].label;
  if (row.stages[3].state === "active" || row.stages[3].state === "held") return PIPELINE_STAGES[2].label;
  if (row.stages[2].state === "active" || row.stages[2].state === "done") return PIPELINE_STAGES[1].label;
  return PIPELINE_STAGES[0].label;
}

/* The data attributes keep one bucket each; the visible line is `censusLine`, the same numbers Home reads. */
const CENSUS_PARTS: ReadonlyArray<readonly [CensusBucket, string]> = [
  ["pending", "ready to compile"],
  ["processing", "processing"],
  ["verified_pending_publish", "compiled, awaiting activation"],
  ["accepted", "active"],
  ["held", "need review"],
  ["excluded", "excluded"],
];
const NEXT_ACTION_WORD: Record<NextAction, string> = { retry: "Retry", reconnect: "Reconnect", "re-upload": "Re-upload", review: "Review", exclude: "Exclude", compile: "Compile", none: "" };

function failureCopy(detail: string) {
  /*
    The size refusals are the sentences `lib/workspace-failure-copy` already owns.

    The board printed its own copy of them, and both numbers in it had gone stale: "250 MB
    direct-upload limit" is a limit the route stopped issuing (it admits the deployment's ceiling
    now, and names it), and "files up to 50 MB" for a free evaluation is bounded by that same
    ceiling, ten times lower. One module, one sentence, and the number cannot disagree with what
    the upload refused.
  */
  if (detail.includes("TRIAL_FILE_TOO_LARGE")) return failureSentence("TRIAL_FILE_TOO_LARGE", 413);
  if (detail.includes("SOURCE_EXCEEDS_PROCESSING_CEILING") || detail.includes("FILE_TOO_LARGE")) return failureSentence("SOURCE_EXCEEDS_PROCESSING_CEILING", 413);
  if (detail.includes("UNQUALIFIED_MIME")) return `This file type is not supported yet. Use ${acceptedFormatSentence}.`;
  if (detail.includes("FILENAME_MIME_MISMATCH")) return "The file extension and detected browser type disagree. Export the source again with its correct format and retry.";
  if (detail.includes("TRIAL_ARCHIVE_NOT_INCLUDED")) return "ZIP archives are not included in Free Evaluation. Upload the files directly or use a paid plan.";
  if (detail.includes("UNQUALIFIED_INPUT")) return "This source was rejected by the previous intake contract. Re-add it now; the direct-upload ceiling has been raised.";
  if (detail.includes("INTAKE_RATE_LIMITED")) return "Too many source bytes arrived at once. Wait a minute and retry; already accepted sources are safe.";
  if (detail.includes("INTAKE_DAILY_QUOTA_EXCEEDED")) return "This workspace reached its 24-hour direct-upload safety bound. Connect a source system or retry after the window resets.";
  return detail || "The source stopped before processing completed.";
}

/*
  BQ-093: the board is the only list of sources on Knowledge, so "include this in the next
  candidate" lives on the row it applies to rather than in a second card that reprinted every
  name. The board does not decide which rows are eligible -- the page passes the ids it read
  from the document list, so eligibility and the compile call cannot drift apart.
*/
export default function PipelineBoard({ rows, reading = {}, names = {}, onDismiss, selectableIds, selectedIds, onToggleSelected, customerDataAccess, noComputeAccess = false, compiledWorldActive = false, blocked, blockedResolution, sourceAction, deleteAction, replaceAction, focusId }: {
  rows: PipelineRow[];
  reading?: Record<string, OcrProgress>;
  names?: DocumentNames;
  onDismiss?: () => void;
  selectableIds?: readonly string[];
  selectedIds?: readonly string[];
  onToggleSelected?: (documentId: string) => void;
  customerDataAccess: CustomerDataAccess;
  noComputeAccess?: boolean;
  compiledWorldActive?: boolean;
  blocked?: CompileBlocker[];
  blockedResolution?: BlockerResolution | null;
  /* W-E2E-11: the person's re-run and recovery of an open source. Absent, the row shows no such control. */
  sourceAction?: { token: () => Promise<string | null>; onStarted: (started: ReprocessStartedBody) => void };
  /* Deletion of an open uploaded source. The page names the ids that may be deleted; absent, no row shows the control. */
  deleteAction?: { ids: readonly string[]; token: () => Promise<string | null>; onDeleted: (documentId: string, message: string) => void };
  /* "Upload new version" on an open uploaded source: the page picks the file and states what it replaces. */
  replaceAction?: { ids: readonly string[]; busy: boolean; onReplace: (documentId: string) => void };
  /* A source the page was opened for (/workspace/sources?source=<id>, the link an agent gives): its row is shown open. */
  focusId?: string | null;
}) {
  const firstFailed = rows.find((row) => statusOf(row) === "failed") ?? null;
  const selectable = new Set(selectableIds ?? []);
  const selected = new Set(selectedIds ?? []);
  const [filter, setFilter] = useState<Filter>(() => firstFailed ? "failed" : "attention");
  const [query, setQuery] = useState("");
  const [visibleCount, setVisibleCount] = useState(12);
  const [expandedId, setExpandedId] = useState<string | null>(() => firstFailed?.id ?? rows.find((row) => row.stages[2].state === "active")?.id ?? null);
  const counts = useMemo(() => ({ all: rows.length, attention: rows.filter((row) => statusOf(row) === "attention").length, processing: rows.filter((row) => statusOf(row) === "processing").length, ready: rows.filter((row) => statusOf(row) === "ready").length, failed: rows.filter((row) => statusOf(row) === "failed").length }), [rows]);
  // A census that does not add up, or a row no V30 state fits, prints nothing rather than a wrong sum.
  const fileStates = useMemo(() => {
    try {
      const derived = deriveFileStates(rows, { compiledWorldActive, blocked, blockedResolution });
      const census = censusOf(derived);
      if (reconciles(census)) return { byId: new Map(derived.map((item) => [item.id, item])), census, held: heldReasons(derived) };
      console.error("PipelineBoard: file-state census does not reconcile; line not shown.");
    } catch (error) {
      console.error("PipelineBoard: file states unavailable; line not shown.", error);
    }
    return null;
  }, [rows, compiledWorldActive, blocked, blockedResolution]);
  useEffect(() => {
    if (!focusId) return;
    const index = rows.findIndex((row) => row.id.toLowerCase() === focusId.toLowerCase());
    if (index < 0) return;
    setFilter("all");
    setExpandedId(rows[index]!.id);
    setVisibleCount((count) => Math.max(count, index + 1));
    // After the open row is in the document; no animation, so reduced motion has nothing to disable.
    window.requestAnimationFrame(() => document.querySelector(`[data-document-id="${rows[index]!.id}"]`)?.scrollIntoView({ block: "center" }));
  // The row is opened when the id or the set of rows it can be found in changes, not on every poll of the same rows.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusId, rows.map((row) => row.id).join(",")]);
  if (rows.length === 0) return null;
  const effectiveFilter: Filter = filter === "attention" && counts.attention === 0 ? (counts.failed > 0 ? "failed" : "all") : filter;
  const normalizedQuery = query.trim().toLowerCase();
  const filtered = rows.filter((row) => (effectiveFilter === "all" || statusOf(row) === effectiveFilter) && (!normalizedQuery || displayName(row.id, names, row.filename).toLowerCase().includes(normalizedQuery) || (documentReference(row.id, names, row.filename) ?? "").toLowerCase().includes(normalizedQuery)));
  const visible = filtered.slice(0, visibleCount);
  const selectFilter = (next: Filter) => { setFilter(next); setVisibleCount(12); setExpandedId(next === "failed" ? firstFailed?.id ?? null : null); trackFunnel("source_filter_changed", { filter: next }); };
  const failedDetail = firstFailed?.stages.find((stage) => stage.state === "failed")?.detail ?? "";
  const failedReason = failureCopy(failedDetail);

  return (
    <section className="card board board-compact" aria-label="Document processing">
      <div className="board-head board-head-compact"><div><h2>{countNoun(rows.length, "source")}</h2><p className="board-summary-copy">{counts.failed > 0 ? `${counts.failed} failed and needs attention first.` : counts.attention > 0 ? `${counts.attention} need review. Focus on exceptions first; ready sources stay collapsed.` : counts.processing > 0 ? `${counts.processing} still processing. Ready sources stay out of the way.` : "All observed sources are settled."}</p></div>{onDismiss ? <button type="button" className="board-dismiss" onClick={onDismiss}>Clear finished</button> : null}</div>

      {firstFailed ? (
        <div className="board-failure-banner" role="alert">
          <div><strong>{displayName(firstFailed.id, names, firstFailed.filename)} could not start.</strong><p>{failedReason}</p></div>
          <button type="button" onClick={() => { selectFilter("failed"); setExpandedId(firstFailed.id); }}>Inspect failure</button>
        </div>
      ) : null}

      {fileStates ? <p className="fine board-census" data-census data-discovered={fileStates.census.discovered} {...Object.fromEntries(CENSUS_PARTS.map(([bucket]) => [`data-${bucket.replaceAll("_", "-")}`, fileStates.census[bucket]]))}>{censusLine(fileStates.census)}</p> : null}
      {fileStates && fileStates.held.length > 0 ? (
        <ul className="fine board-held-reasons" aria-label="Why sources are held">
          {fileStates.held.map((item) => <li key={`${item.nextAction}:${item.reason}`}>{countNoun(item.count, "source")}: {failureCopy(item.reason)}{NEXT_ACTION_WORD[item.nextAction] ? ` Next: ${NEXT_ACTION_WORD[item.nextAction]}.` : ""}</li>)}
        </ul>
      ) : null}
      {/* The counts live in the filter chips below; four big-number tiles said the same thing with zeroes. */}
      <div className="board-toolbar"><div className="board-filters" role="group" aria-label="Filter sources"><button type="button" data-active={effectiveFilter === "all"} aria-pressed={effectiveFilter === "all"} onClick={() => selectFilter("all")}>All {counts.all}</button><button type="button" data-active={effectiveFilter === "attention"} aria-pressed={effectiveFilter === "attention"} onClick={() => selectFilter("attention")}>Review {counts.attention}</button><button type="button" data-active={effectiveFilter === "processing"} aria-pressed={effectiveFilter === "processing"} onClick={() => selectFilter("processing")}>Processing {counts.processing}</button><button type="button" data-active={effectiveFilter === "ready"} aria-pressed={effectiveFilter === "ready"} onClick={() => selectFilter("ready")}>Ready {counts.ready}</button>{counts.failed > 0 ? <button type="button" data-active={effectiveFilter === "failed"} aria-pressed={effectiveFilter === "failed"} onClick={() => selectFilter("failed")}>Failed {counts.failed}</button> : null}</div><label className="board-search"><span className="sr-only">Search sources</span><input value={query} onChange={(event) => { setQuery(event.target.value); setVisibleCount(12); }} placeholder="Search sources…" /></label></div>
      <div className="board-list-wrap"><ol className="board-list board-rows" aria-label={countNoun(filtered.length, "matching source")}>
        {visible.map((row) => { const rowStatus = statusOf(row); const expanded = expandedId === row.id; const progress = reading[row.id]; return (
          <li key={row.id} data-status={rowStatus} data-document-id={row.id} data-held={row.needsPerson ? "1" : "0"}>
            <div className="board-row-head">
              {onToggleSelected && selectable.has(row.id) ? (
                <label className="board-row-select">
                  <input type="checkbox" checked={selected.has(row.id)} onChange={() => onToggleSelected(row.id)} />
                  <span className="sr-only">Include {displayName(row.id, names, row.filename)} in the next candidate</span>
                </label>
              ) : null}
              <button type="button" className="board-row-summary" aria-expanded={expanded} onClick={() => setExpandedId(expanded ? null : row.id)}><span className="board-row-name" data-sensitive="content" title={documentReference(row.id, names, row.filename)}>{displayName(row.id, names, row.filename)}</span><span className="board-row-stage">{stageLabel(row)}</span><span className="board-row-status" data-status={rowStatus}>{statusLabel(row, reading, customerDataAccess)}</span><span className="board-row-chevron" aria-hidden="true">{expanded ? "−" : "+"}</span></button>
            </div>
            {row.transfer ? <div className="board-transfer compact" aria-label="Upload progress"><i style={{ width: `${row.transfer.total > 0 ? (row.transfer.loaded / row.transfer.total) * 100 : 0}%` }} /></div> : null}
            <div className="board-row-detail" hidden={!expanded}>
              {/* BQ-087's third triage field. Absolute and UTC rather than "2 hours ago": this
                  renders on the server too, and a relative age would be a different sentence on
                  each side of hydration. A row the server gave no observation time for prints
                  nothing. */}
              {NEXT_ACTION_WORD[fileStates?.byId.get(row.id)?.nextAction ?? "none"] ? <p className="fine board-row-next" data-next-action={fileStates?.byId.get(row.id)?.nextAction}>Next: {NEXT_ACTION_WORD[fileStates?.byId.get(row.id)?.nextAction ?? "none"]}</p> : null}
              {row.observedAt ? <p className="fine board-row-observed">Source ready <time dateTime={row.observedAt}>{formatTimestamp(row.observedAt)}</time></p> : null}
              {progress && row.stages[2].state === "active" ? <ReadingView progress={progress} /> : null}
              {sourceAction && expanded ? <SourceReprocessControl documentId={row.id} token={sourceAction.token} onStarted={sourceAction.onStarted} /> : null}
              {replaceAction && expanded && !row.transfer && replaceAction.ids.includes(row.id) ? <button type="button" className="board-more" disabled={replaceAction.busy} onClick={() => replaceAction.onReplace(row.id)}>Upload new version</button> : null}
              {deleteAction && expanded && !row.transfer && deleteAction.ids.includes(row.id) ? <SourceDeleteControl key={row.id} documentId={row.id} name={displayName(row.id, names, row.filename)} token={deleteAction.token} onDeleted={deleteAction.onDeleted} /> : null}
              <div className="board-stages board-stages-detail">{row.stages.map((stageItem) => <div className="board-stage" key={stageItem.key} data-s={stageItem.state}><span className="board-stage-k"><i aria-hidden="true" />{stageItem.label}</span><span className="board-stage-d">{stageItem.key === "compile" && stageItem.state === "active" && customerDataAccess !== "open" ? customerDataAccess === "closed" ? noComputeAccess ? "Reading complete · no active compute access" : "Reading complete · compilation requires a scoped pilot" : customerDataAccess === "checking" ? "Reading complete · checking access" : "Reading complete · source access unavailable" : stageItem.state === "failed" ? failureCopy(stageItem.detail) : stageItem.detail || "Not started"}</span></div>)}</div>
            </div>
          </li>
        ); })}
      </ol></div>
      {filtered.length === 0 ? <div className="board-empty">No sources match this view.</div> : null}
      {filtered.length > visible.length ? <button type="button" className="board-more" onClick={() => setVisibleCount((count) => count + 12)}>Show {Math.min(12, filtered.length - visible.length)} more</button> : null}
      {counts.attention > 0 ? <p className="fine board-note">Open Review to inspect the source and choose the next action. Ready sources do not need attention.</p> : null}
    </section>
  );
}
