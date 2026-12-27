import { measured, NOT_MEASURED, ORIGIN_LABEL, type Measure, type Origin } from "./measure";
import { MeasureText } from "./source-note";
import { StackTable } from "./stack-table";
import s from "./compare-visuals.module.css";

export interface RadarAxis {
  readonly key: string;
  /** Printed beside the spoke. Keep it to 13 characters so it fits a phone. */
  readonly label: string;
}

export interface RadarSeries {
  readonly name: string;
  readonly origin: Origin;
  /** Scores from 0 to 100, higher is better, by axis key. A key left out reads as not measured. */
  readonly values: Readonly<Record<string, Measure>>;
}

export type SixAxes = readonly [RadarAxis, RadarAxis, RadarAxis, RadarAxis, RadarAxis, RadarAxis];

const CX = 160;
const CY = 150;
const R = 80;

const at = (index: number, radius: number): readonly [number, number] => {
  const angle = ((index * 60 - 90) * Math.PI) / 180;
  return [Math.round((CX + radius * Math.cos(angle)) * 10) / 10, Math.round((CY + radius * Math.sin(angle)) * 10) / 10];
};
const ring = (radius: number) => [0, 1, 2, 3, 4, 5].map((index) => at(index, radius).join(",")).join(" ");
/* Label anchor per spoke: top, upper right, lower right, bottom, lower left, upper left. */
const LABEL_AT = [[160, 42], [265, 84], [265, 206], [160, 248], [55, 206], [55, 84]] as const;

/*
  A six-spoke score chart, drawn on the server with no script. A system measured on all six spokes is a
  closed shape. With any spoke missing it has no shape: only its measured points, joined where two
  neighbouring spokes were both measured, so an unrun dimension is never drawn as a low score.
*/
export function RadarChart({ title, axes, series, note }: {
  title: string;
  axes: SixAxes;
  series: readonly [RadarSeries, RadarSeries];
  note?: string;
}) {
  const plotted = series.map((entry) => ({
    ...entry,
    points: axes.map((axis, index) => {
      const value = measured(entry.values[axis.key] ?? NOT_MEASURED, 0, 100, `${entry.name}, ${axis.label}`);
      return value === null ? null : { at: at(index, (value / 100) * R), value, axis: axis.label };
    }),
  }));
  const empty = plotted.every((entry) => entry.points.every((point) => point === null));

  return (
    <figure className={s.figure} data-compare-visual="radar">
      <figcaption className={s.title}>{title}</figcaption>
      {empty ? (
        <p className={s.empty} data-state="empty">No measured scores yet, so no chart is drawn.</p>
      ) : (
        <>
          <ul className={s.legend}>
            {plotted.map((entry) => {
              const count = entry.points.filter(Boolean).length;
              return (
                <li key={entry.name} className={s.key} data-origin={entry.origin}>
                  <span className={s.swatch} aria-hidden="true" />
                  <span>
                    {entry.name}
                    <span className={s.detail}> · {ORIGIN_LABEL[entry.origin]} · {count} of 6 measured</span>
                  </span>
                </li>
              );
            })}
          </ul>
          <svg className={s.svg} viewBox="0 24 320 244" role="img" aria-label={`${title}. Scores from 0 to 100. The figures are in the table below.`}>
            {[R, R / 2].map((radius) => <polygon key={radius} className={s.grid} points={ring(radius)} />)}
            {axes.map((axis, index) => {
              const [x, y] = at(index, R);
              const missing = plotted.filter((entry) => !entry.points[index]).length;
              const [lx, ly] = LABEL_AT[index]!;
              return (
                <g key={axis.key}>
                  <line className={s.grid} x1={CX} y1={CY} x2={x} y2={y} />
                  <text className={s.axisLabel} x={lx} y={ly} textAnchor="middle">{axis.label}</text>
                  {missing ? (
                    <text className={s.naLabel} x={lx} y={ly + 14} textAnchor="middle">{missing === 2 ? "n/a" : "partly n/a"}</text>
                  ) : null}
                </g>
              );
            })}
            <text className={s.tick} x={CX + 4} y={CY - R / 2 - 2}>50</text>
            <text className={s.tick} x={CX + 4} y={CY - R - 2}>100</text>
            {plotted.map((entry) => {
              const kind = entry.origin === "ours" ? s.ours : s.other;
              const complete = entry.points.every(Boolean);
              return (
                <g key={entry.name} className={kind} data-series={entry.origin}>
                  {complete ? (
                    <polygon className={s.shape} points={entry.points.map((point) => point!.at.join(",")).join(" ")} />
                  ) : (
                    entry.points.map((point, index) => {
                      const next = entry.points[(index + 1) % 6];
                      return point && next ? (
                        <line key={index} className={s.edge} x1={point.at[0]} y1={point.at[1]} x2={next.at[0]} y2={next.at[1]} />
                      ) : null;
                    })
                  )}
                  {entry.points.map((point) =>
                    point ? (
                      <circle key={point.axis} className={s.dot} cx={point.at[0]} cy={point.at[1]} r={4}>
                        <title>{`${entry.name}, ${point.axis}: ${point.value}`}</title>
                      </circle>
                    ) : null,
                  )}
                </g>
              );
            })}
          </svg>
        </>
      )}
      <StackTable
        caption={`${title}: figures and sources`}
        columns={["Dimension", ...series.map((entry) => `${entry.name} (${ORIGIN_LABEL[entry.origin]})`)]}
        oursColumn={series.findIndex((entry) => entry.origin === "ours") + 1 || undefined}
        rows={axes.map((axis) => ({
          label: axis.label,
          cells: series.map((entry) => <MeasureText key={entry.name} measure={entry.values[axis.key] ?? NOT_MEASURED} unit="" />),
        }))}
      />
      {note ? <p className={s.note}>{note}</p> : null}
    </figure>
  );
}
