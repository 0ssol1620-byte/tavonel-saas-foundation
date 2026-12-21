import { describe, expect, it } from "vitest";
import { normalizeMarkdownTableGroupLabels, normalizeMarkdownTablesForReader } from "./table-normalization";
import { QB08_TABLE_UNIT_TEXT } from "./__fixtures__/qb08-table-unit";

/*
  Offline guard for q-b08 ("In Table 1 (Characteristics of Ammonia Sensors), what are the
  baseline (ppm NH3 equiv) and NH3 response (nA ppm-1) for Sensor 2, the LiCl/NaCl/I2
  sensor?"). The Mistral OCR markdown places the merged first-column sensor labels on
  arbitrary rows (1, 9, 13 in the compiled unit; 1, 9, 15 in the raw OCR page markdown)
  while the groups actually start on rows 1, 6 and 11. These tests pin the normalizer's
  label-to-group attribution and its fail-closed behaviour. Pure functions only: no
  network, no DB, no paid reader.
*/

const HEADER = [
  "SENSOR",
  "TEST GAS",
  "BASELINE (ppm NH₃ equiv)",
  "NH₃ RESPONSE (nA ppm⁻¹)",
  "Cross Sensitivity (%)",
];

// Exactly the compiled-unit `a31a40db` row layout from the q-b08 audit: three sensor
// groups of five test-gas rows, with the merged labels written on data rows 1, 9 and 13
// (0-based indices 0, 8, 12) instead of the group starts 1, 6 and 11 (0, 5, 10).
const QB08_COMPILED_ROWS: string[][] = [
  // Sensor 1 (rows 1-5; label sits on row 1, correct)
  ["1. LiCl/NaCl", "41.3 ppm NH₃/air", "7.6", "63", ""],
  ["", "191 ppm CO/air", "", "", "-0.2"],
  ["", "5% CO₂/air", "", "", "zero"],
  ["", "183 ppm H₂/air", "", "", "zero."],
  ["", "194 ppm SO₂/N₂", "", "", "196"],
  // Sensor 2 (rows 6-10; primary row 6, label misplaced on row 9)
  ["", "41.3 ppm NH₃/air", "2.6", "90", ""],
  ["", "191 ppm CO/air", "", "", "0.1"],
  ["", "5% CO₂/air", "", "", "zero"],
  ["2. LiCl/NaCl/I₂", "207 ppm H₂/air", "", "", "-0.1"],
  ["", "194 ppm SO₂/air", "", "", "105"],
  // Sensor 3 (rows 11-15; primary row 11, label misplaced on row 13)
  ["", "48.9 ppm NH₃/air", "5.5", "90", ""],
  ["", "195 ppm CO/air", "", "", "Zero"],
  ["3. LiCl/NaCl/I₂/starch", "5% CO₂/air", "", "", "zero"],
  ["", "188 ppm H₂/air", "", "", "Zero"],
  ["", "194 ppm SO₂/air", "", "", "105"],
];

const LABEL_1 = "1. LiCl/NaCl";
const LABEL_2 = "2. LiCl/NaCl/I₂";
const LABEL_3 = "3. LiCl/NaCl/I₂/starch";

function gfm(header: string[], rows: string[][]): string {
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [line(header), line(header.map(() => "---")), ...rows.map(line)].join("\n");
}

function compiledUnitMarkdown(rows: string[][] = QB08_COMPILED_ROWS): string {
  return `TABLE 1.\n\n${gfm(HEADER, rows)}\n\nThe (conventional) iodine-free electrolyte produced a rather unstable response.`;
}

