"use client";

/*
  Act 2 -- EVIDENCE.

  One object on the left and the page it was compiled from on the right. §18's composition, with
  §48's rule about what is on screen by default: the object's meaning, its state, how many regions
  support it and the page itself. The digest, the box coordinates, the evidence id and the
  compiler version are all real and all one button away in the technical drawer, which is where a
  reader who wants them will look and where a reader who does not will never be stopped by them.

  BQ-018. What used to join the two was a 1px bezier drawn between them -- which vanished on
  scroll, was hidden outright below 820px, and had to be redrawn on every selection to say a thing
  the reader could not verify from it anyway. The relationship is now stated the way the rest of
  the site states it: both ends carry the same --verified ring and the same locator, so the pair is
  legible at any width, in any scroll position, and in the markup rather than in a canvas.

  On a narrow screen this is two steps rather than two columns: the object, then its source.
  `act` is the step -- the same state machine, read differently by the stylesheet.
*/

import { ArrowLeft, ArrowRight } from "lucide-react";
import SourceSheet from "@/components/world-visual/source-sheet";
import { chooseObjectEvidence, regionSupportsObject } from "@/lib/explore-entry-proof";
import { STATE_WORD } from "./parallel-view";
import styles from "./explore-stage.module.css";
import { EXPLORE_COPY, revisionOf, sheetRegions, type ExploreChangeView, type ExploreRevision } from "@/lib/explore-story";
import type { VisualEvidence, VisualWorldModel } from "@/lib/visual-world-model";

const KIND_WORD: Record<string, string> = {
  Claim: "CLAIM",
  Document: "DOCUMENT",
  Entity: "ENTITY",
  Topic: "TOPIC",
  Evidence: "SOURCE",
};

/** E8. Words from the shared STATE_WORD table (the Change act names the same objects `affected`; this row says what the diff says of the object's revision: changed or unchanged); `unknown` is the one word of its own. */
const REVISION_WORD: Record<ExploreRevision, string> = {
  changed: STATE_WORD.changed,
  unchanged: STATE_WORD.dim,
  unknown: "UNKNOWN",
};


