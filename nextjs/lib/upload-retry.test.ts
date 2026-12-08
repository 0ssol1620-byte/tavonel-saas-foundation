import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pendingRetries, retryPromptSentence, retrySentence, uploadDisplayName, type RetrySet } from "./upload-retry";

/*
  A batch that ended with files missing, offered back without asking anyone to find them again.

  The cases that matter are the ones an index can get wrong: a file that refused (no thrown error,
  just no document), a file whose task threw, and a measured page count that must stay attached to
  the file it was measured for.
*/

const file = (name: string, relative?: string) => {
  const chosen = new File([new Uint8Array(8)], name, { type: "application/pdf" });
  if (relative) Object.defineProperty(chosen, "tavonelRelativePath", { value: relative });
  return chosen;
};

const uploaded = (id: string) => ({ ok: true as const, value: id });
const refused = () => ({ ok: true as const, value: null });
const threw = () => ({ ok: false as const, error: new Error("capability call failed") });

describe("pendingRetries", () => {
  it("keeps exactly the files that produced no document, in the order they were chosen", () => {
    const files = [file("a.pdf"), file("b.pdf"), file("c.pdf")];
    const retry = pendingRetries(files, [uploaded("doc-a"), refused(), threw()], null);
    expect(retry).not.toBeNull();
    expect((retry as RetrySet).files.map((item) => item.name)).toStrictEqual(["b.pdf", "c.pdf"]);
  });

  it("offers nothing when every file produced a document", () => {
    const files = [file("a.pdf"), file("b.pdf")];
    expect(pendingRetries(files, [uploaded("doc-a"), uploaded("doc-b")], null)).toBeNull();
  });

  it("keeps each page count attached to the file it was measured for", () => {
    const files = [file("a.pdf"), file("b.pdf"), file("c.pdf")];
    const measured = [
      { pages: 3, basis: "pdf_page_tree" as const },
      { pages: 9, basis: "pdf_page_tree" as const },
      { pages: 1, basis: "image" as const },
    ];
    const retry = pendingRetries(files, [uploaded("doc-a"), refused(), refused()], measured) as RetrySet;
    // b.pdf's own count, not a.pdf's -- the reason the counts travel with the retry at all.
    expect(retry.measured?.map((entry) => entry?.pages)).toStrictEqual([9, 1]);
  });

  it("says nothing was measured when nothing was, rather than inventing counts", () => {
    const retry = pendingRetries([file("a.pdf")], [refused()], null) as RetrySet;
    expect(retry.measured).toBeNull();
  });

  it("treats a file no result reported on as not uploaded", () => {
    const retry = pendingRetries([file("a.pdf"), file("b.pdf")], [uploaded("doc-a")], null) as RetrySet;
    expect(retry.files.map((item) => item.name)).toStrictEqual(["b.pdf"]);
  });
});

describe("the sentence beside the retry control", () => {
  const set = (names: string[]): RetrySet => ({ files: names.map((name) => file(name)), measured: null });

  it("names one file, and a list of them, and stops at three names", () => {
    expect(retrySentence(set(["a.pdf"]))).toBe("a.pdf did not upload.");
    expect(retrySentence(set(["a.pdf", "b.pdf"]))).toBe("2 files did not upload: a.pdf, b.pdf.");
    expect(retrySentence(set(["a.pdf", "b.pdf", "c.pdf"]))).toBe("3 files did not upload: a.pdf, b.pdf, c.pdf.");
    expect(retrySentence(set(["a.pdf", "b.pdf", "c.pdf", "d.pdf", "e.pdf"])))
      .toBe("5 files did not upload: a.pdf, b.pdf, c.pdf and 2 more.");
  });

  it("names the file by its path in a dropped folder, which is how it was chosen", () => {
    const retry: RetrySet = { files: [file("manual.pdf", "handbook/manual.pdf")], measured: null };
    expect(uploadDisplayName(retry.files[0])).toBe("handbook/manual.pdf");
    expect(retrySentence(retry)).toBe("handbook/manual.pdf did not upload.");
  });

  it("promises only what it does: those files, and not the ones already stored", () => {
    expect(retryPromptSentence(set(["a.pdf"]))).toContain("Only this file is sent again");
    const many = retryPromptSentence(set(["a.pdf", "b.pdf", "c.pdf"]));
    expect(many).toContain("Only these 3 files are sent again");
    expect(many).toContain("not uploaded twice");
  });
});

describe("the workspace page wires it", () => {
  const page = readFileSync(new URL("../app/workspace/page.tsx", import.meta.url), "utf8");

  it("remembers the files a batch could not upload and offers the one control that re-sends them", () => {
    // A retry that is computed but never rendered is the failure this line exists to catch.
    expect(page).toContain("pendingRetries(files, settled, counts)");
    expect(page).toContain("retryFailedUploads");
    expect(page).toContain("uploadLegacyDocuments(pending.files, pending.measured)");
    expect(page).toContain("{retryable ? (");
  });

  it("clears the offer when the person chooses a different set of files", () => {
    const staging = page.slice(page.indexOf("const stageWorkspaceFiles"));
    expect(staging.slice(0, 1200)).toContain("setRetryable(null)");
  });
});
