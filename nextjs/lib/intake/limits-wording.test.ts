import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";
import { INTAKE_CEILING_STAGES, PROCESSING_CEILING, PROCESSING_CEILING_MIB } from "../../../shared/intakeCeiling";
import {
  APPROVAL_FILE_COUNT_REFUSAL,
  COMPILE_LIMITS_NOTICE,
  COMPILE_MAX_DOCUMENTS,
  CORPUS_MAX_DOCUMENTS,
  PAGE_CEILING_ADJECTIVE,
  PER_FILE_CEILING_PHRASE,
  PER_FILE_LIMIT_SENTENCE,
  corpusPartsSentence,
  overPerFileCeilingSentence,
} from "../compile-limits";

/*
  INTAKE-1: one limits wording.

  The numbers a customer can meet (bytes and pages per file, files per run, documents per compile)
  are constants in `shared/intakeCeiling.ts` and `lib/compile-limits.ts`, and every sentence that
  states one is built from them. This test is the part that keeps it that way: it reads the
  product source and fails when a file states one of those numbers as a literal outside the
  modules that own them. Where a literal is not a limit a customer reads (a historical changelog
  entry, a restated constant in a tree that cannot import, an unrelated figure that happens to
  match), it is pinned below by file and count, with the reason. A new literal is a new failure;
  it is never absorbed into an existing entry.

  What this does not catch: a number written in words, or one built by arithmetic. It reads
  digits followed by the limit's own unit.
*/

const ROOT = new URL("../../", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const SCANNED = ["app", "components", "lib", "content"];
const EXTENSIONS = /\.(?:ts|tsx|mjs|md|mdx)$/;
const SKIP_FILE = /\.(?:test|spec)\.|\.d\.ts$/;

type StageCeiling = { maxSourceBytes: number; maxSourcePages: number };

/** Digits followed by the limit's own unit, for one stage's per-file numbers (the active stage by default). */
const limitLiteral = (ceiling: StageCeiling = PROCESSING_CEILING) => new RegExp(
  [
    String.raw`\b${ceiling.maxSourceBytes / (1024 * 1024)} ?(?:MB|MiB)\b`,
    String.raw`\b${ceiling.maxSourcePages}[- ]pages?\b`,
    String.raw`\b${CORPUS_MAX_DOCUMENTS} (?:files|sources|documents|entries)\b`,
    String.raw`\b${COMPILE_MAX_DOCUMENTS} (?:sources|documents|files)\b`,
    String.raw`\bparts of ${COMPILE_MAX_DOCUMENTS}\b`,
    String.raw`\bfiles\.length [<>]=? ?${CORPUS_MAX_DOCUMENTS}\b`,
  ].join("|"),
  "g",
);

function walk(directory: string, found: string[] = []): string[] {
  for (const name of readdirSync(directory)) {
    if (name === "node_modules" || name === ".next") continue;
    const path = join(directory, name);
    if (statSync(path).isDirectory()) walk(path, found);
    else if (EXTENSIONS.test(name) && !SKIP_FILE.test(name)) found.push(path);
  }
  return found;
}

/** Code and copy, without comments: a comment explaining a limit is not the product stating it. */
function withoutComments(source: string, file: string): string {
  if (file.endsWith(".md") || file.endsWith(".mdx")) return source;
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/[^\n]*/g, "$1");
}

function literalsByFile(limit: RegExp): Map<string, string[]> {
  const found = new Map<string, string[]>();
  for (const directory of SCANNED) {
    for (const file of walk(join(ROOT, directory))) {
      const rel = relative(ROOT, file).split(sep).join("/");
      const hits = withoutComments(readFileSync(file, "utf8"), rel).match(limit);
      if (hits) found.set(rel, hits);
    }
  }
  return found;
}

/**
 * Pinned exceptions: file -> the exact literals allowed there, each with its reason.
 * Empty on purpose where the limit sentence used to be duplicated.
 */
