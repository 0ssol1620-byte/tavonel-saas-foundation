"use client";

import { useId, type CSSProperties } from "react";
import type { WorldObjectType } from "@/lib/world-read-model";
import {
  createCitationActivation,
  isEvidenceBbox1000,
  selectionMatchesEvidence,
  type CitationActivation,
  type CitationTarget,
  type EvidenceBbox1000,
  type WorldSelection,
} from "@/lib/world-selection";
import styles from "./world-proof.module.css";

export type EvidenceObjectType = WorldObjectType;

export type EvidenceInspectorRecord = Readonly<{
  worldVersionId: string;
  object: Readonly<{
    id: string;
    label: string;
    type: EvidenceObjectType;
    statement?: string;
    onCanvas?: boolean;
  }>;
  connectedObjects?: readonly Readonly<{
    id: string;
    label: string;
    type: EvidenceObjectType;
  }>[];
  evidence: Readonly<{
    id: string;
    filename: string;
    page: number;
    pageCount?: number;
    excerpt: string;
    locator?: string;
    bbox1000?: EvidenceBbox1000 | null;
    href: string;
    pageImage?: Readonly<{
      src: string;
      width: number;
      height: number;
      alt: string;
    }>;
  }>;
}>;

export type EvidenceInspectorState =
  | Readonly<{ status: "idle" }>
  | Readonly<{ status: "loading"; selection: WorldSelection }>
  | Readonly<{ status: "unavailable"; selection: WorldSelection; message?: string }>
  | Readonly<{ status: "forbidden"; selection: WorldSelection; message?: string }>
  | Readonly<{ status: "ready"; selection: WorldSelection; record: EvidenceInspectorRecord }>;

export type EvidenceCitationProps = Readonly<{
  target: CitationTarget;
  label: string;
  activeSelection?: WorldSelection | null;
  onActivate: (activation: CitationActivation) => void;
}>;

export function EvidenceCitation({
  target,
  label,
  activeSelection,
  onActivate,
}: EvidenceCitationProps) {
  const activation = createCitationActivation(target);
  const active = Boolean(
    activation &&
      activeSelection &&
      selectionMatchesEvidence(activeSelection, {
        worldVersionId: activation.selection.worldVersionId,
        evidenceId: activation.source.evidenceId,
        page: activation.source.page,
      }),
  );

  return (
    <button
      type="button"
      className={styles.citation}
      aria-pressed={active}
      disabled={!activation}
      onClick={() => activation && onActivate(activation)}
    >
      {label}
    </button>
  );
}

function EvidenceStatus({ state }: { state: Exclude<EvidenceInspectorState, { status: "ready" }> }) {
  if (state.status === "idle") {
    return (
      <div className={styles.inspectorEmpty} role="status">
        <strong>No evidence selected</strong>
        <p>Select a citation or graph object to inspect its source.</p>
      </div>
    );
  }
  if (state.status === "loading") {
    return (
      <div className={styles.inspectorEmpty} role="status" aria-live="polite">
        <strong>Loading source page…</strong>
        <p>The citation remains selected while its evidence is loaded.</p>
      </div>
    );
  }
  if (state.status === "forbidden") {
    return (
      <div className={styles.inspectorEmpty} role="status">
        <strong>Source access is restricted</strong>
        <p>{state.message ?? "Your current workspace access does not allow this source to be opened."}</p>
      </div>
    );
  }
  return (
    <div className={styles.inspectorEmpty} role="status">
      <strong>Source evidence is unavailable</strong>
      <p>{state.message ?? "Return to the answer and choose another citation, or try this source again."}</p>
    </div>
  );
}

function recordMatchesSelection(selection: WorldSelection, record: EvidenceInspectorRecord): boolean {
  return (
    selectionMatchesEvidence(selection, {
      worldVersionId: record.worldVersionId,
      evidenceId: record.evidence.id,
      page: record.evidence.page,
    }) &&
    (selection.objectId === undefined || selection.objectId === record.object.id)
  );
}

