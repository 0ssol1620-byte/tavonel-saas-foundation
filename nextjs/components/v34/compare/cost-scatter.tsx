import { measured, MISSING_LABEL, ORIGIN_LABEL, type Measure, type Origin } from "./measure";
import { MeasureText } from "./source-note";
import { StackTable } from "./stack-table";
import s from "./compare-visuals.module.css";

export interface ScatterPoint {
  readonly name: string;
  readonly origin: Origin;
  /** A price or cost above zero, in the chart's `costUnit`. */
  readonly cost: Measure;
  /** A score from 0 to 100, higher is better. */
  readonly quality: Measure;
}

const LEFT = 36;
const RIGHT = 308;
const TOP = 16;
const BOTTOM = 214;

/** 1, 2 and 5 of each decade inside the range: the marks a log axis can be read by. */
export function logTicks(low: number, high: number): number[] {
  const ticks: number[] = [];
  for (let power = Math.floor(Math.log10(low)); power <= Math.ceil(Math.log10(high)); power += 1) {
    for (const step of [1, 2, 5]) {
      const tick = Number((step * 10 ** power).toPrecision(1));
      if (tick >= low && tick <= high) ticks.push(tick);
    }
  }
  return ticks;
}

const round = (value: number) => Math.round(value * 10) / 10;

/*
  Score against cost, cost on a log scale. A system needs both figures to be placed; one with either
  missing is named under the chart with the reason and gets no point.
*/
export function CostScatter({ title, costUnit, qualityLabel, points, note }: {
  title: string;
  /** For example "US$ per 1,000 pages". */
  costUnit: string;
  /** What the score is, for example "Per-field accuracy (%)". */
  qualityLabel: string;
  points: readonly ScatterPoint[];
  note?: string;
}) {
  const read = points.map((point) => ({
    ...point,
    x: measured(point.cost, Number.MIN_VALUE, Number.MAX_VALUE, `${point.name}, cost`),
    y: measured(point.quality, 0, 100, `${point.name}, score`),
  }));
  const placed = read.flatMap((point) => (point.x === null || point.y === null ? [] : [{ ...point, x: point.x, y: point.y }]));
  const unplaced = read.filter((point) => point.x === null || point.y === null);

  const low = Math.min(...placed.map((point) => point.x)) / 1.8;
  const high = Math.max(...placed.map((point) => point.x)) * 1.8;
  /* The axis starts at 60, or lower when a score is below it, so no point is ever clipped. */
  const floor = Math.min(60, Math.floor(Math.min(100, ...placed.map((point) => point.y)) / 10) * 10);
  const px = (value: number) => round(LEFT + ((Math.log10(value) - Math.log10(low)) / (Math.log10(high) - Math.log10(low))) * (RIGHT - LEFT));
  const py = (value: number) => round(BOTTOM - ((value - floor) / (100 - floor)) * (BOTTOM - TOP));
  const step = 100 - floor > 60 ? 20 : 10;
  const yTicks = Array.from({ length: Math.floor((100 - floor) / step) + 1 }, (_, index) => 100 - index * step);

  return (
    <figure className={s.figure} data-compare-visual="scatter">
      <figcaption className={s.title}>{title}</figcaption>
      {placed.length === 0 ? (
        <p className={s.empty} data-state="empty">No system has both a measured score and a measured cost, so no chart is drawn.</p>
      ) : (
        <>
          <p className={s.chartNote}>{qualityLabel} against cost ({costUnit}, log scale). Higher and further left is better. The score axis starts at {floor}.</p>
          <svg className={s.svg} viewBox="0 0 320 254" role="img" aria-label={`${title}. ${qualityLabel} against ${costUnit}. The figures are in the table below.`}>
            {yTicks.map((tick) => (
              <g key={tick}>
                <line className={s.grid} x1={LEFT} y1={py(tick)} x2={RIGHT} y2={py(tick)} />
                <text className={s.tick} x={LEFT - 6} y={py(tick) + 4} textAnchor="end">{tick}</text>
              </g>
            ))}
            {logTicks(low, high).map((tick) => (
              <text key={tick} className={s.tick} x={px(tick)} y={BOTTOM + 16} textAnchor="middle">{tick}</text>
            ))}
            <text className={s.tick} x={(LEFT + RIGHT) / 2} y={BOTTOM + 34} textAnchor="middle">{costUnit}</text>
            <text className={s.tick} x={LEFT + 4} y={TOP + 2}>★ Better</text>
            {placed.map((point, index) => {
              const x = px(point.x);
              const y = py(point.y);
              const flip = x > (LEFT + RIGHT) / 2;
              /* A name that would sit on an earlier one goes under its point. */
              const crowded = placed.slice(0, index).some((other) => Math.abs(px(other.x) - x) < 90 && Math.abs(py(other.y) - y) < 16);
              return (
                <g key={point.name} className={point.origin === "ours" ? s.ours : s.other} data-point={point.origin}>
                  <line className={s.drop} x1={x} y1={y} x2={x} y2={BOTTOM} />
                  <circle className={s.dot} cx={x} cy={y} r={5}>
                    <title>{`${point.name}: ${point.y}, ${point.x} ${costUnit}`}</title>
                  </circle>
                  <text className={s.pointLabel} x={flip ? x - 9 : x + 9} y={crowded ? y + 18 : y - 7} textAnchor={flip ? "end" : "start"}>
                    {point.name}
                  </text>
                </g>
              );
            })}
          </svg>
        </>
      )}
      {unplaced.length ? (
        <ul className={s.unplaced} aria-label="Not plotted">
          {unplaced.map((point) => (
            <li key={point.name}>
              Not plotted: {point.name} —{" "}
              {[
                point.cost.status === "measured" ? null : `cost: ${MISSING_LABEL[point.cost.status].toLowerCase()}`,
                point.quality.status === "measured" ? null : `score: ${MISSING_LABEL[point.quality.status].toLowerCase()}`,
              ].filter(Boolean).join(", ")}
            </li>
          ))}
        </ul>
      ) : null}
      {points.length ? (
        <StackTable
          caption={`${title}: figures and sources`}
          columns={["System", "Score", `Cost (${costUnit})`]}
          rows={points.map((point) => ({
            label: `${point.name} (${ORIGIN_LABEL[point.origin]})`,
            cells: [<MeasureText key="q" measure={point.quality} unit="" />, <MeasureText key="c" measure={point.cost} unit="" />],
          }))}
        />
      ) : null}
      {note ? <p className={s.note}>{note}</p> : null}
    </figure>
  );
}
