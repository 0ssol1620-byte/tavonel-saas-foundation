/*
  Pure, offline normalizer for OCR markdown tables whose first column carries merged
  (row-spanning) group labels that the OCR converter wrote onto the wrong row.

  Why this exists. GFM markdown cannot express `rowspan`, so Mistral OCR emits a merged
  first-column label once, on whichever row it happened to anchor to. For q-b08 Table 1
  ("Characteristics of Ammonia Sensors", page 8 of cand-031.pdf) the label for Sensor 2
  landed on data row 9 instead of the group's first row (row 6), and the Sensor 3 label
  landed on row 13 (or 15 in the raw OCR markdown) instead of row 11. A consumer that reads
  "an empty first cell continues the label above" then binds the 2.6 / 90 row to Sensor 1
  and the 5.5 / 90 row to Sensor 2.

  What this does. For each GFM pipe table in the text it:
    1. treats the first column as a merged-label column when some rows carry a label and
       other rows are empty;
    2. finds the real group-start rows from the table's own content — the sparse value
       columns (BASELINE / NH3 RESPONSE in Table 1) are populated only on the primary row
       of each group, so the rows where the least-populated non-first columns are filled
       are the group starts;
    3. cross-checks that content signal against the uniform partition of the data rows by
       the number of labels (`dataRows.length % labelCount === 0`);
    4. moves each label from the row it was written on to its group's first row, leaving
       every other cell and every other line of the input byte-for-byte untouched.

  Fail-closed. When the label count, the content signal and the row partition do not all
  agree (or the labels are numbered but out of order), the table is left exactly as it was
  and reported as `refused_ambiguous`. Nothing is guessed. The function is pure:
  no I/O, no clock, no randomness; the same markdown always yields the same result.
*/

type RawLine = { content: string; eol: string };

type CellRange = { start: number; end: number };

type ParsedPipeRow = { cells: string[]; ranges: CellRange[] };

type BodyRow = {
  lineIndex: number;
  raw: string;
  cells: string[];
  ranges: CellRange[];
};

export type GroupLabelAlignmentStatus =
  | "normalized"
  | "unchanged_already_aligned"
  | "unchanged_not_grouped"
  | "refused_ambiguous";

export type GroupLabelAlignmentReason =
  | "empty_table"
  | "no_first_column_labels"
  | "first_column_fully_populated"
  | "label_count_less_than_two"
  | "row_count_not_divisible_by_label_count"
  | "no_primary_row_signature"
  | "ambiguous_primary_row_signature"
  | "label_count_mismatch"
  | "first_row_not_group_start"
  | "content_and_row_partition_disagree"
  | "label_order_not_monotonic";

/**
 * Per-table outcome. Row indices (`originalLabelRows`, `groupStartRows`) are 0-based and
 * relative to the group body rows, i.e. after the table header/separator and after any
 * leading embedded heading rows counted by `preambleRows`.
 */
export type MarkdownTableNormalization = {
  tableIndex: number;
  status: GroupLabelAlignmentStatus;
  reason?: GroupLabelAlignmentReason;
  changed: boolean;
  labels: string[];
  originalLabelRows: number[];
  groupStartRows: number[];
  preambleRows: number;
};

export type MarkdownTableNormalizationResult = {
  /** The input with every confidently normalized table rewritten; otherwise identical. */
  text: string;
  changed: boolean;
  tables: MarkdownTableNormalization[];
};

export type NormalizeMarkdownTableOptions = {
  /**
   * When true, every continuation row also receives its group's label in the first
   * column, for both misaligned (normalized) and already-aligned group tables (still
   * idempotent: a fully populated first column is left alone). Default false, which
   * moves the labels onto the group start rows and leaves continuations empty, matching
   * the table's printed layout.
   */
  fillContinuation?: boolean;
};

