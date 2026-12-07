/*
  WO-E2E-1: bind a table's column headings to its cells from the geometry the compiler already stored.

  Why this exists. The OCR worker stores one region per recognised box (a heading, a label, a single
  number), each with its own `bbox1000`, but the text an agent reads is those regions as lines. The
  delivery order (`deliveryOrder` in public/developer/tavonel-mcp.mjs) is page, top edge, left edge,
  and the edges are integers in per mille of the page. Two boxes on one printed row differ by a
  per mille or two, so the sort splits rows, interleaves a row label between its numbers, and prints
  "March 29, 2024, March 31, 2023, March 28, 2025" for a heading row whose boxes sit left to right in
  the other order. An agent that pairs a heading with a number by position then names the wrong year.
  The measurement is in receipts/WO-E2E-1/NOTES.md.

  What this does. It rebuilds rows from the boxes (vertical overlap, not an exact top edge), puts the
  cells of a row left to right, finds the numeric columns, and states which heading cells belong to
  which column. Nothing is read from the pixels and nothing is invented:

    - a number is bound to a heading row only when that row accounts for EVERY numeric column of the
      page, once each (or by one cell that spans them all); a partial row (a group heading over some
      columns, a page title) is left in the row listing and bound to nothing;
    - a column whose boxes overlap another column's boxes, or a page whose rows cannot be told apart,
      gets no binding at all, and the page says why;
    - a box that is not a finite, ordered rectangle on the page is dropped and counted.

  Pure: no I/O, no clock, no randomness. The same cells always give the same layout.
*/

export type LayoutBox = readonly [number, number, number, number];

export type LayoutCell = {
  /** The id a caller can resolve (the evidence row id). Never rewritten. */
  id: string;
  sourceVersionId: string;
  page: number;
  bbox: LayoutBox;
  text: string;
};

export type BoundCell = {
  id: string;
  text: string;
  bbox: LayoutBox;
  role: "value" | "text";
  /** 1-based, left to right, only on a value in a bound column. */
  column?: number;
  /** The heading text of that column, top to bottom. Only when a complete heading row exists. */
  headings?: string[];
  /** The first text cell of the value's row. */
  row_label?: string;
};

export type LayoutRow = { row: number; cells: BoundCell[] };

export type PageLayout = {
  source_version_id: string;
  page: number;
  rows: LayoutRow[];
  /** column number (1-based) -> its heading text, top to bottom; empty when no column is bound. */
  columns: Array<{ column: number; headings: string[]; value_cells: number }>;
  /** Heading text that belongs to every column (a unit note, a stub like "For the six months ended"), top to bottom. */
  shared_headings: string[];
  /** Why no column was bound, or null. */
  unbound_reason: "NO_NUMERIC_COLUMN" | "COLUMNS_OVERLAP" | "NO_COMPLETE_HEADING_ROW" | "TOO_MANY_CELLS" | null;
  skipped_cells: number;
};

export const LAYOUT_SCHEMA = "tavonel.page_layout.v1";
/** Share of the smaller height two boxes must overlap vertically to be one printed row. */
export const ROW_OVERLAP = 0.5;
/** Right edges of numbers in one column differ by at most this many per mille. */
export const COLUMN_EDGE_TOLERANCE = 12;
/** A heading row is looked for this far above the first number, per mille of page height. */
export const HEADER_WINDOW = 150;
/** A heading with no horizontal overlap binds to the nearest column only within this gap. */
export const HEADER_NEAR_GAP = 60;
export const MAX_CELLS_PER_PAGE = 600;

const NUMERIC = /^[$€£₩¥]?\(?[-−–]?[$€£₩¥]?\d[\d,]*(?:\.\d+)?\)?%?$/u;
const DASH = /^[—–-]$/u;
const YEAR = /^(?:19|20)\d{2}$/u;

const finiteBox = (value: unknown): value is LayoutBox =>
  Array.isArray(value) && value.length === 4 && value.every((entry) => typeof entry === "number" && Number.isFinite(entry)) &&
  value[0]! >= 0 && value[1]! >= 0 && value[2]! <= 1000 && value[3]! <= 1000 && value[0]! < value[2]! && value[1]! < value[3]!;

/** A number, a parenthesised negative, a percentage or a lone dash. A year is a heading, not a value. */
export function isValueText(text: string): boolean {
  const compact = text.normalize("NFKC").replace(/\s+/g, "");
  if (compact.length === 0 || YEAR.test(compact)) return false;
  return NUMERIC.test(compact) || DASH.test(compact);
}

type Placed = LayoutCell & { value: boolean; top: number; bottom: number; left: number; right: number };