// Verbatim table shape from stage2_canary_live_20261218/proof/ocr_q-b08_p8.md: the table
// header is the title row, the `SENSOR | TEST GAS | ...` heading row is body row 1, and
// the merged labels sit on body rows 1, 9 and 15.
const QB08_RAW_OCR_MARKDOWN = [
  "TABLE 1.",
  "",
  "|  Characteristics of Ammonia Sensors.  |   |   |   |   |",
  "| --- | --- | --- | --- | --- |",
  "|  SENSOR | TEST GAS | BASELINE (ppm NH₃ equiv) | NH₃ RESPONSE (nA ppm⁻¹) | Cross Sensitivity (%)  |",
  "|  1. LiCl/NaCl | 41.3 ppm NH₃/air | 7.6 | 63 |   |",
  "|   |  191 ppm CO/air |  |  | -0.2  |",
  "|   |  5% CO₂/air |  |  | zero  |",
  "|   |  183 ppm H₂/air |  |  | zero.  |",
  "|   |  194 ppm SO₂/N₂ |  |  | 196  |",
  "|   |  41.3 ppm NH₃/air | 2.6 | 90 |   |",
  "|   |  191 ppm CO/air |  |  | 0.1  |",
  "|   |  5% CO₂/air |  |  | zero  |",
  "|  2. LiCl/NaCl/I₂ | 207 ppm H₂/air |  |  | -0.1  |",
  "|   |  194 ppm SO₂/air |  |  | 105  |",
  "|   |  48.9 ppm NH₃/air | 5.5 | 90 |   |",
  "|   |  195 ppm CO/air |  |  | Zero  |",
  "|   |  5% CO₂/air |  |  | zero  |",
  "|   |  188 ppm H₂/air |  |  | Zero  |",
  "|  3. LiCl/NaCl/I₂/starch | 194 ppm SO₂/air |  |  | 105  |",
  "",
  "The (conventional) iodine-free electrolyte (sensor 1) produced a rather unstable response initially.",
].join("\n");

function splitPipe(line: string): string[] {
  let inner = line.trim();
  if (inner.startsWith("|")) inner = inner.slice(1);
  if (inner.endsWith("|")) inner = inner.slice(0, -1);
  return inner.split("|").map((cell) => cell.trim());
}

/** Data rows of the first GFM table in `markdown`, trimmed and without the header/separator. */
function firstTableDataRows(markdown: string): string[][] {
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i].includes("|")) continue;
    const delimiter = splitPipe(lines[i + 1]);
    if (!delimiter.every((cell) => /^:?-+:?$/.test(cell))) continue;
    const rows: string[][] = [];
    for (let j = i + 2; j < lines.length; j++) {
      if (lines[j].trim() === "" || !lines[j].includes("|")) break;
      rows.push(splitPipe(lines[j]));
    }
    return rows;
  }
  return [];
}

/** The naive GFM reading: an empty first cell continues the label above. */
function naiveLabelAttribution(rows: string[][]): Map<string, string[][]> {
  const groups = new Map<string, string[][]>();
  let current = "";
  for (const row of rows) {
    if (row[0]) {
      current = row[0];
      if (!groups.has(current)) groups.set(current, []);
    }
    if (!groups.has(current)) groups.set(current, []);
    groups.get(current)!.push(row);
  }
  return groups;
}

