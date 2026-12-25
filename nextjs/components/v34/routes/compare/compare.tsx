import Link from "next/link";
import RouteJsonLd from "@/components/v34/shell/route-json-ld";
import V34Page from "@/components/v34/shell/v34-page";
import { FinalCta } from "@/components/v34/ui/final-cta";
import { Hero } from "@/components/v34/ui/hero";
import { Section } from "@/components/v34/ui/section";
import { BENCHMARKS, BENCHMARKS_COPY, missedBars, ourScore, type Benchmark } from "@/lib/compare-benchmarks";
import { v34Route } from "@/lib/v34/routes";
import { COLUMNS, FINAL, HERO, LANES, LIMITS, RELATED, TABLE, type CompareColumn } from "./compare-content";
import s from "./compare.module.css";

const ORDER: readonly CompareColumn[] = ["upload", "rag", "tavonel"];

/* A hyphen is a line-break opportunity, so hyphenated names, model ids and dates are held on one line. */
const HYPHENATED = /([^\s-]+(?:-[^\s-]+)+)/;
const whole = (text: string) =>
  text.split(HYPHENATED).map((part, index) =>
    index % 2 ? <span key={index} className={s.token}>{part}</span> : part,
  );

/* The three paths as ordered lists: the order is read aloud, and each state is a word as well as a line style. */
function CompareLanes() {
  return (
    <div className={s.lanes} role="group" aria-label={LANES.label}>
      {LANES.paths.map((lane) => (
        <div key={lane.column} className={lane.column === "tavonel" ? `${s.lane} ${s.laneUs}` : s.lane}>
          <p className={s.laneName}>
            {COLUMNS[lane.column]}
            {lane.hedge ? <span className={s.hedge}> · {lane.hedge}</span> : null}
          </p>
          <ol className={s.steps}>
            {lane.steps.map((step, index) => (
              <li key={step.label} className={s.step}>
                {index > 0 ? <span className={s.arrow} aria-hidden="true">→</span> : null}
                <span className={s.node} data-kind={step.kind}>
                  {step.kind === "gate" ? <span aria-hidden="true">◆</span> : null}
                  {step.label}
                </span>
              </li>
            ))}
          </ol>
        </div>
      ))}
    </div>
  );
}

