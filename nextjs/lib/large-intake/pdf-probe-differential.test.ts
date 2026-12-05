import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bufferSource, probePdf, type PdfProbe } from "./pdf-probe";
import { PAGE, Pdf, pagesNode } from "./pdf-craft";

/*
  Review LI-1 r3: the page count is money, so the claim is checked against what a conformant reader sees, over
  a corpus built to make a scan like this one wrong (incremental updates that add, remove or reorder pages,
  object-stream trees, /DecodeParms, escaped names, /Kids on a /Type /Page, linearized, hybrid-reference,
  encrypted, orphan and shared nodes). Each case carries `truths`: the page counts a reader could show for it (one
  number when the file is unambiguous). The rule under test, for every case and every chunk size:

      the probe answers `unknown` (or refuses), or it answers `counted` with exactly the largest truth.

  Never a lower number. Cases marked `counted` must be counted (so a probe that says `unknown` for everything
  does not pass); the others may be either, and are in fact `unknown` today.

  The files are built by pdf-craft.ts with real offsets. The same builders were read by pypdf and pikepdf
  during the work (receipts/WO-LI-1/differential: the generator, the corpus and the recorded comparison); a
  corpus made by those libraries can also be pointed at with LARGE_INTAKE_DIFF_CORPUS (a directory holding
  `manifest.json` = [{ "file": "x.pdf", "truth": 3 }]), which skips when absent.
*/

type Case = { name: string; bytes: Buffer; truths: number[]; expect: "counted" | "unknown" | "refused"; reason?: string };

const catalog = "<< /Type /Catalog /Pages 2 0 R >>";
const leaves = (n: number) => Array.from({ length: n }, (_, i) => 10 + i);

/** One classic revision: catalog, a flat tree of `n` pages. */
function classicBase(n: number, orphans = 0): Pdf {
  const pdf = new Pdf().obj(1, catalog).obj(2, pagesNode(leaves(n)));
  for (const k of leaves(n)) pdf.obj(k, PAGE);
  for (let i = 0; i < orphans; i += 1) pdf.obj(50 + i, PAGE);
  pdf.classicEnd(1);
  return pdf;
}

/** An xref-stream revision whose Pages node and pages sit in an object stream. */
function objectStreamBase(n: number): Pdf {
  const pdf = new Pdf().obj(1, catalog);
  pdf.objStm(5, [[2, pagesNode(leaves(n))], ...leaves(n).map((k): [number, string] => [k, PAGE])]);
  pdf.xrefStreamEnd(6, 1);
  return pdf;
}

/** The second revision of a classic base: `objects` written, then a new table pointing back at the first. */
function classicUpdate(base: Pdf, write: (pdf: Pdf) => void, root = 1): Buffer {
  const prev = base.lastXref;
  write(base);
  base.classicEnd(root, ` /Prev ${prev}`);
  return base.build();
}

const cases: Case[] = [];
const add = (name: string, bytes: Buffer, truths: number[], expectation: Case["expect"], reason?: string) => cases.push({ name, bytes, truths, expect: expectation, reason });

// ---- simple files: counted ----------------------------------------------------------------------------------------
add("a classic single revision, 3 pages", classicBase(3).build(), [3], "counted");
add("a classic single revision, 40 pages", classicBase(40).build(), [40], "counted");
add("pages in an object stream behind an xref stream", objectStreamBase(3).build(), [3], "counted");
add("orphan Page objects that no node reaches", classicBase(3, 4).build(), [3], "counted");
{
  const pdf = new Pdf().obj(1, catalog).obj(2, pagesNode([3, 4], 3));
  pdf.obj(3, `<< /Type /Pages /Parent 2 0 R /Kids [10 0 R 11 0 R] /Count 2 >>`).obj(4, `<< /Type /Pages /Parent 2 0 R /Kids [12 0 R] /Count 1 >>`);
  for (const k of [10, 11]) pdf.obj(k, PAGE.replace("/Parent 2 0 R", "/Parent 3 0 R"));
  pdf.obj(12, PAGE.replace("/Parent 2 0 R", "/Parent 4 0 R"));
  pdf.classicEnd(1);
  add("a two-level tree", pdf.build(), [3], "counted");
}
{
  const pdf = new Pdf().obj(1, catalog).obj(2, "<< /Type /Pages /Kids [10 0 R 11 0 R] >>").obj(10, PAGE).obj(11, PAGE);
  pdf.classicEnd(1);
  add("a Pages node with no /Count", pdf.build(), [2], "counted");
}

