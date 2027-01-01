import { createHash } from "node:crypto";
import type { NativeTextAnchor, NativeTextCompileInput, NativeTextCoreRegion } from "./native-text-compile-input";

/*
  Cuts one `sanitized.utf8` into Core regions and says what each anchor points at
  (ADR-native-text-source-anchors). Core receives counts, not the text, so it cannot check that a
  pointer resolves, that character offsets fit, or that a region quotes its anchor. This is where
  those are checked, before a request is sent and again on what comes back.

  Every region is a verbatim slice of the artifact:
  - md, txt: whole lines (`text_lines`), with code point offsets only inside a line too long to keep;
  - csv: one record (`table_rows`), the header record being row 1;
  - json: the source range of one pointer (`json_pointer`), which for an object member includes
    its key, so the quote is never reformatted and large numbers keep their digits.
*/

/** A text block grows to this many characters; a longer line is cut. */
const TEXT_REGION_CHARS = 2_000;
/** A JSON value longer than this is cited by its children instead, as Core's retrieval chunks are sized. */
const JSON_REGION_CHARS = 720;
const CORE_MAX_REGIONS = 100_000;
const CORE_MAX_REGION_TEXT = 200_000;
const MAX_LABEL = 1_024;
const MAX_HEADERS = 1_024;

type Located = { text: string; anchor: NativeTextAnchor };

type JsonNode = {
  /** Start of the member (its key) or of a bare value. */
  start: number;
  valueStart: number;
  end: number;
  /** The decoded object key or the array index; null for the root. */
  key: string | null;
  children: JsonNode[];
};

export type NativeTextIndex = {
  /** The text the anchor points at, or null when it points at nothing in this artifact. */
  anchoredText(anchor: NativeTextAnchor): string | null;
  /** True when `text` is what the anchor points at. Core strips region text, so the ends are not compared. */
  matches(anchor: NativeTextAnchor, text: string): boolean;
  segment(): { ok: true; regions: NativeTextCoreRegion[] } | { ok: false; code: "REGIONS_EMPTY" | "REGIONS_TOO_LARGE" };
};

