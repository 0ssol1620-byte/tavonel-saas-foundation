"use client";

/*
  Act 1 -- WORLD.

  The opening composition and nothing else: no digest, no bbox, no type filters, no diagnostic
  counts (§49). The one number it does print is the honest frame around everything else -- how
  many of the World's objects this composition shows -- because a curated view that does not say
  it is curated is the same mistake as a hairball, made quietly.

  Redesign parity (2026-12-19): the atlas (glowing SVG globe + packet graph) sits on the left and
  the selected-field spotlight card sits on the right, in a dark-glass composition matching the
  approved mockup. Every value in the card is read off the model: the label, kind, page locator,
  excerpt, relations and evidence count are the compiled object's own.

  Shared selection (audit X-01..X-05, X-12): Globe, Graph and Table are three readings of the
  same composition and subscribe to the stage's one selection store. Selecting an object in any
  of them selects it in all three; the segmented control above the atlas switches between them;
  and the preview the spotlight shows before a selection is the same object the canvas's roving
  tab target and rest-focus use.
*/

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, ChevronLeft, ChevronRight, FileText, Focus } from "lucide-react";
import WorldCanvas from "@/components/world-visual/world-canvas";
import WorldGlobeLayer from "./world-globe-layer";
import ExploreViewSwitch from "./view-switch";
import ParallelView from "./parallel-view";
import { useExploreSelection } from "./selection-store";
import { previewObjectId } from "@/lib/explore-selection";
import { useAmbientMotion } from "./use-ambient-motion";
import styles from "./explore-stage.module.css";
import { EXPLORE_COPY } from "@/lib/explore-story";
import { chooseObjectEvidence } from "@/lib/explore-entry-proof";
import type { VisualLayout, VisualState, VisualWorldModel } from "@/lib/visual-world-model";

const KIND_CHIP: Record<string, string> = {
  Claim: "Claim",
  Document: "Filing",
  Entity: "Field",
  Topic: "Topic",
  Evidence: "Source",
};