export default function EvidenceAct({
  model,
  selectedId,
  evidenceId,
  onSelectRegion,
  onSelectObject,
  onOpenSource,
  onBack,
  step,
  change,
  walk,
}: {
  model: VisualWorldModel;
  selectedId: string;
  evidenceId: string;
  onSelectRegion: (id: string) => void;
  onSelectObject: (id: string) => void;
  onOpenSource: () => void;
  onBack: () => void;
  step: "object_focus" | "evidence";
  change: Pick<ExploreChangeView, "baseline" | "affectedNodeIds" | "untouchedNodeIds">;
  /** E7. The regions of the answer this passage was opened from, in cited order; null when it was opened from an object. */
  walk: VisualEvidence[] | null;
}) {
  const node = model.nodes.find((item) => item.id === selectedId);
  if (!node) return null;

  const regions: VisualEvidence[] = model.evidence.filter((item) => node.evidenceRefs.includes(item.id));
  /*
    BA-035 -- the proof is only proof if the words in the box can be read.

    The fallback was `regions[0]`, the object's first region in compiled order, which for a
    filing is its cover: the audit's screenshot of this pane is a highlight box over "Table of
    Contents" with the phrase itself clipped. When the reader has not chosen a region, the
    opening one is now picked the way /explore picks its entry proof -- past the cover pages,
    long enough to be a quotation -- and `regions[0]` remains the last resort for an object
    whose every region is a cover line. Presentation selection only: no excerpt, locator or
    coordinate is rewritten, and the reader can still step to any region in the set.
  */
  const sheet = sheetRegions(regions, walk);
  const active = sheet.find((item) => item.id === evidenceId)
    ?? chooseObjectEvidence(node, model.evidence).region
    ?? regions[0];
  // E02: only a passage that states the object is direct evidence; anything else is a document-level link.
  const direct = active ? regionSupportsObject(node, active) : false;
  const revision = revisionOf(change, node.id);
  /*
    E7. Previous/next walk the answer's cited regions while the open passage is one of them, and the
    object's own regions otherwise (a box clicked on the page that the answer did not cite leaves
    the walk; clicking a cited one returns to it).
  */
  const cited = walk !== null && active !== undefined && walk.some((item) => item.id === active.id);
  const rail = cited ? walk : regions;
  const activeIndex = active ? rail.findIndex((item) => item.id === active.id) : -1;

  const neighbours = model.edges
    .filter((edge) => edge.from === node.id || edge.to === node.id)
    .map((edge) => ({
      predicate: edge.predicate,
      direction: edge.from === node.id ? "out" : "in",
      other: model.nodes.find((item) => item.id === (edge.from === node.id ? edge.to : edge.from)),
      id: edge.id,
    }))
    .filter((entry) => entry.other !== undefined);

  return (
    <div className={styles.evidenceAct} data-step={step}>
      <article className={styles.objectPane}>
        <header>
          {/* Named for what it does, not for where it lands: the rail already has a "WORLD"
              button, and two controls with the same accessible name is one too many. */}
          <button type="button" className={styles.paneBack} aria-label="Back to the World" onClick={onBack}>
            <ArrowLeft size={13} aria-hidden="true" /> World
          </button>
          <span>WORLD</span>
        </header>
        <div className={styles.objectCard} data-object-card="" data-linked={active ? "1" : "0"}>
          <p className={styles.objectKind}>{KIND_WORD[node.kind] ?? node.kind.toUpperCase()}</p>
          <h2>{node.label}</h2>
          {/* The locator, at this end of the pair. The same words sit on the source pane. */}
          {active ? (
            <p className={styles.objectLocator} data-source-locator="">
              {active.form ?? active.filename} · page {active.page}
            </p>
          ) : null}
          <dl className={styles.objectFacts}>
            <div>
              <dt>State</dt>
              <dd>{STATE_WORD[node.state]}</dd>
            </div>
            {/*
              E8. Whether this object moved since the baseline is its own attribute, not a lifecycle
              word. The baseline is named by the label the diff carries, and an object the diff does
              not place says UNKNOWN without a baseline beside it. Verification has no row here: it
              reads `not evaluated` for every object, and the technical drawer says so.
            */}
            <div>
              <dt>Revision</dt>
              <dd>
                {REVISION_WORD[revision]}
                {revision === "unknown" ? null : (
                  <span className={styles.objectFactNote}>since {change.baseline.label}</span>
                )}
              </dd>
            </div>
            <div>
              <dt>Evidence</dt>
              {/*
                The compiler's number, not the shipped one. `boundVisualWorld` sends the browser
                a prefix of an object's regions (§24), and printing the length of that prefix
                here would restate a payload size as a compiled fact.
              */}
              <dd>
                {node.evidenceCount} source region{node.evidenceCount === 1 ? "" : "s"}
              </dd>
            </div>
            <div>
              <dt>Relations</dt>
              <dd>{node.degree}</dd>
            </div>
          </dl>
        </div>

        {neighbours.length > 0 ? (
          <ul className={styles.objectRelations}>
            {neighbours.map((entry) => (
              <li key={entry.id}>
                <button type="button" onClick={() => onSelectObject(entry.other!.id)}>
                  <small>
                    {entry.direction === "out" ? "" : "← "}
                    {entry.predicate.replaceAll("_", " ").toUpperCase()}
                    {entry.direction === "out" ? " →" : ""}
                  </small>
                  <span>{entry.other!.label}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        {regions.length > 0 ? (
          <button type="button" className={styles.openSource} onClick={onOpenSource}>
            Open the source region <ArrowRight size={13} aria-hidden="true" />
          </button>
        ) : null}
      </article>

      <div className={styles.sourcePane} data-linked={active ? "1" : "0"}>
        <p className={styles.paneLabel}>Source</p>
        {active ? (
          <p className={styles.objectLocator} data-source-locator="">
            {active.form ?? active.filename} · page {active.page}
          </p>
        ) : null}
        {active ? (
          <p className={styles.evidenceLead} data-support={direct ? "direct" : "document"}>
            {direct ? EXPLORE_COPY.evidenceLead : EXPLORE_COPY.documentLevelLead}
          </p>
        ) : null}
        {active ? (
          <SourceSheet regions={sheet} activeId={active.id} onSelectRegion={onSelectRegion} spotlight />
        ) : (
          <p className={styles.paneEmpty}>
            This object carries no page-bound region in the compiled artifact, so there is no source
            to open.
          </p>
        )}
        {/*
          Explicit previous/next, not a row of numbered buttons (§19.1).

          An object in this corpus can carry twenty-odd regions, and a phone showing twenty
          numbered buttons has replaced navigation with a wall. Previous and Next are the two
          controls a reader on a narrow screen actually wants, and they are the same two controls
          on a wide one; the position between them says where they are.
        */}
        {rail.length > 1 && active ? (
          <div className={styles.regionSwitch} role="group" aria-label={cited ? "Source regions cited by this answer" : "Source regions for this object"}>
            <button
              type="button"
              disabled={activeIndex <= 0}
              onClick={() => onSelectRegion(rail[activeIndex - 1].id)}
            >
              ← Previous
            </button>
            {/*
              "of 12" is the number of regions this browser was sent, and when the compiler bound
              more than that the line says which number is which rather than letting the smaller
              one pass for the larger.
            */}
            <span aria-live="polite">
              Region {activeIndex + 1} of {rail.length}
              {cited ? " · cited by this answer" : node.evidenceCount > regions.length ? ` shown · ${node.evidenceCount} compiled` : ""}
            </span>
            <button
              type="button"
              disabled={activeIndex >= rail.length - 1}
              onClick={() => onSelectRegion(rail[activeIndex + 1].id)}
            >
              Next →
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
