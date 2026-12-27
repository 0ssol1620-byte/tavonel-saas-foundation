import s from "./evidence-zoom.module.css";

export interface EvidenceMark {
  /** "answer" is a solid box, "trap" a dashed one, so the two differ without colour. */
  readonly tone: "answer" | "trap";
  /** Percent of the image. */
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  /** The sentence printed under the plate beside the same number. */
  readonly note: string;
}

function Marks({ marks }: { marks: readonly EvidenceMark[] }) {
  return marks.map((mark, index) => (
    <span key={index} aria-hidden="true" className={`${s.mark} ${s[mark.tone]}`}
      style={{ left: `${mark.left}%`, top: `${mark.top}%`, width: `${mark.width}%`, height: `${mark.height}%` }}>
      <span className={s.pin}>{index + 1}</span>
    </span>
  ));
}

/*
  A crop of a source page with numbered pins and an enlarged view, with no script. The plate is a
  plain fragment link; the enlarged view is the element it targets and shows only while :target.
  Both links must be native anchors (not next/link): a history push does not update :target.
  Escape does not close it and focus is not trapped; the close link is the next Tab stop and
  returns to the plate. `id` must be unique on the page.
*/
export function EvidenceZoom({ id, src, width, height, alt, label, marks = [] }: {
  id: string;
  src: string;
  width: number;
  height: number;
  alt: string;
  /** Names the crop in both link labels, e.g. "p.39 Fig. 26". */
  label: string;
  marks?: readonly EvidenceMark[];
}) {
  const origin = `${id}-plate`;
  return (
    <figure className={s.figure}>
      <a id={origin} className={s.plate} href={`#${id}`} aria-label={`Enlarge the crop: ${label}`}>
        {/* eslint-disable-next-line @next/next/no-img-element -- a fixed crop of a scanned page, served as cut */}
        <img className={s.image} src={src} width={width} height={height} alt={alt} decoding="async" />
        <Marks marks={marks} />
      </a>
      {marks.length > 0 ? (
        <figcaption>
          <ol className={s.notes}>
            {marks.map((mark, index) => (
              <li key={index} className={s.note}>
                <span className={`${s.number} ${s[mark.tone]}`} aria-hidden="true">{index + 1}</span>
                <span>{mark.note}</span>
              </li>
            ))}
          </ol>
        </figcaption>
      ) : null}
      <div id={id} className={s.zoom} role="group" aria-label={`Enlarged crop: ${label}`} tabIndex={-1}>
        <a className={s.close} href={`#${origin}`} aria-label={`Close the enlarged crop: ${label}`}>
          <span aria-hidden="true">✕</span>
        </a>
        <div className={s.frame} style={{ maxWidth: `min(1400px, calc((100vh - 96px) * ${width / height}))` }}>
          {/* eslint-disable-next-line @next/next/no-img-element -- the same file, loaded only once the view opens */}
          <img className={s.large} src={src} width={width} height={height} alt={alt} loading="lazy" decoding="async" />
          <Marks marks={marks} />
        </div>
      </div>
    </figure>
  );
}
