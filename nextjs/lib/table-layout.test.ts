import { describe, expect, it } from "vitest";
import { renderDelivery } from "../public/developer/tavonel-mcp.mjs";
import {
  COLUMN_EDGE_TOLERANCE,
  HEADER_WINDOW,
  MAX_CELLS_PER_PAGE,
  ROW_OVERLAP,
  isValueText,
  layoutCells,
  layoutPage,
  renderLayoutText,
  type LayoutBox,
  type LayoutCell,
} from "./table-layout";

/*
  WO-E2E-1. Every page here is invented ("Northwind Ledger"); no filing text is copied. The boxes are
  placed the way the OCR worker places them: one box per recognised string, in per mille of the page,
  so two strings printed on one row differ by a per mille or two in their top edge.
*/

const SV = "dv_northwind";
let n = 0;
const cell = (text: string, bbox: LayoutBox, page = 1, sourceVersionId = SV): LayoutCell => ({ id: `ev_1:c${(n += 1)}`, sourceVersionId, page, bbox, text });

/** A statement page: three year columns, the first heading box one per mille LOWER than the other two. */
function statement(): LayoutCell[] {
  return [
    cell("NORTHWIND LEDGER INC.", [380, 100, 620, 114]),
    cell("STATEMENTS OF INCOME", [400, 120, 600, 134]),
    cell("(In millions)", [460, 150, 540, 164]),
    cell("Year Ended", [700, 185, 800, 199]),
    // The defect: the first heading is 1 per mille lower than its neighbours, so a (top, left) sort puts it last.
    cell("March 28, 2025", [574, 208, 670, 221]),
    cell("March 29, 2024", [705, 207, 801, 220]),
    cell("March 31, 2023", [836, 207, 932, 220]),
    cell("Net income", [55, 226, 172, 241]),
    cell("643", [648, 227, 681, 242]),
    cell("607", [780, 226, 810, 241]),
    cell("1,334", [898, 226, 943, 241]),
    cell("Revenue", [55, 250, 140, 265]),
    cell("5,000", [640, 250, 681, 265]),
    cell("4,900", [772, 251, 810, 266]),
    cell("(11)", [913, 250, 943, 265]),
    cell("50", [489, 422, 511, 438]),
  ];
}

const row = (layout: ReturnType<typeof layoutPage>, text: string) => layout.rows.find((entry) => entry.cells.some((c) => c.text === text))!;

describe("the defect this layer works around", () => {
  it("the delivery's (page, top, left) sort prints the headings in a different order than the boxes sit", () => {
    const units = statement().map((c, i) => ({ unitId: `u${i}`, text: c.text, sourceVersionId: SV, evidenceIds: ["ev_1"], pageNumber1: 1, bbox1000: c.bbox }));
    const printed = renderDelivery(units).parts.map((p: { text: string }) => p.text).join("").split("\n").filter(Boolean);
    const at = (text: string) => printed.findIndex((line) => line.endsWith(`] ${text}`));
    // Left to right on the page: 2025, 2024, 2023. As printed: 2024, 2023, 2025.
    expect(at("March 29, 2024")).toBeLessThan(at("March 31, 2023"));
    expect(at("March 31, 2023")).toBeLessThan(at("March 28, 2025"));
  });

  it("the layout puts the three headings back in box order, and binds each number to its own", () => {
    const layout = layoutPage(SV, 1, statement());
    expect(row(layout, "March 28, 2025").cells.map((c) => c.text)).toEqual(["March 28, 2025", "March 29, 2024", "March 31, 2023"]);
    const income = row(layout, "643");
    expect(income.cells.map((c) => [c.text, c.column, c.headings])).toEqual([
      ["Net income", undefined, undefined],
      ["643", 1, ["March 28, 2025"]],
      ["607", 2, ["March 29, 2024"]],
      ["1,334", 3, ["March 31, 2023"]],
    ]);
    expect(income.cells[1]!.row_label).toBe("Net income");
    expect(row(layout, "(11)").cells.find((c) => c.text === "(11)")!.headings).toEqual(["March 31, 2023"]);
    expect(layout.unbound_reason).toBeNull();
  });
});

