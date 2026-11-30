import { describe, expect, it } from "vitest";
import { bufferSource, probePdf, probeReadCeiling, type ByteSource } from "./pdf-probe";
import { buildPdf, type PdfSpec as Spec } from "./pdf-fixtures";

const bytes = (text: string) => Buffer.from(text, "latin1");
const UPPER = 80;
const probe = (spec: Spec, budget = {}) => probePdf(bufferSource(buildPdf(spec)), { upperBoundPages: UPPER, budget });

describe("probePdf takes only the outer file's own page tree", () => {
  const embedded = buildPdf({ pages: 1 }).toString("latin1");

  it("is not moved by an uncompressed PDF attached inside a stream with a stated length", async () => {
    expect(await probe({ pages: 3, stream: { body: embedded, length: "direct" } })).toMatchObject({ status: "counted", pages: 3 });
  });

  it("is not moved by text that looks like a page tree inside a stream with a stated length", async () => {
    const forged = "2 0 obj\n<< /Type /Pages /Kids [10 0 R] /Count 1 >>\nendobj\n";
    expect(await probe({ pages: 3, stream: { body: forged, length: "direct" } })).toMatchObject({ status: "counted", pages: 3 });
  });

  it("does not take a /Root from a trailer written inside a stream", async () => {
    const forged = "99 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\ntrailer\n<< /Root 99 0 R >>\n";
    expect(await probe({ pages: 3, noRoot: true, stream: { body: forged, length: "direct" } })).toMatchObject({ status: "unknown", reason: "ROOT_NOT_VERIFIED" });
  });

  it("says unknown, not a wrong number, when a stream of unstated length holds object markers", async () => {
    expect(await probe({ pages: 3, stream: { body: embedded, length: "indirect" } })).toMatchObject({
      status: "unknown", reason: "OBJECTS_INSIDE_STREAM", lowerBound: 3, upperBound: UPPER,
    });
    const forged = "2 0 obj\n<< /Type /Pages /Kids [10 0 R] /Count 1 >>\nendobj\n";
    expect(await probe({ pages: 3, stream: { body: forged, length: "indirect" } })).toMatchObject({ status: "unknown", reason: "OBJECTS_INSIDE_STREAM" });
  });

  it("still counts an ordinary stream of unstated length that holds no objects", async () => {
    expect(await probe({ pages: 3, stream: { body: "BT /F1 12 Tf (hello) Tj ET", length: "indirect" } })).toMatchObject({ status: "counted", pages: 3 });
  });

  it("says unknown when a stream's stated length does not end at endstream", async () => {
    expect(await probe({ pages: 3, stream: { body: "0123456789", length: "short" } })).toMatchObject({ status: "unknown", reason: "STREAM_LENGTH_INVALID" });
    expect(await probe({ pages: 3, stream: { body: "0123456789", length: "long" } })).toMatchObject({ status: "unknown", reason: "STREAM_LENGTH_INVALID" });
  });

  it("does not believe a lone catalog when the trailer names no root", async () => {
    expect(await probe({ pages: 3, noRoot: true })).toMatchObject({ status: "unknown", reason: "ROOT_NOT_VERIFIED", lowerBound: 3 });
  });

  it("does not believe a trailer root that is not a catalog", async () => {
    const text = buildPdf({ pages: 3 }).toString("latin1").replace("/Root 1 0 R", "/Root 2 0 R");
    expect(await probePdf(bufferSource(bytes(text)), { upperBoundPages: UPPER })).toMatchObject({ status: "unknown", reason: "PAGE_TREE_NOT_FOUND" });
  });

  it("reads the same answer at every chunk size, with a stream in the way", async () => {
    for (const chunkBytes of [5, 11, 64, 1000]) {
      expect(await probe({ pages: 4, stream: { body: embedded, length: "direct" } }, { chunkBytes }), String(chunkBytes)).toMatchObject({ status: "counted", pages: 4 });
      expect(await probe({ pages: 4, stream: { body: embedded, length: "indirect" } }, { chunkBytes }), String(chunkBytes)).toMatchObject({ status: "unknown", reason: "OBJECTS_INSIDE_STREAM" });
    }
  });
});

