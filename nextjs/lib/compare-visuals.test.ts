import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CostScatter, logTicks, type ScatterPoint } from "@/components/v34/compare/cost-scatter";
import { DualBarCard, DualBarGrid, type DualBarProps } from "@/components/v34/compare/dual-bar-card";
import type { Measure } from "@/components/v34/compare/measure";
import { RadarChart, type RadarSeries, type SixAxes } from "@/components/v34/compare/radar-chart";
import { StackTable } from "@/components/v34/compare/stack-table";

/* Every number and system name here is a made-up fixture, never a published figure. */
const got = (value: number): Measure => ({ status: "measured", value, source: { label: "Fixture source", href: "https://example.com/run" } });
const notRun: Measure = { status: "not-run" };
const count = (html: string, pattern: RegExp) => html.match(pattern)?.length ?? 0;

const axes: SixAxes = [
  { key: "a", label: "Alpha" }, { key: "b", label: "Beta" }, { key: "c", label: "Gamma" },
  { key: "d", label: "Delta" }, { key: "e", label: "Epsilon" }, { key: "f", label: "Zeta" },
];
const full = Object.fromEntries(axes.map((axis) => [axis.key, got(80)]));
const radar = (ours: RadarSeries["values"], theirs: RadarSeries["values"]) =>
  renderToStaticMarkup(createElement(RadarChart, {
    title: "Fixture radar",
    axes,
    series: [{ name: "Ours", origin: "ours", values: ours }, { name: "Other", origin: "published", values: theirs }],
  }));
/* Polygons other than the two grid rings. */
const shapes = (html: string) => count(html, /<polygon/g) - (html.includes("<svg") ? 2 : 0);

describe("radar chart", () => {
  it("closes a shape only for a system measured on all six spokes", () => {
    const html = radar(full, { a: got(70), b: got(60), d: got(50), e: notRun });
    expect(shapes(html)).toBe(1);
    expect(count(html, /<circle/g)).toBe(6 + 3);
    /* One edge for the gappy system: only Alpha and Beta are measured neighbours. */
    const other = html.slice(html.indexOf('data-series="published"'), html.indexOf("</svg>"));
    expect(count(other, /<line/g)).toBe(1);
    expect(html).toContain("3 of 6 measured");
    expect(html).toContain("partly n/a");
    expect(html).toContain("Not run");
    expect(html).toContain("Not measured");
    expect(html).toContain("Published by others · not a like-for-like run");
    expect(html).toContain("Our research run");
  });

  it("marks a spoke nobody measured as n/a and places no point on it", () => {
    const { f: _, ...five } = full;
    const html = radar(five, five);
    expect(shapes(html)).toBe(0);
    expect(count(html, /<circle/g)).toBe(10);
    expect(html).toContain(">n/a</text>");
  });

  it("draws no chart at all without a single measured score, and still lists the reasons", () => {
    const html = radar({}, Object.fromEntries(axes.map((axis) => [axis.key, notRun])));
    expect(html).not.toContain("<svg");
    expect(html).toContain('data-state="empty"');
    expect(count(html, />Not run</g)).toBe(6);
    expect(count(html, />Not measured</g)).toBe(6);
  });

  it("refuses a score off the 0 to 100 scale", () => {
    for (const value of [101, -1, Number.NaN]) expect(() => radar({ ...full, a: got(value) }, full)).toThrow(RangeError);
  });
});

const scatter = (points: ScatterPoint[]) =>
  renderToStaticMarkup(createElement(CostScatter, { title: "Fixture scatter", costUnit: "units per page", qualityLabel: "Score (%)", points }));

