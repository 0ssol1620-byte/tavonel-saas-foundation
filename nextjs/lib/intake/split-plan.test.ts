import { describe, expect, it } from "vitest";
import { PROCESSING_CEILING } from "../../../shared/intakeCeiling";
import { LARGE_DOCUMENT_POLICY, planLargeDocumentAdmission } from "../operations-p0";
import {
  logicalSourceIdFor,
  originalPageNumber,
  partContainingPage,
  planIntake,
  SPLIT_POLICY,
  type FileVerdict,
  type IntakeFileInput,
  type SplitVerdict,
} from "./split-plan";

const MIB = 1024 * 1024;
const PDF = "application/pdf";
const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const SHA = "a".repeat(64);

const pdf = (id: string, bytes: number, pages: number | null | undefined, extra: Partial<IntakeFileInput> = {}): IntakeFileInput =>
  ({ id, name: `${id}.pdf`, mime: PDF, bytes, pages, ...extra });

const one = (input: IntakeFileInput): FileVerdict => planIntake([input]).files[0]!;
const asSplit = (verdict: FileVerdict): SplitVerdict => {
  expect(verdict.kind).toBe("split");
  return verdict as SplitVerdict;
};

describe("the policy this client restates", () => {
  it("is the numbers LARGE_DOCUMENT_POLICY carries", () => {
    expect(SPLIT_POLICY).toEqual({
      splitSourceMaxBytes: LARGE_DOCUMENT_POLICY.splitSourceMaxBytes,
      splitSourceMaxPages: LARGE_DOCUMENT_POLICY.splitSourceMaxPages,
      splitPartMaxBytes: LARGE_DOCUMENT_POLICY.splitPartMaxBytes,
      splitPartMaxPages: LARGE_DOCUMENT_POLICY.splitPartMaxPages,
      splitPartLimit: LARGE_DOCUMENT_POLICY.splitPartLimit,
    });
  });

  it("is not looser than the processors read", () => {
    expect(SPLIT_POLICY.splitPartMaxBytes).toBeLessThanOrEqual(PROCESSING_CEILING.maxSourceBytes);
    expect(SPLIT_POLICY.splitPartMaxPages).toBeLessThanOrEqual(PROCESSING_CEILING.maxSourcePages);
  });
});

describe("a file that fits", () => {
  it("is left alone, at the ceiling exactly", () => {
    const verdict = one(pdf("a", PROCESSING_CEILING.maxSourceBytes, PROCESSING_CEILING.maxSourcePages));
    expect(verdict).toMatchObject({ kind: "fits", pageCheck: "counted", pages: PROCESSING_CEILING.maxSourcePages });
  });

  it("is a non-PDF judged on bytes only, with the page check left to processing", () => {
    // A declared 500-page DOCX is a number Word wrote, not a count: it is never refused on it.
    const verdict = one({ id: "d", name: "d.docx", mime: DOCX, bytes: 1 * MIB, pages: 500 });
    expect(verdict).toMatchObject({ kind: "fits", pageCheck: "at_processing", pages: 500 });
    expect(one({ id: "d", name: "d.docx", mime: DOCX, bytes: 1 * MIB })).toMatchObject({ kind: "fits", pages: null });
  });
});