describe("normalizeMarkdownTableGroupLabels — q-b08 Table 1", () => {
  it("reproduces the audit defect under naive reading before normalization", () => {
    const original = compiledUnitMarkdown();
    const groups = naiveLabelAttribution(firstTableDataRows(original));
    // The bug: 2.6 / 90 is read as Sensor 1 and 5.5 / 90 as Sensor 2.
    expect(groups.get(LABEL_1)!.some((r) => r[2] === "2.6" && r[3] === "90")).toBe(true);
    expect(groups.get(LABEL_2)!.some((r) => r[2] === "2.6" && r[3] === "90")).toBe(false);
    expect(groups.get(LABEL_2)!.some((r) => r[2] === "5.5" && r[3] === "90")).toBe(true);
    expect(groups.get(LABEL_3)!.some((r) => r[2] === "5.5" && r[3] === "90")).toBe(false);
  });

  it("moves the Sensor 2 and Sensor 3 labels onto the real group start rows", () => {
    const original = compiledUnitMarkdown();
    const result = normalizeMarkdownTableGroupLabels(original);

    expect(result.changed).toBe(true);
    expect(result.tables).toHaveLength(1);
    expect(result.tables[0]).toEqual({
      tableIndex: 0,
      status: "normalized",
      changed: true,
      labels: [LABEL_1, LABEL_2, LABEL_3],
      originalLabelRows: [0, 8, 12],
      groupStartRows: [0, 5, 10],
      preambleRows: 0,
    });

    const rows = firstTableDataRows(result.text);
    expect(rows).toHaveLength(15);
    expect(rows.map((row) => row[0])).toEqual([
      LABEL_1, "", "", "", "",
      LABEL_2, "", "", "", "",
      LABEL_3, "", "", "", "",
    ]);
    // Numeric rows keep their top-to-bottom order and values.
    expect(rows[0]).toEqual([LABEL_1, "41.3 ppm NH₃/air", "7.6", "63", ""]);
    expect(rows[5]).toEqual([LABEL_2, "41.3 ppm NH₃/air", "2.6", "90", ""]);
    expect(rows[10]).toEqual([LABEL_3, "48.9 ppm NH₃/air", "5.5", "90", ""]);
    // Everything except the first column is untouched.
    expect(rows.map((row) => row.slice(1))).toEqual(QB08_COMPILED_ROWS.map((row) => row.slice(1).map((cell) => (cell === "" ? "" : cell))));
  });

  it("binds 2.6/90 to Sensor 2 and 5.5/90 to Sensor 3 under the naive reading after normalization", () => {
    const original = compiledUnitMarkdown();
    const fixed = normalizeMarkdownTableGroupLabels(original).text;
    const groups = naiveLabelAttribution(firstTableDataRows(fixed));

    expect([...groups.keys()]).toEqual([LABEL_1, LABEL_2, LABEL_3]);
    expect(groups.get(LABEL_1)).toHaveLength(5);
    expect(groups.get(LABEL_2)).toHaveLength(5);
    expect(groups.get(LABEL_3)).toHaveLength(5);

    const sensor1 = groups.get(LABEL_1)![0];
    const sensor2 = groups.get(LABEL_2)![0];
    const sensor3 = groups.get(LABEL_3)![0];
    expect([sensor1[2], sensor1[3]]).toEqual(["7.6", "63"]);
    expect([sensor2[2], sensor2[3]]).toEqual(["2.6", "90"]);
    expect(sensor2[1]).toBe("41.3 ppm NH₃/air");
    expect([sensor3[2], sensor3[3]]).toEqual(["5.5", "90"]);
    expect(sensor3[1]).toBe("48.9 ppm NH₃/air");

    // Non-table prose, the header and the separator are preserved byte-for-byte.
    const originalLines = original.split("\n");
    const fixedLines = fixed.split("\n");
    expect(fixedLines).toHaveLength(originalLines.length);
    expect(fixedLines[0]).toBe("TABLE 1.");
    expect(fixedLines[1]).toBe("");
    expect(fixedLines[2]).toBe(originalLines[2]);
    expect(fixedLines[3]).toBe(originalLines[3]);
    // Only the four rows that gain or lose a label changed.
    const changedLines = fixedLines.filter((line, index) => line !== originalLines[index]);
    expect(changedLines).toHaveLength(4);
    expect(fixedLines[originalLines.length - 1]).toBe(originalLines[originalLines.length - 1]);
  });

  it("normalizes the raw OCR page layout with an embedded heading row (labels on rows 1, 9, 15)", () => {
    const result = normalizeMarkdownTableGroupLabels(QB08_RAW_OCR_MARKDOWN);
    expect(result.changed).toBe(true);
    expect(result.tables).toHaveLength(1);
    expect(result.tables[0].status).toBe("normalized");
    expect(result.tables[0].preambleRows).toBe(1);
    expect(result.tables[0].labels).toEqual([LABEL_1, LABEL_2, LABEL_3]);
    expect(result.tables[0].originalLabelRows).toEqual([0, 8, 14]);
    expect(result.tables[0].groupStartRows).toEqual([0, 5, 10]);

    // Title row, separator and embedded column-heading row stay verbatim.
    const originalLines = QB08_RAW_OCR_MARKDOWN.split("\n");
    const fixedLines = result.text.split("\n");
    expect(fixedLines.slice(0, 5)).toEqual(originalLines.slice(0, 5));
    expect(fixedLines[fixedLines.length - 1]).toBe(originalLines[originalLines.length - 1]);

    const rows = firstTableDataRows(result.text).slice(1); // drop the embedded heading row
    expect(rows).toHaveLength(15);
    expect(rows.map((row) => row[0])).toEqual([
      LABEL_1, "", "", "", "",
      LABEL_2, "", "", "", "",
      LABEL_3, "", "", "", "",
    ]);
    const groups = naiveLabelAttribution(rows);
    expect(groups.get(LABEL_2)![0].slice(1, 4)).toEqual(["41.3 ppm NH₃/air", "2.6", "90"]);
    expect(groups.get(LABEL_3)![0].slice(1, 4)).toEqual(["48.9 ppm NH₃/air", "5.5", "90"]);
    expect(groups.get(LABEL_2)).toHaveLength(5);
    expect(groups.get(LABEL_3)).toHaveLength(5);
  });

  it("is idempotent and deterministic", () => {
    const original = compiledUnitMarkdown();
    const first = normalizeMarkdownTableGroupLabels(original);
    const second = normalizeMarkdownTableGroupLabels(first.text);
    expect(second.changed).toBe(false);
    expect(second.text).toBe(first.text);
    expect(second.tables[0].status).toBe("unchanged_already_aligned");
    expect(second.tables[0].groupStartRows).toEqual([0, 5, 10]);

    const again = normalizeMarkdownTableGroupLabels(original);
    expect(again).toEqual(first);
  });

  it("optionally fills continuation rows with their group label and stays idempotent", () => {
    const original = compiledUnitMarkdown();
    const filled = normalizeMarkdownTableGroupLabels(original, { fillContinuation: true });
    expect(filled.changed).toBe(true);
    const rows = firstTableDataRows(filled.text);
    expect(rows.every((row) => row[0] !== "")).toBe(true);
    expect(rows.map((row) => row[0])).toEqual([
      LABEL_1, LABEL_1, LABEL_1, LABEL_1, LABEL_1,
      LABEL_2, LABEL_2, LABEL_2, LABEL_2, LABEL_2,
      LABEL_3, LABEL_3, LABEL_3, LABEL_3, LABEL_3,
    ]);
    const second = normalizeMarkdownTableGroupLabels(filled.text, { fillContinuation: true });
    expect(second.changed).toBe(false);
    expect(second.text).toBe(filled.text);
    expect(second.tables[0].status).toBe("unchanged_not_grouped");
    expect(second.tables[0].reason).toBe("first_column_fully_populated");
  });

  it("leaves a correctly aligned merged-label table byte-for-byte unchanged", () => {
    const alignedRows = QB08_COMPILED_ROWS.map((row, index) => {
      if (index === 0) return [LABEL_1, ...row.slice(1)];
      if (index === 5) return [LABEL_2, ...row.slice(1)];
      if (index === 10) return [LABEL_3, ...row.slice(1)];
      if (index === 8 || index === 12) return ["", ...row.slice(1)];
      return row;
    });
    const aligned = compiledUnitMarkdown(alignedRows);
    const result = normalizeMarkdownTableGroupLabels(aligned);
    expect(result.changed).toBe(false);
    expect(result.text).toBe(aligned);
    expect(result.tables[0].status).toBe("unchanged_already_aligned");
    expect(result.tables[0].originalLabelRows).toEqual([0, 5, 10]);
    expect(result.tables[0].groupStartRows).toEqual([0, 5, 10]);
  });
});