export default function WorldAct({
  model,
  layout,
  states,
  reduced,
  settled,
  obscured = false,
}: {
  model: VisualWorldModel;
  layout: VisualLayout;
  states: Record<string, VisualState>;
  reduced: boolean;
  settled: boolean;
  /* A modal covers the stage (Ask, the technical drawer, the MCP packet), so the loops rest. */
  obscured?: boolean;
}) {
  const { selectedId, view, selectObject, openEvidence, setView } = useExploreSelection();
  const [paused, setPaused] = useState(false);
  const actRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const ambient = useAmbientMotion(actRef, stageRef, obscured);
  const resting = paused || ambient === "rest";
  const nodeById = useMemo(() => new Map(model.nodes.map((node) => [node.id, node] as const)), [model.nodes]);
  const drawn = layout.placements
    .map((placement) => nodeById.get(placement.id))
    .filter((node): node is (typeof model.nodes)[number] => Boolean(node));
  const selected = selectedId ? nodeById.get(selectedId) ?? null : null;
  /*
    The spotlight always has a subject. Until the reader picks one, it previews the same object
    the canvas's roving tab target starts on (`previewObjectId`), and says so with the stage's
    own hint: one id for the card, the graph and the list, never two guesses at "first".
  */
  const previewId = useMemo(() => previewObjectId(model, layout), [model, layout]);
  const fields = useMemo(() => {
    const rank = (kind: string) => (kind === "Document" ? 1 : 0);
    return [...drawn].sort((left, right) => rank(left.kind) - rank(right.kind));
  }, [drawn]);
  const spotlight = selected ?? (previewId ? nodeById.get(previewId) ?? null : null) ?? fields[0] ?? drawn[0] ?? null;
  const spotIndex = spotlight ? fields.findIndex((node) => node.id === spotlight.id) : -1;
  /*
    The same region `openEvidence` opens (E01) and whether it states the object (E02): one choice,
    shared with the stage, so the preview page and the opened page cannot differ.
  */
  const { region, support } = spotlight ? chooseObjectEvidence(spotlight, model.evidence) : { region: null, support: "document" as const };
  const relations = selectedId
    ? model.edges
      .filter((edge) => edge.from === selectedId || edge.to === selectedId)
      .map((edge) => {
        const neighborId = edge.from === selectedId ? edge.to : edge.from;
        const neighbor = nodeById.get(neighborId);
        return {
          id: edge.id,
          predicate: edge.predicate.replaceAll("_", " "),
          neighbor: neighbor?.label ?? neighborId,
        };
      })
    : [];
  // Selecting a field can shrink the stacked atlas above the pager.
  const pendingPager = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const button = pendingPager.current;
    pendingPager.current = null;
    if (!button || !window.matchMedia("(max-width: 880px)").matches) return;
    button.focus({ preventScroll: true });
    button.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
  }, [selectedId]);

  const step = (delta: number, button: HTMLButtonElement) => {
    if (fields.length === 0) return;
    const nextIndex = (Math.max(spotIndex, 0) + delta + fields.length) % fields.length;
    if (fields[nextIndex].id !== selectedId) pendingPager.current = button;
    selectObject(fields[nextIndex].id);
  };
  const excerpt = region?.excerpt.replace(/\s+/g, " ").trim() ?? "";
  const cropText = excerpt.length > 260 ? `${excerpt.slice(0, 260).trimEnd()}…` : excerpt;

  return (
    <div
      ref={actRef}
      className={styles.worldAct}
      data-view={view}
      data-paused={paused ? "1" : "0"}
      data-ambient={ambient}
    >
      <div className={styles.viewRow}>
        <ExploreViewSwitch value={view} onChange={setView} />
      </div>

      {view === "table" ? null : (
        <div className={styles.atlas} data-atlas-view={view}>
          <div ref={stageRef} className={styles.worldGlobeStage} data-world-globe-stage="1" data-view={view}>
            {view === "globe" ? (
              <WorldGlobeLayer layout={layout} selectedId={selectedId} reduced={reduced || paused} />
            ) : null}
            <div className={styles.atlasShine} aria-hidden="true" />
            <WorldCanvas
              model={model}
              layout={layout}
              states={states}
              selectedId={selectedId}
              onSelect={selectObject}
              onOpen={openEvidence}
              /*
                One preview id across views (X-03): the rest-focus in the graph is the object the
                spotlight is previewing, and the roving tab target uses the same fallback.
              */
              restFocusId={selectedId ? null : previewId}
              /*
                `Pause motion` stops every moving part of the World, including the edge packets in
                WorldCanvas's SVG layer (`data-reduced="1"` turns off `edgePacketFlow`). The globe
                layer already folds `paused` into `reduced`; the canvas must do the same or the
                packets keep flowing while the control says the scene is paused (WCAG 2.2.2).
              */
              reduced={reduced || paused}
              ambient={resting ? "rest" : "run"}
              settled={settled}
              transparentField
              label="Compiled World, selected objects"
            />
          </div>
          <div className={styles.atlasFoot}>
            <div className={styles.legend} aria-hidden="true">
              <span><i className={styles.dotSky} />Filing</span>
              <span><i className={styles.dotMint} />Field</span>
            </div>
            <button
              type="button"
              className={styles.pauseButton}
              aria-pressed={paused}
              aria-label={paused ? "Resume motion" : "Pause motion"}
              onClick={() => setPaused((value) => !value)}
            >
              {paused ? "▶" : "❚❚"}
            </button>
          </div>
        </div>
      )}

      <aside className={styles.spotlight} aria-label="Selected object">
        <div className={styles.spotlightHead}>
          <span className={styles.spotlightLabel}>
            <Focus size={15} aria-hidden="true" />
            {selected ? "Selected object" : "Object preview"}
          </span>
          <div className={styles.pager}>
            <button type="button" className={styles.pagerButton} aria-label="Previous field" onClick={(event) => step(-1, event.currentTarget)}>
              <ChevronLeft size={16} aria-hidden="true" />
            </button>
            <span className={styles.pagerCount}>
              {fields.length === 0 ? "00 / 00" : `${String(Math.max(spotIndex, 0) + 1).padStart(2, "0")} / ${String(fields.length).padStart(2, "0")}`}
            </span>
            <button type="button" className={styles.pagerButton} aria-label="Next field" onClick={(event) => step(1, event.currentTarget)}>
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          </div>
        </div>

        <p className={styles.hint}>{selected ? "Directly connected" : EXPLORE_COPY.worldHint}</p>

        {spotlight ? (
          <>
            <div className={styles.statBlock}>
              <strong className={spotlight.label.length > 18 ? styles.statWords : undefined}>{spotlight.label}</strong>
              <span className={styles.statRow}>
                <span className={styles.chip}>{KIND_CHIP[spotlight.kind] ?? spotlight.kind}</span>
                <span>{spotlight.kind === "Document" ? "Compiled filing" : "Compiled field"}</span>
              </span>
              <small>
                {spotlight.evidenceCount} source region{spotlight.evidenceCount === 1 ? "" : "s"} ·{" "}
                {spotlight.degree} relation{spotlight.degree === 1 ? "" : "s"}
              </small>
            </div>

            {region ? (
              <>
                <div className={styles.sourceRow}>
                  <span><FileText size={14} aria-hidden="true" />{region.form ?? region.filename}</span>
                  <span>Page {region.page}</span>
                </div>
                {support === "document" ? (
                  <p className={styles.hint} data-support="document">Document-level link, not a passage naming this object</p>
                ) : null}
                <div className={styles.cropBox} data-spotlight-crop="">
                  {cropText ? <p>{cropText}</p> : <p>{region.filename}</p>}
                </div>
              </>
            ) : null}

            {selected ? (
              <div className={styles.relationList} aria-label="Direct relations">
                {relations.length > 0 ? (
                  relations.slice(0, 8).map((relation) => (
                    <span key={relation.id}><b>{relation.predicate}</b> · {relation.neighbor}</span>
                  ))
                ) : (
                  <span>No direct relations in this composition</span>
                )}
              </div>
            ) : null}

            {spotlight.evidenceCount > 0 ? (
              <button type="button" className={styles.openEvidence} onClick={() => openEvidence(spotlight.id)}>
                Open source evidence
                <ArrowRight size={15} aria-hidden="true" />
              </button>
            ) : null}
          </>
        ) : null}

        {/* `totals`, not `nodes.length`: the payload is bounded, the published number is not. */}
        <p className={styles.worldScope} title="Includes documents, extracted knowledge and evidence nodes.">
          Showing {layout.placements.length} of {model.totals.objects} graph nodes
        </p>
      </aside>

      <ParallelView
        model={model}
        layout={layout}
        states={states}
        selectedId={selectedId}
        onSelect={selectObject}
        onOpen={openEvidence}
        open={reduced || view === "table"}
      />
    </div>
  );
}
