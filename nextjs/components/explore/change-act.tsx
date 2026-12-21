"use client";

/*
  Act 3 -- CHANGE.

  Four 2026 filings landed on top of Apple's 2025 Form 10-K, and this act shows how the two
  complete compiled Worlds differ.

  Every figure below arrives as a prop from `lib/explore-change.ts`, which read it out of two
  complete compiles. None of them is written here -- including the lead sentence, whose three
  numbers are read off the same props the tiles under it print -- and the module that produces
  them refuses to load if either compile's digest moves.

  There is no PASS, and after BA-028 there is no named absence either. Full-rebuild equivalence is
  a check the compiler core runs over a selective rebuild; both sides of this comparison are full
  compiles, so the act states the comparison it actually made -- once, in `changeCaption` -- and
  stops there. The equivalence check stays published where a reader looking for it already goes:
  /product/continuous-knowledge, and the receipt inside a downloaded package.
*/

import WorldCanvas from "@/components/world-visual/world-canvas";
import ChangeDiffBar from "./change-diff-bar";
import ExploreViewSwitch from "./view-switch";
import ParallelView from "./parallel-view";
import { useExploreSelection } from "./selection-store";
import type { ExploreView } from "@/lib/explore-selection";
import styles from "./explore-stage.module.css";
import { EXPLORE_COPY, type ExploreChangeArrivalView, type ExploreChangeView } from "@/lib/explore-story";
import { sourcePageLabel, sourceRegionRaster } from "@/lib/source-page-rasters";
import type { VisualLayout, VisualState, VisualWorldModel } from "@/lib/visual-world-model";

/** "4 filings", "1 filing" -- a measured count read out loud, never a hand-typed one. */
const count = (value: number, noun: string) =>
  `${n(value)} ${noun}${value === 1 ? "" : "s"}`;

/** One number format for every figure in the act: 4,510 and 1,800, never 4510 beside 1,800. */
const n = (value: number) => value.toLocaleString("en-US");

/*
  One arriving filing, opened on a region of itself.

  The reference-render qualifier is printed rather than implied. The 2026 filings' acquired
  originals are SEC EDGAR HTML documents; the committed PDF beside each one is a deterministic
  render of it, and calling that "the source PDF" here would be the most convenient untruth
  available on this page (§11.3). BQ-075: the qualifier comes from `sourcePageLabel`, the one
  place the site names this artefact, rather than being spelled again here.
*/
function ArrivalCard({ arrival }: { arrival: ExploreChangeArrivalView }) {
  const rendered = arrival.representationKind === "reference_render";
  const crop = sourceRegionRaster(arrival.digest, arrival.page, arrival.bbox1000);
  return (
    <article className={styles.revision} data-tone="after" data-arrival="">
      <header>
        <b>{arrival.label.toUpperCase()}</b>
        <span>{arrival.filename}</span>
      </header>
      <p className={styles.revisionMeta}>
        {sourcePageLabel(arrival.representationKind)} · Period ended {arrival.reportDate} · Accession{" "}
        {arrival.accession}
      </p>
      <p className={styles.revisionText} data-evidence-inset="">{arrival.excerpt}</p>
      {/*
        BQ-016. This was an outlined rectangle with a highlight box in it -- a drawing of where a
        region sits on a page, standing in for the region. It is now the region itself, cut from
        the committed render of that page at twice the scale. Where no crop is committed the
        locator alone is printed rather than a rectangle standing in for the evidence.
      */}
      {crop ? (
        <figure className={styles.revisionCrop}>
          {/* eslint-disable-next-line @next/next/no-img-element -- the committed raster is
              served byte for byte: next/image would re-encode it, and the manifest's sha256 of
              these bytes is what makes the render checkable against its source. */}
          <img src={crop.file} alt={`The region of page ${arrival.page} this passage was read from`} width={crop.width} height={crop.height} decoding="async" loading="lazy" />
        </figure>
      ) : null}
      <p className={styles.revisionLocator}>Page {arrival.page} of {arrival.pageCount}</p>
      <footer>
        {/* A published file, not a route: next/link would prefetch an RSC payload for it. */}
        <a className={`link-verify ${styles.sourceLink}`} href={arrival.href} target="_blank" rel="noreferrer">
          {rendered ? "Open the reference render" : "Open the original PDF"}
        </a>
      </footer>
    </article>
  );
}