// ---- a second revision of any kind: never a lower count -------------------------------------------------------------
{
  const base = classicBase(3);
  const update = classicUpdate(base, (pdf) => { pdf.obj(2, pagesNode([...leaves(3), 13, 14])).obj(13, PAGE).obj(14, PAGE); });
  add("incremental update that adds two pages (3 -> 5)", update, [5], "unknown", "MULTIPLE_REVISIONS");
}
{
  const base = classicBase(3);
  add("incremental update that removes a page (3 -> 2)", classicUpdate(base, (pdf) => { pdf.obj(2, pagesNode([10, 11])); }), [2], "unknown");
}
{
  const base = classicBase(3);
  add("incremental update that reorders the kids", classicUpdate(base, (pdf) => { pdf.obj(2, pagesNode([12, 11, 10])); }), [3], "unknown");
}
{
  const base = classicBase(3);
  add("incremental update that only rotates a page", classicUpdate(base, (pdf) => { pdf.obj(12, "<< /Type /Page /Parent 2 0 R /Rotate 90 >>"); }), [3], "unknown");
}
{
  const base = classicBase(3);
  add("incremental update with a new catalog and tree", classicUpdate(base, (pdf) => {
    pdf.obj(30, "<< /Type /Catalog /Pages 31 0 R >>").obj(31, pagesNode([32, 33, 34, 35])).obj(32, PAGE).obj(33, PAGE).obj(34, PAGE).obj(35, PAGE);
  }, 30), [4], "unknown");
}
{
  // r3 blocker 1: the new tree is in an object stream the scan cannot inflate (/DecodeParms).
  const base = new Pdf().obj(1, catalog).obj(2, pagesNode(leaves(3)));
  for (const k of leaves(3)) base.obj(k, PAGE);
  const first = base.xrefStreamEnd(5, 1);
  base.obj(13, PAGE).obj(14, PAGE);
  base.objStm(7, [[2, pagesNode([...leaves(3), 13, 14])]], "/Filter /FlateDecode /DecodeParms << /Predictor 1 >>");
  base.xrefStreamEnd(8, 1, `/Prev ${first}`);
  add("r3 B1: update moves the tree into an object stream with /DecodeParms (3 -> 5)", base.build(), [5], "unknown", "MULTIPLE_REVISIONS");
}
{
  const base = new Pdf().obj(1, catalog).obj(2, pagesNode(leaves(3)));
  for (const k of leaves(3)) base.obj(k, PAGE);
  const first = base.xrefStreamEnd(5, 1);
  base.obj(13, PAGE).obj(14, PAGE);
  base.objStm(7, [[2, pagesNode([...leaves(3), 13, 14])], [40, "<< /Pad 1 >>"]], "/Filter /FlateDecode", 9 * 1024 * 1024);
  base.xrefStreamEnd(8, 1, `/Prev ${first}`);
  add("r3 B1: the same, in an object stream that inflates past the bound", base.build(), [5], "unknown", "MULTIPLE_REVISIONS");
}
{
  // r3 blocker 2: a later definition the scan could not record (a bare keyword value; an escaped /Type; a string /Type).
  const variants: Array<[string, string, number]> = [
    ["a bare keyword value (/X foo)", `<< /Type /Pages /Kids [10 0 R 11 0 R 12 0 R 13 0 R 14 0 R] /Count 5 /X foo >>`, 5],
    ["an escaped /Type key (/Typ#65)", `<< /Typ#65 /Pages /Kids [10 0 R 11 0 R 12 0 R 13 0 R] /Count 4 >>`, 4],
    ["an escaped /Type value (/P#61ges)", `<< /Type /P#61ges /Kids [10 0 R 11 0 R 12 0 R 13 0 R] /Count 4 >>`, 4],
    ["/Type written as a string", `<< /Type (Pages) /Kids [10 0 R 11 0 R 12 0 R 13 0 R] /Count 4 >>`, 4],
    ["no /Type at all", `<< /Kids [10 0 R 11 0 R 12 0 R 13 0 R] /Count 4 >>`, 4],
    ["an escaped /Kids key (/Kid#73)", `<< /Type /Pages /Kid#73 [10 0 R 11 0 R 12 0 R 13 0 R] /Count 4 >>`, 4],
  ];
  for (const [label, dict, truth] of variants) {
    const base = classicBase(3);
    add(`r3 B2: a later definition with ${label}`, classicUpdate(base, (pdf) => { pdf.obj(2, dict).obj(13, PAGE).obj(14, PAGE); }), [truth], "unknown", "MULTIPLE_REVISIONS");
  }
}
{
  // r3 blocker 3: /Kids on a /Type /Page: a reader that decides by /Kids shows 3, one that follows /Type shows 1.
  const pdf = new Pdf().obj(1, catalog).obj(2, pagesNode([3], 1)).obj(3, "<< /Type /Page /Parent 2 0 R /Kids [10 0 R 11 0 R 12 0 R] >>");
  for (const k of leaves(3)) pdf.obj(k, PAGE);
  pdf.classicEnd(1);
  add("r3 B3: /Type /Page that also has /Kids (1 or 3)", pdf.build(), [1, 3], "unknown", "AMBIGUOUS_STRUCTURE");
}

