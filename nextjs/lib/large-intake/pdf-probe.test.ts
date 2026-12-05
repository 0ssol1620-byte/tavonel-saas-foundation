import { describe, expect, it } from "vitest";
import { bufferSource, probePdf, type ByteSource } from "./pdf-probe";
import { buildPdf, type PdfSpec as Spec } from "./pdf-fixtures";
import { PAGE, Pdf, pagesNode } from "./pdf-craft";

const bytes = (text: string) => Buffer.from(text, "latin1");

const UPPER = 80;
const probe = (spec: Spec, budget = {}) => probePdf(bufferSource(buildPdf(spec)), { upperBoundPages: UPPER, budget });

describe("probePdf counting", () => {
  it("counts a classic page tree that agrees with its own /Count", async () => {
    expect(await probe({ pages: 3 })).toMatchObject({ status: "counted", pages: 3, basis: "page_tree_walked" });
  });

  it("counts pages stored in a FlateDecode object stream", async () => {
    expect(await probe({ pages: 5, objectStream: true })).toMatchObject({ status: "counted", pages: 5 });
  });

  it("finds a marker that straddles a chunk boundary", async () => {
    for (const chunkBytes of [7, 13, 41, 64]) {
      expect(await probe({ pages: 4 }, { chunkBytes }), String(chunkBytes)).toMatchObject({ status: "counted", pages: 4 });
    }
  });

  it("does not count an incremental update at all: a second revision is unknown, whatever it redefines", async () => {
    const base = buildPdf({ pages: 3 }).toString("latin1");
    const update = "1 0 obj\n<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [] >> >>\nendobj\n12 0 obj\n<< /Type /Page /Parent 2 0 R /Rotate 90 >>\nendobj\n";
    const body = base + update;
    const patched = `${body}xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 13 /Root 1 0 R /Prev 1 >>\nstartxref\n${body.length}\n%%EOF\n`;
    expect(await probePdf(bufferSource(bytes(patched)), { upperBoundPages: UPPER })).toMatchObject({ status: "unknown", reason: "MULTIPLE_REVISIONS", lowerBound: 3 });
  });

  it("does not choose between two different definitions of a page-tree object", async () => {
    const base = buildPdf({ pages: 2 }).toString("latin1");
    const update = "2 0 obj\n<< /Type /Pages /Kids [10 0 R 11 0 R 12 0 R] /Count 3 >>\nendobj\n12 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj\n";
    const body = base + update;
    const patched = `${body}xref\n0 1\n0000000000 65535 f \ntrailer\n<< /Size 13 /Root 1 0 R /Prev 1 >>\nstartxref\n${body.length}\n%%EOF\n`;
    expect(await probePdf(bufferSource(bytes(patched)), { upperBoundPages: UPPER })).toMatchObject({ status: "unknown", reason: "MULTIPLE_REVISIONS", lowerBound: 3, upperBound: UPPER });
  });
});

