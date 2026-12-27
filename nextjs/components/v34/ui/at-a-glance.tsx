import s from "./at-a-glance.module.css";

export interface GlanceCard {
  readonly label: string;
  readonly value: string;
  readonly detail: string;
  readonly foot?: string;
}

/*
  Up to four figures a reader can take in before the text. The caller derives every value from the
  same data the page prints; this component types none. The accent bar is decoration, so nothing is
  said by colour alone. Labels are <dt>, not headings, so a block above the first h2 skips no level.
*/
export function AtAGlance({ cards, title = "At a glance" }: { cards: readonly GlanceCard[]; title?: string }) {
  return (
    <section className={s.glance} aria-label={title}>
      <p className={s.title} aria-hidden="true">{title}</p>
      <dl className={s.grid}>
        {cards.map((card) => (
          <div key={card.label} className={s.card}>
            <dt className={s.label}>{card.label}</dt>
            <dd className={s.value}>{card.value}</dd>
            <dd className={s.detail}>{card.detail}</dd>
            {card.foot ? <dd className={s.foot}>{card.foot}</dd> : null}
          </div>
        ))}
      </dl>
    </section>
  );
}