function clusterRows(cells: Placed[]): Placed[][] {
  const ordered = [...cells].sort((a, b) =>
    (a.top + a.bottom) - (b.top + b.bottom) || a.left - b.left || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const rows: Array<{ top: number; bottom: number; members: Placed[] }> = [];
  for (const cell of ordered) {
    const row = rows[rows.length - 1];
    if (row) {
      const overlap = Math.min(row.bottom, cell.bottom) - Math.max(row.top, cell.top);
      const smaller = Math.min(row.bottom - row.top, cell.bottom - cell.top);
      if (overlap > 0 && overlap / smaller >= ROW_OVERLAP) {
        row.members.push(cell);
        row.top = Math.min(row.top, cell.top);
        row.bottom = Math.max(row.bottom, cell.bottom);
        continue;
      }
    }
    rows.push({ top: cell.top, bottom: cell.bottom, members: [cell] });
  }
  return rows.map((row) => row.members.sort((a, b) => a.left - b.left || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)));
}

type Column = { cells: Placed[]; left: number; right: number; meanRight: number };

function clusterColumns(values: Placed[]): Column[] {
  const byEdge = [...values].sort((a, b) => a.right - b.right || a.left - b.left);
  const columns: Column[] = [];
  for (const cell of byEdge) {
    const last = columns[columns.length - 1];
    if (last && cell.right - last.meanRight <= COLUMN_EDGE_TOLERANCE) {
      last.cells.push(cell);
      last.left = Math.min(last.left, cell.left);
      last.right = Math.max(last.right, cell.right);
      last.meanRight = last.cells.reduce((sum, member) => sum + member.right, 0) / last.cells.length;
    } else {
      columns.push({ cells: [cell], left: cell.left, right: cell.right, meanRight: cell.right });
    }
  }
  // A lone number far from any other (a page number, a footnote mark) is not a column of the table,
  // unless nothing on the page has a second number to stand beside.
  const repeated = columns.filter((column) => column.cells.length >= 2);
  return (repeated.length > 0 ? repeated : columns).sort((a, b) => a.meanRight - b.meanRight);
}

const overlapsX = (cell: Placed, column: Column) => Math.min(cell.right, column.right) - Math.max(cell.left, column.left) > 0;
const gapX = (cell: Placed, column: Column) => Math.max(0, Math.max(cell.left, column.left) - Math.min(cell.right, column.right));

/** The columns a heading cell speaks for, or null when it cannot be told. */
function columnsOf(cell: Placed, columns: Column[]): number[] | null {
  const overlapped = columns.flatMap((column, index) => (overlapsX(cell, column) ? [index] : []));
  if (overlapped.length > 0) return overlapped;
  const gaps = columns.map((column, index) => ({ index, gap: gapX(cell, column) })).sort((a, b) => a.gap - b.gap);
  const [nearest, second] = gaps;
  if (!nearest || nearest.gap > HEADER_NEAR_GAP) return null;
  if (second && second.gap < nearest.gap * 2) return null;
  return [nearest.index];
}

/**
 * Lays one page's cells out as rows and, where the geometry allows, binds numeric columns to headings.
 * `cells` must be the cells of ONE source version and page.
 */
