"use client";

import { useMemo } from "react";
import { CAMERA_LIMITS, describeOverview } from "@/lib/v34/world-geometry";
import type { CorpusNode } from "@/lib/v34/world-geometry";
import { describeParts, recordSource } from "@/lib/v34/world-record";
import { WorldIsland } from "./world-island";
import type { ReadoutProps, ToolbarProps, WorldIslandProps } from "./world-island";
import styles from "./world.module.css";

/*
  /world's own controls: the arrangement toolbar, the record finder and the readout. The home hero draws none of
  them and renders WorldIsland directly, so it never downloads this file; /world renders WorldIslandFull.
*/

function FullToolbar({ mode, setMode, live, motion, setMotion, zoomBy, reset }: ToolbarProps) {
  return (
    <div className={styles.toolbar} role="group" aria-label="World view controls" data-world-tools="">
      <div className={styles.segment} role="group" aria-label="Arrangement">
        {(["layers", "world"] as const).map((m) => (
          <button key={m} type="button" className={styles.control} aria-pressed={mode === m} disabled={!live} onClick={() => setMode(m)} data-world-mode={m}>
            {m === "layers" ? "Layers" : "World"}
          </button>
        ))}
      </div>
      <button type="button" className={styles.control} aria-label="Zoom in" disabled={!live} onClick={() => zoomBy(-CAMERA_LIMITS.zoomStep)}>
        +
      </button>
      <button type="button" className={styles.control} aria-label="Zoom out" disabled={!live} onClick={() => zoomBy(CAMERA_LIMITS.zoomStep)}>
        −
      </button>
      <button type="button" className={styles.control} disabled={!live} onClick={reset}>
        Reset
      </button>
      {/* Both labels share one cell, so the button keeps one width when the camera starts or stops. */}
      <button type="button" className={`${styles.control} ${styles.swap}`} aria-pressed={live && motion} disabled={!live} onClick={() => setMotion((m) => !m)}>
        <span>{live && motion ? "Pause camera" : "Play camera"}</span>
        <span className={styles.statusSizer} aria-hidden="true">
          {live && motion ? "Play camera" : "Pause camera"}
        </span>
      </button>
    </div>
  );
}

function FullReadout({ id, corpus, loading, overview, mode, focusId, setFocusId, query, setQuery }: ReadoutProps) {
  const records = useMemo(() => [...(corpus?.nodes ?? [])].sort((a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label)), [corpus]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? records.filter((n) => [n.label, n.domain, n.kind, n.note].join(" ").toLowerCase().includes(q)) : records;
  }, [records, query]);
  const focusNode: CorpusNode | undefined = focusId ? corpus?.nodes.find((n) => n.id === focusId) : undefined;
  const parts = focusNode && corpus ? describeParts(focusNode, corpus) : null;
  const source = focusNode && corpus ? recordSource(corpus, focusNode) : null;
  return (
    <>
      <div className={styles.finder}>
        <label className={styles.field} htmlFor={`${id}-search`}>
          <span>Find a record</span>
          <input
            id={`${id}-search`}
            type="search"
            className={styles.input}
            value={query}
            placeholder="Search by name, domain or kind"
            autoComplete="off"
            aria-describedby={`${id}-count`}
            onChange={(e) => setQuery(e.target.value)}
          />
        </label>
        <p id={`${id}-count`} className={styles.count}>
          {corpus ? `${shown.length.toLocaleString("en-US")} ${query.trim() ? "matching " : ""}records` : loading ? "Loading records…" : "Records load when you search"}
        </p>
        <label className={styles.field} htmlFor={`${id}-select`}>
          <span>Record</span>
          <select id={`${id}-select`} className={styles.input} value={focusId ?? ""} onChange={(e) => setFocusId(e.target.value || null)} data-world-select="">
            <option value="">Choose a record</option>
            {focusNode && !shown.some((n) => n.id === focusNode.id) ? (
              <option value={focusNode.id}>
                {focusNode.kind} · {focusNode.label} (selected)
              </option>
            ) : null}
            {shown.map((n) => (
              <option key={n.id} value={n.id}>
                {n.kind} · {n.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className={styles.info} aria-live="polite" aria-atomic="true" data-world-info="">
        {parts ? (
          <p className={styles.infoLine}>
            <strong>{parts.title}</strong> {parts.body}
          </p>
        ) : (
          <p className={styles.infoLine}>{corpus ? describeOverview(corpus, mode) : overview}</p>
        )}
        {source ? (
          <a className={styles.source} href={source.url} target="_blank" rel="noopener noreferrer">
            Inspect source →<span className={styles.visuallyHidden}> (opens in a new tab)</span>
          </a>
        ) : null}
      </div>
    </>
  );
}

export function WorldIslandFull(props: Omit<WorldIslandProps, "Toolbar" | "Readout">) {
  return <WorldIsland {...props} Toolbar={FullToolbar} Readout={FullReadout} />;
}
