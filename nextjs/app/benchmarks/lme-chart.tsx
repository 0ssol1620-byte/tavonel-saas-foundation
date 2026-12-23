import { LME_CHART, LME_OURS, LME_REPORTED } from "@/lib/lme-competitor-chart";
import styles from "./lme-chart.module.css";

/*
  Two tables, not one plot. Our figures are retrieval All@5 and most of the vendors' are
  end-to-end QA; one axis, or one table sorted by value, reads as a ranking across units that
  cannot be ranked. Each row names its own unit, so a screenshot of either table still says
  what it counts.
*/
export function LmeCompetitorChart() {
  return (
    <figure className={styles.figure} data-lme-self-reported="true">
      <figcaption className={styles.caption}>
        <span className={styles.captionTitle}>{LME_CHART.benchmark}: two different measurements</span>
        <span className={styles.tag}>Not comparable</span>
      </figcaption>

      <table className={styles.table}>
        <caption className={styles.groupTitle}>Tavonel C1, retrieval All@5, run here</caption>
        <thead className={styles.srOnly}>
          <tr>
            <th scope="col">Questions covered</th>
            <th scope="col">Score</th>
            <th scope="col">Count</th>
          </tr>
        </thead>
        <tbody>
          {LME_OURS.map((row) => (
            <tr key={row.id} className={styles.ours}>
              <th scope="row" className={styles.name}>
                <span>{row.questions} questions</span>
                <small>{row.scope}</small>
              </th>
              <td className={styles.value}>{row.value.toFixed(1)}%</td>
              <td className={styles.detail}>
                {row.passed} of {row.questions} had every gold evidence session among the five selected
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <p className={styles.fine}>
        Retrieval stage only: no reader model, no judge, no answer generated or graded. Local replay
        with BGE-M3 embeddings and a MiniLM-L-12 reranker, measured {LME_CHART.measuredOn}. The 470
        figure is the same run with the 30 abstention questions left out, not an improvement. Dataset
        longmemeval_s_cleaned.json, SHA-256 {LME_CHART.datasetSha256Prefix}; counts come from the
        500-question result file, SHA-256 {LME_CHART.resultFileSha256Prefix}.
      </p>

      <table className={styles.table}>
        <caption className={styles.groupTitle}>
          Vendors&rsquo; own published figures, other units, not reproduced here
        </caption>
        <thead className={styles.srOnly}>
          <tr>
            <th scope="col">System</th>
            <th scope="col">Published score</th>
            <th scope="col">Unit and setup</th>
          </tr>
        </thead>
        <tbody>
          {LME_REPORTED.map((row) => (
            <tr key={row.id}>
              <th scope="row" className={styles.name}>
                <a href={row.source}>{row.name}</a>
                <small>self-reported</small>
              </th>
              <td className={styles.value}>{row.value.toFixed(1)}%</td>
              <td className={styles.detail}>
                <b>{row.unit}</b>
                <span>{row.setup}</span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <ul className={styles.notes}>
        <li>
          A retrieval figure says whether the evidence was selected. An end-to-end QA figure says
          whether a model&rsquo;s answer was judged correct. We have not run the second on this
          benchmark, so this page makes no comparison and is not a ranking.
        </li>
        <li>
          Vendor figures were read from the linked pages on {LME_CHART.checkedOn}. None of this is a
          benchmark registry record and has no downloadable receipt.
        </li>
      </ul>
    </figure>
  );
}
