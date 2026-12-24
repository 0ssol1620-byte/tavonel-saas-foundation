import { LME_CHART, LME_OURS } from "@/lib/lme-competitor-chart";
import styles from "./lme-chart.module.css";

/*
  The earlier retrieval-stage measurement, kept in the archive on /benchmarks. It counts whether
  the evidence sessions were selected, so no other system's figure is set beside it here.
*/
export function LmeCompetitorChart() {
  return (
    <figure className={styles.figure} data-lme-self-reported="true">
      <figcaption className={styles.caption}>
        <span className={styles.captionTitle}>{LME_CHART.benchmark}: retrieval only</span>
        <span className={styles.tag}>Archive</span>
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

      <ul className={styles.notes}>
        <li>
          A retrieval figure says whether the evidence was selected. An end-to-end QA figure says
          whether a model&rsquo;s answer was judged correct. This table is the first kind and is
          not a ranking.
        </li>
        <li>This is not a benchmark registry record and has no downloadable receipt.</li>
      </ul>
    </figure>
  );
}