// ---- one revision, but something the scan cannot vouch for ---------------------------------------------------------------
{
  // An object stream the scan cannot inflate may hold any definition: no tree it could see is a count.
  const withStream = (filterDict: string, extra = "") => {
    const pdf = new Pdf().obj(1, catalog).obj(2, pagesNode(leaves(3)));
    for (const k of leaves(3)) pdf.obj(k, PAGE);
    pdf.objStm(5, [[40, "<< /Font 1 >>"]], filterDict + extra);
    pdf.xrefStreamEnd(6, 1);
    return pdf.build();
  };
  add("a tree in plain objects beside an object stream with /DecodeParms", withStream("/Filter /FlateDecode", " /DecodeParms << /Predictor 1 >>"), [3], "unknown", "OBJECT_STREAM_UNSUPPORTED");
  add("a tree in plain objects beside an object stream with /Extends", withStream("/Filter /FlateDecode", " /Extends 77 0 R"), [3], "unknown", "OBJECT_STREAM_UNSUPPORTED");
  add("a tree in plain objects beside an unfiltered object stream", withStream("/Foo 1"), [3], "unknown", "OBJECT_STREAM_UNSUPPORTED");
}
{
  const orphan = (body: string) => {
    const pdf = new Pdf().obj(1, catalog).obj(2, pagesNode(leaves(3)));
    for (const k of leaves(3)) pdf.obj(k, PAGE);
    pdf.obj(60, body).classicEnd(1);
    return pdf.build();
  };
  add("an object the parser cannot read (/X foo), reachable from nothing", orphan("<< /X foo >>"), [3], "unknown", "OBJECT_UNPARSEABLE");
  add("an unreachable node with an escaped /Type key", orphan("<< /Typ#65 /Pages /Kids [10 0 R] /Count 1 >>"), [3], "unknown", "AMBIGUOUS_STRUCTURE");
  add("an unreachable node with an escaped /Type value", orphan("<< /Type /Pag#65 >>"), [3], "unknown", "AMBIGUOUS_STRUCTURE");
  add("a key written twice in an unrelated dictionary changes nothing", orphan("<< /A 1 /A 2 >>"), [3], "counted");
  add("an unreachable Page with /Kids", orphan("<< /Type /Page /Kids [10 0 R] >>"), [3], "unknown", "AMBIGUOUS_STRUCTURE");
}

// ---- other structures ------------------------------------------------------------------------------------------------
{
  const pdf = new Pdf().obj(1, catalog).obj(2, pagesNode([10, 11, 11], 3)).obj(10, PAGE).obj(11, PAGE);
  pdf.classicEnd(1);
  add("a shared node listed twice", pdf.build(), [3], "unknown", "PAGE_TREE_CYCLIC");
}
{
  const pdf = new Pdf().obj(1, catalog).obj(2, pagesNode(leaves(3))).obj(2, pagesNode([10]));
  for (const k of leaves(3)) pdf.obj(k, PAGE);
  pdf.classicEnd(1);
  add("one object number defined twice in one revision (3 or 1)", pdf.build(), [3, 1], "unknown", "AMBIGUOUS_STRUCTURE");
}
{
  const pdf = new Pdf().obj(1, catalog).obj(2, pagesNode(leaves(3)));
  for (const k of leaves(3)) pdf.obj(k, PAGE);
  pdf.classicEnd(1, " /Encrypt 99 0 R");
  add("encrypted", pdf.build(), [3], "refused");
}
{
  // Hybrid-reference: a classic table plus an /XRefStm the trailer points at.
  const pdf = new Pdf().obj(1, catalog).obj(2, pagesNode(leaves(3)));
  for (const k of leaves(3)) pdf.obj(k, PAGE);
  pdf.xrefStreamEnd(5, 1);
  pdf.classicEnd(1, ` /XRefStm ${pdf.offsets.get(5)}`);
  add("hybrid-reference file (classic table, /XRefStm)", pdf.build(), [3], "unknown", "MULTIPLE_REVISIONS");
}
{
  // Linearized shape: a first-page section at the top, the main section at the end, two startxref and two %%EOF.
  const pdf = new Pdf("%PDF-1.7\n").obj(9, "<< /Linearized 1 /L 99999 /N 3 /T 100 >>").obj(1, catalog).obj(10, PAGE);
  const first = pdf.length;
  pdf.raw(`xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 20 /Root 1 0 R /Prev 5000 >>\nstartxref\n0\n%%EOF\n`);
  pdf.obj(2, pagesNode(leaves(3))).obj(11, PAGE).obj(12, PAGE);
  pdf.raw(`xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 20 /Root 1 0 R >>\nstartxref\n${first}\n%%EOF\n`);
  add("linearized (two sections)", pdf.build(), [3], "unknown", "MULTIPLE_REVISIONS");
}
{
  const pdf = new Pdf().obj(1, catalog).obj(2, pagesNode(leaves(3)));
  for (const k of leaves(3)) pdf.obj(k, PAGE);
  pdf.raw("% 2 0 obj << /Type /Pages /Kids [10 0 R] /Count 1 >> endobj\n").classicEnd(1);
  add("a fake object in a comment", pdf.build(), [3], "unknown", "AMBIGUOUS_STRUCTURE");
}

