import type { ReactNode } from "react";
import type { AnswerCell, AnswerTable } from "@/lib/answer-pages";
import { ANSWER_PATHS } from "@/lib/answer-paths";
import s from "./answer-page-visuals.module.css";

/*
  Pictures of what an answer page already says. Server-rendered, no script, no image files, no motion.
  The score chart reads the page's own table, so it can never hold a figure the table does not; the fit
  cards and the limits list restate sentences of the page they sit on and add no score.
*/

const text = (cell: AnswerCell | undefined) => (cell === undefined ? "" : typeof cell === "string" ? cell : cell.text);

/** A score cell as a share of one: a percentage, or "487 of 500" / "487 / 500". Anything else is not a score. */
export function scoreShare(value: string): number | null {
  const percent = value.match(/(\d+(?:\.\d+)?)%/);
  if (percent) return Number(percent[1]) <= 100 ? Number(percent[1]) / 100 : null;
  const count = value.match(/^\D*(\d+)\s*(?:of|\/)\s*(\d+)/);
  if (!count) return null;
  const [passed, total] = [Number(count[1]), Number(count[2])];
  return total > 0 && passed <= total ? passed / total : null;
}

export type ScoreBar = {
  readonly system: string;
  readonly score: string;
  readonly share: number;
  readonly ours: boolean;
  readonly tags: readonly string[];
};

/** The bars of a table with a "Score" column, in the table's own order so the chart implies no ranking. */
export function scoreBars(table: AnswerTable): readonly ScoreBar[] {
  const scoreAt = table.columns.indexOf("Score");
  if (scoreAt < 0) return [];
  const conditionAt = table.columns.findIndex((column) => /condition/i.test(column));
  const bars = table.rows.flatMap((row) => {
    const system = text(row[0]);
    const score = text(row[scoreAt]);
    const share = scoreShare(score);
    if (share === null) return [];
    const condition = text(row[conditionAt]);
    const ours = table.columns[0] === "Benchmark" || /tavonel/i.test(system) || condition.startsWith("Our research run");
    const tags = [ours ? "Our research run" : "Not run on our side"];
    if (/self-graded|answers and grades/i.test(`${system} ${condition}`)) tags.push("Self-graded");
    else if (/judge[^.]*not (?:stated|named)/i.test(condition)) tags.push("Judge not stated");
    else if (/human-graded/i.test(condition) || (/judge/i.test(condition) && !/gpt-4o/i.test(condition))) tags.push("Different judge");
    if (/not held-out/i.test(condition)) tags.push("Not held-out");
    return [{ system, score, share, ours, tags }];
  });
  return bars.length > 1 ? bars : [];
}

export function ScoreChart({ table }: { table: AnswerTable }) {
  const bars = scoreBars(table);
  if (!bars.length) return null;
  const perBenchmark = table.columns[0] === "Benchmark";
  return (
    <figure className={s.chart} data-answer-visual="score-chart">
      <figcaption className={s.caption}>
        <span className={s.legend}>
          <span className={`${s.key} ${s.keyOurs}`}>Tavonel research run</span>
          {bars.some((bar) => !bar.ours) ? <span className={`${s.key} ${s.keyOther}`}>Published by others</span> : null}
        </span>
        <span>
          {perBenchmark
            ? "Each bar is a different benchmark, so do not compare one bar with another."
            : "Not a ranking: setups differ between rows. Rows are in table order."}{" "}
          Bars start at zero.
        </span>
      </figcaption>
      <ul className={s.bars}>
        {bars.map((bar) => (
          <li key={bar.system} className={bar.ours ? `${s.bar} ${s.ours}` : s.bar}>
            <span className={s.barName}>{bar.system}</span>
            <span className={s.barScore}>{bar.score}</span>
            <span className={s.track} aria-hidden="true">
              <span className={s.fill} style={{ width: `${Math.round(bar.share * 1000) / 10}%` }} />
            </span>
            <span className={s.tags}>
              {bar.tags.map((tag) => <span key={tag} className={s.tag}>{tag}</span>)}
            </span>
          </li>
        ))}
      </ul>
    </figure>
  );
}

type Fit = { readonly name: string; readonly points: readonly string[] };

export const FIT: Readonly<Record<string, { readonly other: Fit; readonly tavonel: Fit }>> = {
  [ANSWER_PATHS.claudeCitations]: {
    other: { name: "Check by hand", points: ["Any PDF, with nothing to set up", "You ask for the exact sentence and its page", "You search the file and compare"] },
    tavonel: { name: "A Tavonel World over MCP", points: ["get_evidence returns the page and bounding box", "Each region names its source version", "Needs an API key and your own active World"] },
  },
  [ANSWER_PATHS.parsers]: {
    other: { name: "A document parser", points: ["You need documents read for a pipeline you build", "You want a parser measured in the paper's table", "Per-page list price decides: compare it below"] },
    tavonel: { name: "Tavonel C-1", points: ["You need a versioned World, not only parsed text", "Records must keep their evidence regions", "A person approves before content becomes active"] },
  },
  [ANSWER_PATHS.builtInUploads]: {
    other: { name: "Claude Projects or OpenAI file search", points: ["A handful of files to read and ask about", "Files that change rarely", "A person can check an answer by opening the file", "Faster to set up, with no compile step"] },
    tavonel: { name: "Tavonel C-1", points: ["You must point to the page and region behind an answer", "You need to see what changed between versions", "A person must approve content before an AI reads it", "Not a way to upload bigger files"] },
  },
  [ANSWER_PATHS.notebooklm]: {
    other: { name: "NotebookLM", points: ["A person studying their own sources", "A quick read of a few sources", "Add sources and ask, with a free tier"] },
    tavonel: { name: "Tavonel C-1", points: ["Software, not only a person, has to read the material", "Answers point back to source version, page and bounding box", "Read over MCP or the HTTP API"] },
  },
};