describe("a long PDF is split into parts that keep the original page numbers", () => {
  // Three full parts and a three-quarter one, at whatever the page cap is: 300 pages at 80, 750 at 200.
  const P = PROCESSING_CEILING.maxSourcePages;
  const LONG = Math.round(P * 3.75);
  const verdict = asSplit(one(pdf("manual", 4 * MIB, LONG, { sha256: SHA.toUpperCase() })));

  it("cuts at the page cap and covers every page exactly once, in order", () => {
    expect(verdict.pagesPerPart).toBe(SPLIT_POLICY.splitPartMaxPages);
    expect(verdict.parts.map((part) => [part.firstPage, part.lastPage])).toEqual([[1, P], [P + 1, 2 * P], [2 * P + 1, 3 * P], [3 * P + 1, LONG]]);
    expect(verdict.parts.reduce((total, part) => total + part.pageCount, 0)).toBe(LONG);
  });

  it("names one logical source, by digest, and a part-of relation per part", () => {
    expect(verdict.logicalSourceId).toBe(`lsrc:${SHA}`);
    expect(verdict.sourceSha256).toBe(SHA);
    expect(verdict.parts.every((part) => part.partOf === verdict.logicalSourceId)).toBe(true);
    expect(verdict.parts.map((part) => part.partId)).toEqual([1, 2, 3, 4].map((n) => `lsrc:${SHA}#part-000${n}`));
    expect(verdict.relations).toHaveLength(4);
    expect(verdict.relations[2]).toEqual({ kind: "part_of", from: `lsrc:${SHA}#part-0003`, to: `lsrc:${SHA}`, firstPage: 2 * P + 1, lastPage: 3 * P });
  });

  it("maps a part-local page back to the page in the original file, and back again", () => {
    const third = verdict.parts[2]!;
    expect(third.pageOffset).toBe(2 * P);
    expect(originalPageNumber(third, 1)).toBe(2 * P + 1);
    expect(originalPageNumber(third, P)).toBe(3 * P);
    expect(partContainingPage(verdict, 3 * P)).toEqual({ part: third, localPage: P });
    expect(partContainingPage(verdict, 3 * P + 1)?.part.ordinal).toBe(4);
    for (let page = 1; page <= LONG; page += 1) {
      const found = partContainingPage(verdict, page)!;
      expect(originalPageNumber(found.part, found.localPage)).toBe(page);
    }
  });

  it("refuses a page outside the part or the file instead of clamping it", () => {
    const first = verdict.parts[0]!;
    for (const bad of [0, -1, P + 1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(originalPageNumber(first, bad)).toBeNull();
    for (const bad of [0, LONG + 1, -5, 2.5, Number.NaN]) expect(partContainingPage(verdict, bad)).toBeNull();
  });

  it("falls back to the file id when no digest is known, and says the digest is still owed", () => {
    const noDigest = asSplit(one(pdf("manuals/pump.pdf", 4 * MIB, P + 20)));
    expect(noDigest.logicalSourceId).toBe("lsrc:manuals/pump.pdf");
    expect(noDigest.sourceSha256).toBeNull();
    expect(logicalSourceIdFor({ id: "x", sha256: "not-a-digest" })).toBe("lsrc:x");
  });

  it("is a size-driven split when the pages are few but heavy", () => {
    // 40 pages, 26 MiB: over the byte ceiling with pages to spare, so the byte cap -- not the page cap -- decides the part size.
    const bytes = 26 * MIB;
    const heavy = asSplit(one(pdf("scan", bytes, 40)));
    expect(heavy.pagesPerPart).toBe(Math.floor(SPLIT_POLICY.splitPartMaxBytes / Math.ceil(bytes / 40)));
    expect(heavy.pagesPerPart).toBeLessThan(PROCESSING_CEILING.maxSourcePages);
    expect(heavy.parts).toHaveLength(2);
    expect(heavy.parts.every((part) => part.bytesEstimate <= part.maxBytes && part.requiresByteVerification)).toBe(true);
    expect(heavy.parts.every((part) => part.bytesBasis === "average_page_estimate")).toBe(true);
  });

  it("splits one page past the ceiling into two parts, never one", () => {
    const edge = asSplit(one(pdf("edge", 1 * MIB, PROCESSING_CEILING.maxSourcePages + 1)));
    expect(edge.parts.map((part) => part.pageCount)).toEqual([PROCESSING_CEILING.maxSourcePages, 1]);
    const bytesEdge = asSplit(one(pdf("edge2", PROCESSING_CEILING.maxSourceBytes + 1, 10)));
    expect(bytesEdge.parts.length).toBeGreaterThanOrEqual(2);
  });
});

describe("agreement with the server's admission", () => {
  const admit = (bytes: number, pages: number) => planLargeDocumentAdmission({
    workspaceKey: "pilot-abc123",
    documentId: "5b0e6a0e-3c0f-4b43-9a53-0d2f0c4c8a11",
    fileName: "manual.pdf",
    mimeType: PDF,
    byteSize: bytes,
    pageCount: pages,
    sourceSha256: `sha256:${SHA}`,
  });

  it("plans the same parts as planLargeDocumentAdmission for a sweep of sizes", () => {
    let compared = 0;
    for (const pages of [1, 2, 40, 80, 81, 120, 160, 161, 300, 999, 5000, 10_000]) {
      for (const bytes of [10_000, 1 * MIB, 4 * MIB, 5 * MIB, 5 * MIB + 1, 12 * MIB, 200 * MIB, 1024 * MIB, 2048 * MIB]) {
        if (bytes < pages) continue;
        const server = admit(bytes, pages);
        const client = one(pdf("p", bytes, pages));
        compared += 1;
        if (!server.ok) {
          // Both refuse. The client may name the heavier-than-a-part page first, which the server's average never checks.
          expect(client.kind, `${bytes}B ${pages}p`).toBe("too_large");
          expect([server.code, "PAGE_EXCEEDS_PART_BYTE_LIMIT"]).toContain((client as { code: string }).code);
          continue;
        }
        if (server.decision === "direct") {
          expect(client.kind, `${bytes}B ${pages}p`).toBe("fits");
          continue;
        }
        // The server accepts a part whose estimated page weight is already over its byte cap; the client says so up front.
        if (client.kind === "too_large") {
          expect(client.code, `${bytes}B ${pages}p`).toBe("PAGE_EXCEEDS_PART_BYTE_LIMIT");
          expect(Math.ceil(bytes / pages)).toBeGreaterThan(SPLIT_POLICY.splitPartMaxBytes);
          continue;
        }
        const split = asSplit(client);
        expect(split.parts.map((part) => [part.firstPage, part.lastPage]), `${bytes}B ${pages}p`)
          .toEqual(server.parts.map((part) => [part.firstPage, part.lastPage]));
        expect(split.parts.map((part) => part.objectSuffix)).toEqual(server.parts.map((part) => part.objectSuffix));
      }
    }
    expect(compared).toBeGreaterThan(80);
  });

  it("covers every page once, in order, with every part inside its caps, across a sweep", () => {
    for (let pages = 81; pages <= 700; pages += 37) {
      for (const bytes of [2 * MIB, 9 * MIB, 40 * MIB, 150 * MIB]) {
        const verdict = one(pdf("s", bytes, pages));
        if (verdict.kind !== "split") continue;
        expect(verdict.parts.length).toBeGreaterThanOrEqual(2);
        let next = 1;
        for (const part of verdict.parts) {
          expect(part.firstPage).toBe(next);
          expect(part.pageCount).toBeGreaterThanOrEqual(1);
          expect(part.pageCount).toBeLessThanOrEqual(SPLIT_POLICY.splitPartMaxPages);
          expect(part.bytesEstimate).toBeLessThanOrEqual(part.maxBytes);
          next = part.lastPage + 1;
        }
        expect(next).toBe(pages + 1);
      }
    }
  });
});

describe("what is refused, and why", () => {
  const refusal = (input: IntakeFileInput) => {
    const verdict = one(input);
    expect(["too_large", "unsupported"]).toContain(verdict.kind);
    return verdict as Extract<FileVerdict, { code: string }>;
  };

  it("refuses a PDF with zero pages", () => {
    expect(refusal(pdf("z", 1000, 0))).toMatchObject({ kind: "unsupported", code: "EMPTY_DOCUMENT" });
  });

  it("refuses a PDF whose pages could not be counted, rather than guessing a split", () => {
    expect(refusal(pdf("u", 1000, null))).toMatchObject({ kind: "unsupported", code: "PAGE_COUNT_UNKNOWN" });
    expect(refusal(pdf("u2", 50 * MIB, undefined))).toMatchObject({ kind: "unsupported", code: "PAGE_COUNT_UNKNOWN" });
  });

  it("refuses a page count that is not a whole positive number", () => {
    for (const bad of [-3, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 60]) {
      expect(refusal(pdf("n", 1000, bad)), String(bad)).toMatchObject({ kind: "unsupported", code: "PAGE_COUNT_INVALID" });
    }
  });

  it("the largest source one may send still fits the part limit at this stage's caps", () => {
    // 2 GiB in 25 MiB parts is 81 and 10,000 pages in 80-page parts is 125 (50 in 200-page parts), so
    // at this stage's caps the part limit (256) is not reachable and the refusal below it is a guard,
    // not a verdict a customer can meet. `parts.test.ts` still holds that guard refused at stage 0's 5 MiB parts.
    const largest = asSplit(one(pdf("many", SPLIT_POLICY.splitSourceMaxBytes, SPLIT_POLICY.splitSourceMaxPages)));
    const pagesPerPart = Math.min(SPLIT_POLICY.splitPartMaxPages, Math.floor(SPLIT_POLICY.splitPartMaxBytes / Math.ceil(SPLIT_POLICY.splitSourceMaxBytes / SPLIT_POLICY.splitSourceMaxPages)));
    expect(largest.parts).toHaveLength(Math.ceil(SPLIT_POLICY.splitSourceMaxPages / pagesPerPart));
    expect(SPLIT_POLICY.splitPartLimit).toBeGreaterThan(largest.parts.length);
  });

  it("refuses past the largest source and the most pages, at the boundary", () => {
    expect(refusal(pdf("big", SPLIT_POLICY.splitSourceMaxBytes + 1, 100))).toMatchObject({ kind: "too_large", code: "SOURCE_TOO_LARGE" });
    expect(refusal(pdf("long", 100 * MIB, SPLIT_POLICY.splitSourceMaxPages + 1))).toMatchObject({ kind: "too_large", code: "SOURCE_TOO_MANY_PAGES" });
    expect(one(pdf("edge", 100 * MIB, SPLIT_POLICY.splitSourceMaxPages)).kind).toBe("split");
  });

  it("refuses a page that is itself heavier than a part", () => {
    expect(refusal(pdf("fat", 60 * MIB, 2))).toMatchObject({ kind: "too_large", code: "PAGE_EXCEEDS_PART_BYTE_LIMIT" });
    expect(refusal(pdf("fat1", 26 * MIB, 1))).toMatchObject({ kind: "too_large", code: "PAGE_EXCEEDS_PART_BYTE_LIMIT" });
  });

  it("refuses an encrypted source, even a small one", () => {
    expect(refusal(pdf("e", 1000, 3, { encrypted: true }))).toMatchObject({ kind: "unsupported", code: "ENCRYPTED_SOURCE" });
  });

  it("refuses a nested archive, and an archive nobody has opened", () => {
    expect(refusal({ id: "n", name: "inner/more.zip", mime: "application/zip", bytes: 1000, origin: "archive" }))
      .toMatchObject({ kind: "unsupported", code: "NESTED_ARCHIVE_NOT_ALLOWED" });
    expect(refusal({ id: "t", name: "all.zip", mime: "application/zip", bytes: 1000 }))
      .toMatchObject({ kind: "unsupported", code: "ARCHIVE_NOT_EXPANDED" });
  });

  it("does not split what is not a PDF", () => {
    expect(refusal({ id: "w", name: "w.docx", mime: DOCX, bytes: PROCESSING_CEILING.maxSourceBytes + 1, pages: 400 }))
      .toMatchObject({ kind: "too_large", code: "NON_PDF_SPLIT_UNSUPPORTED" });
  });

  it("refuses an empty file, a size that is not a number, an unknown type and an unlisted one", () => {
    expect(refusal(pdf("0", 0, 3))).toMatchObject({ code: "FILE_EMPTY" });
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(refusal(pdf("b", bad, 3))).toMatchObject({ code: "FILE_SIZE_INVALID" });
    expect(refusal({ id: "m", name: "m.pdf", mime: null, bytes: 10 })).toMatchObject({ code: "MIME_UNKNOWN" });
    expect(refusal({ id: "m2", name: "m.pdf", mime: "  ", bytes: 10 })).toMatchObject({ code: "MIME_UNKNOWN" });
    expect(refusal({ id: "x", name: "x.exe", mime: "application/x-msdownload", bytes: 10 })).toMatchObject({ code: "UNQUALIFIED_MIME" });
    expect(refusal({ id: "p", name: "p", mime: "toString", bytes: 10 })).toMatchObject({ code: "UNQUALIFIED_MIME" });
  });

  it("accepts a MIME with parameters and any case", () => {
    expect(one({ id: "c", name: "c.pdf", mime: "Application/PDF; charset=binary", bytes: 1000, pages: 3 }).kind).toBe("fits");
  });

  it("plans a repeated identity once", () => {
    const plan = planIntake([pdf("same", 1000, 3), pdf("same", 1000, 3)]);
    expect(plan.files.map((file) => file.kind)).toEqual(["fits", "unsupported"]);
    expect(plan.files[1]).toMatchObject({ code: "DUPLICATE_SOURCE_ID" });
    expect(planIntake([pdf("", 1000, 3)]).files[0]).toMatchObject({ code: "SOURCE_ID_INVALID" });
  });

  it("says a sentence a customer can act on", () => {
    const verdict = refusal(pdf("huge", SPLIT_POLICY.splitSourceMaxBytes + 1, 100));
    expect(verdict.message).toContain("huge.pdf");
    expect(verdict.message).toMatch(/GB|MB/);
  });
});

describe("before a splitter ships", () => {
  it("refuses a file past the ceiling with the ceiling it missed, and leaves a fitting one alone", () => {
    const plan = planIntake([pdf("long", 4 * MIB, PROCESSING_CEILING.maxSourcePages + 40), pdf("heavy", 26 * MIB, 40), pdf("ok", 1 * MIB, 10)], { splitting: false });
    expect(plan.files.map((file) => file.kind)).toEqual(["too_large", "too_large", "fits"]);
    expect(plan.files[0]).toMatchObject({ code: "SPLIT_NOT_AVAILABLE" });
    expect((plan.files[0] as { message: string }).message).toContain(`${PROCESSING_CEILING.maxSourcePages} pages`);
    expect(plan.totals).toMatchObject({ fits: 1, split: 0, tooLarge: 2, uploads: 1 });
    expect(plan.blocked).toBe(true);
  });

  it("still names the harder refusals by their own code", () => {
    const [encrypted, unknown] = planIntake([pdf("e", 1000, 3, { encrypted: true }), pdf("u", 1000, null)], { splitting: false }).files;
    expect(encrypted).toMatchObject({ code: "ENCRYPTED_SOURCE" });
    expect(unknown).toMatchObject({ code: "PAGE_COUNT_UNKNOWN" });
  });
});

describe("a whole selection", () => {
  // The founder's case: 18 device manuals, 12 of them past the page ceiling.
  const manuals: IntakeFileInput[] = [
    ...Array.from({ length: 6 }, (_, i) => pdf(`short-${i}`, 2 * MIB, 40)),
    ...Array.from({ length: 12 }, (_, i) => pdf(`long-${i}`, 4 * MIB, PROCESSING_CEILING.maxSourcePages + 40 + i)),
  ];
  const plan = planIntake(manuals);

  it("splits the long ones and leaves the short ones", () => {
    expect(plan.totals).toMatchObject({ files: 18, fits: 6, split: 12, tooLarge: 0, unsupported: 0, logicalSources: 18 });
    expect(plan.blocked).toBe(false);
  });

  it("counts uploads, which is what meets the file and rate limits, apart from sources", () => {
    expect(plan.totals.uploads).toBe(6 + 12 * 2);
    expect(plan.totals.pagesCounted).toBe(6 * 40 + manuals.slice(6).reduce((sum, file) => sum + (file.pages as number), 0));
  });

  it("is blocked as soon as one file is refused, and says how many of each", () => {
    const mixed = planIntake([...manuals.slice(0, 2), pdf("bad", 1000, null), { id: "w", name: "w.docx", mime: DOCX, bytes: PROCESSING_CEILING.maxSourceBytes + 1 }]);
    expect(mixed.blocked).toBe(true);
    expect(mixed.totals).toMatchObject({ fits: 2, unsupported: 1, tooLarge: 1, logicalSources: 2, uploads: 2 });
  });

  it("is deterministic and does not touch its input", () => {
    const frozen = structuredClone(manuals);
    const again = planIntake(manuals);
    expect(JSON.stringify(again)).toBe(JSON.stringify(plan));
    expect(manuals).toEqual(frozen);
    expect(planIntake([])).toMatchObject({ files: [], blocked: false, totals: { files: 0, uploads: 0 } });
  });
});