function splitLines(text: string): RawLine[] {
  const lines: RawLine[] = [];
  let i = 0;
  while (i < text.length) {
    let j = i;
    while (j < text.length && text[j] !== "\n" && text[j] !== "\r") j++;
    const content = text.slice(i, j);
    let eol = "";
    if (j < text.length) {
      if (text[j] === "\r" && text[j + 1] === "\n") {
        eol = "\r\n";
        j += 2;
      } else {
        eol = text[j];
        j += 1;
      }
    }
    lines.push({ content, eol });
    i = j;
  }
  return lines;
}

/** Splits a pipe-table line into trimmed cells and the raw character range of each cell. */
function parsePipeRow(line: string): ParsedPipeRow | null {
  const pipes: number[] = [];
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") {
      i += 1;
      continue;
    }
    if (line[i] === "|") pipes.push(i);
  }
  if (pipes.length === 0) return null;

  const leadingPipe = line.slice(0, pipes[0]).trim() === "";
  const trailingPipe = line.slice(pipes[pipes.length - 1] + 1).trim() === "";
  const ranges: CellRange[] = [];

  if (leadingPipe) {
    for (let k = 0; k + 1 < pipes.length; k++) ranges.push({ start: pipes[k] + 1, end: pipes[k + 1] });
    if (!trailingPipe) ranges.push({ start: pipes[pipes.length - 1] + 1, end: line.length });
  } else {
    ranges.push({ start: 0, end: pipes[0] });
    for (let k = 0; k + 1 < pipes.length; k++) ranges.push({ start: pipes[k] + 1, end: pipes[k + 1] });
    if (!trailingPipe) ranges.push({ start: pipes[pipes.length - 1] + 1, end: line.length });
  }

  const cells = ranges.map((range) => line.slice(range.start, range.end).trim());
  return { cells, ranges };
}

function isDelimiterRow(parsed: ParsedPipeRow | null): boolean {
  if (!parsed || parsed.cells.length === 0) return false;
  return parsed.cells.every((cell) => /^:?-+:?$/.test(cell));
}

function isTableHeaderAt(lines: RawLine[], index: number): boolean {
  if (index + 1 >= lines.length) return false;
  const header = parsePipeRow(lines[index].content);
  const delimiter = parsePipeRow(lines[index + 1].content);
  if (!header || !isDelimiterRow(delimiter)) return false;
  return delimiter!.cells.length === header.cells.length;
}

function cellAt(row: BodyRow, column: number): string {
  return (row.cells[column] ?? "").trim();
}