export const NOT_SHOWN: Readonly<Record<string, readonly string[]>> = {
  [ANSWER_PATHS.claudeCitations]: [
    "That a cited region shows the statement is true.",
    "That a prompt can force Claude to quote or abstain.",
    "A check of the claim for you: the evidence fields say where to look.",
  ],
  [ANSWER_PATHS.memory]: [
    "A like-for-like run of these systems with one reader and one judge.",
    "That the shipped product reaches our research figure.",
    "Price, latency or features: this page holds benchmark figures only.",
  ],
  [ANSWER_PATHS.rag]: [
    "An accuracy score for citation-region placement.",
    "That the shipped product reaches these research scores.",
    "A judgement of whether the matched regions answer your question.",
  ],
  [ANSWER_PATHS.parsers]: [
    "A like-for-like run against either parser vendor.",
    "Accuracy over the full field set: ours is a subset, and its image-routing rule was written from errors on the same documents.",
    "A Tavonel price in the paper's list-price table.",
  ],
  [ANSWER_PATHS.builtInUploads]: [
    "A side-by-side test of these tools on the same files.",
    "That another product cannot do what its documentation does not state.",
    "That a cited region means the answer is correct.",
  ],
  [ANSWER_PATHS.notebooklm]: [
    "A head-to-head accuracy test against NotebookLM.",
    "That NotebookLM cannot do what its help pages do not state.",
    "That a cited region means the answer is correct.",
  ],
};

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg className={s.icon} viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {children}
    </svg>
  );
}

const DOCUMENT = <><path d="M6 3h8l4 4v14H6z" /><path d="M14 3v4h4M9 12h6M9 16h6" /></>;
const LAYERS = <><path d="m12 3 9 5-9 5-9-5z" /><path d="m3 12.5 9 5 9-5M3 17l9 5 9-5" /></>;
const PIN = <><path d="M5 4h14v16H5z" /><path d="M8 8h8v4H8zM8 16h5" /></>;
const ANSWER = <><path d="M4 5h16v11H10l-5 4v-4H4z" /><path d="m9 10.5 2 2 4-4" /></>;

export function FitCards({ path }: { path: string }) {
  const fit = FIT[path];
  if (!fit) return null;
  return (
    <div className={s.fit} data-answer-visual="fit-cards">
      {[fit.other, fit.tavonel].map((side) => {
        const tavonel = side === fit.tavonel;
        return (
          <div key={side.name} className={tavonel ? `${s.card} ${s.cardTavonel}` : s.card}>
            <span className={s.badge}><Icon>{tavonel ? LAYERS : DOCUMENT}</Icon></span>
            <h3 className={s.cardTitle}>{side.name}</h3>
            <ul className={s.checks}>
              {side.points.map((point) => (
                <li key={point} className={s.check}>
                  <Icon><path d="m5 12.5 4.5 4.5L19 7.5" /></Icon>
                  <span>{point}</span>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </div>
  );
}

const FLOW = [
  { icon: DOCUMENT, name: "Documents", detail: "Your source files" },
  { icon: LAYERS, name: "OCR and compile", detail: "A person approves the candidate" },
  { icon: PIN, name: "Page citations", detail: "Source version, page, box" },
  { icon: ANSWER, name: "AI answer", detail: "Your model writes it" },
] as const;

export const showsFlow = (path: string) => path.startsWith("/compare/") || path.startsWith("/guide/");

export function FlowDiagram() {
  return (
    <figure className={s.flowFigure} data-answer-visual="flow">
      <ol className={s.flow}>
        {FLOW.map((node, index) => (
          <li key={node.name} className={s.node}>
            <span className={s.badge}><Icon>{node.icon}</Icon></span>
            <span className={s.nodeName}>{node.name}</span>
            <span className={s.nodeDetail}>{node.detail}</span>
            {index < FLOW.length - 1 ? (
              <span className={s.arrow} aria-hidden="true">
                <Icon><path d="M4 12h15m-5-5 5 5-5 5" /></Icon>
              </span>
            ) : null}
          </li>
        ))}
      </ol>
      <figcaption className={s.flowCaption}>A citation shows where to check. Open the page before you rely on the answer.</figcaption>
    </figure>
  );
}

export const isNotShownTable = (table: AnswerTable) => /^what we have not shown$/i.test(table.title);

/** The amber-edged list of limits. A page that carries its own "What we have not shown" table is drawn from that. */
export function NotShown({ items }: { items: readonly { readonly title: string; readonly detail?: string }[] }) {
  return (
    <ul className={s.limits} data-answer-visual="not-shown">
      {items.map((item) => (
        <li key={item.title} className={s.limit}>
          <span className={item.detail ? s.limitTitle : undefined}>{item.title}</span>
          {item.detail ? <span className={s.limitDetail}>{item.detail}</span> : null}
        </li>
      ))}
    </ul>
  );
}
