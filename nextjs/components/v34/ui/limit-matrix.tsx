import s from "./limit-matrix.module.css";

export type LimitLevel = "shown" | "limit" | "error";

export interface LimitRow {
  readonly level: LimitLevel;
  /** The standing in words ("Shown", "Not traced"), so the colour of the edge is never the only signal. */
  readonly status: string;
  readonly what: string;
  readonly detail: string;
}

/** What a page shows, what it does not and where it went wrong, one row each. */
export function LimitMatrix({ label, rows }: { label: string; rows: readonly LimitRow[] }) {
  return (
    <ul className={s.matrix} aria-label={label}>
      {rows.map((row) => (
        <li key={row.what} className={`${s.row} ${s[row.level]}`} data-level={row.level}>
          <span className={s.status}>{row.status}</span>
          <span className={s.what}>{row.what}</span>
          <span className={s.detail}>{row.detail}</span>
        </li>
      ))}
    </ul>
  );
}
