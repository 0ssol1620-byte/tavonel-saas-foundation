"use client";

import { useEffect, useState } from "react";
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
        {shown.map((board) => (
            <tbody role="rowgroup" key={board.id}>
              <tr role="row" className={styles.group}>
                <th scope="rowgroup" role="rowheader" colSpan={3}>
                  <a href={`#${board.id}`}>{board.title}</a>
                  <span>{board.measure}</span>
                </th>
              </tr>
              {sortRows(board.rows, sort).map((row) => (
                <tr role="row" key={row.name} className={row.ours ? `${styles.row} ${styles.ours}` : styles.row}>
                  <th scope="row" role="rowheader" className={styles.system}>
                    {row.source ? <a href={row.source}>{row.name}</a> : row.name}
                    <span className={styles.badge}>{row.ours ? "Our run" : "Not run on our side"}</span>
                  </th>
                  <td role="cell" className={styles.score} data-label="Score">
                    <b>{figure(row)}</b>
                    {row.passed !== undefined && row.total !== undefined ? (
                      <small>{row.passed.toLocaleString("en-US")}/{row.total.toLocaleString("en-US")}</small>
                    ) : null}
                  </td>
                  <td role="cell" className={styles.setup} data-label="Scoring">
                    <b>{row.judging ? JUDGING_LABEL[row.judging] : "Their own reader and grader"}</b>
                    <span>{row.detail}</span>
                    {row.labels ? <span>{row.labels.join(" · ")}</span> : null}
                  </td>
                </tr>
              ))}
            </tbody>
        ))}
      </table>
      <p className={styles.fine}>
        A mint score is our run. The others are figures other systems publish about themselves, not run on our side. Rows
        differ in reader, judge, evidence and population, so this is not a ranking: sorting only reorders the rows
        of one benchmark.
      </p>
    </div>
  );
}

const SECTIONS = [
  ["overview", "Overview"],
  ["honesty-notes", "Honesty notes"],
  ["results", "Benchmarks"],
  ["methodology", "Methodology"],
] as const;

/* The current section is the last one whose top has passed under the sticky strip. */
export function Subnav() {
  const [current, setCurrent] = useState<string>(SECTIONS[0][0]);

  useEffect(() => {
    let frame = 0;
    const read = () => {
      frame = 0;
      const line = (document.querySelector(`.${styles.subnav}`)?.getBoundingClientRect().bottom ?? 0) + 48;
      const passed = SECTIONS.filter(([id]) => (document.getElementById(id)?.getBoundingClientRect().top ?? Infinity) <= line);
      setCurrent(passed.at(-1)?.[0] ?? SECTIONS[0][0]);
    };
    const schedule = () => {
      frame ||= requestAnimationFrame(read);
    };
    read();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, []);

  return (
    <nav className={styles.subnav} aria-label="On this page">
      {SECTIONS.map(([id, label]) => (
        <a key={id} href={`#${id}`} aria-current={current === id ? "location" : undefined}>{label}</a>
      ))}
    </nav>
  );
}