describe("probePdf runs in linear time on hostile bytes", () => {
  const MIB = 1024 * 1024;
  const PREFIX = "%PDF-1.5\n";
  const SUFFIX = "\nstartxref\n0\n%%EOF\n";
  const hostile = (middle: string, size = 8 * MIB) => {
    const room = size - PREFIX.length - SUFFIX.length;
    return bytes(PREFIX + middle.repeat(Math.ceil(room / middle.length)).slice(0, room) + SUFFIX);
  };
  const timed = async (data: Buffer, budget = {}) => {
    const t0 = performance.now();
    const result = await probePdf(bufferSource(data), { upperBoundPages: UPPER, budget });
    return { ms: performance.now() - t0, result };
  };
  const LIMIT_MS = 1000;

  const attacks: Array<[string, string]> = [
    ["the old quadratic /Kids pattern", "1 0 obj << /Type /Pages /Count 1 /Kids [ /Kids [ /Kids [ "],
    ["unclosed nested arrays", "["],
    ["unclosed dictionaries", "<<"],
    ["unclosed strings", "("],
    ["unclosed hex strings", "<"],
    ["names without end", "/A"],
    ["object markers back to back", "1 0 obj "],
    ["markers with no digits", " obj obj obj "],
    ["long digit runs", "1234567890123456789"],
    ["a long white-space run between numbers", `1${" ".repeat(4096)}`],
    ["a reference look-ahead with no R", "1 0 "],
    ["marker look-alikes", "12 34 ob "],
    ["page objects, each tiny", "1 0 obj << /Type /Page >> endobj\n"],
    ["streams whose length is a reference", "1 0 obj << /Length 2 0 R >> stream\nobj\n"],
    ["streams with a stated length that is a lie", "1 0 obj << /Length 99999999999 >> stream\n"],
    ["object-stream headers with no end", "1 0 obj << /Type /ObjStm /N 100000 /First 5 /Filter /FlateDecode /Length 2 0 R >> stream\n"],
    ["comments", "% obj obj obj\n"],
  ];
  for (const [name, middle] of attacks) {
    it(`reads 8 MiB of ${name} in under a second`, async () => {
      const { ms, result } = await timed(hostile(middle));
      expect(["counted", "unknown", "refused"]).toContain(result.status);
      expect(ms).toBeLessThan(LIMIT_MS);
    });
  }

  it("reads the input that took 22 s per 512 KiB before in milliseconds", async () => {
    const pattern = "1 0 obj << /Type /Pages /Count 1 /Kids [ /Kids [ ";
    expect((await timed(hostile(pattern, 256 * 1024))).ms).toBeLessThan(100);
    expect((await timed(hostile(pattern, 512 * 1024))).ms).toBeLessThan(100);
  });

  it("reads a large unclosed object across small chunks without quadratic re-reading", async () => {
    const data = Buffer.concat([bytes(`${PREFIX}7 0 obj\n<< /Type /Pages /Count 1 /Kids [`), hostile("/Kids [ 1 0 R ", MIB)]);
    expect((await timed(data, { chunkBytes: 4096 })).ms).toBeLessThan(LIMIT_MS);
  });

  it("stops at its time budget between chunks", async () => {
    let clock = 0;
    const data = hostile("1 0 obj << /Type /Page >> endobj\n", 4 * MIB);
    const result = await probePdf(bufferSource(data), { upperBoundPages: 10_000_000, budget: { chunkBytes: 64 * 1024, maxMillis: 100 }, now: () => (clock += 7) });
    expect(result).toMatchObject({ status: "unknown", reason: "TIME_BUDGET_EXHAUSTED" });
  });

  it("stops at the caller's overall deadline, which is earlier than its own budget", async () => {
    let clock = 0;
    const result = await probePdf(bufferSource(buildPdf({ pages: 50 })), {
      upperBoundPages: UPPER, budget: { chunkBytes: 16, maxMillis: 1_000_000 }, deadlineAt: 40, now: () => (clock += 10),
    });
    expect(result).toMatchObject({ status: "unknown", reason: "TIME_BUDGET_EXHAUSTED" });
  });

  it("keeps its total reads inside probeReadCeiling, trailer search included", async () => {
    const data = hostile("1 0 obj << /Type /Page >> endobj\n", 2 * MIB);
    let read = 0;
    const budget = { maxScanBytes: 512 * 1024, chunkBytes: 64 * 1024 };
    const source: ByteSource = { size: data.length, read: async (s, e) => { const out = data.subarray(s, e); read += out.length; return out; } };
    await probePdf(source, { upperBoundPages: UPPER, budget });
    expect(read).toBeLessThanOrEqual(probeReadCeiling(budget));
  });

  it("finds the trailer of a table longer than the tail by search, and stays inside its own byte cap", async () => {
    const table = "0000000000 65535 f \n".repeat(40_000);
    const head = "%PDF-1.5\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [10 0 R] /Count 1 >>\nendobj\n10 0 obj\n<< /Type /Page >>\nendobj\n";
    const text = `${head}xref\n0 40000\n${table}trailer\n<< /Size 3 /Root 1 0 R >>\nstartxref\n${head.length}\n%%EOF\n`;
    expect(await probePdf(bufferSource(bytes(text)), { upperBoundPages: UPPER })).toMatchObject({ status: "counted", pages: 1 });
    let read = 0;
    const data = bytes(text);
    const source: ByteSource = { size: data.length, read: async (s, e) => { const out = data.subarray(s, e); read += out.length; return out; } };
    const capped = await probePdf(source, { upperBoundPages: UPPER, budget: { maxTrailerBytes: 1000 } });
    // Past the cap the last trailer in the tail is read instead: still counted, from the file's own last trailer.
    expect(capped).toMatchObject({ status: "counted", pages: 1 });
    expect(read).toBeLessThanOrEqual(probeReadCeiling({ maxTrailerBytes: 1000, maxScanBytes: 64 * MIB }));
  });
});
