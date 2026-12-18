"use client";

/*
  Proportional Change diff bar for Act 3 (CHANGE).

  Purely derived from the measured compile diff counts (`added`, `rebuilt`, `removed`, `untouched`).
  Never fabricates figures, never hides small non-zero buckets (4px minimum visible sliver), and
  always exposes exact counts via `aria-label` so color is never the sole carrier of meaning.
*/

import styles from "./explore-stage.module.css";

export type DiffSegmentKey = "added" | "rebuilt" | "removed" | "untouched";

export type DiffSegment = {
  key: DiffSegmentKey;
  label: string;
  count: number;
  percent: number;
};

const n = (value: number) => value.toLocaleString("en-US");

export function computeDiffSegments(counts: {
  added: number;
  rebuilt: number;
  removed: number;
  untouched: number;
}): { total: number; segments: DiffSegment[] } {
  const safe = {
    added: Math.max(0, counts.added),
    rebuilt: Math.max(0, counts.rebuilt),
    removed: Math.max(0, counts.removed),
    untouched: Math.max(0, counts.untouched),
  };
  const total = safe.added + safe.rebuilt + safe.removed + safe.untouched;
  const pct = (value: number) => (total === 0 ? 0 : (value / total) * 100);

  return {
    total,
    segments: [
      { key: "added", label: "Added", count: safe.added, percent: pct(safe.added) },
      { key: "rebuilt", label: "Rebuilt in place", count: safe.rebuilt, percent: pct(safe.rebuilt) },
      { key: "removed", label: "Removed", count: safe.removed, percent: pct(safe.removed) },
      { key: "untouched", label: "Unchanged", count: safe.untouched, percent: pct(safe.untouched) },
    ],
  };
}

export default function ChangeDiffBar({
  added,
  rebuilt,
  removed,
  untouched,
  compact = false,
  label,
}: {
  added: number;
  rebuilt: number;
  removed: number;
  untouched: number;
  compact?: boolean;
  label: string;
}) {
  const { total, segments } = computeDiffSegments({ added, rebuilt, removed, untouched });
  if (total === 0) return null;

  const summary = `${label}: ${n(added)} added, ${n(rebuilt)} rebuilt in place, ${n(removed)} removed, ${n(untouched)} unchanged`;

  return (
    <div className={styles.diffBar} data-change-diff-bar="" data-compact={compact ? "1" : "0"}>
      <div className={styles.diffTrack} role="img" aria-label={summary}>
        {segments.map((segment) =>
          segment.count > 0 ? (
            <span
              key={segment.key}
              className={styles.diffSegment}
              data-diff-segment={segment.key}
              style={{ width: `${segment.percent.toFixed(2)}%` }}
              title={`${segment.label}: ${n(segment.count)} (${segment.percent < 0.1 ? "<0.1" : segment.percent.toFixed(1)}%)`}
            />
          ) : null,
        )}
      </div>

      {compact ? null : (
        <ul className={styles.diffLegend} aria-label="Change diff breakdown">
          {segments.map((segment) => (
            <li key={segment.key} data-diff-legend={segment.key}>
              <span className={styles.diffSwatch} data-diff-segment={segment.key} aria-hidden="true" />
              <span>{segment.label}</span>
              <b>{n(segment.count)}</b>
              <small>{segment.count === 0 ? "0%" : segment.percent < 0.1 ? "<0.1%" : `${segment.percent.toFixed(1)}%`}</small>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
