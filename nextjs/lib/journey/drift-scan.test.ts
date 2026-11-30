import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { RETIRED_STAGE_LISTS, type RetiredStageList } from "./vocabulary";

/*
  The vocabulary guard that scans product source (WO-EXP-A0).

  The repository tells the pipeline in several older ways (R:WO-EXPERIENCE/VOCABULARY.md section 3,
  22 rows). This test does not fail on that existing drift: every place is pinned below as known,
  with what is to happen to it and by which work order. It fails when a *new* file starts telling
  a retired stage list, so the drift can only shrink.

  A place is detected as a stage *list*: several phrases of one retired list written as string
  literals (or, for the film acts, object keys) within a few lines. A single word is never
  evidence, so "Connect" on a button is not drift.
*/

const root = path.resolve(import.meta.dirname, "..", "..");
const SCAN_ROOTS = ["lib", "components", "app"] as const;

function walk(dir: string, out: string[] = []) {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".next") continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.(test|spec)\./.test(name) && !full.includes(`${path.sep}journey${path.sep}`)) out.push(full);
  }
  return out;
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const matcher = (list: RetiredStageList, phrase: string) =>
  new RegExp(list.bare ? `\\b${escape(phrase)}\\s*:` : `(["'\`])${escape(phrase)}\\1`);

/** `relative/path|list-id` for every product file that carries a retired stage list. */
export function scanForStageLists(): Set<string> {
  const compiled = RETIRED_STAGE_LISTS.map((list) => ({ list, tests: list.phrases.map((phrase) => ({ phrase, re: matcher(list, phrase) })) }));
  const found = new Set<string>();
  for (const top of SCAN_ROOTS) {
    for (const file of walk(path.join(root, top))) {
      const text = readFileSync(file, "utf8");
      const lines = text.split(/\r?\n/);
      for (const { list, tests } of compiled) {
        const candidates = tests.filter(({ phrase }) => text.includes(phrase));
        if (candidates.length < list.min) continue;
        const perLine = lines.map((line) => candidates.filter(({ re }) => re.test(line)).map(({ phrase }) => phrase));
        const window = list.window ?? 16;
        for (let i = 0; i < lines.length; i += 1) {
          if (perLine[i]!.length === 0) continue;
          if (new Set(perLine.slice(i, i + window).flat()).size >= list.min) {
            found.add(`${path.relative(root, file).replace(/\\/g, "/")}|${list.id}`);
            break;
          }
        }
      }
    }
  }
  return found;
}

type Drift = {
  /** Row of VOCABULARY.md section 3 ("9b" is a place the scan found that the table does not list). */
  row: string;
  where: string;
  /** What the scan sees. Null for rows that carry no stage list in code (copy, docs, design notes). */
  scan: { file: string; list: string } | null;
  disposition: "replace" | "keep" | "decide";
  /** The work order (or decision) expected to remove or settle it. */
  removedBy: string;
};