describe("normalizeMarkdownTableGroupLabels — ordinary and ambiguous tables", () => {
  it("leaves a normal fully-labeled markdown table unchanged", () => {
    const markdown = gfm(
      ["Name", "Role", "Notes"],
      [
        ["Ada", "Lead", "ok"],
        ["Grace", "Compiler", "ok"],
        ["Alan", "Theory", "ok"],
      ],
    );
    const result = normalizeMarkdownTableGroupLabels(markdown);
    expect(result.changed).toBe(false);
    expect(result.text).toBe(markdown);
    expect(result.tables).toEqual([
      {
        tableIndex: 0,
        status: "unchanged_not_grouped",
        reason: "first_column_fully_populated",
        changed: false,
        labels: ["Ada", "Grace", "Alan"],
        originalLabelRows: [0, 1, 2],
        groupStartRows: [],
        preambleRows: 0,
      },
    ]);
  });

  it("leaves prose without tables and empty input unchanged", () => {
    const prose = "No tables here.\n\nJust two lines.";
    expect(normalizeMarkdownTableGroupLabels(prose)).toEqual({ text: prose, changed: false, tables: [] });
    expect(normalizeMarkdownTableGroupLabels("")).toEqual({ text: "", changed: false, tables: [] });
  });

  it("does not split cells on escaped pipes", () => {
    const markdown = gfm(
      ["K", "V"],
      [
        ["a", "x \\| y"],
        ["b", "z"],
      ],
    );
    const result = normalizeMarkdownTableGroupLabels(markdown);
    expect(result.changed).toBe(false);
    expect(result.text).toBe(markdown);
    expect(result.tables[0].status).toBe("unchanged_not_grouped");
  });

  it("fails closed when the row count is not divisible by the label count", () => {
    const rows = QB08_COMPILED_ROWS.slice(0, 14); // 14 rows, 3 labels
    const markdown = compiledUnitMarkdown(rows);
    const result = normalizeMarkdownTableGroupLabels(markdown);
    expect(result.changed).toBe(false);
    expect(result.text).toBe(markdown);
    expect(result.tables[0]).toMatchObject({
      status: "refused_ambiguous",
      reason: "row_count_not_divisible_by_label_count",
    });
  });

  it("fails closed when the label count does not match the content group count", () => {
    // 12 rows = 4 groups of 3 primary/cross rows, but only two labels -> 12 % 2 === 0.
    const rows: string[][] = [];
    for (let group = 0; group < 4; group++) {
      rows.push([group === 0 ? "A" : group === 4 - 2 ? "B" : "", "41.3 ppm NH₃/air", "1.0", "10", ""]);
      rows.push(["", "191 ppm CO/air", "", "", "-0.2"]);
      rows.push(["", "194 ppm SO₂/air", "", "", "105"]);
    }
    // Put labels on rows 0 and 9 so both are present and ordered.
    rows[0][0] = "1. Alpha";
    rows[9][0] = "2. Beta";
    const markdown = gfm(HEADER, rows);
    const result = normalizeMarkdownTableGroupLabels(markdown);
    expect(result.changed).toBe(false);
    expect(result.text).toBe(markdown);
    expect(result.tables[0]).toMatchObject({ status: "refused_ambiguous", reason: "label_count_mismatch" });
  });

  it("fails closed when there is no sparse primary-row signature", () => {
    const rows: string[][] = [
      ["A", "x", "1", "2"],
      ["", "y", "3", "4"],
      ["B", "z", "5", "6"],
      ["", "w", "7", "8"],
      ["C", "u", "9", "10"],
      ["", "v", "11", "12"],
    ];
    const markdown = gfm(["G", "V1", "V2", "V3"], rows);
    const result = normalizeMarkdownTableGroupLabels(markdown);
    expect(result.changed).toBe(false);
    expect(result.text).toBe(markdown);
    expect(result.tables[0]).toMatchObject({ status: "refused_ambiguous", reason: "no_primary_row_signature" });
  });

  it("fails closed when sparse columns disagree about which rows are primary", () => {
    const rows: string[][] = Array.from({ length: 12 }, (_, index) => {
      const first = index === 0 ? "1. A" : index === 8 ? "2. B" : index === 11 ? "3. C" : "";
      return [first, "", "", "", ""];
    });
    // Column 1 filled on rows {0,4,8}; column 2 on rows {0,4,9}: same size, different sets.
    for (const index of [0, 4, 8]) rows[index][1] = "x";
    for (const index of [0, 4, 9]) rows[index][2] = "y";
    const markdown = gfm(HEADER, rows);
    const result = normalizeMarkdownTableGroupLabels(markdown);
    expect(result.changed).toBe(false);
    expect(result.text).toBe(markdown);
    expect(result.tables[0]).toMatchObject({ status: "refused_ambiguous", reason: "ambiguous_primary_row_signature" });
  });

  it("fails closed when content starts disagree with the uniform row partition", () => {
    const rows: string[][] = QB08_COMPILED_ROWS.map((row) => [...row]);
    // Keep row 0 but move the second and third primary rows to uneven rows 4 and 9, so
    // the content signal says groups start at 0/4/9 while the row partition says 0/5/10.
    for (const index of [5, 10]) {
      rows[index][2] = "";
      rows[index][3] = "";
    }
    rows[4][2] = "2.6";
    rows[4][3] = "90";
    rows[9][2] = "5.5";
    rows[9][3] = "90";
    const markdown = compiledUnitMarkdown(rows);
    const result = normalizeMarkdownTableGroupLabels(markdown);
    expect(result.changed).toBe(false);
    expect(result.text).toBe(markdown);
    expect(result.tables[0]).toMatchObject({ status: "refused_ambiguous", reason: "content_and_row_partition_disagree" });
  });

  it("fails closed when the first row is not a content group start", () => {
    const rows: string[][] = QB08_COMPILED_ROWS.map((row) => [...row]);
    for (const index of [0, 5, 10]) {
      rows[index][2] = "";
      rows[index][3] = "";
    }
    for (const index of [1, 6, 11]) {
      rows[index][2] = "1.0";
      rows[index][3] = "10";
    }
    const markdown = compiledUnitMarkdown(rows);
    const result = normalizeMarkdownTableGroupLabels(markdown);
    expect(result.changed).toBe(false);
    expect(result.text).toBe(markdown);
    expect(result.tables[0]).toMatchObject({ status: "refused_ambiguous", reason: "first_row_not_group_start" });
  });

  it("fails closed when numbered labels are out of order", () => {
    const rows = QB08_COMPILED_ROWS.map((row) => [...row]);
    rows[0][0] = LABEL_2;
    rows[8][0] = LABEL_1;
    const markdown = compiledUnitMarkdown(rows);
    const result = normalizeMarkdownTableGroupLabels(markdown);
    expect(result.changed).toBe(false);
    expect(result.text).toBe(markdown);
    expect(result.tables[0]).toMatchObject({ status: "refused_ambiguous", reason: "label_order_not_monotonic" });
  });

  it("fails closed when there are fewer than two labels", () => {
    const rows: string[][] = [
      ["1. Only", "41.3 ppm NH₃/air", "2.6", "90", ""],
      ["", "191 ppm CO/air", "", "", "-0.2"],
      ["", "5% CO₂/air", "", "", "zero"],
    ];
    const markdown = gfm(HEADER, rows);
    const result = normalizeMarkdownTableGroupLabels(markdown);
    expect(result.changed).toBe(false);
    expect(result.text).toBe(markdown);
    expect(result.tables[0]).toMatchObject({ status: "refused_ambiguous", reason: "label_count_less_than_two" });
  });

  it("normalizes only the eligible table in a multi-table document and preserves CRLF", () => {
    const target = compiledUnitMarkdown();
    const normal = gfm(
      ["Key", "Value"],
      [
        ["alpha", "1"],
        ["beta", "2"],
      ],
    );
    const doc = `Intro prose.\n\n${target}\n\nMiddle prose.\n\n${normal}\n\nOutro prose.`;
    const crlf = doc.replace(/\n/g, "\r\n");
    const result = normalizeMarkdownTableGroupLabels(crlf);

    expect(result.changed).toBe(true);
    expect(result.tables).toHaveLength(2);
    expect(result.tables[0].status).toBe("normalized");
    expect(result.tables[1].status).toBe("unchanged_not_grouped");
    expect(result.tables[1].tableIndex).toBe(1);
    expect(result.text.includes(normal.replace(/\n/g, "\r\n"))).toBe(true);
    expect(result.text.startsWith("Intro prose.\r\n\r\n")).toBe(true);
    expect(result.text.endsWith("Outro prose.")).toBe(true);
    // No lone LF was introduced: every newline is part of CRLF.
    expect(result.text.replace(/\r\n/g, "")).not.toContain("\n");
    expect(result.text.replace(/\r\n/g, "")).not.toContain("\r");
  });
});

