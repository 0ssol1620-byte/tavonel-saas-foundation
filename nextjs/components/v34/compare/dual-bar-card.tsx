import { measured, MISSING_LABEL, ORIGIN_LABEL, type Measure, type Origin } from "./measure";
import { formatFigure, SourceLink } from "./source-note";
import s from "./compare-visuals.module.css";

export interface DualBarRow {
  readonly name: string;
  readonly origin: Origin;
  readonly figure: Measure;
}

export interface DualBarProps {
  readonly metric: string;
  /** "%" for scores; otherwise the unit printed after the number, such as "ms" or "tokens". */
  readonly unit: string;
  readonly better: "higher" | "lower";
  /** Our row first, then the other system's. */
  readonly rows: readonly [DualBarRow, DualBarRow];
  readonly note?: string;
}

/*
  Two systems on one metric, bars from zero on a shared scale. The other system's figure is printed
  whichever way it falls, and the card says so in words when theirs is the better one.
*/
export function DualBarCard({ metric, unit, better, rows, note }: DualBarProps) {
  const values = rows.map((row) => measured(row.figure, 0, unit === "%" ? 100 : Number.MAX_VALUE, `${row.name}, ${metric}`));
  const scale = unit === "%" ? 100 : Math.max(0, ...values.map((value) => value ?? 0));
  const [first, second] = values;
  const otherAhead = first !== null && first !== undefined && second !== null && second !== undefined && (better === "higher" ? second > first : second < first);
  const spoken = rows
    .map((row, index) => `${row.name}, ${ORIGIN_LABEL[row.origin]}: ${values[index] === null ? MISSING_LABEL[row.figure.status as keyof typeof MISSING_LABEL] : formatFigure(values[index]!, unit)}`)
    .join(". ");

  return (
    <article className={s.card} aria-label={`${metric}. ${spoken}`} data-compare-visual="dual-bar">
      <h3 className={s.cardTitle}>{metric}</h3>
      <p className={s.cardHint}>{better === "higher" ? "Higher is better" : "Lower is better"}</p>
      <ul className={s.bars}>
        {rows.map((row, index) => {
          const value = values[index]!;
          return (
            <li key={row.name} className={row.origin === "ours" ? `${s.barRow} ${s.barOurs}` : s.barRow} data-origin={row.origin}>
              <span className={s.barName}>{row.name}</span>
              <span className={s.barValue}>
                {row.figure.status === "measured" ? formatFigure(value, unit) : MISSING_LABEL[row.figure.status]}
              </span>
              {value === null ? null : (
                <span className={s.track} aria-hidden="true">
                  <span className={s.fill} style={{ width: `${scale > 0 ? round((value / scale) * 100) : 0}%` }} />
                </span>
              )}
              <span className={s.chip}>{ORIGIN_LABEL[row.origin]}</span>
            </li>
          );
        })}
      </ul>
      {otherAhead ? (
        <p className={s.ahead} data-state="other-ahead">{rows[1].name} reports a {better === "higher" ? "higher" : "lower"} figure.</p>
      ) : null}
      {rows.map((row) =>
        row.figure.status === "measured" ? (
          <p key={row.name} className={s.note}>
            {row.name}: <SourceLink source={row.figure.source} />
            {row.figure.detail ? `. ${row.figure.detail}` : ""}
          </p>
        ) : null,
      )}
      {note ? <p className={s.note}>{note}</p> : null}
    </article>
  );
}

const round = (value: number) => Math.round(value * 10) / 10;

/** Cards side by side, one column on a narrow screen. */
export function DualBarGrid({ cards }: { cards: readonly DualBarProps[] }) {
  if (cards.length === 0) return <p className={s.empty} data-state="empty">No comparable figures yet.</p>;
  return (
    <div className={s.cards}>
      {cards.map((card) => <DualBarCard key={card.metric} {...card} />)}
    </div>
  );
}
