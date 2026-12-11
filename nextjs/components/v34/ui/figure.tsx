import type { ReactNode } from "react";
import { Tag, type TagKind } from "./tag";
import s from "./figure.module.css";

/**
 * A drawing, a photograph or a screen, with its caption. `art` is an inline SVG (or an img) the
 * route supplies, with its own `role="img"` and label; this component only frames it. The frame and
 * the caption are shared; the drawing is not. What the drawing is belongs in the caption (and, for a
 * migrated marketing visual, in the `ProofSurface` provenance line). A Tag appears only when a route
 * passes a `kind` that names the object (a Sample, a Storyboard); the genre kinds that only named the
 * medium are gone from `TagKind`, so a route cannot pass them any more.
 * The frame is the one place besides the scroll table that clips overflow, because it is a media
 * crop and holds no text.
 */
export function Figure({ art, caption, kind, framed = true }: {
  art: ReactNode;
  caption: string;
  kind?: TagKind;
  /** The dark panel the split-hero drawings sit in. */
  framed?: boolean;
}) {
  return (
    <figure className={s.figure}>
      <div className={framed ? s.mediaCrop : s.bare}>{art}</div>
      <figcaption className={s.caption}>
        {kind ? <Tag kind={kind} /> : null}
        <span className={s.text}>{caption}</span>
      </figcaption>
    </figure>
  );
}
