import { deflateSync } from "node:zlib";

/*
  Test fixtures, not product code: a small PDF writer that keeps real byte offsets, so the cross-reference
  tables it writes are right and an independent reader (pypdf, pikepdf: see the differential corpus in the
  WO-LI-1 receipts) reads the same file the probe does. Revisions, object streams, hybrid files and
  deliberately ambiguous structure are made from these pieces in pdf-probe-differential.test.ts.
*/

export class Pdf {
  private chunks: Buffer[] = [];
  private size = 0;
  /** Where each object number was last written. */
  readonly offsets = new Map<number, number>();
  /** Objects that live in an object stream: number -> [stream object number, index]. */
  readonly inStream = new Map<number, [number, number]>();
  /** The offset of the cross-reference section written last (what a following revision's /Prev names). */
  lastXref = -1;
  constructor(header = "%PDF-1.7\n") { this.raw(header); }
  get length() { return this.size; }
  raw(data: string | Buffer): this {
    const buffer = typeof data === "string" ? Buffer.from(data, "latin1") : data;
    this.chunks.push(buffer);
    this.size += buffer.length;
    return this;
  }
  obj(n: number, body: string): this {
    this.offsets.set(n, this.size);
    this.inStream.delete(n);
    return this.raw(`${n} 0 obj\n${body}\nendobj\n`);
  }
  stream(n: number, dict: string, data: Buffer): this {
    this.offsets.set(n, this.size);
    this.inStream.delete(n);
    return this.raw(`${n} 0 obj\n<< ${dict} /Length ${data.length} >>\nstream\n`).raw(data).raw("\nendstream\nendobj\n");
  }
  /** An object stream holding `members`; `filterDict` replaces the default `/Filter /FlateDecode`. */
  objStm(n: number, members: Array<[number, string]>, filterDict = "/Filter /FlateDecode", pad = 0): this {
    let header = "";
    let content = "";
    for (const [num, text] of members) { header += `${num} ${content.length} `; content += `${text}\n`; }
    const body = Buffer.from(header + content + " ".repeat(pad), "latin1");
    this.stream(n, `/Type /ObjStm /N ${members.length} /First ${header.length} ${filterDict}`, filterDict.includes("FlateDecode") ? deflateSync(body) : body);
    members.forEach(([num], index) => { this.offsets.delete(num); this.inStream.set(num, [n, index]); });
    return this;
  }
  /** A classic table for every object written so far, a trailer, `startxref` and `%%EOF`. Returns the table's offset. */
  classicEnd(root: number, extraTrailer = ""): number {
    const at = this.size;
    this.lastXref = at;
    const top = Math.max(0, ...this.offsets.keys());
    let table = `xref\n0 ${top + 1}\n0000000000 65535 f \n`;
    for (let n = 1; n <= top; n += 1) {
      const offset = this.offsets.get(n);
      table += offset === undefined ? "0000000000 65535 f \n" : `${String(offset).padStart(10, "0")} 00000 n \n`;
    }
    this.raw(`${table}trailer\n<< /Size ${top + 1} /Root ${root} 0 R${extraTrailer} >>\nstartxref\n${at}\n%%EOF\n`);
    return at;
  }
  /** An xref stream object `n` covering every object written so far, then `startxref` and `%%EOF`. */
  xrefStreamEnd(n: number, root: number, extraDict = ""): number {
    const at = this.size;
    this.lastXref = at;
    this.offsets.set(n, at);
    const top = Math.max(n, ...this.offsets.keys(), ...this.inStream.keys());
    const rows: number[] = [0, 0, 0, 0, 0, 0, 0];
    for (let k = 1; k <= top; k += 1) {
      const offset = this.offsets.get(k);
      const member = this.inStream.get(k);
      if (offset !== undefined) rows.push(1, (offset >>> 24) & 255, (offset >>> 16) & 255, (offset >>> 8) & 255, offset & 255, 0, 0);
      else if (member) rows.push(2, 0, 0, 0, member[0], 0, member[1]);
      else rows.push(0, 0, 0, 0, 0, 0, 0);
    }
    const data = Buffer.from(rows);
    this.raw(`${n} 0 obj\n<< /Type /XRef /Size ${top + 1} /W [1 4 2] /Root ${root} 0 R ${extraDict} /Length ${data.length} >>\nstream\n`).raw(data).raw("\nendstream\nendobj\n");
    this.raw(`startxref\n${at}\n%%EOF\n`);
    return at;
  }
  build(): Buffer { return Buffer.concat(this.chunks); }
}

export const PAGE = "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>";
export const pagesNode = (kids: number[], count = kids.length, extra = "") =>
  `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${count}${extra} >>`;
