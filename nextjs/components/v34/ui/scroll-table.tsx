import type { ReactNode } from "react";
import s from "./scroll-table.module.css";

/**
 * The one surface in V34 that scrolls sideways. It is a keyboard-focusable named region, so a
 * reader without a pointer can scroll it with the arrow keys, and it paints a shadow on whichever
 * edge has more to see. Everything else on a page must fit the width it is given.
 * Data in, table out: authors do not write table markup, so cell styling has one owner.
 *
 * On a phone (<= 650px) the table stacks into one block per row: each cell carries its column name
 * in `data-label`, which the sheet prints before the value. Nothing scrolls sideways there.
 *
 * `density="compact"` is for a table whose rows are short facts (a format, a type, a support level,
 * one line on how it is read). On a phone each row then reads as a heading line, the facts beside it,
 * and the last column under them, with no column names repeated per row; the header cells stay in the
 * accessibility tree. The default is unchanged.
 */
export function ScrollTable({ label, caption, columns, rows, rowHeaders = true, density = "default" }: {
  /** The region's accessible name. */
  label: string;
  caption?: string;
  columns: readonly string[];
  rows: readonly (readonly ReactNode[])[];
  /** The first cell of each row is its row header. */
  rowHeaders?: boolean;
  density?: "default" | "compact";
}) {
  return (
    <div className={density === "compact" ? `${s.region} ${s.compact}` : s.region} role="region" tabIndex={0} aria-label={label} data-v34-scroll="">
      <table className={s.table}>
        {caption ? <caption className={s.caption}>{caption}</caption> : null}
        <thead className={s.head}>
          <tr className={s.row}>
            {columns.map((column) => <th key={column} scope="col" className={s.columnHead}>{column}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex} className={s.row}>
              {row.map((cell, cellIndex) => (
                rowHeaders && cellIndex === 0
                  ? <th key={cellIndex} scope="row" className={s.rowHead} data-label={columns[cellIndex]}>{cell}</th>
                  : <td key={cellIndex} className={s.cell} data-label={columns[cellIndex]}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
