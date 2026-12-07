import type { ProgressStage, RunProgressView } from "./run-worker";

/*
  WO-LI-6: the words the progress panel shows. Kept out of the component so a test can read every sentence.

  No sentence here names a time, a speed or a "remaining" figure: nothing in this system measured one under load
  (DESIGN section 4, gate G-T1), so the panel states what happened and what the run is waiting for.
*/

export const STAGE_COPY: Record<ProgressStage, { label: string; detail: string }> = {
  waiting: { label: "Waiting to start", detail: "The next batch has not started. Nothing has been charged for it." },
  reading: { label: "Reading", detail: "Batches run one after another inside the limit you approved." },
  paused_by_you: { label: "Paused by you", detail: "No new batch starts until you continue. A batch already running finishes." },
  paused_allowance: { label: "Paused: allowance", detail: "The credits on your plan do not cover the next batch. Continue after adding credits or upgrading." },
  paused_envelope: { label: "Paused: your limit", detail: "The next batch would go past the spending limit you approved. Start a new run to read the rest." },
  held_count: { label: "On hold", detail: "A document had more pages than were approved. Nothing above the approved amount was charged. Cancel this run and start a new one." },
  finished: { label: "Finished", detail: "Every approved file was read." },
  stopped: { label: "Stopped", detail: "This run is no longer advancing. What was read stays." },
};

const n = (value: number) => value.toLocaleString("en-US");

/** Counts as sentences. "At most" is the approved upper bound, never an estimate of what will happen. */
export function progressLines(view: RunProgressView): string[] {
  return [
    `Files: ${n(view.files.done)} of ${n(view.files.total)}`,
    `Pages: ${n(view.pages.done)} read, at most ${n(view.pages.atMost)} approved`,
    `Parts: ${n(view.parts.done)} of ${n(view.parts.total)}`,
    `Credits: ${n(view.credits.used)} used of ${n(view.credits.envelope)} approved`,
  ];
}