describe("probePdf says unknown rather than guess", () => {
  it("does not believe a /Count that disagrees with the leaves, and keeps the leaves as the lower bound", async () => {
    const result = await probe({ pages: 3, count: 10_000_000 });
    expect(result).toMatchObject({ status: "unknown", reason: "COUNT_MISMATCH", lowerBound: 3, upperBound: UPPER });
  });

  it("does not believe a /Count that undercounts", async () => {
    expect(await probe({ pages: 6, count: 2 })).toMatchObject({ status: "unknown", reason: "COUNT_MISMATCH", lowerBound: 6 });
  });

  it("names a cyclic page tree", async () => {
    expect(await probe({ pages: 2, cyclic: true, count: 3 })).toMatchObject({ status: "unknown", reason: "PAGE_TREE_CYCLIC" });
  });

  it("names a kid nobody defined", async () => {
    expect(await probe({ pages: 2, missingKid: true, count: 3 })).toMatchObject({ status: "unknown", reason: "PAGE_TREE_INCOMPLETE" });
  });

  it("stops at the depth bound", async () => {
    expect(await probe({ pages: 1, depth: 10 }, { maxTreeDepth: 4 })).toMatchObject({ status: "unknown", reason: "PAGE_TREE_TOO_DEEP" });
    expect(await probe({ pages: 1, depth: 10 })).toMatchObject({ status: "counted", pages: 1 });
  });

  it("calls a file with no end marker truncated", async () => {
    expect(await probe({ pages: 3, noEof: true })).toMatchObject({ status: "unknown", reason: "TRUNCATED_FILE" });
  });

  it("reports a missing startxref and one that points nowhere", async () => {
    expect(await probe({ pages: 3, startxref: "missing" })).toMatchObject({ status: "unknown", reason: "XREF_MISSING" });
    expect(await probe({ pages: 3, startxref: "bad" })).toMatchObject({ status: "unknown", reason: "XREF_OFFSET_INVALID" });
  });

  it("reports an object stream it cannot inflate as the reason the tree is incomplete", async () => {
    expect(await probe({ pages: 3, objectStream: "corrupt" })).toMatchObject({ status: "unknown", reason: "OBJECT_STREAM_UNSUPPORTED" });
  });

  it("does not inflate past its bound (a decompression bomb ends as unknown, not as a crash)", async () => {
    const result = await probe({ pages: 3, objectStream: "bomb" }, { maxInflatedPerStream: 100_000 });
    expect(result).toMatchObject({ status: "unknown", reason: "OBJECT_STREAM_UNSUPPORTED" });
  });

  it("ends as unknown, with the budget as the reason, when the file is larger than the scan budget", async () => {
    expect(await probe({ pages: 3 }, { maxScanBytes: 100 })).toMatchObject({ status: "unknown", reason: "SCAN_BUDGET_EXHAUSTED", upperBound: UPPER });
  });

  it("ends as unknown when the time budget is spent", async () => {
    let clock = 0;
    const result = await probePdf(bufferSource(buildPdf({ pages: 50 })), {
      upperBoundPages: UPPER,
      budget: { chunkBytes: 16, maxMillis: 50 },
      now: () => (clock += 10),
    });
    expect(result).toMatchObject({ status: "unknown", reason: "TIME_BUDGET_EXHAUSTED" });
  });

  it("never refuses on the number of page objects it saw: that number includes orphans and superseded pages", async () => {
    expect(await probe({ pages: 5, count: 99 }, {})).toMatchObject({ status: "unknown" });
    const over = await probePdf(bufferSource(buildPdf({ pages: 5, count: 99 })), { upperBoundPages: 4 });
    expect(over).toMatchObject({ status: "unknown", reason: "COUNT_MISMATCH", lowerBound: 5 });
  });

  it("counts a tree larger than the bound as counted: the plan, not the probe, decides what to do with it", async () => {
    const big = await probePdf(bufferSource(buildPdf({ pages: 5 })), { upperBoundPages: 4 });
    expect(big).toMatchObject({ status: "counted", pages: 5 });
  });

  it("does not track an unbounded number of objects", async () => {
    expect(await probe({ pages: 30 }, { maxTrackedObjects: 5 })).toMatchObject({ status: "unknown", reason: "TOO_MANY_OBJECTS" });
  });
});

describe("probePdf refuses what it must", () => {
  it("refuses an /Encrypt in the trailer and in an xref stream", async () => {
    expect(await probe({ pages: 3, encrypt: "trailer" })).toMatchObject({ status: "refused", code: "ENCRYPTED_SOURCE" });
    expect(await probe({ pages: 3, objectStream: true, encrypt: "xrefstream" })).toMatchObject({ status: "refused", code: "ENCRYPTED_SOURCE" });
  });

  it("refuses a file that is not a PDF and an empty one", async () => {
    expect(await probePdf(bufferSource(bytes("PK\u0003\u0004 not a pdf")), { upperBoundPages: UPPER })).toMatchObject({ status: "refused", code: "NOT_A_PDF" });
    expect(await probePdf(bufferSource(new Uint8Array(0)), { upperBoundPages: UPPER })).toMatchObject({ status: "refused", code: "EMPTY_SOURCE" });
  });

  it("reports an unreadable source as an operational failure, not a verdict on the document", async () => {
    const failing: ByteSource = { size: 5000, read: async () => { throw new Error("socket closed"); } };
    expect(await probePdf(failing, { upperBoundPages: UPPER })).toMatchObject({ status: "read_failed" });
    const failsLater: ByteSource = {
      size: buildPdf({ pages: 3 }).length,
      read: (() => { let calls = 0; const whole = buildPdf({ pages: 3 }); return async (s: number, e: number) => { if ((calls += 1) > 3) throw new Error("late"); return whole.subarray(s, e); }; })(),
    };
    expect(await probePdf(failsLater, { upperBoundPages: UPPER })).toMatchObject({ status: "read_failed" });
  });

  it("never reads more than the budget plus its head, tail and xref probes", async () => {
    const whole = buildPdf({ pages: 40 });
    let read = 0;
    const source: ByteSource = { size: whole.length, read: async (s, e) => { const out = whole.subarray(s, e); read += out.length; return out; } };
    await probePdf(source, { upperBoundPages: UPPER, budget: { maxScanBytes: 200, chunkBytes: 64 } });
    expect(read).toBeLessThanOrEqual(200 + 1024 + 16 + 4096 + 32);
  });
});