describe("rows and columns", () => {
  it("one printed row is one row whatever the per-mille jitter, and a label never sits between its numbers", () => {
    const text = renderLayoutText([layoutPage(SV, 1, statement())]);
    expect(text).toContain("r6: Net income | 643 {col 1: March 28, 2025} | 607 {col 2: March 29, 2024} | 1,334 {col 3: March 31, 2023}");
    expect(text).toContain("Columns: col 1 = March 28, 2025; col 2 = March 29, 2024; col 3 = March 31, 2023");
  });

  it("a page number alone in its own column is not a table column", () => {
    const layout = layoutPage(SV, 1, statement());
    expect(layout.columns.map((c) => c.column)).toEqual([1, 2, 3]);
    expect(layout.rows.at(-1)!.cells[0]).toMatchObject({ text: "50", role: "value" });
    expect(layout.rows.at(-1)!.cells[0]!.column).toBeUndefined();
  });

  it("two stacked heading lines read top to bottom, and a unit note over every column is shared, not repeated", () => {
    const cells = [
      cell("Three Months Ended", [703, 162, 854, 174]),
      cell("September 28,", [638, 179, 743, 197]),
      cell("September 29,", [811, 180, 914, 195]),
      cell("2019", [671, 196, 711, 212]),
      cell("2018", [843, 196, 883, 212]),
      cell("(in thousands)", [650, 217, 908, 231]),
      cell("Net revenues", [55, 256, 145, 271]),
      cell("533,040", [708, 255, 770, 271]),
      cell("638,495", [880, 255, 940, 271]),
      cell("Cost of goods sold", [56, 275, 181, 290]),
      cell("189,717", [709, 275, 767, 290]),
      cell("208,259", [879, 275, 939, 290]),
    ];
    const layout = layoutPage(SV, 1, cells);
    expect(layout.columns.map((c) => c.headings)).toEqual([["September 28,", "2019"], ["September 29,", "2018"]]);
    expect(layout.shared_headings).toEqual(["(in thousands)"]);
    // "Three Months Ended" sits over the first column only: a partial row, bound to nothing.
    expect(JSON.stringify(layout.columns)).not.toContain("Three Months");
    expect(renderLayoutText([layout])).toContain("533,040 {col 1: September 28, 2019}");
  });

  it("a heading row's own label at the left is shared, and the years beside it head the columns", () => {
    const cells = [
      cell("For the Six Months Ended June 30,", [56, 208, 302, 220]),
      cell("2021", [640, 205, 678, 222]),
      cell("2020", [837, 206, 877, 222]),
      cell("Net earnings", [53, 248, 141, 265]),
      cell("3,571", [701, 247, 746, 265]),
      cell("3,488", [897, 247, 943, 265]),
      cell("Depreciation", [75, 290, 275, 305]),
      cell("128", [713, 289, 747, 306]),
      cell("130", [909, 287, 944, 307]),
    ];
    const layout = layoutPage(SV, 1, cells);
    expect(layout.columns.map((c) => c.headings)).toEqual([["2021"], ["2020"]]);
    expect(layout.shared_headings).toEqual(["For the Six Months Ended June 30,"]);
    expect(row(layout, "3,571").cells.map((c) => c.headings?.[0])).toEqual([undefined, "2021", "2020"]);
  });

  it("is deterministic: any input order gives the same layout", () => {
    const cells = statement();
    const shuffled = [...cells].reverse().sort((a, b) => (a.id.length - b.id.length) || (a.id < b.id ? 1 : -1));
    expect(layoutPage(SV, 1, shuffled)).toEqual(layoutPage(SV, 1, cells));
  });

  it("groups by source and page, in first-seen source order then page", () => {
    const a = [cell("A1", [10, 10, 60, 24], 2, "dv_a"), cell("A0", [10, 10, 60, 24], 1, "dv_a")];
    const b = [cell("B1", [10, 10, 60, 24], 1, "dv_b")];
    expect(layoutCells([...b, ...a]).map((l) => [l.source_version_id, l.page])).toEqual([["dv_b", 1], ["dv_a", 1], ["dv_a", 2]]);
  });
});

