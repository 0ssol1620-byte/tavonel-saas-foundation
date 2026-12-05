import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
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

// ---- review LI-1 r4: the cross-reference decides which objects exist, and the tree has one valid root ---------------------
{
  // B1: a decoy `2 0 obj` (1 page) at top level, the real one (3 pages) hidden where the table points: inside a stream body,
  // inside a literal string, or as a whole object stream inside a stream. A scan that ignores the table counts the decoy.
  const real = pagesNode([3, 5, 6]);
  const decoy = pagesNode([3], 1);
  const inner = `2 0 obj\n${real}\nendobj\n`;
  const base = () => new Pdf().obj(1, catalog).obj(2, decoy).obj(3, PAGE).obj(5, PAGE).obj(6, PAGE);
  {
    const pdf = base();
    const body = `q Q\n${inner} `;
    const at = pdf.length;
    pdf.stream(4, "", Buffer.from(body, "latin1"));
    pdf.offsets.set(2, at + `4 0 obj\n<<  /Length ${body.length} >>\nstream\n`.length + body.indexOf("2 0 obj"));
    pdf.classicEnd(1);
    add("r4 B1: the table points object 2 at a copy hidden in a stream body (decoy says 1, readers 3)", pdf.build(), [3], "unknown", "XREF_MISMATCH");
  }
  {
    const pdf = base();
    const text = `q Q ${inner} `;
    const at = pdf.length;
    pdf.obj(4, `(${text})`);
    pdf.offsets.set(2, at + "4 0 obj\n(".length + text.indexOf("2 0 obj"));
    pdf.classicEnd(1);
    add("r4 B1: the table points object 2 at a copy hidden in a literal string", pdf.build(), [3], "unknown", "XREF_MISMATCH");
  }
  {
    // The real tree is an object stream (7) hidden in a stream body; the table lists object 2 as a member of it.
    const pdf = base();
    const head = "2 0 ";
    const packed = deflateSync(Buffer.from(`${head}${real}\n`, "latin1"));
    const hiddenStream = Buffer.concat([
      Buffer.from(`7 0 obj\n<< /Type /ObjStm /N 1 /First ${head.length} /Filter /FlateDecode /Length ${packed.length} >>\nstream\n`, "latin1"),
      packed,
      Buffer.from("\nendstream\nendobj\n", "latin1"),
    ]);
    const body = Buffer.concat([Buffer.from("q Q\n", "latin1"), hiddenStream, Buffer.from(" ", "latin1")]);
    const at = pdf.length;
    pdf.stream(4, "", body);
    pdf.offsets.set(7, at + `4 0 obj\n<<  /Length ${body.length} >>\nstream\n`.length + 4);
    pdf.offsets.delete(2);
    pdf.inStream.set(2, [7, 0]);
    pdf.xrefStreamEnd(8, 1);
    add("r4 B1: the table lists the tree as members of an object stream hidden in a stream body", pdf.build(), [3], "unknown", "XREF_MISMATCH");
  }
}
{
  // The table and the scan must be the same set of objects, entry for entry.
  const flat = (tweak: (pdf: Pdf) => void = () => undefined) => {
    const pdf = new Pdf().obj(1, catalog).obj(2, pagesNode(leaves(3)));
    for (const k of leaves(3)) pdf.obj(k, PAGE);
    tweak(pdf);
    pdf.classicEnd(1);
    return pdf.build();
  };
  const edited = (from: string, to: string) => Buffer.from(flat().toString("latin1").replace(from, to), "latin1");
  add("r4 xref: an entry points one byte before its object", flat((pdf) => pdf.offsets.set(11, pdf.offsets.get(11)! - 1)), [3], "unknown", "XREF_MISMATCH");
  add("r4 xref: an entry points inside its object", flat((pdf) => pdf.offsets.set(11, pdf.offsets.get(11)! + 1)), [3], "unknown", "XREF_MISMATCH");
  add("r4 xref: an entry points at another object's number", flat((pdf) => pdf.offsets.set(11, pdf.offsets.get(12)!)), [3], "unknown", "XREF_MISMATCH");
  add("r4 xref: an object the scan found has only a free entry", flat((pdf) => pdf.offsets.delete(12)), [3], "unknown", "XREF_MISMATCH");
  add("r4 xref: an object the table never mentions", flat((pdf) => { pdf.obj(40, "<< /A 1 >>"); pdf.offsets.delete(40); }), [3], "unknown", "XREF_MISMATCH");
  {
    const text = flat().toString("latin1");
    const entry = text.match(/\d{10} 00000 n \n/g)![3]!;
    add("r4 xref: an entry whose generation differs from its object's", Buffer.from(text.replace(entry, entry.replace("00000", "00001")), "latin1"), [3], "unknown", "XREF_MISMATCH");
  }
  add("r4 xref: /Size smaller than the table", edited("/Size 13", "/Size 12"), [3], "unknown", "XREF_MISMATCH");
  add("r4 xref: /Size larger than the table", edited("/Size 13", "/Size 14"), [3], "unknown", "XREF_MISMATCH");
  add("r4 xref: an entry that is not 20 bytes", edited("00000 n \n", "00000 n\n"), [3], "unknown", "XREF_MISMATCH");
  // Object streams: the table must list each member of each stream, at the index the stream's own header gives.
  const packed = (tweak: (pdf: Pdf) => void) => {
    const pdf = new Pdf().obj(1, catalog);
    pdf.objStm(5, [[2, pagesNode(leaves(3))], ...leaves(3).map((k): [number, string] => [k, PAGE])]);
    tweak(pdf);
    pdf.xrefStreamEnd(6, 1);
    return pdf.build();
  };
  add("r4 xref: the same object stream, listed in order (counted)", packed(() => undefined), [3], "counted");
  add("r4 xref: two members listed at each other's index", packed((pdf) => { pdf.inStream.set(10, [5, 2]); pdf.inStream.set(11, [5, 1]); }), [3], "unknown", "XREF_MISMATCH");
  add("r4 xref: a member the table leaves out", packed((pdf) => pdf.inStream.delete(12)), [3], "unknown", "XREF_MISMATCH");
  add("r4 xref: a member listed in a stream the file does not have", packed((pdf) => pdf.inStream.set(12, [9, 0])), [3], "unknown", "XREF_MISMATCH");
  add("r4 xref: a member listed twice", packed((pdf) => pdf.inStream.set(12, [5, 1])), [3], "unknown", "XREF_MISMATCH");
}
{
  // An xref stream with /FlateDecode and a PNG predictor, which is what most writers produce: counted exactly.
  const n = 5;
  const pdf = new Pdf().obj(1, catalog).obj(2, pagesNode(leaves(n)));
  for (const k of leaves(n)) pdf.obj(k, PAGE);
  const at = pdf.length;
  const top = 10 + n;
  pdf.offsets.set(top, at);
  let previous = Buffer.alloc(7);
  const rows: Buffer[] = [];
  for (let k = 0; k <= top; k += 1) {
    const offset = pdf.offsets.get(k);
    const row = offset === undefined ? Buffer.alloc(7) : Buffer.from([1, (offset >>> 24) & 255, (offset >>> 16) & 255, (offset >>> 8) & 255, offset & 255, 0, 0]);
    rows.push(Buffer.concat([Buffer.from([2]), Buffer.from(row.map((value, i) => (value - previous[i]! + 256) & 255))]));
    previous = row;
  }
  const data = deflateSync(Buffer.concat(rows));
  pdf.raw(`${top} 0 obj\n<< /Type /XRef /Size ${top + 1} /W [1 4 2] /Root 1 0 R /Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns 7 >> /Length ${data.length} >>\nstream\n`)
    .raw(data).raw(`\nendstream\nendobj\nstartxref\n${at}\n%%EOF\n`);
  add("r4 xref: an xref stream with /FlateDecode and a PNG predictor (counted)", pdf.build(), [n], "counted");
}
{
  // B2: the Catalog's /Pages must be a Pages node with no /Parent, and every node must hang from the node that lists it.
  const flat7 = (pagesTarget: number) => {
    const pdf = new Pdf().obj(1, `<< /Type /Catalog /Pages ${pagesTarget} 0 R >>`).obj(2, pagesNode([3, 4, 5, 6, 7, 8, 9]));
    for (let k = 3; k <= 9; k += 1) pdf.obj(k, PAGE);
    pdf.classicEnd(1);
    return pdf.build();
  };
  add("r4 root: a flat tree of 7 (counted)", flat7(2), [7], "counted");
  add("r4 root: the Catalog's /Pages names a leaf Page (qpdf 7, pypdf 1)", flat7(7), [7, 1], "unknown", "PAGE_TREE_INVALID");
  {
    // The Catalog names a subtree that has a /Parent: the real root is its parent, which also reaches orphans 5 and 6.
    const pdf = new Pdf().obj(1, "<< /Type /Catalog /Pages 3 0 R >>").obj(2, pagesNode([3, 5, 6], 3));
    pdf.obj(3, "<< /Type /Pages /Parent 2 0 R /Kids [4 0 R] /Count 1 >>").obj(4, PAGE.replace("/Parent 2 0 R", "/Parent 3 0 R")).obj(5, PAGE).obj(6, PAGE);
    pdf.classicEnd(1);
    add("r4 root: the Catalog's /Pages names a Pages node that has a /Parent (1 or 3)", pdf.build(), [3, 1], "unknown", "PAGE_TREE_INVALID");
  }
  {
    const pdf = new Pdf().obj(1, catalog).obj(2, pagesNode(leaves(3))).obj(10, PAGE).obj(11, PAGE.replace("/Parent 2 0 R", "/Parent 99 0 R")).obj(12, PAGE);
    pdf.classicEnd(1);
    add("r4 root: a page whose /Parent is not the node that lists it", pdf.build(), [3], "unknown", "PAGE_TREE_INVALID");
  }
  {
    const pdf = new Pdf().obj(1, catalog).obj(2, pagesNode(leaves(3))).obj(10, PAGE).obj(11, "<< /Type /Page >>").obj(12, PAGE);
    pdf.classicEnd(1);
    add("r4 root: a page with no /Parent", pdf.build(), [3], "unknown", "PAGE_TREE_INVALID");
  }
  {
    const pdf = new Pdf().obj(1, catalog).obj(2, pagesNode([3, 4], 3)).obj(3, "<< /Type /Pages /Kids [10 0 R 11 0 R] /Count 2 >>").obj(4, PAGE);
    pdf.obj(10, PAGE.replace("/Parent 2 0 R", "/Parent 3 0 R")).obj(11, PAGE.replace("/Parent 2 0 R", "/Parent 3 0 R"));
    pdf.classicEnd(1);
    add("r4 root: an inner Pages node with no /Parent", pdf.build(), [3], "unknown", "PAGE_TREE_INVALID");
  }
}

