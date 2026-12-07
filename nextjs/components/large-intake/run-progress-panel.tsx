"use client";

import { progressLines, STAGE_COPY } from "@/lib/large-intake/run-progress-copy";
import type { RunProgressView } from "@/lib/large-intake/run-worker";
import styles from "./run-progress-panel.module.css";

/*
  WO-LI-6: where a large run is, and the two things the customer may do about it. Presentational: the caller owns
  the GET /api/intake/runs/{id} poll and the POST for `onPause` / `onResume`, and renders this only when the response
  carries a `progress` block (that is, when TAVONEL_LARGE_INTAKE_RUN_WORKER is on). Not mounted on any page yet.
  Pages, files and parts, a stage, and never a time: see run-progress-copy.ts.
*/

export function RunProgressPanel({ progress, busy = false, onPause, onResume }: { progress: RunProgressView; busy?: boolean; onPause: () => void; onResume: () => void }) {
  const copy = STAGE_COPY[progress.stage];
  return (
    <section className={styles.surface} aria-label="Run progress">
      <p className={styles.stage} role="status">{copy.label}</p>
      <p className={styles.detail}>{copy.detail}</p>
      <progress className={styles.bar} max={Math.max(1, progress.pages.atMost)} value={Math.min(progress.pages.done, Math.max(1, progress.pages.atMost))} aria-label="Pages read of the approved maximum" />
      <ul className={styles.counts}>
        {progressLines(progress).map((line) => <li key={line}>{line}</li>)}
      </ul>
      {progress.canPause || progress.canResume ? (
        <div className={styles.actions}>
          {progress.canPause ? <button type="button" className={styles.action} disabled={busy} onClick={onPause}>Pause</button> : null}
          {progress.canResume ? <button type="button" className={styles.action} disabled={busy} onClick={onResume}>Continue</button> : null}
        </div>
      ) : null}
    </section>
  );
}