/*
  W0 → W1 → W2 → W3 → W4, one row per arriving filing (§24, §25.2).

  An ordered list, because the order is the meaning: each World is the one before it plus one
  filing, and a reader who cannot see the layout still gets the sequence from the markup.

  Every figure is read off a diff between two complete compiles whose digests are frozen. The
  RECOMPILED cell prints "n of n" on purpose -- this deployment recompiles the whole World at
  every step, and the honest way to show that beside four small change counts is to show the one
  number that is not small.
*/
function Timeline({ steps }: { steps: ExploreChangeView["timeline"] }) {
  return (
    <section className={styles.timeline} data-change-timeline="">
      <p className={styles.paneLabel}>{EXPLORE_COPY.changeTimelineHeading}</p>
      <ol className={styles.timelineSteps}>
        {steps.map((step) => (
          <li key={step.id} className={styles.timelineStep} data-step={step.id}>
            <p className={styles.timelineHead}>
              <b>{step.id.toUpperCase()}</b>
              <span>{step.to.toUpperCase()}</span>
            </p>
            <p className={styles.timelineArrival}>
              {step.arrival.label.toUpperCase()} · ACCESSION {step.arrival.accession} ·{" "}
              {n(step.arrival.compiledPageCount)} OF {n(step.arrival.pageCount)} PAGES ·{" "}
              {n(step.arrival.regionCount)} REGIONS
            </p>
            <ChangeDiffBar
              added={step.objects.added}
              rebuilt={step.objects.rebuilt}
              removed={step.objects.removed}
              untouched={step.objects.untouched}
              compact
              label={`${step.id.toUpperCase()} object diff`}
            />
            <dl className={styles.timelineCounts}>
              <div>
                <dt>Added</dt>
                <dd data-tone="changed">{n(step.objects.added)}</dd>
              </div>
              <div>
                <dt>Rebuilt in place</dt>
                <dd data-tone="changed">{n(step.objects.rebuilt)}</dd>
              </div>
              <div>
                <dt>Removed</dt>
                <dd>{n(step.objects.removed)}</dd>
              </div>
              <div>
                <dt>Unchanged</dt>
                <dd>{n(step.objects.untouched)}</dd>
              </div>
              <div>
                <dt>Recompiled</dt>
                <dd>
                  {n(step.recompiledObjects)} of {n(step.objectsAfter)}
                </dd>
              </div>
            </dl>
            <p className={styles.changeBreakdown}>
              {n(step.relations.added)} relations added · {n(step.relations.removed)} removed ·{" "}
              {n(step.evidenceRegions.added)} source regions added ·{" "}
              {n(step.sourceRevisions.added)} source version added
            </p>
          </li>
        ))}
      </ol>
      <p className={styles.changeNote}>{EXPLORE_COPY.changeTimelineNote}</p>
    </section>
  );
}

