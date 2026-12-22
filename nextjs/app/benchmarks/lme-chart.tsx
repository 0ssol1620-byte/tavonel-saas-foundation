import type { CSSProperties } from "react";
import { LME_CHART, LME_ROWS, lmePosition } from "@/lib/lme-competitor-chart";
import styles from "./lme-chart.module.css";

/*
  A dot plot, not bars. The axis starts at 85 because every figure sits between 90 and 95, and a
  bar that starts at 0 would make a four-point spread look like nothing. A bar that starts at 85
  would make 90.2 look like a third of 94.6. A dot has no length to misread, so the axis can be
  cut and still say so in words (the line under the plot).

  The table is the accessible form: the plot column is aria-hidden and the value is printed in
  the row. Rows are in descending order of the printed value, ours included, so the order is the
  data's and not the page's.
*/
export function LmeCompetitorChart() {
  const { axisMin, axisMax, axisTicks } = LME_CHART;
  return (
    <figure className={styles.figure} data-lme-self-reported="true">
      <figcaption className={styles.caption}>
        <span className={styles.captionTitle}>
          {LME_CHART.benchmark}, {LME_CHART.questions} questions
        </span>
        <span className={styles.tag}>Self-reported · setup differs</span>
      </figcaption>

      <table className={styles.table}>
        <thead className={styles.srOnly}>
          <tr>
            <th scope="col">System</th>
            <th scope="col">Score</th>
            <th scope="col">Position on the 85 to 100 axis</th>
          </tr>
        </thead>
        <tbody>
          {LME_ROWS.map((row) => (
            <tr key={row.id} className={row.kind === "ours" ? styles.ours : styles.reported}>
              <th scope="row" className={styles.name}>
                <span>{row.name}</span>
                <small>{row.note}</small>
              </th>
              <td className={styles.value}>{row.value.toFixed(1)}%</td>
              <td className={styles.plot} aria-hidden="true">
                <span className={styles.track}>
                  <i className={styles.dot} style={{ "--x": `${lmePosition(row.value)}%` } as CSSProperties} />
                </span>
              </td>
            </tr>
          ))}
        </tbody>
        <tfoot aria-hidden="true">
          <tr>
            <td className={styles.axisGap} colSpan={2} />
            <td className={styles.axis}>
              {axisTicks.map((tick) => (
                <span key={tick} style={{ "--x": `${lmePosition(tick)}%` } as CSSProperties}>
                  {tick}
                </span>
              ))}
            </td>
          </tr>
        </tfoot>
      </table>


      <p className={styles.fine}>
        The axis runs {axisMin}% to {axisMax}%, not from zero.
      </p>
      <ul className={styles.notes}>
        <li>
          <b>Tavonel C1</b> is a measurement from a run here, and it is the retrieval stage only: the share of
          questions where every gold evidence session is among the five selected. No answer was generated or
          graded. Counts come from the 500-question result file, SHA-256 {LME_CHART.resultFileSha256Prefix}.
        </li>
        <li>
          The other five are each vendor&rsquo;s own published figure, recorded as theirs and not reproduced
          here. Their reader model, judge, retrieval depth and metric differ from ours and from one another, so
          the chart is not a ranking. It is not a benchmark registry record and has no downloadable receipt.
        </li>
      </ul>
    </figure>
  );
}