function splitLines(text: string) {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const FENCE = /^ {0,3}(```|~~~)/;

/** For each Markdown line, the heading titles above it (its own included) and whether it is a heading. */
function headingPaths(lines: readonly string[]) {
  const paths: string[][] = [];
  const headings: boolean[] = [];
  const stack: { level: number; title: string }[] = [];
  let fence: string | null = null;
  for (const line of lines) {
    const marker = FENCE.exec(line)?.[1] ?? null;
    const heading = fence === null && marker === null ? HEADING.exec(line) : null;
    if (marker !== null) fence = fence === null ? marker : fence === marker ? null : fence;
    if (heading) {
      const level = heading[1]!.length;
      while (stack.length > 0 && stack[stack.length - 1]!.level >= level) stack.pop();
      const title = heading[2]!.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, MAX_LABEL);
      if (title) stack.push({ level, title });
    }
    headings.push(Boolean(heading));
    paths.push(stack.map((item) => item.title));
  }
  return { paths, headings };
}

/** RFC 4180 records with their verbatim source, by the same quote rules `parseTextSource` accepted. */
function csvRecords(text: string) {
  const records: { raw: string; fields: string[] }[] = [];
  let fields: string[] = [];
  let field = "";
  let quoted = false;
  let recordStart = 0;
  let fieldStart = true;
  const endRecord = (end: number) => {
    fields.push(field);
    records.push({ raw: text.slice(recordStart, end), fields });
    fields = [];
    field = "";
    fieldStart = true;
    recordStart = end + 1;
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char !== '"') field += char;
      else if (text[index + 1] === '"') { field += '"'; index += 1; }
      else quoted = false;
    } else if (char === ",") {
      fields.push(field);
      field = "";
      fieldStart = true;
    } else if (char === "\n") {
      endRecord(index);
    } else if (char === '"' && fieldStart) {
      quoted = true;
      fieldStart = false;
    } else {
      field += char;
      fieldStart = false;
    }
  }
  if (text.length > 0 && text[text.length - 1] !== "\n") endRecord(text.length);
  return records;
}

/** Source ranges of every JSON value. Only for text `parseTextSource` accepted: valid, unique keys, bounded depth. */
function jsonTree(text: string): JsonNode {
  let index = 0;
  const space = () => { while (" \t\n\r".indexOf(text[index] ?? "x") >= 0) index += 1; };
  const string = () => {
    const start = index;
    index += 1;
    while (text[index] !== '"') index += text[index] === "\\" ? 2 : 1;
    index += 1;
    return JSON.parse(text.slice(start, index)) as string;
  };
  const value = (start: number, key: string | null): JsonNode => {
    const node: JsonNode = { start, valueStart: index, end: index, key, children: [] };
    const open = text[index];
    if (open === "{" || open === "[") {
      const close = open === "{" ? "}" : "]";
      index += 1;
      space();
      while (text[index] !== close) {
        const memberStart = index;
        let childKey = String(node.children.length);
        if (open === "{") {
          childKey = string();
          space();
          index += 1; // ':'
          space();
        }
        node.children.push(value(memberStart, childKey));
        space();
        if (text[index] === ",") index += 1;
        space();
      }
      index += 1;
    } else if (open === '"') {
      string();
    } else {
      while (index < text.length && ",]} \t\n\r".indexOf(text[index]!) < 0) index += 1;
    }
    node.end = index;
    return node;
  };
  space();
  return value(index, null);
}

const escapePointer = (key: string) => key.replace(/~/g, "~0").replace(/\//g, "~1");
const unescapePointer = (part: string) => part.replace(/~1/g, "/").replace(/~0/g, "~");

export function indexNativeText(input: NativeTextCompileInput): NativeTextIndex {
  const { text, format } = input;
  const lines = splitLines(text);
  const lineStarts = [0];
  for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n", index + 1)) lineStarts.push(index + 1);
  const lineAt = (offset: number) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (lineStarts[middle]! <= offset) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
  const markdown = format === "md" ? headingPaths(lines) : null;
  const records = format === "csv" ? csvRecords(text) : null;
  const root = format === "json" ? jsonTree(text) : null;
  const sheetOrFile = `${input.documentId}.${format}`;
  const headers = records?.[0]?.fields;
  const usableHeaders = headers && headers.length <= MAX_HEADERS && headers.every((item) => item.length <= MAX_LABEL)
    ? headers : undefined;
  // Child lookup by pointer part, built once per node that is asked about.
  const byKey = new WeakMap<JsonNode, Map<string, JsonNode>>();
  const child = (node: JsonNode, key: string) => {
    let map = byKey.get(node);
    if (!map) byKey.set(node, map = new Map(node.children.map((item) => [item.key!, item])));
    return map.get(key);
  };

  function anchoredText(anchor: NativeTextAnchor): string | null {
    if (anchor.kind === "text_lines") {
      if (format !== "md" && format !== "txt") return null;
      const { lineStart, lineEnd, charStart, charEnd, headingPath } = anchor;
      if (lineStart < 1 || lineEnd < lineStart || lineEnd > lines.length) return null;
      if (headingPath !== undefined) {
        const actual = markdown?.paths[lineStart - 1];
        if (!actual || actual.length !== headingPath.length || actual.some((title, i) => title !== headingPath[i])) return null;
      }
      const selected = lines.slice(lineStart - 1, lineEnd);
      if (charStart === undefined && charEnd === undefined) return selected.join("\n");
      if (charStart === undefined || charEnd === undefined) return null;
      // Offsets count code points, as Python does, not UTF-16 units.
      const first = Array.from(selected[0]!);
      const last = lineStart === lineEnd ? first : Array.from(selected[selected.length - 1]!);
      if (charStart > first.length || charEnd > last.length) return null;
      if (lineStart === lineEnd) return charEnd > charStart ? first.slice(charStart, charEnd).join("") : null;
      selected[0] = first.slice(charStart).join("");
      selected[selected.length - 1] = last.slice(0, charEnd).join("");
      return selected.join("\n");
    }
    if (anchor.kind === "table_rows") {
      if (!records || anchor.sheetOrFile !== sheetOrFile) return null;
      if (anchor.rowStart < 1 || anchor.rowEnd < anchor.rowStart || anchor.rowEnd > records.length) return null;
      if (anchor.headers !== undefined && (!headers || anchor.headers.length !== headers.length
        || anchor.headers.some((item, i) => item !== headers[i]))) return null;
      return records.slice(anchor.rowStart - 1, anchor.rowEnd).map((record) => record.raw).join("\n");
    }
    if (!root) return null;
    let node: JsonNode | undefined = root;
    if (anchor.pointer !== "") {
      if (anchor.pointer[0] !== "/") return null;
      for (const part of anchor.pointer.slice(1).split("/")) {
        node = child(node, unescapePointer(part));
        if (!node) return null;
      }
    }
    if ((anchor.lineStart !== undefined && anchor.lineStart !== lineAt(node.start))
      || (anchor.lineEnd !== undefined && anchor.lineEnd !== lineAt(node.end - 1))) return null;
    return text.slice(node.start, node.end);
  }

  function textBlocks(): Located[] {
    const out: Located[] = [];
    let start = 0; // first line of the open block, 1-based; 0 when none is open
    let end = 0;
    let size = 0;
    let onlyHeadings = true;
    const at = (line: number) => (markdown && markdown.paths[line - 1]!.length > 0
      ? { headingPath: markdown.paths[line - 1]! } : {});
    const flush = () => {
      if (start > 0) {
        out.push({ text: lines.slice(start - 1, end).join("\n"),
          anchor: { kind: "text_lines", lineStart: start, lineEnd: end, ...at(start) } });
      }
      start = 0;
      size = 0;
      onlyHeadings = true;
    };
    for (let line = 1; line <= lines.length; line += 1) {
      const value = lines[line - 1]!;
      if (!value.trim()) {
        // A heading stays with the paragraph under it.
        if (!onlyHeadings) flush();
        continue;
      }
      const heading = markdown?.headings[line - 1] ?? false;
      if (heading || (start > 0 && size + value.length + 1 > TEXT_REGION_CHARS)) flush();
      if (value.length > TEXT_REGION_CHARS) {
        flush();
        const points = Array.from(value);
        for (let from = 0; from < points.length;) {
          let to = Math.min(from + TEXT_REGION_CHARS, points.length);
          if (to < points.length) {
            const space = points.lastIndexOf(" ", to - 1);
            if (space > from + TEXT_REGION_CHARS / 2) to = space + 1;
          }
          const piece = points.slice(from, to).join("");
          if (piece.trim()) {
            out.push({ text: piece,
              anchor: { kind: "text_lines", lineStart: line, lineEnd: line, charStart: from, charEnd: to, ...at(line) } });
          }
          from = to;
        }
        continue;
      }
      if (start === 0) start = line;
      end = line;
      size += value.length + 1;
      if (!heading) onlyHeadings = false;
    }
    flush();
    return out;
  }

  function jsonRegions(node: JsonNode, pointer: string, out: Located[]) {
    if (out.length > CORE_MAX_REGIONS) return;
    if (node.end - node.start > JSON_REGION_CHARS && node.children.length > 0) {
      for (const item of node.children) jsonRegions(item, `${pointer}/${escapePointer(item.key!)}`, out);
      return;
    }
    out.push({ text: text.slice(node.start, node.end), anchor: { kind: "json_pointer", pointer,
      lineStart: lineAt(node.start), lineEnd: lineAt(node.end - 1) } });
  }

  function located(): Located[] {
    if (records) {
      return records.flatMap((record, index) => record.raw.trim()
        ? [{ text: record.raw, anchor: { kind: "table_rows" as const, sheetOrFile, rowStart: index + 1, rowEnd: index + 1,
            ...(usableHeaders ? { headers: usableHeaders } : {}) } }]
        : []);
    }
    if (root) {
      const out: Located[] = [];
      jsonRegions(root, "", out);
      return out;
    }
    return textBlocks();
  }

  return {
    anchoredText,
    matches(anchor, value) {
      const actual = anchoredText(anchor);
      return actual !== null && value.trim().length > 0 && actual.trim() === value.trim();
    },
    segment() {
      const found = located();
      if (found.length === 0) return { ok: false, code: "REGIONS_EMPTY" };
      // A pointer longer than an anchor may be, or a single value Core cannot hold, is not cut by guess.
      if (found.length > CORE_MAX_REGIONS || found.some((item) => Array.from(item.text).length > CORE_MAX_REGION_TEXT
        || (item.anchor.kind === "json_pointer" && item.anchor.pointer.length > 2_048))) {
        return { ok: false, code: "REGIONS_TOO_LARGE" };
      }
      // Ids follow the quoted text, so adding a paragraph does not rename the ones after it.
      const seen = new Map<string, number>();
      return {
        ok: true,
        regions: found.map((item, order) => {
          const digest = createHash("sha256").update(item.text, "utf8").digest("hex").slice(0, 24);
          const occurrence = seen.get(digest) ?? 0;
          seen.set(digest, occurrence + 1);
          return { regionId: `nt-${digest}-${occurrence}`, order, blockType: "paragraph" as const,
            text: item.text, anchor: item.anchor, authority: "unknown" as const };
        }),
      };
    },
  };
}