// ---- review LI-1 r5: every offset is measured from the `%PDF-` header by some readers, so the header must be at byte 0 ----------
{
  // The reviewer's file (receipts/review-LI-1/r5/recipe/junkattack_450.pdf): 450 bytes of "J", then a file whose table at
  // absolute S says 1 page, and a second table at S + 450 (what qpdf and pdfium follow, measuring from the header) says 3.
  const junkAttack = Buffer.from("SkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKSkpKJVBERi0xLjcKJeLjz9MKMSAwIG9iago8PC9UeXBlL0NhdGFsb2cvUGFnZXMgMiAwIFI+PgplbmRvYmoKMiAwIG9iago8PC9UeXBlL1BhZ2VzL0tpZHNbMyAwIFJdL0NvdW50IDE+PgplbmRvYmoKMyAwIG9iago8PC9UeXBlL1BhZ2UvUGFyZW50IDIgMCBSL01lZGlhQm94WzAgMCAxMCAxMF0+PgplbmRvYmoKeHJlZgowIDUKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwNDY1IDAwMDAwIG4gCjAwMDAwMDA1MTAgMDAwMDAgbiAKMDAwMDAwMDU2MSAwMDAwMCBuIAowMDAwMDAwNzY3IDAwMDAwIG4gCnRyYWlsZXIKPDwgL1NpemUgNSAvUm9vdCAxIDAgUiA+Pgo0IDAgb2JqCjw8IC9MZW5ndGggMDAwNzUxID4+CnN0cmVhbQogICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgeHJlZgowIDcKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwODA3IDAwMDAwIG4gCjAwMDAwMDA4NTIgMDAwMDAgbiAKMDAwMDAwMDkxNSAwMDAwMCBuIAowMDAwMDAwMDAwIDAwMDAwIGYgCjAwMDAwMDA5NzggMDAwMDAgbiAKMDAwMDAwMTA0MSAwMDAwMCBuIAp0cmFpbGVyCjw8IC9TaXplIDcgL1Jvb3QgMSAwIFIgPj4KMSAwIG9iago8PC9UeXBlL0NhdGFsb2cvUGFnZXMgMiAwIFI+PgplbmRvYmoKMiAwIG9iago8PC9UeXBlL1BhZ2VzL0tpZHNbMyAwIFIgNSAwIFIgNiAwIFJdL0NvdW50IDM+PgplbmRvYmoKMyAwIG9iago8PC9UeXBlL1BhZ2UvUGFyZW50IDIgMCBSL01lZGlhQm94WzAgMCAxMCAxMF0+PgplbmRvYmoKNSAwIG9iago8PC9UeXBlL1BhZ2UvUGFyZW50IDIgMCBSL01lZGlhQm94WzAgMCAxMCAxMF0+PgplbmRvYmoKNiAwIG9iago8PC9UeXBlL1BhZ2UvUGFyZW50IDIgMCBSL01lZGlhQm94WzAgMCAxMCAxMF0+PgplbmRvYmoKCmVuZHN0cmVhbQplbmRvYmoKc3RhcnR4cmVmCjYyNAolJUVPRgo=", "base64");
  add("r5 header: 450 bytes of junk before %PDF-, a second table at header-relative offsets (probe 1, qpdf and pdfium 3)", junkAttack, [3], "unknown", "HEADER_OFFSET");
  add("r5 header: any bytes in front of an otherwise ordinary file", Buffer.concat([Buffer.from("J".repeat(100), "latin1"), classicBase(3).build()]), [3], "unknown", "HEADER_OFFSET");
  add("r5 header: a single byte in front", Buffer.concat([Buffer.from("\n", "latin1"), classicBase(3).build()]), [3], "unknown", "HEADER_OFFSET");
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

  it("answers unknown, never refused, for a file whose header is not at byte 0 (a reader opens it)", async () => {
    const junk = cases.find((c) => c.name.startsWith("r5 header: 450"))!;
    expect(await probePdf(bufferSource(junk.bytes), { upperBoundPages: 80 })).toMatchObject({ status: "unknown", reason: "HEADER_OFFSET", upperBound: 80 });
    // No %PDF- in the first KiB at all is still not a PDF.
    expect(await probePdf(bufferSource(Buffer.from("J".repeat(2000), "latin1")), { upperBoundPages: 80 })).toMatchObject({ status: "refused", code: "NOT_A_PDF" });
  });

  it("a header at any offset from 1 to 1023 is unknown HEADER_OFFSET, never refused; with none in the first 1024 bytes it is refused NOT_A_PDF (review r6)", async () => {
    const body = classicBase(3).build();
    for (const k of [1, 5, 450, 1019, 1020, 1021, 1022, 1023]) {
      const data = Buffer.concat([Buffer.from("J".repeat(k), "latin1"), body]);
      expect(await probePdf(bufferSource(data), { upperBoundPages: 80 }), `header at ${k}`).toMatchObject({ status: "unknown", reason: "HEADER_OFFSET" });
    }
    // At 1024 and beyond the header is outside the window readers search: not a PDF as far as this probe can see.
    for (const k of [1024, 1025]) {
      const data = Buffer.concat([Buffer.from("J".repeat(k), "latin1"), body]);
      expect(await probePdf(bufferSource(data), { upperBoundPages: 80 }), `header at ${k}`).toMatchObject({ status: "refused", code: "NOT_A_PDF" });
    }
    // Only `%PDF-` fits at the end of the window (file ends there): still a header past byte 0.
    expect(await probePdf(bufferSource(Buffer.from("J".repeat(1019) + "%PDF-", "latin1")), { upperBoundPages: 80 })).toMatchObject({ status: "unknown", reason: "HEADER_OFFSET" });
  });

  it("covers every shape the review named", () => {
    const text = cases.map((c) => c.name).join("\n");
    for (const word of ["adds", "removes", "reorders", "object stream", "DecodeParms", "escaped", "/Kids", "linearized", "hybrid", "encrypted", "orphan", "shared", "comment", "hidden in a stream", "hidden in a literal string", "r4 root", "r4 xref", "r5 header"]) {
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
