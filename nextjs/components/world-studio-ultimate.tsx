"use client";

import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { getSupabaseBrowserClient } from "@/lib/supabase-browser";
import PdfEvidenceViewer from "@/components/pdf-evidence-viewer";
import WorldGraphCanvas from "@/components/world-graph-canvas";
import WorldDirectoryTree from "@/components/world-directory-tree";
import WorldOntologyViewer from "@/components/world-ontology-viewer";
import WorldVersionDiffPanel from "@/components/world-version-diff";
import type { SelectedWorldEvidence, WorldEvidence, WorldReadModel } from "@/lib/world-read-model";
import { sourceAnchorLabel } from "../../shared/sourceAnchor";
import { displayName, documentReference, type DocumentNames } from "@/lib/document-names";
import { shortReference } from "@/lib/plain-language";
import { readWorldLensParams, writeWorldLensParams } from "@/lib/world-lens-url";
import { datesRecorded, filterBySourceRevision, listedVersion, sourceRevisions, versionOptions } from "@/lib/world-temporal-view";
import { OntologyQuestionCard } from "@/components/v36/ontology-question-card";
import { PREVIEW_FAILURE_COPY, previewFailureFor, type PreviewFailure } from "@/lib/v36/world-gaps";
import styles from "./world-studio-ultimate.module.css";

export type WorldStudioLens = "overview" | "graph" | "directory" | "ontology" | "evidence" | "versions" | "files";

type SourcePreview = { sourceId: string; versionId: string } & (
  | { state: "ready"; bytes: Uint8Array }
  | { state: "loading"; retry?: boolean }
  | { state: "unavailable"; reason: PreviewFailure }
);

type Props = {
  /** Remembered filenames, so evidence names its document and never prints an id as the label. */
  names?: DocumentNames;
  model: WorldReadModel | null;
  initialLens?: WorldStudioLens;
  selectedEvidenceId?: string | null;
  onEvidenceSelect?: (selection: SelectedWorldEvidence | null) => void;
  onRollback?: (manifestDigest: string) => void;
  rollbackBusy?: boolean;
  /* Mirror lens, selection, version and source revision into the address bar, and read them back on load. */
  syncUrl?: boolean;
};

/* What the stat strip prints before there is anything to count. Not "--", and not "0":
   a count of zero and a count nobody has taken are different facts. */
const NOT_YET = "not yet";
const LENSES: Array<{ id: WorldStudioLens; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "graph", label: "Graph" },
  { id: "directory", label: "Directory" },
  { id: "ontology", label: "Ontology" },
  { id: "evidence", label: "Evidence" },
  { id: "versions", label: "Versions" },
  { id: "files", label: "Files" },
];

function selectWorldEvidence(model: WorldReadModel | null, evidenceId: string | null): SelectedWorldEvidence | null {
  if (!model || !evidenceId) return null;
  const evidence = model.evidence.find((item) => item.id === evidenceId);
  if (!evidence) return null;
  const shared = { id: evidence.id, sourceId: evidence.sourceId, sourceVersionId: evidence.sourceVersionId, blockId: evidence.blockId, digest: evidence.digest };
  return evidence.sourceAnchor
    ? { ...shared, page: null, bbox: null, sourceAnchor: evidence.sourceAnchor }
    : { ...shared, page: evidence.page, bbox: [...evidence.bbox] };
}

function EmptyState({ title, children }: { title: string; children: string }) {
  return <section className={styles.notYet} role="status"><span>Empty</span><h3>{title}</h3><p>{children}</p></section>;
}

function EvidenceCard({ evidence, selected, onSelect, names }: { evidence: WorldEvidence; selected: boolean; onSelect: (evidence: WorldEvidence) => void; names: DocumentNames }) {
  return (
    <button type="button" className={styles.evidenceCard} data-sensitive="content" data-selected={selected} aria-pressed={selected} onClick={() => onSelect(evidence)}>
      <span title={documentReference(evidence.sourceId, names)}>{displayName(evidence.sourceId, names)} / {evidence.sourceAnchor ? sourceAnchorLabel(evidence.sourceAnchor) : `p.${evidence.page}`}</span><strong>{evidence.excerpt}</strong><small>{evidence.sourceAnchor ? "Text source" : `Region [${evidence.bbox.join(", ")}]`}</small>
    </button>
  );
}