const allowed = (result: PdfProbe, testCase: Case) => {
  if (result.status === "counted") return result.pages === Math.max(...testCase.truths);
  return result.status === "unknown" || result.status === "refused";
};

describe("the page count is never lower than what a reader would show", () => {
  for (const testCase of cases) {
    it(testCase.name, async () => {
      for (const chunkBytes of [64, 1024 * 1024]) {
        const result = await probePdf(bufferSource(testCase.bytes), { upperBoundPages: 80, budget: { chunkBytes } });
        expect(allowed(result, testCase), `chunk ${chunkBytes}: ${JSON.stringify(result)}`).toBe(true);
        if (testCase.expect === "counted") expect(result).toMatchObject({ status: "counted", pages: testCase.truths[0] });
        if (testCase.expect === "unknown") expect(result.status).toBe("unknown");
        if (testCase.reason && result.status === "unknown") expect(result.reason, testCase.name).toBe(testCase.reason);
        if (testCase.expect === "refused") expect(result.status).toBe("refused");
        if (result.status === "unknown") expect(result.lowerBound).toBeLessThanOrEqual(result.upperBound);
      }
    });
  }

  it("covers every shape the review named", () => {
    const text = cases.map((c) => c.name).join("\n");
    for (const word of ["adds", "removes", "reorders", "object stream", "DecodeParms", "escaped", "/Kids", "linearized", "hybrid", "encrypted", "orphan", "shared", "comment"]) {
      expect(text, word).toContain(word);
    }
    expect(cases.filter((c) => c.expect === "counted").length).toBeGreaterThanOrEqual(5);
  });
});

const corpus = process.env.LARGE_INTAKE_DIFF_CORPUS;
const SIMPLE_KINDS = new Set(["classic", "objstm", "random_tree", "orphans"]);
describe.skipIf(!corpus || !existsSync(join(corpus, "manifest.json")))("a corpus made by pypdf / pikepdf (LARGE_INTAKE_DIFF_CORPUS)", () => {
  it("never counts below what the reader library reports, and counts the simple files exactly", async () => {
    const manifest = JSON.parse(readFileSync(join(corpus!, "manifest.json"), "utf8")) as Array<{ file: string; truth: number; kind: string }>;
    expect(manifest.length).toBeGreaterThan(0);
    const rows: Array<Record<string, unknown>> = [];
    for (const entry of manifest) {
      const result = await probePdf(bufferSource(readFileSync(join(corpus!, entry.file))), { upperBoundPages: 100_000 });
      rows.push({ file: entry.file, kind: entry.kind, truth: entry.truth, status: result.status, pages: result.status === "counted" ? result.pages : null, reason: result.status === "unknown" ? result.reason : null });
      if (result.status === "counted") expect(result.pages, entry.file).toBeGreaterThanOrEqual(entry.truth);
      if (SIMPLE_KINDS.has(entry.kind)) expect(result, entry.file).toMatchObject({ status: "counted", pages: entry.truth });
    }
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(corpus!, "results.json"), JSON.stringify(rows, null, 1));
  });
});

// The lane's cross-check: write each case and the probe's answer to a directory, for pypdf / pikepdf to read (see the receipts).
const dumpTo = process.env.LARGE_INTAKE_DIFF_DUMP;
describe.skipIf(!dumpTo)("dump the crafted corpus for an independent reader (LARGE_INTAKE_DIFF_DUMP)", () => {
  it("writes the files and the probe's answers", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(dumpTo!, { recursive: true });
    const rows = [];
    for (const [index, testCase] of cases.entries()) {
      const file = `case-${String(index).padStart(2, "0")}.pdf`;
      writeFileSync(join(dumpTo!, file), testCase.bytes);
      const result = await probePdf(bufferSource(testCase.bytes), { upperBoundPages: 80 });
      rows.push({ file, name: testCase.name, truths: testCase.truths, probe: result });
    }
    writeFileSync(join(dumpTo!, "probe.json"), JSON.stringify(rows, null, 1));
  });
});
