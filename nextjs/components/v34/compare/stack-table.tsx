import type { ReactNode } from "react";
import s from "./compare-visuals.module.css";

export interface StackRow {
  /** The row header, first column. */
  readonly label: string;
  /** One entry per column after the first. */
  readonly cells: readonly ReactNode[];
}

/*
  A comparison table that becomes one block per row under 760px, each cell naming its own column from
  `data-col`, so a narrow phone never scrolls sideways. Changing display can drop native table roles,
  so they are written out.
*/
export function StackTable({ caption, columns, rows, oursColumn }: {
  caption: string;
  columns: readonly string[];
  rows: readonly StackRow[];
  /** Index into `columns` of our column, tinted when stacked and unstacked. */
  oursColumn?: number;
}) {
  return (
    <table className={s.stackTable} role="table">
      <caption className={s.stackCaption}>{caption}</caption>
      <thead className={s.stackHead} role="rowgroup">
        <tr role="row">
          {columns.map((column) => (
            <th key={column} scope="col" role="columnheader" className={s.stackCell}>{column}</th>
          ))}
        </tr>
      </thead>
      <tbody className={s.stackBody} role="rowgroup">
        {rows.map((row) => (
          <tr key={row.label} className={s.stackRow} role="row">
            <th scope="row" role="rowheader" className={s.stackCell}>{row.label}</th>
            {row.cells.map((cell, index) => (
              <td
                key={columns[index + 1]}
                role="cell"
                data-col={columns[index + 1]}
                className={oursColumn === index + 1 ? `${s.stackCell} ${s.stackValue} ${s.stackOurs}` : `${s.stackCell} ${s.stackValue}`}
              >
                {cell}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
