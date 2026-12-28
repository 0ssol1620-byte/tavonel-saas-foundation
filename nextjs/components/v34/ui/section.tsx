import { useId, type ReactNode } from "react";
import { surfaceClass, type V34Surface } from "./surface";
import { Eyebrow, Lead } from "./text";
import s from "./section.module.css";

/**
 * One band of a page. `surface` picks one of the surface classes, which sets the colour and the
 * background together, so nothing in the band depends on what the band above it was.
 * `title` is an h2 and names the region; a band without one is an unnamed region and gets no label.
 * `aside` turns the band into two columns: the heading, the lead and the children on the left, the
 * aside on the right (a stacked column under 900px).
 */
export function Section({ surface = "paper", id, eyebrow, title, lead, aside, accent, headingId: anchor, children }: {
  surface?: V34Surface;
  /** The landing's mint light: a wash from the top edge, a mint hairline on it and a mint bar over the heading. Decoration only. */
  accent?: boolean;
  id?: string;
  /** A readable fragment id for the h2, for a page that links to it. Without one the id is generated. */
  headingId?: string;
  eyebrow?: string;
  title?: ReactNode;
  lead?: ReactNode;
  aside?: ReactNode;
  children?: ReactNode;
}) {
  const generatedId = useId();
  const headingId = anchor ?? generatedId;
  const head = title || eyebrow || lead ? (
    <header className={s.head}>
      <div className={s.headMain}>
        {eyebrow ? <Eyebrow>{eyebrow}</Eyebrow> : null}
        {title ? <h2 id={headingId} className={s.title}>{title}</h2> : null}
      </div>
      {lead ? <div className={s.headLead}><Lead>{lead}</Lead></div> : null}
    </header>
  ) : null;
  return (
    <section id={id} className={`${surfaceClass(surface)} ${s.section}${accent ? ` ${s.accent}` : ""}`} aria-labelledby={title ? headingId : undefined}>
      <div className={s.shell}>
        {aside ? (
          <div className={s.split}>
            <div className={s.splitMain}>
              {head}
              {children}
            </div>
            <div className={s.splitAside}>{aside}</div>
          </div>
        ) : (
          <>
            {head}
            {children}
          </>
        )}
      </div>
    </section>
  );
}