/*
  The comparison is a table by role, not by element: on a wide viewport it is a grid with a header
  row, and under 900px each row becomes one stacked block whose cells carry their own column name.
  The roles are explicit, so the stacked layout keeps the table semantics.
*/
function CompareTable() {
  return (
    <div className={s.table} role="table" aria-label={TABLE.label}>
      <div className={s.head} role="row">
        <div className={s.headCell} role="columnheader">{COLUMNS.subject}</div>
        {ORDER.map((column) => (
          <div key={column} className={column === "tavonel" ? `${s.headCell} ${s.us}` : s.headCell} role="columnheader">
            {COLUMNS[column]}
          </div>
        ))}
      </div>
      {TABLE.rows.map((row) => (
        <div key={row.label} className={s.row} role="row">
          <div className={s.rowLabel} role="rowheader">{row.label}</div>
          {ORDER.map((column) => (
            <div key={column} className={column === "tavonel" ? `${s.cell} ${s.us}` : s.cell} role="cell">
              <span className={s.cellName}>{COLUMNS[column]}</span>
              {row.cells[column]}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/* The share each row missed, as bars. Every bar is also written out in words, so the drawing is hidden from readers. */
function MissedChart({ benchmark }: { benchmark: Benchmark }) {
  return (
    <ul className={s.bars} aria-label={benchmark.title}>
      {missedBars(benchmark).map((bar) => (
        <li key={bar.system} className={bar.ours ? `${s.barRow} ${s.barUs}` : s.barRow}>
          <span className={s.barName}>{whole(bar.system)}</span>
          <span className={s.barValue}>{bar.label}</span>
          <span className={s.barTrack} aria-hidden="true">
            <span className={s.barFill} style={{ width: bar.width }} />
          </span>
        </li>
      ))}
    </ul>
  );
}

/*
  One table per benchmark. Under 640px each row is drawn as a card, and changing an element's display can drop
  its native table role, so the roles are written out.
*/
function BenchmarkTable({ benchmark }: { benchmark: Benchmark }) {
  const { chartNote, columns, oursGroup, publishedGroup, sourceLabel, tableCaption } = BENCHMARKS_COPY;
  const primary = benchmark.ours[0]!;
  return (
    <div className={s.bench}>
      <h3 className={s.benchTitle}>{benchmark.title}</h3>
      <MissedChart benchmark={benchmark} />
      <p className={s.chartNote}>{chartNote}</p>
      <table className={s.benchTable} role="table">
        <caption className={s.benchCaption}>{`${tableCaption}: ${benchmark.title}`}</caption>
        <thead className={s.benchHead} role="rowgroup">
          <tr role="row">
            <th scope="col" role="columnheader" className={`${s.benchCell} ${s.colSystem}`}>{columns.system}</th>
            <th scope="col" role="columnheader" className={`${s.benchCell} ${s.colScore}`}>{columns.score}</th>
            <th scope="col" role="columnheader" className={s.benchCell}>{columns.condition}</th>
          </tr>
        </thead>
        <tbody className={`${s.benchBody} ${s.benchUs}`} role="rowgroup">
          <tr className={s.benchGroupRow} role="row">
            <th scope="rowgroup" role="rowheader" colSpan={3} className={`${s.benchCell} ${s.benchGroup}`}>{oursGroup}</th>
          </tr>
          {benchmark.ours.filter((row) => !row.secondary).map((row) => (
            <tr key={row.system} className={s.benchRow} role="row">
              <th scope="row" role="rowheader" className={s.benchCell}>{whole(row.system)}</th>
              <td role="cell" className={`${s.benchCell} ${s.score}`}>
                {ourScore(row).toFixed(1)}%
                <span className={s.count}>{row.passed} of {row.total} {row.unit}</span>
              </td>
              <td role="cell" className={`${s.benchCell} ${s.benchText}`}>{whole(row.condition)}</td>
            </tr>
          ))}
        </tbody>
        <tbody className={s.benchBody} role="rowgroup">
          <tr className={s.benchGroupRow} role="row">
            <th scope="rowgroup" role="rowheader" colSpan={3} className={`${s.benchCell} ${s.benchGroup}`}>{publishedGroup}</th>
          </tr>
          {benchmark.published.map((row) => (
            <tr key={row.system} className={s.benchRow} role="row">
              <th scope="row" role="rowheader" className={s.benchCell}>{whole(row.system)}</th>
              <td role="cell" className={`${s.benchCell} ${s.score}`}>{row.score.toFixed(1)}%</td>
              <td role="cell" className={`${s.benchCell} ${s.benchText}`}>
                {whole(row.condition)}{" "}
                <a className={`${s.textLink} ${s.sourceLink}`} href={row.source} rel="noopener noreferrer" aria-label={`${sourceLabel}: ${row.system}, ${benchmark.title}`}>
                  {sourceLabel}
                </a>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {benchmark.ours.filter((row) => row.secondary).map((row) => (
        <p key={row.system} className={s.benchNote}>
          {whole(BENCHMARKS_COPY.secondaryJudge(primary, row))}
        </p>
      ))}
      <p className={s.benchNote}>{whole(benchmark.note)}</p>
      {benchmark.footnote ? <p className={s.benchNote}>¹ {whole(benchmark.footnote)}</p> : null}
      {benchmark.attribution ? <p className={s.benchNote}>{whole(benchmark.attribution)}</p> : null}
    </div>
  );
}

/** The page body, without the V34 frame, so it can be rendered on its own. */
export function CompareBody() {
  return (
    <>
      <RouteJsonLd route="compare" />
      <Hero variant="sub" surface="deep" eyebrow={HERO.eyebrow} title={v34Route("compare").heading} lead={HERO.lead} />

      <Section surface="deep" eyebrow={TABLE.eyebrow} title={TABLE.title} lead={TABLE.lead}>
        <CompareLanes />
        <CompareTable />
      </Section>

      <Section surface="deep" eyebrow={BENCHMARKS_COPY.eyebrow} title={BENCHMARKS_COPY.title} lead={BENCHMARKS_COPY.lead}>
        {BENCHMARKS.map((benchmark) => (
          <BenchmarkTable key={benchmark.id} benchmark={benchmark} />
        ))}
      </Section>

      <Section surface="deep" eyebrow={LIMITS.eyebrow} title={LIMITS.title} lead={LIMITS.lead}>
        <ul className={s.limits}>
          {LIMITS.items.map((item) => (
            <li key={item.title} className={s.limit}>
              <h3 className={s.limitTitle}>{item.title}</h3>
              <p className={s.limitText}>{item.text}</p>
            </li>
          ))}
        </ul>
        <p className={s.limitsLink}>
          <Link className={s.textLink} href={LIMITS.link.href} prefetch={false}>{LIMITS.link.label}</Link>
        </p>
        {RELATED.map((link) => (
          <p key={link.href} className={s.limitsLink}>
            <Link className={s.textLink} href={link.href} prefetch={false}>{link.label}</Link>
          </p>
        ))}
      </Section>

      <FinalCta title={FINAL.title} note={FINAL.note} cta={FINAL.cta} secondary={FINAL.secondary} tone="deep" />
    </>
  );
}

export default function Compare() {
  return (
    <V34Page route="compare" surface="deep">
      <CompareBody />
    </V34Page>
  );
}