export default function ChangeAct({
  model,
  layout,
  states,
  change,
  reduced,
  settled,
}: {
  model: VisualWorldModel;
  layout: VisualLayout;
  states: Record<string, VisualState>;
  change: ExploreChangeView;
  reduced: boolean;
  settled: boolean;
}) {
  const { selectedId, view, selectObject, openEvidence, setView } = useExploreSelection();
  /*
    X-02. Change draws the same composition without a globe layer, so the shared Globe view is
    read here as Graph; Table is the same list as in the World act. The two-option control still
    writes the shared store, so switching views here carries back to the World act.
  */
  const effectiveView: Exclude<ExploreView, "globe"> = view === "table" ? "table" : "graph";
  const changeViews: readonly ExploreView[] = ["graph", "table"];
  const inFocus = new Set(layout.placements.map((placement) => placement.id));
  const shownAffected = change.affectedNodeIds.filter((id) => inFocus.has(id)).length;
  const shownUntouched = change.untouchedNodeIds.filter((id) => inFocus.has(id)).length;

  return (
    <div className={styles.changeAct} data-view={effectiveView}>
      <div className={styles.revisions}>
        <p className={styles.paneLabel}>
          {change.baseline.label.toUpperCase()} → {change.after.label.toUpperCase()}
        </p>
        <article className={styles.revision} data-tone="before">
          <header>
            <b>{change.baseline.label.toUpperCase()}</b>
            <span>{change.baseline.filename}</span>
          </header>
          <p className={styles.revisionMeta}>
            THE WORLD THE {change.arrivals.length} FILINGS ARRIVED INTO · {change.baseline.pageCount} PAGES
          </p>
          <footer>
            <a
              className={`link-verify ${styles.sourceLink}`}
              href={change.baseline.href}
              target="_blank"
              rel="noreferrer"
            >
              Open the original PDF
            </a>
          </footer>
        </article>
        <p className={styles.paneLabel}>{EXPLORE_COPY.changeArrivalsHeading}</p>
        {change.arrivals.map((arrival) => (
          <ArrivalCard key={arrival.documentId} arrival={arrival} />
        ))}
      </div>

      <div className={styles.changeWorld}>
        <div className={styles.viewRow}>
          <ExploreViewSwitch value={effectiveView} views={changeViews} onChange={setView} />
        </div>
        {effectiveView === "table" ? null : (
          <WorldCanvas
            model={model}
            layout={layout}
            states={states}
            selectedId={selectedId}
            onSelect={selectObject}
            onOpen={openEvidence}
            reduced={reduced}
            settled={settled}
            label="Compiled World after the 2026 filings arrived, with the objects they reached"
          />
        )}
        {/*
          BA-033. The act used to open on two bare figures and close on a paragraph whose first
          clause denied a capability, so the sentence a reader took away was about what is not
          wired rather than about what four filings did. This is the same three measurements the
          tiles below print, in a sentence, in front of them -- `count()` exists only so that one
          filing does not read as "1 filings".
        */}
        <p className={styles.changeLead}>
          {count(change.arrivals.length, "filing")} arrived.{" "}
          {count(change.counts.rebuilt, "object")} the World already carried{" "}
          {change.counts.rebuilt === 1 ? "was" : "were"} rebuilt because of them.{" "}
          {change.counts.untouched.toLocaleString("en-US")} kept their identity untouched.
        </p>
        <p className={styles.changeCaption}>{EXPLORE_COPY.changeCaption}</p>

        <ChangeDiffBar
          added={change.counts.added}
          rebuilt={change.counts.rebuilt}
          removed={change.counts.removed}
          untouched={change.counts.untouched}
          label="Compiled World object diff"
        />

        {/*
          The figures, then the primitives they were derived from.

          "Objects reached" is a count of distinct object ids the diff names -- added, removed or
          rebuilt -- so the three tiles beside it name its parts without the total double-counting
          any of them. Relations and evidence regions used to be shown the same way, as
          added + removed, and that was wrong in the way this whole act is at risk of being
          wrong: when a content-addressed relation is re-derived it leaves and returns, so
          summing the two sides reported thirteen replaced relations as twenty-six. They are
          published as the pair the diff actually produced.
        */}
        {/*
          2026-11-09. The object figures are one row of five, read in the order the diff reads:
          what it reached, how (added, rebuilt, removed), then what it left alone. They were two
          tiles hugging the left, with the other three printed as a monospace line under them.
        */}
        <dl className={styles.changeCounts} data-change-counts="">
          <div>
            <dt>Objects reached</dt>
            <dd data-tone="changed">{n(change.reached)}</dd>
          </div>
          <div>
            <dt>Added</dt>
            <dd>{n(change.counts.added)}</dd>
          </div>
          <div>
            <dt>Rebuilt in place</dt>
            <dd>{n(change.counts.rebuilt)}</dd>
          </div>
          <div>
            <dt>Removed</dt>
            <dd>{n(change.counts.removed)}</dd>
          </div>
          <div>
            <dt>Unchanged object identities</dt>
            <dd>{n(change.counts.untouched)}</dd>
          </div>
        </dl>

        <p className={styles.changeBreakdown} data-change-breakdown="">
          {n(change.relations.added)} relations added · {n(change.relations.removed)} removed ·{" "}
          {n(change.evidenceRegions.added)} source regions added · {n(change.evidenceRegions.removed)} removed ·{" "}
          {n(change.sourceRevisions.added)} source version
          {change.sourceRevisions.added === 1 ? "" : "s"} added · {n(change.sourceRevisions.removed)} removed ·{" "}
          {n(change.sourceRevisions.unchanged)} carried unchanged
        </p>
        <details className={styles.changeHow}>
          <summary>How these counts are measured</summary>
          <p className={styles.changeNote}>{EXPLORE_COPY.changeCountsNote}</p>
          <p className={styles.changeNote}>
            In the composition above, {shownAffected} of the {inFocus.size} objects on screen{" "}
            {shownAffected === 1 ? "is" : "are"} named by the diff and {shownUntouched}{" "}
            {shownUntouched === 1 ? "retains" : "retain"} the same compiled identity across both
            Worlds.
          </p>
        </details>
        {/*
          §20. This is the one act where an object's state differs, and the canvas reports that
          difference in colour. The list prints AFFECTED or UNCHANGED as a word, so the same
          reading is available to someone who cannot see the palette.
        */}
        <ParallelView
          model={model}
          layout={layout}
          states={states}
          selectedId={selectedId}
          onSelect={selectObject}
          /* X-04: "Open evidence" here opens the Evidence act, the same as in the World act. */
          onOpen={openEvidence}
          open={reduced || effectiveView === "table"}
        />

        <Timeline steps={change.timeline} />
      </div>
    </div>
  );
}
