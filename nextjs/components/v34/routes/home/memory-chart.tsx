"use client";

import { useState } from "react";
import type { MEMORY_CHART, MemoryRow } from "@/lib/v34/home-benchmarks";
import s from "./memory-chart.module.css";

/*
  The LongMemEval-S comparison. Every figure and label arrives as a prop from lib/v34/home-benchmarks.ts, so this
  client module carries no number of its own and imports nothing from the server. The server render is the default
  view, errors out of all questions, so the chart reads without script.
*/

type Chart = typeof MEMORY_CHART;
export type ChartMode = keyof Chart["modes"];
type ChartedRow = MemoryRow & { readonly passed: number };

const isCharted = (row: MemoryRow): row is ChartedRow => row.passed !== undefined && row.otherMetric === undefined;

/** The charted rows: fewest misses first, which is also highest accuracy first. */
export const chartedRows = (chart: Chart): ChartedRow[] =>
  (chart.rows as readonly MemoryRow[]).filter(isCharted).sort((a, b) => chart.questions - a.passed - (chart.questions - b.passed));

/** Bar length as a percentage of the track. */
export function barWidth(chart: Chart, mode: ChartMode, row: ChartedRow): number {
  if (mode === "full") return row.value;
  if (mode === "zoom") return ((row.value - chart.zoomFloor) / (chart.fullScore - chart.zoomFloor)) * chart.fullScore;
  const most = Math.max(...chartedRows(chart).map((entry) => chart.questions - entry.passed));
  return ((chart.questions - row.passed) / most) * chart.fullScore;
}

/** A competitor's misses against ours: a multiple when it misses more, a plain difference when it misses fewer. */
export function versusOurs(chart: Chart, row: ChartedRow): string | undefined {
  const ours = chartedRows(chart).find((entry) => entry.ours);
  if (!ours || row.ours) return undefined;
  const mine = chart.questions - ours.passed;
  const theirs = chart.questions - row.passed;
  return theirs >= mine ? `${(theirs / mine).toFixed(1)}×` : `${mine - theirs} fewer`;
}

function Name({ row }: { row: MemoryRow }) {
  if (!row.source) return <>{row.name}</>;
  return (
    <a className={s.source} href={row.source} target="_blank" rel="noopener noreferrer" title={`${row.name}: published source`}>
      {row.name}
    </a>
  );
}

export function MemoryChartView({ chart, mode, onMode }: { chart: Chart; mode: ChartMode; onMode: (mode: ChartMode) => void }) {
  const notes = (chart.rows as readonly MemoryRow[]).filter((row) => !isCharted(row));
  return (
    <figure className={s.chart} data-memory-chart="" data-mode={mode}>
      <figcaption className={s.head}>
        <h3 className={s.title}>{chart.title}</h3>
        <p className={s.caption}>{chart.caption}</p>
      </figcaption>
      <div className={s.modes} role="group" aria-label="Chart view">
        {(Object.keys(chart.modes) as ChartMode[]).map((key) => (
          <button key={key} type="button" className={s.mode} aria-pressed={key === mode} data-mode-option={key} onClick={() => onMode(key)}>
            {chart.modes[key]}
          </button>
        ))}
      </div>
      <p className={s.axisNote} data-axis-note="">{chart.notes[mode]}</p>
      <ol className={s.rows}>
        {chartedRows(chart).map((row) => {
          const misses = chart.questions - row.passed;
          const ratio = mode === "misses" ? versusOurs(chart, row) : undefined;
          return (
            <li key={row.id} className={row.ours ? `${s.row} ${s.ours}` : s.row} data-bar={row.id}>
              <span className={s.name}>
                <Name row={row} />
                {row.tag ? <span className={s.tag}>{row.tag}</span> : null}
              </span>
              <span className={s.value}>
                {mode === "misses" ? (
                  <>
                    <span className={s.number}>{misses}</span>
                    <span className={s.unit}>{` misses / ${chart.questions}`}</span>
                    {ratio ? <span className={s.ratio}>{ratio}</span> : null}
                  </>
                ) : (
                  <span className={s.number}>{row.value.toFixed(1)}%</span>
                )}
              </span>
              <span className={s.track} aria-hidden="true">
                <span className={s.fill} style={{ width: `${barWidth(chart, mode, row)}%` }} />
              </span>
              <span className={s.note}>{row.condition}</span>
            </li>
          );
        })}
      </ol>
      {mode === "misses" ? null : (
        <p className={s.scale} aria-hidden="true">
          <span>{mode === "zoom" ? chart.zoomFloor : 0}%</span>
          <span>{chart.fullScore}%</span>
        </p>
      )}
      <ul className={s.others}>
        {notes.map((row) => (
          <li key={row.id} className={s.other} data-note-row={row.id}>
            <span className={s.name}>
              <Name row={row} />
              {row.tag ? <span className={s.tag}>{row.tag}</span> : null}
            </span>
            {/* A different metric, so it sits in the sentence, never in the column the misses are in. */}
            <span className={s.note}>
              <strong className={s.flag}>{`${row.value.toFixed(1)}% · ${row.otherMetric}. `}</strong>
              {row.condition}
            </span>
          </li>
        ))}
      </ul>
      <p className={s.footnote}>{chart.footnote}</p>
    </figure>
  );
}

export function MemoryChart({ chart }: { chart: Chart }) {
  const [mode, setMode] = useState<ChartMode>("misses");
  return <MemoryChartView chart={chart} mode={mode} onMode={setMode} />;
}
