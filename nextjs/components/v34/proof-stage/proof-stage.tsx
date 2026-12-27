/* eslint-disable @next/next/no-img-element -- committed renders of public source pages, sized by their own width and height */
import type { ReactNode } from "react";
import { ProofSurface } from "@/components/v34/ui/proof-surface";
import { ProofTraceVisual } from "@/components/v34/routes/home/proof-trace-visual";
import { APPLE, PATENT, type Box, type InspectRow, type SourceImage } from "./content";
import s from "./proof-stage.module.css";

/*
  One worked example that leads back to what it rests on. The only controls are native popovers, so the
  block ships no script and works without JavaScript. Raw file, region and hash rows live behind
  "Inspect source". The drawing sheet below is drawn by the hard cases.
*/

const percent = (part: number, whole: number) => `${(part / whole) * 100}%`;

function Marks({ image, boxes }: { image: SourceImage; boxes: readonly Box[] }) {
  return boxes.map(([x0, y0, x1, y1]) => (
    <span
      key={`${x0}-${y0}`}
      className={s.mark}
      aria-hidden="true"
      data-proof-mark=""
      style={{ left: percent(x0, image.width), top: percent(y0, image.height), width: percent(x1 - x0, image.width), height: percent(y1 - y0, image.height) }}
    />
  ));
}

function Picture({ image, alt }: { image: SourceImage; alt: string }) {
  return <img className={s.img} src={image.file} width={image.width} height={image.height} alt={alt} loading="lazy" decoding="async" />;
}

type Surface = { world: string; digest: string; source: string; page: number; bbox1000: readonly [number, number, number, number]; caption: string };

/** The provenance contract of a source picture; its raw rows are printed by "Inspect source". */
function Sourced({ surface, children }: { surface: Surface; children: ReactNode }) {
  return (
    <ProofSurface
      assetClass="source-evidence"
      provenance="external"
      evidence={{ source: surface.source, page: surface.page, bbox1000: surface.bbox1000, coordinateSpace: "bbox1000" }}
      source={{ world: surface.world, digest: surface.digest, origin: "public-source" }}
      caption={surface.caption}
    >
      {children}
    </ProofSurface>
  );
}

function Rows({ rows }: { rows: readonly InspectRow[] }) {
  return (
    <dl className={s.rows}>
      {rows.map((row) => (
        <div key={row.term} className={s.row}>
          <dt>{row.term}</dt>
          <dd className={s.detail}>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Where a figure comes from, in a native popover; raw rows stay folded. */
function Inspect({ rows }: { rows: readonly InspectRow[] }) {
  const id = "proof-inspect-apple";
  const titleId = `${id}-title`;
  return (
    <>
      <button type="button" className={s.inspect} popoverTarget={id}>Inspect source</button>
      <div id={id} popover="auto" className={s.modal} role="dialog" aria-labelledby={titleId}>
        <div className={s.modalBar}>
          <p className={s.modalTitle} id={titleId}>Source details</p>
          <button type="button" className={s.inspect} popoverTarget={id} popoverTargetAction="hide">Close</button>
        </div>
        <Rows rows={rows.filter((row) => !row.technical)} />
        <details className={s.technical} data-technical="">
          <summary className={s.technicalSummary}>Technical details</summary>
          <Rows rows={rows.filter((row) => row.technical)} />
        </details>
      </div>
    </>
  );
}

function Apple() {
  return (
    <div className={s.stack}>
      <p className={s.title}>{APPLE.title}</p>
      <p className={s.note}>{APPLE.check}</p>
      <div className={s.turn}>
        <ProofTraceVisual filings={APPLE.filings} link={APPLE.link} />
      </div>
      <Inspect rows={APPLE.inspect} />
    </div>
  );
}

/** The drawing turned upright (the scan is sideways), with each of the four numerals magnified under it. */
export function PatentSheet() {
  return (
    <Sourced surface={PATENT.surface}>
      <div className={s.sheet}>
        <div className={s.uprightFrame}>
          <span className={s.uprightPlate}>
            <Picture image={PATENT.image} alt={PATENT.alt} />
            <Marks image={PATENT.image} boxes={PATENT.marks} />
          </span>
        </div>
        <ul className={s.callouts} aria-label="Reference numerals, magnified from the drawing">
          {PATENT.callouts.map((callout) => (
            <li key={callout.numeral}>
              <span className={s.callout} role="img" aria-label={callout.numeral} style={callout.style} />
            </li>
          ))}
        </ul>
      </div>
    </Sourced>
  );
}

export function ProofStage() {
  return (
    <div className={s.root} data-proof-stage="">
      <div className={s.panel}>
        <Apple />
      </div>
    </div>
  );
}