describe("normalizeMarkdownTablesForReader — pre-#526 q-b08 unit (stale compiled layout)", () => {
  const DATA_LABELS = [
    LABEL_1, LABEL_1, LABEL_1, LABEL_1, LABEL_1,
    LABEL_2, LABEL_2, LABEL_2, LABEL_2, LABEL_2,
    LABEL_3, LABEL_3, LABEL_3, LABEL_3, LABEL_3,
  ];

  it("fills every data row with its sensor label so 2.6/90 is explicitly Sensor 2", () => {
    const result = normalizeMarkdownTablesForReader(QB08_TABLE_UNIT_TEXT);
    const rows = firstTableDataRows(result);
    expect(rows).toHaveLength(16); // embedded heading row + 15 sensor rows
    expect(rows[0]![0]).toBe("SENSOR");

    const data = rows.slice(1);
    expect(data).toHaveLength(15);
    expect(data.map((row) => row[0])).toEqual(DATA_LABELS);

    const sensor2 = data.find((row) => row[2] === "2.6");
    expect(sensor2).toEqual([LABEL_2, "41.3 ppm NH₃/air", "2.6", "90", ""]);
    const sensor3 = data.find((row) => row[2] === "5.5");
    expect(sensor3).toEqual([LABEL_3, "48.9 ppm NH₃/air", "5.5", "90", ""]);

    // The Sensor 2 label no longer sits alone on the 207 ppm H₂ row: that row is
    // explicitly Sensor 2 (its own content row), and the 2.6/90 row above it carries
    // the label too instead of relying on the "empty cell continues label above" rule.
    const h2Row = data.find((row) => row[1] === "207 ppm H₂/air");
    expect(h2Row).toEqual([LABEL_2, "207 ppm H₂/air", "", "", "-0.1"]);

    // Every non-first column is byte-for-byte unchanged.
    const original = firstTableDataRows(QB08_TABLE_UNIT_TEXT).slice(1).map((row) => row.slice(1));
    expect(data.map((row) => row.slice(1))).toEqual(original);
  });

  it("also fills the compiled (#526 move-only) layout and stays idempotent", () => {
    const compiled = normalizeMarkdownTableGroupLabels(QB08_TABLE_UNIT_TEXT).text;
    const movedOnly = firstTableDataRows(compiled).slice(1);
    expect(movedOnly[5]![0]).toBe(LABEL_2);
    expect(movedOnly[6]![0]).toBe("");

    const filled = normalizeMarkdownTablesForReader(compiled);
    const filledRows = firstTableDataRows(filled).slice(1);
    expect(filledRows.map((row) => row[0])).toEqual(DATA_LABELS);
    expect(filledRows.find((row) => row[2] === "2.6")).toEqual([LABEL_2, "41.3 ppm NH₃/air", "2.6", "90", ""]);
    expect(normalizeMarkdownTablesForReader(filled)).toBe(filled);

    // Direct normalization of the stale unit is idempotent too and yields the same cells.
    const direct = normalizeMarkdownTablesForReader(QB08_TABLE_UNIT_TEXT);
    expect(normalizeMarkdownTablesForReader(direct)).toBe(direct);
    expect(firstTableDataRows(direct)).toEqual(firstTableDataRows(filled));
  });

  it("reports already-aligned fill as a change while keeping the alignment status", () => {
    const aligned = normalizeMarkdownTableGroupLabels(QB08_TABLE_UNIT_TEXT).text;
    const unchanged = normalizeMarkdownTableGroupLabels(aligned, { fillContinuation: true });
    expect(unchanged.changed).toBe(true);
    expect(unchanged.tables[0]).toMatchObject({ status: "unchanged_already_aligned", changed: true });
    // Default options still leave an aligned table byte-for-byte unchanged.
    expect(normalizeMarkdownTableGroupLabels(aligned)).toEqual({
      text: aligned,
      changed: false,
      tables: [
        expect.objectContaining({ status: "unchanged_already_aligned", changed: false }),
      ],
    });
  });

  it("leaves prose, ordinary tables and ambiguous tables byte-for-byte unchanged", () => {
    const prose = "The steady baseline was 2.6 ppm NH₃ equivalent.";
    expect(normalizeMarkdownTablesForReader(prose)).toBe(prose);

    const ordinary = gfm(["Sensor", "Baseline"], [["Sensor 1", "7.6"], ["Sensor 2", "2.6"]]);
    expect(normalizeMarkdownTablesForReader(ordinary)).toBe(ordinary);

    const ambiguousRows = QB08_COMPILED_ROWS.slice(0, 14).map((row) => [...row]);
    const ambiguous = compiledUnitMarkdown(ambiguousRows);
    expect(normalizeMarkdownTablesForReader(ambiguous)).toBe(ambiguous);
  });
});
