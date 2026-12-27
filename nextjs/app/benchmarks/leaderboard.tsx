"use client";

import { useState } from "react";
import { JUDGING_LABEL, figure, sortRows, type LeaderboardBoard, type Sort } from "./leaderboard-model";
import styles from "./overview.module.css";

const ALL = "all";

/*
  One benchmark at a time, or all of them grouped. Scores are never sorted across benchmarks: the
  populations and graders differ, so there is no order between them to show.
*/
export function Leaderboard({ boards }: { boards: readonly LeaderboardBoard[] }) {
  const [selected, setSelected] = useState<string>(boards[0]?.id ?? ALL);
  const [sort, setSort] = useState<Sort>({ key: "score", descending: true });
  const shown = selected === ALL ? boards : boards.filter((board) => board.id === selected);

  const header = (key: Sort["key"], label: string) => {
    const active = sort.key === key;
    return (
      <th scope="col" role="columnheader" aria-sort={active ? (sort.descending ? "descending" : "ascending") : "none"}>
        <button
          type="button"
          className={styles.sort}
          onClick={() => setSort({ key, descending: active ? !sort.descending : key === "score" })}
        >
          {label}<span aria-hidden="true">{active ? (sort.descending ? "↓" : "↑") : "↕"}</span>
        </button>
      </th>
    );
  };

  return (
    <div className={styles.board} data-leaderboard="">
      <div className={styles.chips} role="group" aria-label="Benchmark">
        {[...boards, { id: ALL, name: "All" }].map((chip) => (
          <button type="button" key={chip.id} className={styles.chip} aria-pressed={selected === chip.id} onClick={() => setSelected(chip.id)}>
            {chip.name}
          </button>
        ))}
      </div>
      <table className={styles.table} role="table">
        <caption className={styles.srOnly}>Scores by benchmark, with who ran each row and how it was scored</caption>
        <thead role="rowgroup">
          <tr role="row">
            {header("name", "System")}
            {header("score", "Score")}
            <th scope="col" role="columnheader" className={styles.plain}>How it was scored</th>
          </tr>
        </thead>
        {shown.map((board) => {
          const top = board.markTop ? Math.max(...board.rows.map((row) => row.value)) : null;
          return (
            <tbody role="rowgroup" key={board.id}>
              <tr role="row" className={styles.group}>
                <th scope="rowgroup" role="rowheader" colSpan={3}>
                  <a href={`#${board.id}`}>{board.title}</a>
                  <span>{board.measure}</span>
                </th>
              </tr>
              {sortRows(board.rows, sort).map((row) => (
                <tr role="row" key={row.name} className={[styles.row, row.ours ? styles.ours : "", row.value === top ? styles.top : ""].filter(Boolean).join(" ")}>
                  <th scope="row" role="rowheader" className={styles.system}>
                    {row.source ? <a href={row.source}>{row.name}</a> : row.name}
                    <span className={styles.badge}>{row.ours ? "Our run" : "Not run on our side"}</span>
                    {row.value === top ? <span className={styles.srOnly}>Highest score listed</span> : null}
                  </th>
                  <td role="cell" className={styles.score} data-label="Score">
                    <b>{figure(row)}</b>
                    {row.passed !== undefined && row.total !== undefined ? (
                      <small>{row.passed.toLocaleString("en-US")}/{row.total.toLocaleString("en-US")}</small>
                    ) : null}
                    <span className={styles.mini} aria-hidden="true"><i style={{ width: `${row.value}%` }} /></span>
                  </td>
                  <td role="cell" className={styles.setup} data-label="Scoring">
                    <b>{row.judging ? JUDGING_LABEL[row.judging] : "Their own reader and grader"}</b>
                    <span>{row.detail}</span>
                    {row.labels ? <span>{row.labels.join(" · ")}</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          );
        })}
      </table>
      <p className={styles.fine}>
        Mint = our run. Grey = figures other systems publish about themselves, not run on our side. Rows
        differ in reader, judge, evidence and population, so the order is not a like-for-like ranking. The
        bars run from 0 to 100%.
      </p>
    </div>
  );
}
