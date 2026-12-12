import type { ReactNode } from "react";
import { surfaceClass, type V34Surface } from "./surface";
import { Eyebrow, Lead } from "./text";
import s from "./hero.module.css";

export type HeroVariant = "home" | "sub" | "split";

const DEFAULT_SURFACE: Record<HeroVariant, V34Surface> = { home: "heroHome", sub: "paper", split: "paper" };

/** The id the page's single h1 carries. A page renders exactly one Hero; the shell renders no h1. */
export const HERO_TITLE_ID = "v34-title";

/**
 * The page opening. `title` is the page's one h1. `art` is the right column of the home and split
 * variants; it takes a figure, the World instrument or a screen and is allowed to shrink
 * (`min-width: 0`), so a wide child cannot push the page past the viewport. `foot` is a strip under
 * both columns (the home variant's layer index). `bridge` gives the band's bottom edge to the
 * evidence bridge: the window that follows crosses that edge, so the band's bottom padding has to
 * be at least the overlap.
 */
export function Hero({ variant, surface, dense, eyebrow, title, lead, actions, art, foot, bridge }: {
  variant: HeroVariant;
  surface?: V34Surface;
  /** A short opening with no art (the World page, whose graph is its first screen). */
  dense?: boolean;
  eyebrow?: string;
  title: ReactNode;
  lead?: ReactNode;
  actions?: ReactNode;
  art?: ReactNode;
  foot?: ReactNode;
  bridge?: boolean;
}) {
  return (
    <section className={`${surfaceClass(surface ?? DEFAULT_SURFACE[variant])} ${s.hero} ${s[variant]}${dense ? ` ${s.dense}` : ""}${bridge ? ` ${s.hasBridge}` : ""}`} aria-labelledby={HERO_TITLE_ID}>
      <div className={s.shell}>
        <div className={s.copy}>
          {eyebrow ? <Eyebrow>{eyebrow}</Eyebrow> : null}
          <h1 id={HERO_TITLE_ID} className={s.title}>{title}</h1>
          {lead ? <div className={s.lead}><Lead>{lead}</Lead></div> : null}
          {actions ? <div className={s.actions}>{actions}</div> : null}
        </div>
        {art ? <div className={s.art}>{art}</div> : null}
      </div>
      {foot ? <div className={s.foot}>{foot}</div> : null}
    </section>
  );
}
