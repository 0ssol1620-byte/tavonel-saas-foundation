import { RESULT_BOARDS, type ResultRow } from "@/lib/e2e-results";
import { LME_MISSES_HREF } from "@/lib/v34/home-benchmarks";
import { JUDGING_LABEL, figure, type LeaderboardBoard } from "./leaderboard-model";
import { Leaderboard } from "./leaderboard";
import styles from "./overview.module.css";

/*
  The first screen of /benchmarks: four figures and one sortable table (numbers only; the bars are in the boards below). Nothing here is typed in by
  hand; every number is read from RESULT_BOARDS, the same rows the boards further down draw.
*/
const ourRow = (boardId: string, name: string): ResultRow => {
  const row = RESULT_BOARDS.find((board) => board.id === boardId)?.groups.flatMap((group) => group.rows)
    .find((candidate) => candidate.ours && candidate.name === name);
  if (!row || row.passed === undefined || row.total === undefined) throw new Error(`No counted row ${boardId}/${name}`);
  return row;
};

const counted = (row: ResultRow) => `${row.passed!.toLocaleString("en-US")}/${row.total!.toLocaleString("en-US")}`;

const LME = ourRow("longmemeval-s", "Tavonel, official judge model");
const FINANCE = ourRow("financebench", "Tavonel, claude-opus-5-6 judge");
const FINANCE_STRICT = ourRow("financebench", "Tavonel, strict gpt-4o judge");
const MULTIHOP = ourRow("multihop-rag", "Tavonel, gpt-4o judge");
const MULTIHOP_RULES = ourRow("multihop-rag", "Tavonel, rule-graded");

const CARDS = [
  { label: "LongMemEval-S", value: figure(LME), count: counted(LME), lines: [JUDGING_LABEL[LME.judging!], "Not held-out"], mint: true },
  { label: "FinanceBench", value: figure(FINANCE), count: counted(FINANCE), lines: [JUDGING_LABEL[FINANCE.judging!], `Gold evidence page given. Independent strict judge: ${counted(FINANCE_STRICT)}`], mint: false },
  { label: "MultiHop-RAG sample", value: figure(MULTIHOP), count: counted(MULTIHOP), lines: [JUDGING_LABEL[MULTIHOP.judging!], "Not held-out", `Footnote, same answers rule-graded: ${figure(MULTIHOP_RULES)} (${counted(MULTIHOP_RULES)})`], mint: true },
] as const;

const BOARD_NAME: Record<string, string> = {
  "longmemeval-s": "LongMemEval-S",
  financebench: "FinanceBench",
  "realdoc-bench": "RealDoc-Bench",
  "forty-questions": "40 questions",
  "multihop-rag": "MultiHop-RAG",
  locomo: "LoCoMo",
};

const BOARDS: readonly LeaderboardBoard[] = RESULT_BOARDS.map((board) => {
  return {
    id: board.id,
    name: BOARD_NAME[board.id] ?? board.title,
    title: board.title,
    measure: board.measure,
    rows: board.groups.flatMap((group) => group.rows).filter((row) => !row.secondary),
  };
});

export function BenchmarksOverview() {
  return (
    <>
      <h2 className={styles.heading}>At a glance</h2>
      <ul className={styles.kpis} data-kpis="">
        {CARDS.map((card) => (
          <li className={card.mint ? `${styles.kpi} ${styles.mint}` : styles.kpi} key={card.label}>
            <span className={styles.label}>{card.label}</span>
            <strong className={styles.figure}>{card.value}<small>{card.count}</small></strong>
            {card.lines.map((line) => <span className={styles.how} key={line}>{line}</span>)}
          </li>
        ))}
        <li className={styles.kpi}>
          <span className={styles.label}>Published misses</span>
          <strong className={styles.figure}>{LME.total! - LME.passed!}<small>LongMemEval-S</small></strong>
          <span className={styles.how}>Marked wrong by the gpt-4o judge</span>
          <span className={styles.how}><a href={LME_MISSES_HREF}>Read them (JSON)</a></span>
        </li>
      </ul>
      <p className={styles.legend}>
        A mint top edge marks a score graded by a judge model other than the reader. All three scores are our own runs.
      </p>

      <h2 className={styles.heading}>Scores by benchmark</h2>
      <Leaderboard boards={BOARDS} />
    </>
  );
}
