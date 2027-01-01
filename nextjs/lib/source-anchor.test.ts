import { describe, expect, it } from "vitest";

import { sourceAnchorLabel, pdfRegionFromLegacy, validateSourceAnchor } from "../../shared/sourceAnchor";

const codeOf = (input: unknown) => {
  const decision = validateSourceAnchor(input);
  return decision.valid ? "VALID" : decision.code;
};

describe("validateSourceAnchor", () => {
  it.each([
    { kind: "pdf_region", pageIndex0: 0, pageNumber1: 1, bbox1000: [0, 0, 1000, 1000] },
    { kind: "pdf_region", pageIndex0: 4, pageNumber1: 5, bbox1000: null },
    { kind: "text_lines", lineStart: 3, lineEnd: 3 },
    { kind: "text_lines", lineStart: 3, lineEnd: 5, charStart: 9, charEnd: 2, headingPath: ["Setup", "Install"] },
    { kind: "table_rows", sheetOrFile: "ledger.csv", rowStart: 2, rowEnd: 4, headers: ["id", ""] },
    { kind: "json_pointer", pointer: "" },
    { kind: "json_pointer", pointer: "/a~1b/0/~0", lineStart: 7, lineEnd: 7 },
  ])("round-trips $kind", (anchor) => {
    expect(validateSourceAnchor(anchor)).toEqual({ valid: true, anchor });
  });

  it("drops optionals a Python producer serialized as null", () => {
    expect(validateSourceAnchor({ kind: "text_lines", lineStart: 1, lineEnd: 2, charStart: null, charEnd: null, headingPath: null }))
      .toEqual({ valid: true, anchor: { kind: "text_lines", lineStart: 1, lineEnd: 2 } });
  });

  it.each([
    [null, "ANCHOR_NOT_OBJECT"],
    [[], "ANCHOR_NOT_OBJECT"],
    [{ kind: "constructor" }, "ANCHOR_KIND_UNKNOWN"],
    [{ kind: "text_lines", lineStart: 1, lineEnd: 1, bbox1000: null }, "ANCHOR_FIELD_UNKNOWN"],
    [{ kind: "pdf_region", pageIndex0: 0, pageNumber1: 2, bbox1000: null }, "PAGE_INVALID"],
    [{ kind: "pdf_region", pageIndex0: 0, pageNumber1: 1 }, "BBOX_INVALID"],
    [{ kind: "pdf_region", pageIndex0: 0, pageNumber1: 1, bbox1000: [10, 10, 10, 20] }, "BBOX_INVALID"],
    [{ kind: "pdf_region", pageIndex0: 0, pageNumber1: 1, bbox1000: [0, 0, 1001, 10] }, "BBOX_INVALID"],
    [{ kind: "pdf_region", pageIndex0: 0, pageNumber1: 1, bbox1000: [0, 0, 1.5, 10] }, "BBOX_INVALID"],
    [{ kind: "text_lines", lineStart: 0, lineEnd: 1 }, "LINE_RANGE_INVALID"],
    [{ kind: "text_lines", lineStart: 4, lineEnd: 3 }, "LINE_RANGE_INVALID"],
    [{ kind: "text_lines", lineStart: 1, lineEnd: 1, charStart: 3 }, "CHAR_RANGE_INVALID"],
    [{ kind: "text_lines", lineStart: 1, lineEnd: 1, charStart: 3, charEnd: 3 }, "CHAR_RANGE_INVALID"],
    [{ kind: "text_lines", lineStart: 1, lineEnd: 1, headingPath: ["a\nb"] }, "HEADING_PATH_INVALID"],
    [{ kind: "table_rows", sheetOrFile: "", rowStart: 1, rowEnd: 1 }, "TABLE_NAME_INVALID"],
    [{ kind: "table_rows", sheetOrFile: "a.csv", rowStart: 2, rowEnd: 1 }, "ROW_RANGE_INVALID"],
    [{ kind: "table_rows", sheetOrFile: "a.csv", rowStart: 1, rowEnd: 1, headers: [1] }, "HEADERS_INVALID"],
    [{ kind: "json_pointer", pointer: "a/b" }, "JSON_POINTER_INVALID"],
    [{ kind: "json_pointer", pointer: "/a~2" }, "JSON_POINTER_INVALID"],
    [{ kind: "json_pointer", pointer: "/a", lineStart: 1 }, "LINE_RANGE_INVALID"],
  ])("refuses %j as %s", (input, code) => {
    expect(codeOf(input)).toBe(code);
  });
});

describe("pdfRegionFromLegacy", () => {
  it("derives pageIndex0 from a citation that only carries pageNumber1", () => {
    expect(pdfRegionFromLegacy({ pageNumber1: 3, bbox1000: [64, 476, 932, 538] })).toEqual({
      valid: true,
      anchor: { kind: "pdf_region", pageIndex0: 2, pageNumber1: 3, bbox1000: [64, 476, 932, 538] },
    });
  });

  it("keeps a unit with a page and no box, and refuses one with no page", () => {
    expect(pdfRegionFromLegacy({ pageNumber1: 1 })).toMatchObject({ valid: true, anchor: { bbox1000: null } });
    expect(pdfRegionFromLegacy({ pageNumber1: null, bbox1000: null })).toEqual({ valid: false, code: "PAGE_INVALID" });
  });

  it("does not silently repair a contradicting page pair", () => {
    expect(pdfRegionFromLegacy({ pageIndex0: 5, pageNumber1: 1 })).toEqual({ valid: false, code: "PAGE_INVALID" });
  });
});

describe("citation labels", () => {
  it.each([
    [{ kind: "text_lines", lineStart: 12, lineEnd: 18, headingPath: ["Setup", "Install"] }, "lines 12-18 · Setup > Install"],
    [{ kind: "text_lines", lineStart: 3, lineEnd: 3 }, "line 3"],
    [{ kind: "table_rows", sheetOrFile: "ledger.csv", rowStart: 4, rowEnd: 9 }, "ledger.csv rows 4-9"],
    [{ kind: "json_pointer", pointer: "/items/3/price", lineStart: 12, lineEnd: 12 }, "/items/3/price (line 12)"],
    [{ kind: "json_pointer", pointer: "" }, "whole document"],
  ] as const)("reads %o as %s", (anchor, label) => {
    expect(sourceAnchorLabel(anchor as Parameters<typeof sourceAnchorLabel>[0])).toBe(label);
  });
});