describe("quality against cost", () => {
  it("places only systems with both figures and names the rest with the reason", () => {
    const html = scatter([
      { name: "Ours", origin: "ours", cost: got(2), quality: got(90) },
      { name: "Priced only", origin: "published", cost: got(5), quality: notRun },
      { name: "Scored only", origin: "published", cost: { status: "not-measured" }, quality: got(95) },
    ]);
    expect(count(html, /<circle/g)).toBe(1);
    expect(html).toContain("Not plotted: Priced only — score: not run");
    expect(html).toContain("Not plotted: Scored only — cost: not measured");
    expect(html).toContain("Published by others · not a like-for-like run");
  });

  it("draws no chart when nothing can be placed", () => {
    for (const points of [[], [{ name: "Ours", origin: "ours", cost: notRun, quality: got(90) }] as ScatterPoint[]]) {
      const html = scatter(points);
      expect(html).not.toContain("<svg");
      expect(html).toContain('data-state="empty"');
    }
  });

  it("uses a log cost scale and lowers the score axis instead of clipping", () => {
    const html = scatter([
      { name: "A", origin: "ours", cost: got(1), quality: got(42) },
      { name: "B", origin: "published", cost: got(10), quality: got(90) },
      { name: "C", origin: "published", cost: got(100), quality: got(90) },
    ]);
    const x = [...html.matchAll(/<circle[^>]*cx="([\d.]+)"/g)].map((match) => Number(match[1]));
    expect(x[1]! - x[0]!).toBeCloseTo(x[2]! - x[1]!, 0);
    expect(html).toContain("The score axis starts at 40.");
    expect(logTicks(1, 100)).toEqual([1, 2, 5, 10, 20, 50, 100]);
    expect(() => scatter([{ name: "A", origin: "ours", cost: got(0), quality: got(90) }])).toThrow(RangeError);
  });
});

const card = (ours: Measure, theirs: Measure, extra: Partial<DualBarProps> = {}): DualBarProps => ({
  metric: "Fixture accuracy",
  unit: "%",
  better: "higher",
  rows: [{ name: "Ours", origin: "ours", figure: ours }, { name: "Other", origin: "published", figure: theirs }],
  ...extra,
});
const bars = (props: DualBarProps) => renderToStaticMarkup(createElement(DualBarCard, props));

describe("dual bar card", () => {
  it("prints a higher competitor figure with the longer bar, its source and a sentence saying so", () => {
    const html = bars(card(got(90), got(92.5)));
    expect([...html.matchAll(/width:([\d.]+)%/g)].map((match) => match[1])).toEqual(["90", "92.5"]);
    expect(html).toContain("Other reports a higher figure.");
    expect(html).toContain('href="https://example.com/run"');
    expect(html).toContain("Published by others · not a like-for-like run");
  });

  it("reads lower-is-better metrics the other way round", () => {
    expect(bars(card(got(200), got(150), { unit: "ms", better: "lower" }))).toContain("Other reports a lower figure.");
    expect(bars(card(got(150), got(200), { unit: "ms", better: "lower" }))).not.toContain("reports a");
  });

  it("gives an unrun figure words and no bar, and claims no lead over it", () => {
    const html = bars(card(got(90), notRun));
    expect(count(html, /width:/g)).toBe(1);
    expect(html).toContain("Not run");
    expect(html).not.toContain("reports a");
    expect(bars(card(notRun, { status: "not-measured" }))).not.toContain("width:");
  });

  it("has an empty state", () => {
    expect(renderToStaticMarkup(createElement(DualBarGrid, { cards: [] }))).toContain('data-state="empty"');
  });
});

describe("stacked comparison table", () => {
  it("names each cell's column for the phone layout and keeps table roles", () => {
    const html = renderToStaticMarkup(createElement(StackTable, {
      caption: "Fixture", columns: ["Question", "Other", "Ours"], oursColumn: 2, rows: [{ label: "Row", cells: ["x", "y"] }],
    }));
    expect(html).toContain('data-col="Other"');
    expect(html).toContain('data-col="Ours"');
    for (const role of ["table", "row", "columnheader", "rowheader", "cell"]) expect(html).toContain(`role="${role}"`);
    const css = readFileSync(join(import.meta.dirname, "../components/v34/compare/compare-visuals.module.css"), "utf8");
    expect(css).toContain("content: attr(data-col)");
  });
});