function bboxStyle(bbox: EvidenceBbox1000): CSSProperties {
  return {
    "--proof-bbox-left": `${bbox[0] / 10}%`,
    "--proof-bbox-top": `${bbox[1] / 10}%`,
    "--proof-bbox-width": `${(bbox[2] - bbox[0]) / 10}%`,
    "--proof-bbox-height": `${(bbox[3] - bbox[1]) / 10}%`,
  } as CSSProperties;
}

export type EvidenceInspectorProps = Readonly<{
  state: EvidenceInspectorState;
  onShowOnGraph: (selection: WorldSelection) => void;
  onOpenSource: (selection: WorldSelection, href: string) => void;
}>;

export default function EvidenceInspector({
  state,
  onShowOnGraph,
  onOpenSource,
}: EvidenceInspectorProps) {
  const connectedTitleId = useId();
  const sourceTitleId = useId();

  if (state.status !== "ready") {
    return (
      <aside className={styles.inspector} aria-label="Evidence inspector" data-state={state.status}>
        <EvidenceStatus state={state} />
      </aside>
    );
  }

  const { selection, record } = state;
  if (!recordMatchesSelection(selection, record)) {
    return (
      <aside className={styles.inspector} aria-label="Evidence inspector" data-state="stale">
        <div className={styles.inspectorEmpty} role="status">
          <strong>This evidence selection is no longer current</strong>
          <p>The World version, graph object, or source page changed. Select the citation again.</p>
        </div>
      </aside>
    );
  }

  const { evidence, object } = record;
  const bbox = isEvidenceBbox1000(evidence.bbox1000) ? evidence.bbox1000 : null;

  return (
    <aside className={styles.inspector} aria-label="Evidence inspector" data-state="ready">
      <header className={styles.inspectorHeader}>
        <div>
          <p className={styles.typeLabel}>{object.type}</p>
          <h2>{object.label}</h2>
        </div>
        <span className={styles.readyMark}>Evidence linked</span>
      </header>

      {object.statement ? <p className={styles.statement}>{object.statement}</p> : null}

      {object.onCanvas === false ? (
        <p className={styles.lodHint} role="status">
          Outside current zoom level. Show on graph locates its cluster.
        </p>
      ) : null}

      {record.connectedObjects?.length ? (
        <section className={styles.connected} aria-labelledby={connectedTitleId}>
          <h3 id={connectedTitleId}>Connected objects</h3>
          <ul>
            {record.connectedObjects.map((connected) => (
              <li key={connected.id}>
                <span>{connected.type}</span>
                <strong>{connected.label}</strong>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className={styles.source} aria-labelledby={sourceTitleId}>
        <div className={styles.sourceHeading}>
          <div>
            <p className={styles.typeLabel}>Source evidence</p>
            <h3 id={sourceTitleId}>{evidence.filename}</h3>
          </div>
          <p>
            Page {evidence.page}
            {evidence.pageCount ? ` of ${evidence.pageCount}` : ""}
          </p>
        </div>

        {evidence.pageImage ? (
          <figure className={styles.sourcePage}>
            {/* eslint-disable-next-line @next/next/no-img-element -- the caller supplies a version-bound source raster. */}
            <img
              src={evidence.pageImage.src}
              width={evidence.pageImage.width}
              height={evidence.pageImage.height}
              alt={evidence.pageImage.alt}
            />
            {bbox ? (
              <span
                className={styles.bbox}
                data-evidence-bbox={bbox.join(",")}
                style={bboxStyle(bbox)}
                aria-hidden="true"
              />
            ) : null}
            <figcaption>Original page {bbox ? "with the cited region highlighted" : "at citation level"}</figcaption>
          </figure>
        ) : null}

        <blockquote className={styles.excerpt}>{evidence.excerpt}</blockquote>
        <p className={styles.locator}>
          {evidence.locator ?? `Page ${evidence.page}`}
          {bbox ? ` · bbox ${bbox.join(", ")}` : " · page-level citation; no source region recorded"}
        </p>
      </section>

      <div className={styles.actions}>
        <button type="button" onClick={() => onShowOnGraph(selection)}>
          Show on graph
        </button>
        <button type="button" className={styles.primaryAction} onClick={() => onOpenSource(selection, evidence.href)}>
          Open source
        </button>
      </div>
    </aside>
  );
}
