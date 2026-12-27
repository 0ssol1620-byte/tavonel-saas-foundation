import type { Measure, Source } from "./measure";
import { MISSING_LABEL } from "./measure";
import s from "./compare-visuals.module.css";

export function SourceLink({ source }: { source: Source }) {
  return source.href ? (
    <a className={s.link} href={source.href} rel="noopener noreferrer">{source.label}</a>
  ) : (
    <span>{source.label}</span>
  );
}

/** One table cell's worth of a figure: the number and its source, or the reason there is no number. */
export function MeasureText({ measure, unit }: { measure: Measure; unit: string }) {
  if (measure.status !== "measured") return <span className={s.missing}>{MISSING_LABEL[measure.status]}</span>;
  return (
    <span>
      <span className={s.figureValue}>{formatFigure(measure.value, unit)}</span>
      {measure.detail ? <span className={s.detail}> ({measure.detail})</span> : null}
      <span className={s.detail}> · <SourceLink source={measure.source} /></span>
    </span>
  );
}

/** Percentages to one decimal, as the published tables print them; other units as given. */
export const formatFigure = (value: number, unit: string): string =>
  unit === "%" ? `${value.toFixed(1)}%` : `${value.toLocaleString("en-US")} ${unit}`.trim();