function setsEqual(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

/**
 * A leading body row that is actually a repeated column-heading row emitted by OCR under
 * a title row (e.g. `SENSOR | TEST GAS | BASELINE ...` under "Characteristics of Ammonia
 * Sensors."). Every cell is non-empty, carries a letter and has no digit.
 */
function isHeadingLikeRow(row: BodyRow): boolean {
  if (row.cells.length < 2) return false;
  return row.cells.every((raw) => {
    const cell = raw.trim();
    return cell !== "" && /\p{L}/u.test(cell) && !/\d/.test(cell);
  });
}

type BodyEvaluation = {
  status: GroupLabelAlignmentStatus;
  reason?: GroupLabelAlignmentReason;
  labels: string[];
  originalLabelRows: number[];
  groupStartRows: number[];
  /** For normalized / already-aligned bodies: body row index -> group index. */
  rowGroup?: number[];
};

function refused(
  reason: GroupLabelAlignmentReason,
  labels: string[],
  originalLabelRows: number[],
): BodyEvaluation {
  return { status: "refused_ambiguous", reason, labels, originalLabelRows, groupStartRows: [] };
}

function evaluateBody(rows: BodyRow[], columnCount: number): BodyEvaluation {
  if (rows.length === 0) {
    return { status: "unchanged_not_grouped", reason: "empty_table", labels: [], originalLabelRows: [], groupStartRows: [] };
  }

  const labels: string[] = [];
  const originalLabelRows: number[] = [];
  rows.forEach((row, index) => {
    const label = cellAt(row, 0);
    if (label !== "") {
      labels.push(label);
      originalLabelRows.push(index);
    }
  });

  if (labels.length === 0) {
    return { status: "unchanged_not_grouped", reason: "no_first_column_labels", labels, originalLabelRows, groupStartRows: [] };
  }
  if (labels.length === rows.length) {
    return { status: "unchanged_not_grouped", reason: "first_column_fully_populated", labels, originalLabelRows, groupStartRows: [] };
  }
  if (labels.length < 2) {
    return refused("label_count_less_than_two", labels, originalLabelRows);
  }

  const labelCount = labels.length;
  const rowCount = rows.length;
  if (rowCount % labelCount !== 0) {
    return refused("row_count_not_divisible_by_label_count", labels, originalLabelRows);
  }

  const uniformStarts: number[] = [];
  for (let g = 0; g < labelCount; g++) uniformStarts.push((g * rowCount) / labelCount);

  // Content signal: the least-populated non-first columns that are still non-empty on
  // some rows. In Table 1 those are BASELINE and NH3 RESPONSE, filled only on the
  // primary (first) row of each sensor group.
  const sparseColumns: Array<Set<number>> = [];
  for (let column = 1; column < columnCount; column++) {
    const filled = new Set<number>();
    rows.forEach((row, index) => {
      if (cellAt(row, column) !== "") filled.add(index);
    });
    if (filled.size > 0 && filled.size < rowCount) sparseColumns.push(filled);
  }
  if (sparseColumns.length === 0) {
    return refused("no_primary_row_signature", labels, originalLabelRows);
  }

  const minSize = Math.min(...sparseColumns.map((column) => column.size));
  const shortest = sparseColumns.filter((column) => column.size === minSize);
  const primary = shortest[0];
  if (shortest.some((column) => !setsEqual(column, primary))) {
    return refused("ambiguous_primary_row_signature", labels, originalLabelRows);
  }
  if (primary.size !== labelCount) {
    return refused("label_count_mismatch", labels, originalLabelRows);
  }
  if (!primary.has(0)) {
    return refused("first_row_not_group_start", labels, originalLabelRows);
  }
  if (!setsEqual(primary, new Set(uniformStarts))) {
    return refused("content_and_row_partition_disagree", labels, originalLabelRows);
  }

  // If every label carries a leading ordinal ("1.", "2)", ...), the order they appear in
  // must be the group order; otherwise assigning them top-to-bottom would be a guess.
  const ordinals = labels.map((label) => /^(\d+)[.)](?:\s|$)/.exec(label));
  if (ordinals.every((match) => match !== null)) {
    const numbers = ordinals.map((match) => Number(match![1]));
    for (let g = 1; g < numbers.length; g++) {
      if (numbers[g] <= numbers[g - 1]) {
        return refused("label_order_not_monotonic", labels, originalLabelRows);
      }
    }
  }

  const rowGroup: number[] = new Array(rowCount).fill(-1);
  for (let g = 0; g < labelCount; g++) {
    const start = uniformStarts[g];
    const end = g + 1 < labelCount ? uniformStarts[g + 1] : rowCount;
    for (let r = start; r < end; r++) rowGroup[r] = g;
  }

  if (setsEqual(new Set(originalLabelRows), new Set(uniformStarts))) {
    return { status: "unchanged_already_aligned", labels, originalLabelRows, groupStartRows: uniformStarts, rowGroup };
  }
  return { status: "normalized", labels, originalLabelRows, groupStartRows: uniformStarts, rowGroup };
}

type TablePlan = BodyEvaluation & {
  preambleRows: number;
  bodyRows: BodyRow[];
};

function planTable(headerCells: string[], dataRows: BodyRow[]): TablePlan {
  const columnCount = Math.max(headerCells.length, ...dataRows.map((row) => row.cells.length), 1);

  // Try stripping one leading embedded heading row first (OCR title-row layout). Only
  // accept the stripped view when it yields a confident outcome; otherwise evaluate the
  // unmodified body and report that.
  if (dataRows.length >= 3 && isHeadingLikeRow(dataRows[0])) {
    const body = dataRows.slice(1);
    const stripped = evaluateBody(body, columnCount);
    if (stripped.status === "normalized" || stripped.status === "unchanged_already_aligned") {
      return { ...stripped, preambleRows: 1, bodyRows: body };
    }
  }
  const base = evaluateBody(dataRows, columnCount);
  return { ...base, preambleRows: 0, bodyRows: dataRows };
}