async function authToken() {
  const client = getSupabaseBrowserClient();
  const { data } = client ? await client.auth.getSession() : { data: { session: null } };
  return data.session?.access_token ?? null;
}

export default function WorldStudioUltimate({ names = {}, model: currentModel, initialLens = "overview", selectedEvidenceId, onEvidenceSelect, onRollback, rollbackBusy, syncUrl = false }: Props) {
  const [asOf, setAsOf] = useState<string | null>(null);
  const [revision, setRevision] = useState<string | null>(null);
  const [past, setPast] = useState<{ digest: string; model: WorldReadModel } | null>(null);
  /* Why a requested version is not on screen: the server refused it, or this World does not list it. Different facts, different words. */
  const [versionNotice, setVersionNotice] = useState<"unreadable" | "unavailable" | null>(null);
  const [urlRead, setUrlRead] = useState(!syncUrl);
  const currentDigest = currentModel?.world.manifestDigest ?? null;
  const worldId = currentModel?.world.id ?? null;
  // A past version is shown only as the current World's history lists it; its own read never describes it.
  const pastEntry = currentModel && asOf ? listedVersion(currentModel.history, currentModel.world.manifestDigest, asOf) : null;
  const viewingPast = pastEntry !== null;
  const pastView = pastEntry && past?.digest === pastEntry.manifestDigest ? past.model : null;
  // The model on screen: a historical version when one is chosen, narrowed to a source revision when one is.
  const viewed = pastView ?? currentModel;
  const model = useMemo(() => (viewed && revision ? filterBySourceRevision(viewed, revision) : viewed), [viewed, revision]);
  const [lens, setLens] = useState<WorldStudioLens>(initialLens);
  /* L-03: a lens mounts on first visit and then stays mounted (hidden when inactive), so per-lens
     state -- graph filters, directory pages, evidence selections -- survives switching tabs. */
  const [mountedLenses, setMountedLenses] = useState<ReadonlySet<WorldStudioLens>>(() => new Set<WorldStudioLens>([initialLens]));
  useEffect(() => {
    setMountedLenses((previous) => (previous.has(lens) ? previous : new Set(previous).add(lens)));
  }, [lens]);
  /* K-01: a tablist with roving tabindex, so Tab enters once and arrow keys move between lenses. */
  const lensTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const moveLensFocus = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number | null = null;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") next = (index + 1) % LENSES.length;
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp") next = (index - 1 + LENSES.length) % LENSES.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = LENSES.length - 1;
    if (next === null) return;
    event.preventDefault();
    setLens(LENSES[next].id);
    lensTabRefs.current[next]?.focus();
  };
  const [localEvidenceId, setLocalEvidenceId] = useState<string | null>(null);
  const [selectedObjectId, setSelectedObjectId] = useState<string | null>(null);
  const [sourcePreview, setSourcePreview] = useState<SourcePreview | null>(null);
  /* Bumped by Retry so the same source/version is read again; a page change never touches it. */
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const activeEvidenceId = selectedEvidenceId === undefined ? localEvidenceId : selectedEvidenceId;
  // Only the exact id asked for. An id this model does not hold stays unresolved, never a neighbour.
  const selection = model?.evidence.find((item) => item.id === activeEvidenceId) ?? null;
  const selectedObject = model?.objects.find((object) => object.id === selectedObjectId) ?? null;
  // A native text source has no PDF to preview, so none is requested for its evidence.
  const previewed = selection && !selection.sourceAnchor ? selection : null;
  const selectedSourceId = previewed?.sourceId ?? null;
  const selectedSourceVersionId = previewed?.sourceVersionId ?? null;
  const currentPreview = sourcePreview?.sourceId === selectedSourceId && sourcePreview?.versionId === selectedSourceVersionId ? sourcePreview : null;
  const previewBusy = !currentPreview || currentPreview.state === "loading";
  // A retry keeps its control in place, so the keyboard never loses it while the read is in flight.
  const previewRetryable = currentPreview?.state === "unavailable" || (currentPreview?.state === "loading" && currentPreview.retry === true);
  const evidenceHeadingRef = useRef<HTMLSpanElement>(null);
  const focusEvidenceHeading = useRef(false);

  useEffect(() => { setLens(initialLens); }, [initialLens]);

  // Read the address bar once, after mount, so server and first client render agree.
  const latest = useRef({ syncUrl, selectedEvidenceId, currentModel, onEvidenceSelect });
  latest.current = { syncUrl, selectedEvidenceId, currentModel, onEvidenceSelect };
  useEffect(() => {
    const { syncUrl, selectedEvidenceId, currentModel, onEvidenceSelect } = latest.current;
    if (!syncUrl) return;
    const params = readWorldLensParams(new URLSearchParams(window.location.search));
    if (params.lens) setLens(params.lens);
    if (params.object) setSelectedObjectId(params.object);
    if (params.evidence) { if (selectedEvidenceId === undefined) setLocalEvidenceId(params.evidence); else { const picked = selectWorldEvidence(currentModel, params.evidence); if (picked) onEvidenceSelect?.(picked); } }
    if (params.asOf) setAsOf(params.asOf);
    if (params.revision) setRevision(params.revision);
    setUrlRead(true);
  }, []);
  useEffect(() => {
    if (!syncUrl || !urlRead) return;
    const url = writeWorldLensParams(new URL(window.location.href), { lens, object: selectedObjectId ?? undefined, evidence: activeEvidenceId ?? undefined, asOf: asOf ?? undefined, revision: revision ?? undefined });
    window.history.replaceState(window.history.state, "", url);
  }, [syncUrl, urlRead, lens, selectedObjectId, activeEvidenceId, asOf, revision]);

  // A chosen older version is fetched whole and shown read-only. One this World does not list is never fetched,
  // and a failed read is never shown: either way asof is dropped and the current World stays.
  useEffect(() => {
    if (!asOf || !worldId || asOf === currentDigest) { setPast(null); return; }
    if (!viewingPast) { setPast(null); setVersionNotice("unavailable"); setAsOf(null); return; }
    const controller = new AbortController();
    void (async () => {
      const token = await authToken();
      if (!token) throw new Error("NO_SESSION");
      const response = await fetch(`/api/v1/world/${worldId}?manifest=${encodeURIComponent(asOf)}`, { headers: { authorization: `Bearer ${token}` }, cache: "no-store", signal: controller.signal });
      const body = await response.json().catch(() => ({})) as { model?: WorldReadModel };
      if (!response.ok || !body.model || body.model.world.id !== worldId || body.model.world.manifestDigest !== asOf) throw new Error("VERSION_UNAVAILABLE");
      setVersionNotice(null);
      setPast({ digest: asOf, model: body.model });
    })().catch(() => { if (controller.signal.aborted) return; setPast(null); setVersionNotice("unreadable"); setAsOf(null); });
    return () => controller.abort();
  }, [asOf, currentDigest, worldId, viewingPast]);
  // Only once the control that asked has left the DOM: focus the reader moved elsewhere is never taken.
  useEffect(() => {
    if (!focusEvidenceHeading.current || !evidenceHeadingRef.current) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    focusEvidenceHeading.current = false;
    evidenceHeadingRef.current.focus();
  }, [selection, currentPreview?.state]);
  // Evidence chosen from outside (a controlled parent) replaces an object selection too.
  useEffect(() => { if (activeEvidenceId) setSelectedObjectId(null); }, [activeEvidenceId]);

  useEffect(() => {
    if (!selectedSourceId || !selectedSourceVersionId) { setSourcePreview(null); return; }
    let cancelled = false;
    const controller = new AbortController();
    const identity = { sourceId: selectedSourceId, versionId: selectedSourceVersionId };
    // An in-flight read of this same source (a Retry) keeps its state, including the retry flag.
    setSourcePreview((previous) => previous?.state === "loading" && previous.sourceId === identity.sourceId && previous.versionId === identity.versionId ? previous : { ...identity, state: "loading" });
    void (async () => {
      const client = getSupabaseBrowserClient();
      const { data } = client ? await client.auth.getSession() : { data: { session: null } };
      const token = data.session?.access_token;
      if (cancelled) return;
      if (!token) { setSourcePreview({ ...identity, state: "unavailable", reason: previewFailureFor({ signedIn: false }) }); return; }
      const response = await fetch(`/api/documents/${encodeURIComponent(selectedSourceId)}/source?version=${encodeURIComponent(selectedSourceVersionId)}&format=pdf`, { headers: { authorization: `Bearer ${token}` }, cache: "no-store", signal: controller.signal });
      const contentType = response.headers.get("content-type");
      if (!response.ok || !contentType?.startsWith("application/pdf")) { setSourcePreview({ ...identity, state: "unavailable", reason: previewFailureFor({ signedIn: true, status: response.status, contentType }) }); return; }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (cancelled) return;
      setSourcePreview({ ...identity, bytes, state: "ready" });
    })().catch(() => { if (!cancelled) setSourcePreview({ ...identity, state: "unavailable", reason: previewFailureFor({ signedIn: true, threw: true }) }); });
    return () => { cancelled = true; controller.abort(); };
  }, [selectedSourceId, selectedSourceVersionId, previewAttempt]);

  const selectEvidence = (evidence: WorldEvidence) => {
    setSelectedObjectId(null);
    if (selectedEvidenceId === undefined) setLocalEvidenceId(evidence.id);
    onEvidenceSelect?.(selectWorldEvidence(model, evidence.id));
  };
  const retryPreview = () => {
    if (currentPreview?.state !== "unavailable") return;
    focusEvidenceHeading.current = true;
    setSourcePreview({ sourceId: currentPreview.sourceId, versionId: currentPreview.versionId, state: "loading", retry: true });
    setPreviewAttempt((attempt) => attempt + 1);
  };
  const clearEvidence = () => { if (selectedEvidenceId === undefined) setLocalEvidenceId(null); onEvidenceSelect?.(null); };
  const selectObject = (objectId: string | null) => {
    setSelectedObjectId(objectId);
    if (activeEvidenceId) clearEvidence();
  };

  const overview = useMemo(() => {
    if (!model) return null;
    const sourcedObjects = model.objects.filter((object) => object.evidenceRefs.length > 0).length;
    const evidenceCoverage = model.objects.length > 0 ? Math.round((sourcedObjects / model.objects.length) * 100) : 0;
    const sources = new Set(model.evidence.map((item) => item.sourceId)).size;
    return { sourcedObjects, evidenceCoverage, sources };
  }, [model]);

  const options = currentModel ? versionOptions(currentModel.history, currentModel.world.manifestDigest) : [];

  return (
    <section className={styles.studio} aria-labelledby="world-studio-title">
      <header className={styles.header}>
        <div><span className="eyebrow">{!model ? "World not loaded" : pastEntry && pastView ? `Version ${pastEntry.version} · ${pastEntry.status}` : model.world.status === "candidate" ? "Compiled candidate" : "Compiled World"}</span><h2 id="world-studio-title">World Studio</h2><p>{!model ? "A readable compiled model appears here when one is available." : pastEntry && pastView ? `Viewing version ${pastEntry.version} · not the current World` : model.world.status === "candidate" ? "Inspect this candidate before activation, then open its graph, directory, ontology or source evidence." : "Inspect the current World first, then open the graph, directory, ontology or exact source evidence when you need the detail."}</p></div>
        <dl>
          <div><dt>State</dt><dd>{model ? (pastEntry && pastView ? pastEntry.status : model.world.status) : "Not compiled"}</dd></div>
          <div><dt>Sources</dt><dd>{overview ? overview.sources : NOT_YET}</dd></div>
          <div><dt>Objects</dt><dd>{model ? model.objects.length : NOT_YET}</dd></div>
          <div><dt>Relations</dt><dd>{model ? model.relations.length : NOT_YET}</dd></div>
        </dl>
      </header>

      <nav className={styles.lenses} role="tablist" aria-label="World lenses">
        {LENSES.map((item, index) => (
          <button
            key={item.id}
            ref={(node) => { lensTabRefs.current[index] = node; }}
            id={`world-lens-tab-${item.id}`}
            type="button"
            role="tab"
            aria-selected={lens === item.id}
            aria-controls={`world-lens-${item.id}`}
            tabIndex={lens === item.id ? 0 : -1}
            onClick={() => setLens(item.id)}
            onKeyDown={(event) => moveLensFocus(event, index)}
          >{item.label}</button>
        ))}
      </nav>

      {currentModel && (
        <div className={styles.filters}>
          <label>View as of
            <select value={pastEntry ? pastEntry.manifestDigest : currentDigest ?? ""} onChange={(event) => { setVersionNotice(null); setAsOf(event.target.value === currentDigest ? null : event.target.value); }}>
              {options.map((option) => <option key={option.manifestDigest} value={option.manifestDigest}>{`Version ${option.version}${option.current ? " (current)" : ""}`}</option>)}
            </select>
          </label>
          <label>Source revision
            <select value={revision ?? ""} onChange={(event) => setRevision(event.target.value || null)}>
              <option value="">All source revisions</option>
              {[...new Set([...sourceRevisions(viewed ?? currentModel), ...(revision ? [revision] : [])])].map((rev) => <option key={rev} value={rev}>{rev}</option>)}
            </select>
          </label>
          {pastEntry && <p role="status">{pastView ? `Viewing version ${pastEntry.version} · not the current World` : "Opening that version…"}</p>}
          {versionNotice && <p role="alert">{versionNotice === "unreadable" ? "That version could not be read. The current World is shown." : "That version is not available in this World. The current World is shown."}</p>}
          {!datesRecorded(currentModel) && <p>Per-object dates are not recorded in this World; filter by version or source revision.</p>}
        </div>
      )}

      <div className={styles.workspace} data-lens={lens}>
        <div className={styles.lensBody}>
          {/*
            L-03: every lens stays mounted and is hidden with `hidden` rather than unmounted, so graph
            filters, directory pages, evidence selections and fetch state survive switching tabs.
            K-01: each tab's aria-controls points at a panel that exists, and inactive panels are hidden.
          */}
          {LENSES.map((item) => (
            <div
              key={item.id}
              id={`world-lens-${item.id}`}
              className={styles.lensPanel}
              role="tabpanel"
              aria-labelledby={`world-lens-tab-${item.id}`}
              tabIndex={0}
              hidden={lens !== item.id}
            >
              {(mountedLenses.has(item.id) || lens === item.id) && <>
              {item.id === "overview" && (
                !model || !overview ? <EmptyState title="No World yet">Compile sources and review a candidate to create a World you can inspect here.</EmptyState> : (
                  <div className={styles.overview}>
                    <div className={styles.overviewMetrics}>
                      <article><span>Sources</span><strong>{overview.sources}</strong><p>documents represented by page-bound evidence</p></article>
                      <article><span>Objects</span><strong>{model.objects.length}</strong><p>compiled semantic objects</p></article>
                      <article><span>Relations</span><strong>{model.relations.length}</strong><p>persisted connections between objects</p></article>
                      <article><span>Evidence coverage</span><strong>{overview.evidenceCoverage}%</strong><p>{overview.sourcedObjects} of {model.objects.length} objects carry evidence</p></article>
                    </div>
                    <div className={styles.overviewActions}>
                      <button type="button" onClick={() => setLens("graph")}><b>See relationships</b><span>Open graph</span></button>
                      <button type="button" onClick={() => setLens("evidence")}><b>Verify the source</b><span>Open evidence</span></button>
                      <button type="button" onClick={() => setLens("versions")}><b>Understand changes</b><span>Open versions</span></button>
                    </div>
                  </div>
                )
              )}

              {item.id === "graph" && <WorldGraphCanvas model={model} selectedObjectId={selectedObjectId} onObjectSelect={selectObject} onEvidenceSelect={(evidenceId) => { const evidence = model?.evidence.find((entry) => entry.id === evidenceId); if (evidence) selectEvidence(evidence); }} />}
              {item.id === "directory" && <WorldDirectoryTree entries={model?.directory ?? []} objects={model?.objects ?? []} selectedObjectId={selectedObjectId} onObjectSelect={selectObject} />}
              {item.id === "ontology" && <><WorldOntologyViewer ontology={model?.ontology ?? null} /><OntologyQuestionCard collectionId={model?.world.id ?? null} basisDigest={model?.world.manifestDigest ?? null} /></>}
              {item.id === "evidence" && (!model || model.evidence.length === 0 ? <EmptyState title="No evidence yet">Compile a World to inspect the exact page and region behind its objects.</EmptyState> : <div className={styles.evidenceGrid} role="region" aria-label="Evidence records" tabIndex={0}>{model.evidence.map((evidence) => <EvidenceCard key={evidence.id} evidence={evidence} selected={selection?.id === evidence.id} onSelect={selectEvidence} names={names} />)}</div>)}
              {item.id === "versions" && <WorldVersionDiffPanel model={viewed} onRollback={viewingPast ? undefined : onRollback} rollbackBusy={rollbackBusy} />}
              {item.id === "files" && (!model || model.files.length === 0 ? <EmptyState title="No package files yet">A compiled package appears here after a World is available.</EmptyState> : <ul className={styles.fileList} data-sensitive="content">{model.files.map((file) => <li key={file.path}><strong>{file.path}</strong><span>{file.mediaType}</span><small>{file.sizeBytes.toLocaleString()} B</small><code>{file.sha256}</code></li>)}</ul>)}
              </>}
            </div>
          ))}
        </div>

        <aside className={styles.inspector} aria-label="World selection inspector">
          {selection ? (
            <><div className={styles.inspectorTitle}><span ref={evidenceHeadingRef} role="heading" aria-level={3} tabIndex={-1}>Selected evidence</span><button type="button" onClick={clearEvidence}>Clear</button></div><strong title={documentReference(selection.sourceId, names)}>{displayName(selection.sourceId, names)}</strong><dl><div><dt>Version</dt><dd title={selection.sourceVersionId}>ending {shortReference(selection.sourceVersionId)}</dd></div>{selection.sourceAnchor ? <div><dt>Location</dt><dd>{sourceAnchorLabel(selection.sourceAnchor)}</dd></div> : <><div><dt>Page</dt><dd>{selection.page}</dd></div><div><dt>Region</dt><dd>[{selection.bbox.join(", ")}]</dd></div></>}</dl><blockquote className={styles.excerpt} data-sensitive="content">{selection.excerpt}</blockquote>{!selection.sourceAnchor && <div className={styles.pagePreview} aria-label={`Actual source page ${selection.page} with evidence bounding box`}>{currentPreview?.state === "ready" ? <PdfEvidenceViewer key={JSON.stringify([selection.sourceId, selection.sourceVersionId, selection.page])} data={currentPreview.bytes} page={selection.page} bbox={selection.bbox} label={`${displayName(selection.sourceId, names)}, page ${selection.page}, exact evidence region`} /> : <span><span role="status" aria-busy={previewBusy}>{previewBusy ? "Opening source page…" : `Preview unavailable · page ${selection.page}`}</span>{currentPreview?.state === "unavailable" && <small>{PREVIEW_FAILURE_COPY[currentPreview.reason]}</small>}{previewRetryable && <button type="button" aria-disabled={previewBusy} onClick={retryPreview}>Retry</button>}</span>}</div>}</>
          ) : activeEvidenceId && model ? (
            <><div className={styles.inspectorTitle}><span>Selected evidence</span><button type="button" onClick={clearEvidence}>Clear</button></div><EmptyState title="Evidence not in this revision">{`${activeEvidenceId} is not part of ${revision ? "this source revision" : "this compiled World"}, so no source page is shown.`}</EmptyState></>
          ) : selectedObject ? (
            <><div className={styles.inspectorTitle}><span>Selected object</span></div><strong data-sensitive="content">{selectedObject.label}</strong><dl><div><dt>Type</dt><dd>{selectedObject.type}</dd></div><div><dt>State</dt><dd>{selectedObject.readState === "read" ? "READY" : "NEEDS REVIEW"}</dd></div><div><dt>Relations</dt><dd>{selectedObject.relations.length}</dd></div><div><dt>Evidence</dt><dd>{selectedObject.evidenceRefs.length}</dd></div></dl>
              <div className={styles.objectEvidence} role="group" aria-label="Evidence bound to this object">
                {selectedObject.evidenceRefs.length === 0 ? <p>No evidence is bound to this object.</p> : (
                  <ul>{selectedObject.evidenceRefs.map((ref, index) => {
                    const evidence = model?.evidence.find((item) => item.id === ref);
                    return <li key={`${ref}-${index}`}>{evidence
                      ? <button type="button" aria-label={`Open evidence ${ref}, ${displayName(evidence.sourceId, names)} ${evidence.sourceAnchor ? sourceAnchorLabel(evidence.sourceAnchor) : `page ${evidence.page}`}`} onClick={() => { focusEvidenceHeading.current = true; selectEvidence(evidence); }}><b>{ref}</b><small>{displayName(evidence.sourceId, names)} · {evidence.sourceAnchor ? sourceAnchorLabel(evidence.sourceAnchor) : `p.${evidence.page}`}</small></button>
                      : <p data-state="unresolved"><b>{ref}</b><small>{revision ? "Not in this source revision; no source is shown." : "Not in this compiled World; no source is shown."}</small></p>}</li>;
                  })}</ul>
                )}
              </div></>
          ) : lens === "overview" ? (
            <div className={styles.inspectorHint}><span>World overview</span><p>Select Graph, Directory, Ontology or Evidence when you want to inspect an individual object.</p></div>
          ) : <EmptyState title="Nothing selected">Select a compiled object or evidence record to inspect it here.</EmptyState>}
        </aside>
      </div>
    </section>
  );
}
