import s from "./corpus-stats.module.css";

export interface CorpusStat {
  readonly label: string;
  readonly value: number | string;
  /** Optional disambiguation line under the figure (e.g. 31 sources = 15 compiled + 16 references). */
  readonly note?: string;
}

/**
 * Figures that were computed from the corpus or the catalog by the caller. This component prints
 * what it is given and holds no number of its own.
 *
 * `variant="evidence"` is the home page's evidence block (taste synthesis 2026-12-12, Top 3): the
 * figures sit at one size instead of scaling with the viewport, keep the same axis with
 * tabular figures, and drop their labels to 13px meta, so three counts read as one row of a table.
 *
 * `variant="bento"` is the landing's corpus index: each count is a glass tile with a mint figure and a mint
 * hairline on its top edge. Same markup and order as the other variants; only the sheet differs.
 */
export function CorpusStats({ stats, variant = "default" }: {
  stats: readonly CorpusStat[];
  variant?: "default" | "evidence" | "bento";
}) {
  return (
    <dl className={variant === "evidence" ? `${s.grid} ${s.evidence}` : variant === "bento" ? `${s.grid} ${s.bento}` : s.grid} data-corpus-stats="">
      {stats.map((stat) => (
        <div key={stat.label} className={s.stat}>
          <dt className={s.label}>{stat.label}</dt>
          <dd className={s.value}>{typeof stat.value === "number" ? stat.value.toLocaleString("en-US") : stat.value}</dd>
          {stat.note ? <dd className={s.note}>{stat.note}</dd> : null}
        </div>
      ))}
    </dl>
  );
}