function replaceCell(line: string, range: CellRange, text: string): string {
  const padded = text === "" ? "   " : ` ${text} `;
  return line.slice(0, range.start) + padded + line.slice(range.end);
}

/**
 * Normalizes merged first-column group labels in every confidently-detectable GFM table
 * of `markdown`. Tables that are not merged-label group tables, are already aligned, or
 * are ambiguous are returned byte-for-byte unchanged.
 */
export function normalizeMarkdownTableGroupLabels(
  markdown: string,
  options: NormalizeMarkdownTableOptions = {},
): MarkdownTableNormalizationResult {
  const lines = splitLines(markdown);
  const edits = new Map<number, string>();
  const tables: MarkdownTableNormalization[] = [];
  let tableIndex = 0;
  let i = 0;

  while (i < lines.length) {
    if (!isTableHeaderAt(lines, i)) {
      i += 1;
      continue;
    }
    const header = parsePipeRow(lines[i].content)!;
    const dataRows: BodyRow[] = [];
    let j = i + 2;
    while (j < lines.length) {
      const content = lines[j].content;
      if (content.trim() === "") break;
      const parsed = parsePipeRow(content);
      if (!parsed) break;
      dataRows.push({ lineIndex: j, raw: content, cells: parsed.cells, ranges: parsed.ranges });
      j += 1;
    }

    const plan = planTable(header.cells, dataRows);
    const fillContinuation = options.fillContinuation === true;
    const fillAlreadyAligned = fillContinuation && plan.status === "unchanged_already_aligned";
    let editsForTable = 0;

    if ((plan.status === "normalized" || fillAlreadyAligned) && plan.rowGroup) {
      plan.bodyRows.forEach((row, bodyIndex) => {
        const groupIndex = plan.rowGroup![bodyIndex];
        const isStart = plan.groupStartRows.includes(bodyIndex);
        const desired = isStart || fillContinuation ? plan.labels[groupIndex] : "";
        const current = (row.cells[0] ?? "").trim();
        if (desired === current) return;
        const range = row.ranges[0];
        if (!range) return;
        edits.set(row.lineIndex, replaceCell(row.raw, range, desired));
        editsForTable += 1;
      });
    }
    const changed = plan.status === "normalized" || editsForTable > 0;

    tables.push({
      tableIndex,
      status: plan.status,
      ...(plan.reason ? { reason: plan.reason } : {}),
      changed,
      labels: plan.labels,
      originalLabelRows: plan.originalLabelRows,
      groupStartRows: plan.groupStartRows,
      preambleRows: plan.preambleRows,
    });
    tableIndex += 1;
    i = j;
  }

  if (edits.size === 0) {
    return { text: markdown, changed: false, tables };
  }

  const output = lines
    .map((line, index) => `${edits.get(index) ?? line.content}${line.eol}`)
    .join("");
  return { text: output, changed: true, tables };
}

/**
 * Reader-presentation form of a retrieval unit's text.
 *
 * Same fail-closed group-label alignment as normalizeMarkdownTableGroupLabels, but every
 * row in a confidently recognized merged-label group table also carries its group label
 * in the first column. A reader then never has to infer "an empty first cell continues the
 * label above" — the rule that bound `2.6 / 90` to Sensor 1 and `5.5 / 90` to Sensor 2 on
 * the Wave 2 R4 q-b08 packet. Non-table text and ambiguous or ordinary tables are returned
 * byte-for-byte unchanged.
 */
export function normalizeMarkdownTablesForReader(markdown: string): string {
  if (!markdown.includes("|")) return markdown;
  return normalizeMarkdownTableGroupLabels(markdown, { fillContinuation: true }).text;
}
