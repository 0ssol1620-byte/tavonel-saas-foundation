import { describe, expect, it } from "vitest";

import { parseCompletedReadFacts, COMPLETED_READ_SCHEMA } from "../../shared/completedReadReceipt";
import { bindSanitizationProof } from "../../shared/documentProcessing";
import { groupImmutableDocuments, isSanitizedPdfKey } from "./immutable-keys";
import { assertWorkspaceSanitizedPdfKey } from "./r2-presign";

/*
  ADR-native-text-source-anchors §2: every reader of a `sanitized.pdf` name has to leave a text
  artifact alone. These consumers already do, because they match the PDF name exactly. This pins it,
  so widening one of them is a deliberate change.
*/
const workspaceId = "pilot-abc";
const documentId = "11111111-2222-3333-4444-555555555555";
const version = "a".repeat(64);
const prefix = `immutable/${workspaceId}/${workspaceId}/${documentId}/${version}`;
const textKey = `${prefix}/sanitized.utf8`;

describe("a native text artifact is invisible to the PDF consumers", () => {
  it("is not a sanitized PDF and cannot be presigned as one", () => {
    expect(isSanitizedPdfKey(workspaceId, textKey)).toBe(false);
    expect(assertWorkspaceSanitizedPdfKey("tavonel-saas-foundation-quarantine", workspaceId, textKey))
      .toBe("KEY_NOT_SANITIZED_PDF");
  });

  it("does not become a listed document through its own objects", () => {
    const objects = ["sanitized.utf8", "text-manifest.json"].map((name) => ({ key: `${prefix}/${name}`, size: 1 }));
    expect(groupImmutableDocuments(workspaceId, objects)).toEqual([]);
  });

  it("cannot be described by a completed-read proof", () => {
    const digest = `sha256:${version}`;
    const facts = {
      schemaVersion: COMPLETED_READ_SCHEMA, workspaceKey: workspaceId, documentId,
      originalKey: `quarantine/${workspaceId}/${documentId}/source`, originalSha256: digest,
      sanitizedKey: `${prefix}/sanitized.pdf`, sanitizedSha256: digest, ocrKey: `${prefix}/ocr.json`, ocrSha256: digest,
      observedPageCount: 1, readerRevision: digest, readerBindingSha256: digest,
    };
    expect(parseCompletedReadFacts(facts)).not.toBeNull();
    expect(parseCompletedReadFacts({ ...facts, sanitizedKey: textKey })).toBeNull();
  });
});

describe("native text sanitization proof", () => {
  const sha = "a".repeat(64);
  const document = {
    id: "doc-a", workspaceId: "workspace-a", createdBy: "user-a", originalFilename: "synthetic.md",
    declaredMimeType: "text/markdown", quarantineObjectKey: "quarantine/workspace-a/doc-a/source",
    state: "quarantined" as const, sourceSha256: sha,
  };
  const textMime = "text/plain; charset=utf-8";
  const textKey = "sanitized/workspace-a/doc-a/sanitized.utf8";
  const bind = (outputMimeType: string, immutableObjectKey: string) => bindSanitizationProof(document, {
    id: "proof-a", documentId: "doc-a", inputSha256: sha, outputSha256: sha, sanitizerVersion: "cdr-native-text@1",
    outputMimeType: outputMimeType as typeof textMime, immutableObjectKey,
  });

  it("binds the exact text MIME with the exact text object name", () => {
    expect(bind(textMime, textKey)).toMatchObject({ valid: true });
  });

  it.each([
    [textMime, "sanitized/workspace-a/doc-a/image-only.pdf"],
    ["text/plain", textKey],
    ["text/html", textKey],
  ])("refuses %s at %s", (outputMimeType, key) => {
    expect(bind(outputMimeType, key)).toEqual({ valid: false, code: "INVALID_OUTPUT_MIME" });
  });
});
