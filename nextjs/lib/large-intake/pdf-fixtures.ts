import { deflateSync } from "node:zlib";

/* Test fixtures: small synthetic PDFs, built from a spec, for the probe and service tests. Not product code. */

export type PdfSpec = {
  /** Leaf page objects. */
  pages: number;
  /** What the root /Count says. Defaults to the truth. */
  count?: number;
  /** Kids that name an object nobody defined. */
  missingKid?: boolean;
  /** The Pages node lists itself as a kid. */
  cyclic?: boolean;
  encrypt?: "trailer" | "xrefstream";
  noEof?: boolean;
  startxref?: "ok" | "bad" | "missing";
  /** Put Pages and Page objects in a /FlateDecode object stream with an xref stream. */
  objectStream?: boolean | "corrupt" | "bomb";
  /** Bytes of comment text after the header: a large file whose structure is small. */
  padding?: number;
  /** A nested tree this many levels deep (every level one Pages node with one kid). */
  depth?: number;
  /** An extra stream object (number 20) placed before the cross-reference: its body, and how its /Length is written. */
  stream?: { body: string; length: "direct" | "indirect" | "short" | "long" };
  /** A classic trailer that does not name a /Root. */
  noRoot?: boolean;
};

export function buildPdf(spec: PdfSpec): Buffer {
  const parts: string[] = ["%PDF-1.5\n"];
  if (spec.padding) parts.push("%" + "x".repeat(spec.padding) + "\n");
  const pageNums = Array.from({ length: spec.pages }, (_, i) => 10 + i);
  const kids = pageNums.map((n) => `${n} 0 R`).concat(spec.missingKid ? ["9999 0 R"] : [], spec.cyclic ? ["2 0 R"] : []);
  const count = spec.count ?? spec.pages;
  const pagesDict = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${count} >>`;
  const pageDict = "<< /Type /Page /Parent 2 0 R >>";
  const at = () => parts.join("").length;
  // Where each object starts: the cross-reference the probe checks (review LI-1 r4) lists real offsets.
  const offsets = new Map<number, number>();
  const obj = (n: number, dict: string) => { offsets.set(n, at()); parts.push(`${n} 0 obj\n${dict}\nendobj\n`); };
  obj(1, "<< /Type /Catalog /Pages 2 0 R >>");

  if (spec.depth) {
    // 2 -> 3 -> ... each Pages node has one kid; the deepest holds the leaves.
    for (let level = 0; level < spec.depth; level += 1) {
      const self = 2 + level;
      const child = level === spec.depth - 1 ? "1000 0 R" : `${self + 1} 0 R`;
      obj(self, `<< /Type /Pages${level === 0 ? "" : ` /Parent ${self - 1} 0 R`} /Kids [${child}] /Count 1 >>`);
    }
    obj(1000, `<< /Type /Page /Parent ${1 + spec.depth} 0 R >>`);
  } else if (spec.objectStream) {
    const members = [[2, pagesDict], ...pageNums.map((n) => [n, pageDict] as [number, string])] as Array<[number, string]>;
    let header = "";
    let content = "";
    for (const [n, text] of members) { header += `${n} ${content.length} `; content += `${text}\n`; }
    const plain = Buffer.from(header + content, "latin1");
    const packed = spec.objectStream === "corrupt" ? Buffer.from("not a zlib stream at all") : spec.objectStream === "bomb" ? deflateSync(Buffer.alloc(2_000_000)) : deflateSync(plain);
    const first = spec.objectStream === "bomb" ? 5 : header.length;
    offsets.set(5, at());
    parts.push(`5 0 obj\n<< /Type /ObjStm /N ${members.length} /First ${first} /Filter /FlateDecode /Length ${packed.length} >>\nstream\n`);
    parts.push(packed.toString("latin1"));
    parts.push("\nendstream\nendobj\n");
  } else {
    obj(2, pagesDict);
    for (const n of pageNums) obj(n, pageDict);
  }

  if (spec.stream) {
    const { body, length } = spec.stream;
    const written = length === "direct" ? String(body.length) : length === "indirect" ? "21 0 R" : length === "short" ? String(Math.max(0, body.length - 5)) : String(body.length + 500);
    offsets.set(20, at());
    parts.push(`20 0 obj
<< /Length ${written} >>
stream
${body}
endstream
endobj
`);
    if (length === "indirect") offsets.set(21, at());
    if (length === "indirect") parts.push(`21 0 obj
${body.length}
endobj
`);
  }

  const xrefAt = at();
  const encrypt = spec.encrypt ? " /Encrypt 7 0 R" : "";
  if (spec.objectStream) {
    // The xref stream (object 6) lists every object: type 1 at its offset, type 2 inside object stream 5 at its index.
    const inStream = spec.depth ? new Map<number, number>() : new Map([2, ...pageNums].map((n, index) => [n, index] as [number, number]));
    for (const n of inStream.keys()) offsets.delete(n);
    offsets.set(6, xrefAt);
    const top = Math.max(...offsets.keys(), ...inStream.keys());
    const rows: number[] = [0, 0, 0, 0, 0, 0, 0];
    for (let n = 1; n <= top; n += 1) {
      const offset = offsets.get(n);
      const index = inStream.get(n);
      if (offset !== undefined) rows.push(1, (offset >>> 24) & 255, (offset >>> 16) & 255, (offset >>> 8) & 255, offset & 255, 0, 0);
      else if (index !== undefined) rows.push(2, 0, 0, 0, 5, (index >>> 8) & 255, index & 255);
      else rows.push(0, 0, 0, 0, 0, 0, 0);
    }
    const data = Buffer.from(rows);
    parts.push(`6 0 obj\n<< /Type /XRef /Root 1 0 R /Size ${top + 1} /W [1 4 2] /Length ${data.length}${spec.encrypt === "xrefstream" ? " /Encrypt 7 0 R" : ""} >>\nstream\n`);
    parts.push(data.toString("latin1"));
    parts.push("\nendstream\nendobj\n");
  } else {
    const top = Math.max(...offsets.keys());
    let table = `xref\n0 ${top + 1}\n0000000000 65535 f \n`;
    for (let n = 1; n <= top; n += 1) {
      const offset = offsets.get(n);
      table += offset === undefined ? "0000000000 65535 f \n" : `${String(offset).padStart(10, "0")} 00000 n \n`;
    }
    parts.push(`${table}trailer\n<< /Size ${top + 1}${spec.noRoot ? "" : " /Root 1 0 R"}${spec.encrypt === "trailer" ? encrypt : ""} >>\n`);
  }
  const pointer = spec.startxref === "bad" ? 3 : xrefAt;
  if (spec.startxref !== "missing") parts.push(`startxref\n${pointer}\n`);
  if (!spec.noEof) parts.push("%%EOF\n");
  return Buffer.from(parts.join(""), "latin1");
}