describe("fails closed: no heading is stated that the geometry cannot support", () => {
  it("a page with no heading row over the numbers binds nothing and says why", () => {
    const cells = [cell("Net income", [55, 226, 172, 241]), cell("643", [648, 227, 681, 242]), cell("607", [780, 226, 810, 241]), cell("Revenue", [55, 250, 140, 265]), cell("5", [650, 250, 681, 265]), cell("6", [790, 251, 810, 266])];
    const layout = layoutPage(SV, 1, cells);
    expect(layout.unbound_reason).toBe("NO_COMPLETE_HEADING_ROW");
    expect(layout.rows.flatMap((r) => r.cells).every((c) => c.column === undefined && c.headings === undefined)).toBe(true);
    expect(renderLayoutText([layout])).toContain("(no column headings bound on this page: NO_COMPLETE_HEADING_ROW)");
  });

  it("a heading row that covers only some columns is not a heading row", () => {
    const cells = statement().filter((c) => c.text !== "March 31, 2023");
    const layout = layoutPage(SV, 1, cells);
    expect(layout.unbound_reason).toBe("NO_COMPLETE_HEADING_ROW");
    expect(JSON.stringify(layout)).not.toContain('"headings"');
  });

  it("a heading that could be over either of two columns is not guessed", () => {
    // Midway between col 1 and col 2, no overlap with either, equal gaps.
    const cells = statement().filter((c) => !c.text.startsWith("March")).concat([
      cell("A", [580, 208, 640, 221]), cell("B", [700, 208, 748, 221]), cell("C", [836, 207, 932, 220]),
    ]);
    // B sits in the gap between the columns' extents (681 .. 772): gaps 19 and 24, within a factor of two.
    expect(layoutPage(SV, 1, cells).unbound_reason).toBe("NO_COMPLETE_HEADING_ROW");
  });

  it("with two columns, a heading that could belong to either is not guessed into the first", () => {
    const body = [
      cell("Net income", [55, 226, 172, 241]), cell("643", [648, 227, 681, 242]), cell("607", [780, 226, 810, 241]),
      cell("Revenue", [55, 250, 140, 265]), cell("5,000", [640, 250, 681, 265]), cell("4,900", [772, 251, 810, 266]),
    ];
    // "Q" overlaps column 2 only; "R" is 19 from column 1 and 24 from column 2: nothing says which it is over.
    const ambiguous = [...body, cell("R", [700, 207, 748, 220]), cell("Q", [780, 207, 830, 220])];
    expect(layoutPage(SV, 1, ambiguous).unbound_reason).toBe("NO_COMPLETE_HEADING_ROW");
    // The same page with a heading that overlaps column 1 binds.
    const clear = [...body, cell("P", [650, 207, 700, 220]), cell("Q", [780, 207, 830, 220])];
    expect(layoutPage(SV, 1, clear).columns.map((c) => c.headings)).toEqual([["P"], ["Q"]]);
  });

  it("a heading row too far above the numbers is a page title, not a heading", () => {
    const body = [
      cell("Net income", [55, 226, 172, 241]), cell("643", [648, 227, 681, 242]), cell("607", [780, 226, 810, 241]),
      cell("Revenue", [55, 250, 140, 265]), cell("5,000", [640, 250, 681, 265]), cell("4,900", [772, 251, 810, 266]),
    ];
    const title = [cell("Annual", [650, 40, 700, 54]), cell("Report", [780, 40, 830, 54])];
    expect(layoutPage(SV, 1, [...body, ...title]).unbound_reason).toBe("NO_COMPLETE_HEADING_ROW");
    const near = [cell("Annual", [650, 190, 700, 204]), cell("Report", [780, 190, 830, 204])];
    expect(layoutPage(SV, 1, [...body, ...near]).columns.map((c) => c.headings)).toEqual([["Annual"], ["Report"]]);
  });

  it("columns whose boxes overlap each other are not told apart", () => {
    const cells = [
      cell("H1", [600, 200, 700, 214]), cell("H2", [640, 200, 740, 214]),
      cell("x", [55, 226, 172, 241]), cell("100", [600, 227, 700, 242]), cell("200", [690, 227, 760, 242]),
      cell("y", [55, 250, 172, 265]), cell("300", [600, 250, 700, 265]), cell("400", [690, 250, 760, 265]),
    ];
    // Right edges 700 and 760 are separate columns, but their boxes (600-700, 690-760) overlap.
    expect(layoutPage(SV, 1, cells).unbound_reason).toBe("COLUMNS_OVERLAP");
  });

  it("a page with no number is laid out in rows and bound to nothing", () => {
    const layout = layoutPage(SV, 1, [cell("Intro paragraph", [100, 100, 400, 114]), cell("Second line", [100, 130, 300, 144])]);
    expect(layout.unbound_reason).toBe("NO_NUMERIC_COLUMN");
    expect(layout.rows.map((r) => r.cells.map((c) => c.text))).toEqual([["Intro paragraph"], ["Second line"]]);
  });

  it("a page too dense to be a statement is refused rather than guessed over", () => {
    const wall = Array.from({ length: MAX_CELLS_PER_PAGE + 1 }, (_, i) => cell(`w${i}`, [10 + (i % 90) * 10, 10 + Math.floor(i / 90) * 14, 18 + (i % 90) * 10, 22 + Math.floor(i / 90) * 14]));
    expect(layoutPage(SV, 1, wall)).toMatchObject({ unbound_reason: "TOO_MANY_CELLS", rows: [] });
  });

  it("a box that is not a finite, ordered rectangle on the page is dropped and counted, never placed", () => {
    const bad = [
      cell("nan", [Number.NaN, 10, 20, 30]), cell("inverted", [50, 10, 20, 30]), cell("flat", [10, 10, 20, 10]),
      cell("outside", [10, 10, 1200, 30]), cell("negative", [-5, 10, 20, 30]), cell("   ", [10, 10, 20, 30]),
      cell("ok", [10, 10, 60, 24]),
    ];
    const layout = layoutPage(SV, 1, bad);
    expect(layout.skipped_cells).toBe(6);
    expect(layout.rows.flatMap((r) => r.cells.map((c) => c.text))).toEqual(["ok"]);
  });

  it("never copies a field the caller did not give: the output carries only ids, text, boxes and what it derived", () => {
    const layout = layoutPage(SV, 1, statement());
    const keys = new Set(layout.rows.flatMap((r) => r.cells.flatMap((c) => Object.keys(c))));
    expect([...keys].sort()).toEqual(["bbox", "column", "headings", "id", "role", "row_label", "text"]);
  });
});

describe("what counts as a number", () => {
  it.each(["643", "1,334", "(31)", "$ 643", "12.5%", "(1,584)", "—", "-", "0.52", "−4"])("%s is a value", (text) => {
    expect(isValueText(text)).toBe(true);
  });
  it.each(["2025", "March 28, 2025", "Net income", "FY2025", "Q1", "", "(In millions)", "10-K", "Note 12"])("%s is not", (text) => {
    expect(isValueText(text)).toBe(false);
  });
});

describe("the thresholds are the ones the tests above sit on", () => {
  it("pins them, so moving one is a decision and not a drift", () => {
    expect({ ROW_OVERLAP, COLUMN_EDGE_TOLERANCE, HEADER_WINDOW, MAX_CELLS_PER_PAGE }).toEqual({ ROW_OVERLAP: 0.5, COLUMN_EDGE_TOLERANCE: 12, HEADER_WINDOW: 150, MAX_CELLS_PER_PAGE: 600 });
  });
});