/*
  Review LI-1 r2 N1: three crafted 3-page files (and variants) came back as `counted 1`. Rule: whenever two
  readers could read the structure differently, the answer is `unknown` (quoted at the upper bound) or a
  count no smaller than the real one, never a smaller counted number.
*/
describe("probePdf never counts below what a reader would see when the structure is ambiguous", () => {
  const real = () => buildPdf({ pages: 3 }).toString("latin1");
  const PAGES3 = "<< /Type /Pages /Kids [10 0 R 11 0 R 12 0 R] /Count 3 >>";
  const FAKE = "2 0 obj << /Type /Pages /Kids [10 0 R] /Count 1 >> endobj";
  /** `real()` with one edit, and the last startxref pointed at the table's new offset (an edit before it moves it). */
  const edit = (from: string, to: string) => {
    const text = real().replace(from, to);
    return text.replace(/startxref\n\d+\n%%EOF\n$/, () => `startxref\n${text.indexOf("xref\n0 1")}\n%%EOF\n`);
  };
  const run = (text: string) => probePdf(bufferSource(bytes(text)), { upperBoundPages: UPPER });
  const expectNotBelow = (result: Awaited<ReturnType<typeof run>>) => {
    if (result.status === "counted") expect(result.pages).toBeGreaterThanOrEqual(3);
    else if (result.status === "unknown") expect(result.upperBound).toBe(UPPER);
    else expect.fail(`unexpected ${result.status}`);
  };
  const expectAmbiguous = async (text: string, reason = "AMBIGUOUS_STRUCTURE") => {
    const result = await run(text);
    expect(result).toMatchObject({ status: "unknown", reason, lowerBound: 3, upperBound: UPPER });
    expectNotBelow(result);
  };

  it("control: the same file is counted 3", async () => {
    expect(await run(real())).toMatchObject({ status: "counted", pages: 3 });
  });

  describe("(a) an object written inside a % comment", () => {
    it("on its own line, before the table", async () => {
      await expectAmbiguous(edit("xref\n0 1", `% ${FAKE}\nxref\n0 1`));
    });
    it("after the real tree and before the table, with CR line ends", async () => {
      await expectAmbiguous(edit("xref\n0 1", `%\r% ${FAKE}\rxref\n0 1`));
    });
    it("after other comment text, mid-line", async () => {
      await expectAmbiguous(edit("xref\n0 1", `% generated by x ${FAKE}\nxref\n0 1`));
    });
    it("on the line of a real object's end", async () => {
      await expectAmbiguous(edit("<< /Type /Page /Parent 2 0 R >>\nendobj\nxref", `<< /Type /Page /Parent 2 0 R >>\nendobj % ${FAKE}\nxref`));
    });
    it("appended after the last %%EOF, with its own startxref", async () => {
      const text = real();
      await expectAmbiguous(`${text}% ${FAKE}\nstartxref\n${text.indexOf("xref\n0 1")}\n%%EOF\n`, "MULTIPLE_REVISIONS");
    });
    it("at every chunk size", async () => {
      for (const chunkBytes of [5, 13, 64, 1000]) {
        const result = await probePdf(bufferSource(bytes(edit("xref\n0 1", `% ${FAKE}\nxref\n0 1`))), { upperBoundPages: UPPER, budget: { chunkBytes } });
        expect(result, String(chunkBytes)).toMatchObject({ status: "unknown", reason: "AMBIGUOUS_STRUCTURE" });
      }
    });
    it("still counts a comment that holds no object marker, and an object right after a comment line", async () => {
      const pdf = new Pdf().obj(1, "<< /Type /Catalog /Pages 2 0 R >>").obj(2, pagesNode([10, 11, 12]));
      for (const n of [10, 11, 12]) pdf.obj(n, PAGE);
      pdf.raw("% a comment about 5 obj things\n").obj(30, "<< /A 1 >>").classicEnd(1);
      expect(await run(pdf.build().toString("latin1"))).toMatchObject({ status: "counted", pages: 3 });
    });
  });

  describe("(b) a key written twice", () => {
    const withDict = (dict: string) => edit(PAGES3, dict);
    it("/Kids and /Count twice, the short ones last", async () => {
      await expectAmbiguous(withDict("<< /Type /Pages /Kids [10 0 R 11 0 R 12 0 R] /Count 3 /Kids [10 0 R] /Count 1 >>"));
    });
    it("the short ones first", async () => {
      await expectAmbiguous(withDict("<< /Type /Pages /Kids [10 0 R] /Count 1 /Kids [10 0 R 11 0 R 12 0 R] /Count 3 >>"));
    });
    it("only /Count twice, and only /Type twice", async () => {
      await expectAmbiguous(withDict("<< /Type /Pages /Kids [10 0 R 11 0 R 12 0 R] /Count 3 /Count 3 >>"));
      await expectAmbiguous(withDict("<< /Type /Pages /Type /Pages /Kids [10 0 R 11 0 R 12 0 R] /Count 3 >>"));
      await expectAmbiguous(withDict("<< /Type /Pages /Kids [10 0 R 11 0 R 12 0 R] /Count 3 /Type /Other >>"));
    });
    it("a Page or the Catalog with a key twice", async () => {
      await expectAmbiguous(edit("10 0 obj\n<< /Type /Page /Parent 2 0 R >>", "10 0 obj\n<< /Type /Page /Parent 2 0 R /Parent 5 0 R >>"));
      await expectAmbiguous(edit("<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Catalog /Pages 2 0 R /Pages 3 0 R >>"));
    });
    it("two /Root keys in the trailer: no root is believed", async () => {
      const result = await run(edit("/Root 1 0 R", "/Root 1 0 R /Root 9 0 R"));
      expect(result).toMatchObject({ status: "unknown", reason: "ROOT_NOT_VERIFIED" });
    });
    it("a repeated key in an object that is no part of the page tree changes nothing", async () => {
      const pdf = new Pdf().obj(1, "<< /Type /Catalog /Pages 2 0 R >>").obj(2, pagesNode([10, 11, 12]));
      for (const n of [10, 11, 12]) pdf.obj(n, PAGE);
      pdf.obj(30, "<< /A 1 /A 2 >>").classicEnd(1);
      expect(await run(pdf.build().toString("latin1"))).toMatchObject({ status: "counted", pages: 3 });
    });
  });

  describe("(c) an object defined again where the table does not look", () => {
    const xrefAt = () => real().indexOf("xref\n0 1");
    it("appended after the real table and %%EOF, with a fresh startxref at the same offset", async () => {
      await expectAmbiguous(`${real()}${FAKE}\nstartxref\n${xrefAt()}\n%%EOF\n`, "MULTIPLE_REVISIONS");
    });
    it("the same, with no new startxref at all", async () => {
      await expectAmbiguous(`${real()}${FAKE}\n`, "MULTIPLE_REVISIONS");
    });
    it("the Catalog redefined to point at a short tree after the table", async () => {
      await expectAmbiguous(`${real()}1 0 obj << /Type /Catalog /Pages 50 0 R >> endobj\n50 0 obj << /Type /Pages /Kids [10 0 R] /Count 1 >> endobj\nstartxref\n${xrefAt()}\n%%EOF\n`, "MULTIPLE_REVISIONS");
    });
    it("defined twice in the body with no %%EOF between", async () => {
      await expectAmbiguous(edit("xref\n0 1", `${FAKE}\nxref\n0 1`));
    });
    it("defined again after a forged %%EOF and startxref written before the table", async () => {
      await expectAmbiguous(edit("xref\n0 1", `%%EOF\n${FAKE}\nstartxref\n0\n%%EOF\nxref\n0 1`), "MULTIPLE_REVISIONS");
    });
    it("a longer page tree defined again is just as ambiguous as a shorter one (never the smaller by choice)", async () => {
      const result = await run(edit("xref\n0 1", "2 0 obj << /Type /Pages /Kids [10 0 R 11 0 R 12 0 R 13 0 R] /Count 4 >> endobj\n13 0 obj << /Type /Page >> endobj\nxref\n0 1"));
      expect(result).toMatchObject({ status: "unknown", reason: "AMBIGUOUS_STRUCTURE" });
    });
  });
});
