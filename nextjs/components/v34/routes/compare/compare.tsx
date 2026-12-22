import Link from "next/link";
import RouteJsonLd from "@/components/v34/shell/route-json-ld";
import V34Page from "@/components/v34/shell/v34-page";
import { FinalCta } from "@/components/v34/ui/final-cta";
import { Hero } from "@/components/v34/ui/hero";
import { Section } from "@/components/v34/ui/section";
import { v34Route } from "@/lib/v34/routes";
import { COLUMNS, FINAL, HERO, LANES, LIMITS, TABLE, type CompareColumn } from "./compare-content";
import s from "./compare.module.css";

const ORDER: readonly CompareColumn[] = ["upload", "rag", "tavonel"];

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