export function layoutPage(sourceVersionId: string, page: number, cells: readonly LayoutCell[]): PageLayout {
  const placed: Placed[] = [];
  let skipped = 0;
  for (const cell of cells) {
    const text = typeof cell.text === "string" ? cell.text.replace(/\s+/g, " ").trim() : "";
    if (text.length === 0 || !finiteBox(cell.bbox)) { skipped += 1; continue; }
    placed.push({ ...cell, text, value: isValueText(text), left: cell.bbox[0], top: cell.bbox[1], right: cell.bbox[2], bottom: cell.bbox[3] });
  }
  const base = { source_version_id: sourceVersionId, page, skipped_cells: skipped };
  if (placed.length > MAX_CELLS_PER_PAGE) {
    // A page this dense is not a statement table; rows would be a guess over a wall of boxes.
    return { ...base, rows: [], columns: [], shared_headings: [], unbound_reason: "TOO_MANY_CELLS" };
  }

  const rows = clusterRows(placed);
  const rowOf = new Map<Placed, number>();
  rows.forEach((members, index) => members.forEach((member) => rowOf.set(member, index)));

  const columns = clusterColumns(placed.filter((cell) => cell.value));
  let unbound: PageLayout["unbound_reason"] = null;
  const headingsOf: string[][] = [];
  const shared: string[] = [];
  if (columns.length === 0) unbound = "NO_NUMERIC_COLUMN";
  else if (columns.some((column, index) => index > 0 && column.left < columns[index - 1]!.right)) unbound = "COLUMNS_OVERLAP";
  else {
    const firstRow = Math.min(...columns.flatMap((column) => column.cells.map((cell) => rowOf.get(cell)!)));
    const firstTop = Math.min(...rows[firstRow]!.map((cell) => cell.top));
    const tiers: string[][] = [];
    for (let r = 0; r < firstRow; r += 1) {
      const row = rows[r]!;
      if (firstTop - Math.max(...row.map((cell) => cell.bottom)) > HEADER_WINDOW) continue;
      const assigned: string[][] = columns.map(() => []);
      let usable = row.every((cell) => !cell.value);
      const stubs: string[] = [];
      const spoke: Placed[] = [];
      for (const cell of row) {
        if (!usable) break;
        const spoken = columnsOf(cell, columns);
        // A cell wholly left of the first column is the heading row's own label ("For the six months ended").
        if (spoken === null && cell.right <= columns[0]!.left) { stubs.push(cell.text); continue; }
        if (spoken === null) { usable = false; break; }
        spoke.push(cell);
        for (const index of spoken) assigned[index]!.push(cell.text);
      }
      // Complete: every column has exactly one heading from this row.
      if (!usable || !assigned.every((entries) => entries.length === 1)) continue;
      shared.push(...stubs);
      // One cell over all of several columns is a unit note or a group title, not a heading of any one column.
      if (columns.length >= 2 && spoke.length === 1) shared.push(spoke[0]!.text);
      else tiers.push(assigned.map((entries) => entries[0]!));
    }
    if (tiers.length === 0) unbound = "NO_COMPLETE_HEADING_ROW";
    else columns.forEach((_, index) => headingsOf.push(tiers.map((tier) => tier[index]!)));
  }

  const columnNumber = new Map<Placed, number>();
  columns.forEach((column, index) => column.cells.forEach((cell) => columnNumber.set(cell, index + 1)));
  const bound = unbound === null;
  const outRows: LayoutRow[] = rows.map((members, index) => {
    const label = members.find((cell) => !cell.value)?.text;
    return {
      row: index + 1,
      cells: members.map((cell) => {
        const column = columnNumber.get(cell);
        return {
          id: cell.id, text: cell.text, bbox: cell.bbox, role: cell.value ? "value" as const : "text" as const,
          ...(column !== undefined && bound ? { column, headings: headingsOf[column - 1]! } : {}),
          ...(cell.value && label !== undefined ? { row_label: label } : {}),
        };
      }),
    };
  });
  return {
    ...base,
    rows: outRows,
    shared_headings: bound ? shared : [],
    columns: bound ? columns.map((column, index) => ({ column: index + 1, headings: headingsOf[index]!, value_cells: column.cells.length })) : [],
    unbound_reason: unbound,
  };
}

/** Groups cells by source version and page, in first-seen source order then page number. */
export function layoutCells(cells: readonly LayoutCell[]): PageLayout[] {
  const groups = new Map<string, LayoutCell[]>();
  const sourceRank = new Map<string, number>();
  for (const cell of cells) {
    if (typeof cell.sourceVersionId !== "string" || !Number.isSafeInteger(cell.page) || cell.page < 1) continue;
    if (!sourceRank.has(cell.sourceVersionId)) sourceRank.set(cell.sourceVersionId, sourceRank.size);
    const key = JSON.stringify([cell.sourceVersionId, cell.page]);
    groups.set(key, [...(groups.get(key) ?? []), cell]);
  }
  return [...groups.values()]
    .sort((a, b) => sourceRank.get(a[0]!.sourceVersionId)! - sourceRank.get(b[0]!.sourceVersionId)! || a[0]!.page - b[0]!.page)
    .map((members) => layoutPage(members[0]!.sourceVersionId, members[0]!.page, members));
}

const headingText = (headings: string[]) => headings.join(" ");

/**
 * The text an agent reads. One line per row, cells left to right, `|` between cells; a value in a bound
 * column carries `{col n: heading}`. The first line says what the block is, so it cannot be mistaken
 * for document content.
 */
export function renderLayoutText(layouts: readonly PageLayout[], maxRows = 150): string {
  const lines = [
    "Layout rebuilt from each region's bounding box (rows top to bottom, cells left to right, `|` between cells). " +
    "`{col n: heading}` names the column heading printed above a number; a number with no tag has no column heading this layout can vouch for.",
  ];
  for (const layout of layouts) {
    lines.push(`## source ${layout.source_version_id} page ${layout.page}`);
    if (layout.unbound_reason !== null) lines.push(`(no column headings bound on this page: ${layout.unbound_reason})`);
    else {
      lines.push(`Columns: ${layout.columns.map((column) => `col ${column.column} = ${headingText(column.headings)}`).join("; ")}`);
      if (layout.shared_headings.length > 0) lines.push(`Shared by every column: ${layout.shared_headings.join("; ")}`);
    }
    let shown = 0;
    for (const row of layout.rows) {
      if (shown >= maxRows) { lines.push(`(${layout.rows.length - shown} more rows not shown; the structured layout has them)`); break; }
      shown += 1;
      lines.push(`r${row.row}: ${row.cells.map((cell) =>
        cell.column !== undefined ? `${cell.text} {col ${cell.column}: ${headingText(cell.headings!)}}` : cell.text).join(" | ")}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