export const KNOWN_DRIFT: readonly Drift[] = [
  { row: "1", where: "four-beat chapter strip: Source, Read, Organize, Ready for AI", scan: { file: "lib/pipeline-vocabulary.ts", list: "chapter-strip" }, disposition: "replace", removedBy: "WO-EXP-A3" },
  { row: "2", where: "per-document board: UPLOAD, PREPARE, READ, COMPILE", scan: { file: "lib/pipeline.ts", list: "pipeline-board" }, disposition: "decide", removedBy: "WO-EXP-A3" },
  { row: "3", where: "locked landing films: Files, Read, Updates, Use with AI", scan: { file: "lib/compile-stages.ts", list: "landing-films" }, disposition: "keep", removedBy: "WO-EXP-C1" },
  { row: "4", where: "Landing V2 hero tabs (rollback tree): Extract, Link, Update, Use", scan: { file: "components/landing-v2/hero-compile-tabs.tsx", list: "extract-link-update-use" }, disposition: "keep", removedBy: "deprecate-header" },
  { row: "5", where: "live home walkthrough: Connect, Compile, Keep current, Use with AI", scan: { file: "lib/v34/walkthrough.ts", list: "four-tab-walkthrough" }, disposition: "replace", removedBy: "WO-EXP-C1" },
  { row: "6", where: "hero strip kinds of record, numbered like stages", scan: { file: "lib/v34/world-geometry.ts", list: "record-kinds" }, disposition: "replace", removedBy: "WO-EXP-C1" },
  { row: "7", where: "/film frames: Source files, Compile, Evidence, A World, Change, A cited answer", scan: { file: "components/v34/routes/film/film-content.ts", list: "film-frames" }, disposition: "replace", removedBy: "WO-EXP-C1" },
  { row: "8", where: "/how-it-works six steps", scan: { file: "app/how-it-works/page.tsx", list: "how-it-works-steps" }, disposition: "replace", removedBy: "WO-EXP-E1" },
  { row: "9", where: "/compiler four stages: Sanitize, Read, Compile, Check", scan: { file: "components/v34/routes/compiler/compiler-content.ts", list: "compiler-four-stages" }, disposition: "replace", removedBy: "WO-EXP-E3" },
  { row: "9b", where: "/methods repeats the compiler's stage words (found by this scan, not in the 22-row table)", scan: { file: "components/v34/routes/methods/methods-content.ts", list: "compiler-four-stages" }, disposition: "replace", removedBy: "WO-EXP-E3" },
  { row: "6b", where: "workspace World picture maps object types to the same kind labels (kinds of record, not stages)", scan: { file: "lib/workspace-world-picture.ts", list: "record-kinds" }, disposition: "keep", removedBy: "none (not a stage list)" },
  { row: "10", where: "docs World lifecycle: Source, Candidate, Active, Evidence (states of a version, not steps)", scan: { file: "components/docs/world-lifecycle.tsx", list: "lifecycle-nouns" }, disposition: "keep", removedBy: "WO-EXP-E2" },
  { row: "11", where: "locked opening film acts: drop, classify, ocr, markdown, directory, world, change", scan: { file: "lib/film-script.ts", list: "film-acts" }, disposition: "keep", removedBy: "never reused as vocabulary" },
  { row: "12", where: "workspace Home nine stops", scan: { file: "lib/workspace-journey.ts", list: "workspace-nine-stops" }, disposition: "replace", removedBy: "WO-EXP-A3" },
  { row: "13", where: "first-use checklist six steps", scan: { file: "lib/workspace-onboarding.ts", list: "first-use-checklist" }, disposition: "keep", removedBy: "deliberate re-pin only if shown beside the rail" },
  { row: "14", where: "per-source stage labels", scan: { file: "lib/compile-source-stages.ts", list: "source-stage-labels" }, disposition: "keep", removedBy: "none (accurate per-file Read sub-state)" },
  { row: "15", where: "compile-stage status titles", scan: { file: "lib/compile-stage-view.ts", list: "compile-stage-titles" }, disposition: "replace", removedBy: "WO-EXP-INT" },
  { row: "16", where: "run panel per-state sentences", scan: null, disposition: "keep", removedBy: "none (add the scene label as a prefix chip)" },
  { row: "17", where: "workspace nav surface names (Use with AI)", scan: null, disposition: "keep", removedBy: "none (surface name, not a stage)" },
  { row: "18", where: "product page and changelog wording", scan: null, disposition: "keep", removedBy: "none" },
  { row: "19", where: "docs Run events: raw COMPILE_STATES", scan: null, disposition: "replace", removedBy: "WO-EXP-E2" },
  { row: "20", where: "Connect bridge design state names (not customer-facing)", scan: null, disposition: "replace", removedBy: "WO-CN-08/09" },
  { row: "21", where: "blueprint line 114: Connect -> Compile -> Keep current -> Use with AI", scan: null, disposition: "decide", removedBy: "lead decision (WORKORDERS section 9, item 1)" },
  { row: "22", where: "plain-language policy notes", scan: null, disposition: "keep", removedBy: "none" },
];

const key = (drift: Drift) => (drift.scan ? `${drift.scan.file}|${drift.scan.list}` : null);

describe("vocabulary drift guard", () => {
  const found = scanForStageLists();

  it("pins all 22 rows of the vocabulary table, each once, plus anything the scan added", () => {
    const rows = KNOWN_DRIFT.map((drift) => drift.row);
    expect(new Set(rows).size).toBe(rows.length);
    for (let n = 1; n <= 22; n += 1) expect(rows, `row ${n}`).toContain(String(n));
    for (const drift of KNOWN_DRIFT) {
      expect(drift.removedBy.length, `row ${drift.row} needs a removal owner`).toBeGreaterThan(3);
      if (drift.scan) expect(path.isAbsolute(drift.scan.file)).toBe(false);
    }
  });

  it("fails on a NEW file that tells a retired stage list", () => {
    const known = new Set(KNOWN_DRIFT.map(key).filter((value): value is string => value !== null));
    const added = [...found].filter((entry) => !known.has(entry)).sort();
    expect(added, `New stage-list drift. Use the nine journey words from lib/journey (Add, Sort, Route, Read, Organize, Review, Activate, Use, Share), derive from JOURNEY_SCENES, or - for a place that must keep an older list - add a row to KNOWN_DRIFT with its owner.`).toEqual([]);
  });

  it("reports pinned places the scan no longer finds, without failing (drift can shrink)", () => {
    const gone = KNOWN_DRIFT.filter((drift) => drift.scan && !found.has(key(drift)!)).map((drift) => `row ${drift.row}: ${drift.scan!.file}`);
    // A place that was fixed: delete its row from KNOWN_DRIFT in the same change. Informational only, so a fix elsewhere never turns this red.
    if (gone.length > 0) console.info(`vocabulary drift fixed (remove from KNOWN_DRIFT): ${gone.join("; ")}`);
    expect(Array.isArray(gone)).toBe(true);
  });

  it("detects a stage list the way the scan claims (the matcher is not vacuous)", () => {
    const list = RETIRED_STAGE_LISTS.find((entry) => entry.id === "four-tab-walkthrough")!;
    expect(matcher(list, "Keep current").test(`  label: "Keep current",`)).toBe(true);
    expect(matcher(list, "Keep current").test("keep current as prose")).toBe(false);
    const acts = RETIRED_STAGE_LISTS.find((entry) => entry.id === "film-acts")!;
    expect(matcher(acts, "classify").test("  classify: 2.0,")).toBe(true);
    expect(matcher(acts, "classify").test("declassify(x)")).toBe(false);
  });
});
