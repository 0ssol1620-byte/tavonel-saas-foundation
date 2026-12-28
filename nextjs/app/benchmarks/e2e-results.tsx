import { RESULT_BOARDS, RESULTS_CHECKED_ON, type ResultRow } from "@/lib/e2e-results";
import styles from "./e2e-results.module.css";

/*
  One horizontal bar per row on a fixed 0 to 100 axis. The bar starts at zero, so lengths are
  honest; mint is ours and grey is everyone else. Each row prints its own conditions, because a
  bar next to another bar reads as a like-for-like comparison unless the row says otherwise.
*/
const TICKS = [0, 25, 50, 75, 100];

function figure(row: ResultRow) {
  return `${row.value.toFixed(row.places ?? 1)}%`;
}

function count(row: ResultRow) {
  return row.passed === undefined || row.total === undefined
    ? null
    : `${row.passed.toLocaleString("en-US")}/${row.total.toLocaleString("en-US")}`;
}

export function E2eResults() {
  return (
    <div className={styles.boards}>
      {RESULT_BOARDS.map((board) => (
        <figure className={styles.board} key={board.id} id={board.id} data-result-board={board.id}>
          <figcaption className={styles.caption}>
            <h3 className={styles.title}>{board.title}</h3>
            <p className={styles.measure}>{board.measure}</p>
          </figcaption>
          {board.groups.map((group) => (
            <div key={group.label}>
              <p className={styles.group}>{group.label}</p>
              <ul className={styles.rows}>
                {group.rows.filter((row) => !row.secondary).map((row) => (
                  <li className={row.ours ? `${styles.row} ${styles.ours}` : styles.row} key={row.name}>
                    <span className={styles.name}>
                      {row.source ? <a href={row.source}>{row.name}</a> : row.name}
                    </span>
                    <span className={styles.value}>
                      {figure(row)}
                      {count(row) ? <small>{count(row)}</small> : null}
                    </span>
                    <span className={styles.track} aria-hidden="true">
                      <span className={styles.bar} style={{ width: `${row.value}%` }} />
                    </span>
                    <span className={styles.detail}>{row.detail}</span>
                    {row.labels ? <span className={styles.detail} data-row-labels="">{row.labels.join(" · ")}</span> : null}
                  </li>
                ))}
              </ul>
              {group.rows.filter((row) => row.secondary).map((row) => (
                <p className={styles.note} key={row.name}>
                  {row.judging === "rules" ? (
                    <>Footnote, not charted: the same answers under rule-based strict matching, with no model judge, passed{" "}
                    {count(row)} ({figure(row)}).</>
                  ) : (
                    <>The primary score is the one above, graded by the benchmark&rsquo;s own judge model, gpt-4o-2024-08-06.
                    Secondary judge check, not charted or compared: the same answers graded by gpt-4o-mini passed{" "}
                    {count(row)} ({figure(row)}).</>
                  )}{row.labels ? ` ${row.labels.join(" · ")}.` : null}
                </p>
              ))}
            </div>
          ))}
          <div className={styles.axis} aria-hidden="true">
            {TICKS.map((tick) => <span key={tick}>{tick}%</span>)}
          </div>
          {board.notes.map((note) => <p className={styles.note} key={note}>{note}</p>)}
          {board.attribution ? <p className={styles.note}>{board.attribution}</p> : null}
        </figure>
      ))}
      <p className={styles.checked}>Figures from other systems were read at the linked sources on {RESULTS_CHECKED_ON}.</p>
    </div>
  );
}
