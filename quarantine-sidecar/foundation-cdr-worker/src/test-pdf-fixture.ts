/*
 * Test-only: a tiny writer for synthetic image-only PDFs in the layout pdfium gives the CDR output
 * (classic xref, Catalog 1, /Pages 2, Info 3, then per page: Page, Contents, ExtGState, image XObject).
 * Nothing here is customer data; image bytes are a repeatable pseudo-random fill.
 */
import type { PdfByteSource } from "./pdf-page-slicer";

export interface FixtureOptions {
  /** Image stream bytes per page; its length is the page count. */
  imageBytes: number[];
  /** Extra text placed in the trailer dictionary (e.g. "/Encrypt 9 0 R"). */
  trailerExtra?: string;
  /** Extra keys in the /Pages node (an inherited attribute, which the slicer must refuse). */
  pagesExtra?: string;
  /** Extra keys in the Catalog. */
  catalogExtra?: string;
  /** A page whose dictionary points back at the page tree (via an annotation-like key). */
  pageExtra?: (pageIndex: number) => string;
  /** Replace the xref table with an xref stream marker. */
  xrefStream?: boolean;
}

export interface Fixture {
  bytes: Uint8Array;
  pageObjects: number[];
  /** Raw bytes of every in-use object, as written (what a verbatim copy must reproduce). */
  objects: Map<number, Uint8Array>;
}

const enc = (text: string) => Uint8Array.from(text, (ch) => ch.charCodeAt(0) & 0xff);

function fill(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let x = (seed * 2654435761) >>> 0;
  for (let i = 0; i < length; i += 1) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.byteLength; }
  return out;
};

export function buildFixturePdf(options: FixtureOptions): Fixture {
  const pageCount = options.imageBytes.length;
  const pageObjects: number[] = [];
  const bodies: Array<{ num: number; bytes: Uint8Array }> = [];
  bodies.push({ num: 1, bytes: enc(`1 0 obj\r\n<</Pages 2 0 R /Type/Catalog${options.catalogExtra ?? ""}>>\r\nendobj\r\n`) });
  let kids = "";
  let next = 4;
  const pageBodies: Array<{ num: number; bytes: Uint8Array }> = [];
  for (let page = 0; page < pageCount; page += 1) {
    const [pageNum, contents, gs, image] = [next, next + 1, next + 2, next + 3];
    next += 4;
    pageObjects.push(pageNum);
    kids += ` ${pageNum} 0 R `;
    pageBodies.push({ num: pageNum, bytes: enc(`${pageNum} 0 obj\r\n<</Contents ${contents} 0 R /MediaBox[ 0 0 ${300 + page} 400]/Parent 2 0 R /Resources<</ExtGState<</FXE1 ${gs} 0 R >>/XObject<</FXX1 ${image} 0 R >>>>/Rotate 0/Type/Page${options.pageExtra?.(page) ?? ""}>>\r\nendobj\r\n`) });
    pageBodies.push({ num: contents, bytes: concat([enc(`${contents} 0 obj\r\n<</Filter/FlateDecode/Length 11>>stream\r\n`), fill(11, page), enc("\r\nendstream\r\nendobj\r\n")]) });
    pageBodies.push({ num: gs, bytes: enc(`${gs} 0 obj\r\n<</BM/Normal/CA 1/ca 1>>\r\nendobj\r\n`) });
    const data = fill(options.imageBytes[page], page + 1);
    pageBodies.push({ num: image, bytes: concat([enc(`${image} 0 obj\r\n<</BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/DCTDecode/Height 64/Length ${data.byteLength}/Subtype/Image/Type/XObject/Width 64>>stream\r\n`), data, enc("\r\nendstream\r\nendobj\r\n")]) });
  }
  bodies.push({ num: 2, bytes: enc(`2 0 obj\r\n<</Count ${pageCount}/Kids[${kids}]/Type/Pages${options.pagesExtra ?? ""}>>\r\nendobj\r\n`) });
  bodies.push({ num: 3, bytes: enc("3 0 obj\r\n<</CreationDate(D:20261215162229)/Creator(PDFium)/Producer(PDFium)>>\r\nendobj\r\n") });
  bodies.push(...pageBodies);
  const header = enc("%PDF-1.7\r\n%\xa1\xb3\xc5\xd7\r\n");
  const parts: Uint8Array[] = [header];
  const offsets = new Map<number, number>();
  const objects = new Map<number, Uint8Array>();
  let at = header.byteLength;
  for (const body of bodies) {
    offsets.set(body.num, at);
    objects.set(body.num, body.bytes);
    parts.push(body.bytes);
    at += body.bytes.byteLength;
  }
  let xref: string;
  if (options.xrefStream) {
    xref = `${next} 0 obj\r\n<</Type/XRef/Size ${next + 1}/W[1 4 1]/Root 1 0 R/Length 0>>stream\r\n\r\nendstream\r\nendobj\r\nstartxref\r\n${at}\r\n%%EOF\r\n`;
  } else {
    xref = `xref\r\n0 ${next}\r\n0000000000 65535 f\r\n`;
    for (let num = 1; num < next; num += 1) xref += `${String(offsets.get(num)).padStart(10, "0")} 00000 n\r\n`;
    xref += `trailer\r\n<<\r\n/Root 1 0 R\r\n/Info 3 0 R\r\n/Size ${next}/ID[<C69B0A2FB27CF828563D73BDC0F47060><C69B0A2FB27CF828563D73BDC0F47060>]${options.trailerExtra ?? ""}>>\r\nstartxref\r\n${at}\r\n%%EOF\r\n`;
  }
  parts.push(enc(xref));
  return { bytes: concat(parts), pageObjects, objects };
}

export function memorySource(bytes: Uint8Array): PdfByteSource & { reads: number; bytesRead: number; largestRead: number } {
  const source = {
    size: bytes.byteLength,
    reads: 0,
    bytesRead: 0,
    largestRead: 0,
    async read(offset: number, length: number) {
      source.reads += 1;
      source.bytesRead += length;
      source.largestRead = Math.max(source.largestRead, length);
      return bytes.slice(offset, offset + length);
    },
  };
  return source;
}
