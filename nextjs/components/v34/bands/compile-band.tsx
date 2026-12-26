import s from "./compile-band.module.css";

/*
  The compile band: a compact card of the path from a source to a cited answer, shown under or beside a route
  hero. Server component with no client script, image, svg or canvas.

  It is product framing, not a run. It names what each stage does and carries no document, figure, digest,
  actor or date, so there is nothing on it that could be read as a customer's result or a measured one. The
  signed sample run, with its own label and record, is on /demo.
*/

const STAGES = [
  { key: "source", stage: "Source", does: "Each version is identified by the bytes that were read." },
  { key: "compile", stage: "Compile", does: "A change compiles into a candidate, beside the active World." },
  { key: "review", stage: "Review", does: "Activation is always an explicit human decision." },
  { key: "answer", stage: "Answer", does: "A cited answer keeps the page and the region it was read from." },
  { key: "export", stage: "Export", does: "A signed candidate package can be checked offline." },
] as const;

export type CompileStage = (typeof STAGES)[number]["key"];

/**
 * `focus` marks the stage the route is about. `centered` puts a band that sits under a centred hero on the
 * centre line; in a hero's art column it fills the column.
 */
export function CompileBand({ focus = "answer", centered = false }: { focus?: CompileStage; centered?: boolean }) {
  return (
    <div className={centered ? `${s.band} ${s.centered}` : s.band} data-compile-band="">
      <figure className={s.card}>
        <figcaption className={s.title}>From source to cited answer</figcaption>
        <ol className={s.stages}>
          {STAGES.map(({ key, stage, does }) => (
            <li key={key} className={key === focus ? `${s.row} ${s.focus}` : s.row} data-compile-stage={key} data-focus={key === focus ? "true" : undefined}>
              <span className={s.name}>{stage}</span>
              <span className={s.does}>{does}</span>
            </li>
          ))}
        </ol>
      </figure>
    </div>
  );
}