const PINNED: Record<string, { literals: string[]; why: string }> = {
  "lib/changelog.ts": {
    literals: ["5 MB", "5 MiB", "80 pages", "128 documents"],
    why: "Dated release notes record what was true on the day they were written; rewriting them from today's constants would falsify the record.",
  },
};

describe("one limits wording", () => {
  // Every stage, not only the active one: a flip to "1b" must need no edit to product copy, so the copy
  // is scanned for that stage's numbers before the flip, while the active stage is still 0.
  it.each(Object.entries(INTAKE_CEILING_STAGES))("states no per-file, per-run or per-compile limit as a literal outside the modules that own it (stage %s)", (_stage, ceiling) => {
    const found = literalsByFile(limitLiteral(ceiling));
    // These two own the numbers. They are allowed to state them (they derive them from the constants).
    found.delete("lib/compile-limits.ts");
    const unexpected: string[] = [];
    for (const [file, hits] of found) {
      const allowed = PINNED[file]?.literals ?? [];
      const rest = [...hits];
      for (const literal of allowed) {
        const at = rest.indexOf(literal);
        if (at >= 0) rest.splice(at, 1);
      }
      if (rest.length > 0) unexpected.push(`${file}: ${rest.join(" | ")}`);
    }
    expect(unexpected).toEqual([]);
  }, 30_000);

  it("has no stale pin: every pinned literal is still in its file", () => {
    // The pins are historical (stage 0's numbers), so they are looked for with stage 0's expression
    // whichever stage is active: a flip must not read as a stale pin.
    const found = literalsByFile(limitLiteral(INTAKE_CEILING_STAGES[0]));
    for (const [file, pin] of Object.entries(PINNED)) {
      for (const literal of pin.literals) expect(found.get(file) ?? [], `${file} no longer contains ${literal}`).toContain(literal);
      expect(pin.why.length).toBeGreaterThan(10);
    }
  });

  it("builds every sentence from the enforced constants", () => {
    expect(PER_FILE_CEILING_PHRASE).toBe(`${PROCESSING_CEILING_MIB} MB and ${PROCESSING_CEILING.maxSourcePages} pages`);
    expect(PER_FILE_LIMIT_SENTENCE).toContain(PER_FILE_CEILING_PHRASE);
    expect(COMPILE_LIMITS_NOTICE).toContain(PER_FILE_LIMIT_SENTENCE);
    expect(PAGE_CEILING_ADJECTIVE).toBe(`${PROCESSING_CEILING.maxSourcePages}-page`);
    expect(APPROVAL_FILE_COUNT_REFUSAL).toContain(String(CORPUS_MAX_DOCUMENTS));
    expect(overPerFileCeilingSentence("m.pdf", { bytes: PROCESSING_CEILING.maxSourceBytes + 1, pages: PROCESSING_CEILING.maxSourcePages + 1 }))
      .toContain(PER_FILE_CEILING_PHRASE);
  });

  it("says a refusal's reason and what to do, and never that the file was cut short", () => {
    const sentence = overPerFileCeilingSentence("m.pdf", { bytes: 1, pages: PROCESSING_CEILING.maxSourcePages + 1 });
    expect(sentence).toContain(`${PROCESSING_CEILING.maxSourcePages + 1} pages`);
    expect(sentence).not.toContain("MB;");
    expect(sentence).toMatch(/Split it into shorter files first, or use another route/);
  });

  it("states the batch split as separate Worlds, and says nothing when one compile carries the run", () => {
    expect(corpusPartsSentence(COMPILE_MAX_DOCUMENTS)).toBeNull();
    expect(corpusPartsSentence(Number.NaN)).toBeNull();
    const sentence = corpusPartsSentence(COMPILE_MAX_DOCUMENTS * 2 + 1);
    expect(sentence).toContain("3 separate Worlds");
    expect(sentence).toContain("not merged");
  });
});
