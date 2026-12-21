import { documentsWithoutRegions } from "../../shared/compiledWorldValidation";
import { validateCollectionOcrInput } from "./collection-compiler";
import { COMPILE_INPUT_MAX_OCR_BYTES, ocrCandidate, ocrSchemaUnbound, readCompileAuthorization } from "./collection-compile-run";
import { groupImmutableDocuments, selectCurrentDocumentVersions, type DocumentListItem } from "./immutable-keys";
import { getWorkspaceOcrJson, listImmutableWorkspaceObjects, MAX_DERIVED_JSON_BYTES } from "./r2-objects";
import { readR2SignerEnv } from "./r2-synthetic-canary";

/*
  W35-55: the two things scan_sources and classify_sources need from the stored sources, as ports (so the tools are tested without R2) and
  one production implementation that reads the way the compile reads.

  READINESS (scan): which of these sources have a current, unambiguous version with an OCR result. One bucket listing per call, names only:
  no object is read. "Ready" means the OCR result EXISTS; whether its regions are usable is learned when the text is read (classify) or
  at compile, and the answer says so.

  TEXT (classify): the OCR text of some sources, behind the same customer-data gate the compile passes (readCompileAuthorization, the
  function collection-compile-run.ts itself calls), through the same listing, the same current-version selection, the same OCR-body checks
  (ocrSchemaUnbound, ocrCandidate, documentsWithoutRegions, validateCollectionOcrInput) and the same per-object and per-call byte bounds.
  Those are the compile's own functions, shared by import, so a source classify can read is a source the compile can read.
  What it does NOT do: authorize the person (the tool calls WorkflowJobPort.checkSources before every read), write anything, or return text:
  the text leaves this module only into the classifier.
*/

export type ReadinessVerdict = { ready: true; versionKey: string } | { ready: false; reason: "OCR_NOT_READY" | "SOURCE_VERSION_AMBIGUOUS" };
export type SourceReadinessPort = {
  check(workspaceKey: string, documentIds: readonly string[]): Promise<{ ok: true; verdicts: Map<string, ReadinessVerdict> } | { ok: false; code: string }>;
};

export type HeldReason = "source_changed" | "source_unavailable" | "source_too_large" | "ocr_unusable";
export type SourceTextResult =
  | { ok: true; texts: Map<string, { versionKey: string; text: string }>; held: Map<string, HeldReason>; deferred: Set<string> }
  | { ok: false; code: string; retryable: boolean };
export type SourceTextPort = {
  /**
   * Reads at most `maxOcrBytes` of OCR results for `documentIds` (a source that does not fit in what is left is `deferred`: the caller asks
   * again). `expectedVersions` is the version key each source had when it was scanned: a source whose current version differs is
   * `held` as source_changed and its OCR result is not read.
   */
  read(input: { workspaceKey: string; documentIds: readonly string[]; expectedVersions: ReadonlyMap<string, string>; maxOcrBytes: number }): Promise<SourceTextResult>;
};

const RETRYABLE = /UNAVAILABLE|_STORE_|NOT_CONFIGURED|READ_FAILED|LIST_FAILED|TIMEOUT/;

async function currentDocuments(workspaceKey: string): Promise<{ ok: true; documents: DocumentListItem[]; ambiguous: Set<string> } | { ok: false; code: string }> {
  const signer = readR2SignerEnv();
  if (!signer) return { ok: false, code: "SIGNER_NOT_CONFIGURED" };
  const listed = await listImmutableWorkspaceObjects(signer, workspaceKey);
  if (!listed.ok) return { ok: false, code: listed.code };
  const current = selectCurrentDocumentVersions(groupImmutableDocuments(workspaceKey, listed.objects));
  return { ok: true, documents: current.documents, ambiguous: new Set(current.ambiguousDocumentIds) };
}

export function createR2SourceReadiness(): SourceReadinessPort {
  return {
    async check(workspaceKey, documentIds) {
      try {
        const current = await currentDocuments(workspaceKey);
        if (!current.ok) return current;
        const byId = new Map(current.documents.map((document) => [document.documentId, document]));
        const verdicts = new Map<string, ReadinessVerdict>();
        for (const id of documentIds) {
          const document = byId.get(id);
          if (current.ambiguous.has(id)) verdicts.set(id, { ready: false, reason: "SOURCE_VERSION_AMBIGUOUS" });
          else if (!document || !document.hasOcrJson || !document.sanitizedKey || !document.ocrJsonKey) verdicts.set(id, { ready: false, reason: "OCR_NOT_READY" });
          else verdicts.set(id, { ready: true, versionKey: document.versionKey });
        }
        return { ok: true, verdicts };
      } catch {
        return { ok: false, code: "SOURCE_READINESS_UNAVAILABLE" };
      }
    },
  };
}

export function createR2SourceTextPort(): SourceTextPort {
  return {
    async read({ workspaceKey, documentIds, expectedVersions, maxOcrBytes }) {
      try {
        const signer = readR2SignerEnv();
        if (!signer) return { ok: false, code: "SIGNER_NOT_CONFIGURED", retryable: true };
        // The compile's own gate, for exactly these sources: nothing is read when it refuses.
        const gate = await readCompileAuthorization(workspaceKey, documentIds);
        if (!gate.ok) return { ok: false, code: gate.code, retryable: RETRYABLE.test(gate.code) };
        const current = await currentDocuments(workspaceKey);
        if (!current.ok) return { ok: false, code: current.code, retryable: true };
        const byId = new Map(current.documents.map((document) => [document.documentId, document]));
        const texts = new Map<string, { versionKey: string; text: string }>();
        const held = new Map<string, HeldReason>();
        const deferred = new Set<string>();
        const budget = Math.min(maxOcrBytes, COMPILE_INPUT_MAX_OCR_BYTES);
        let fetchedBytes = 0;
        for (const id of documentIds) {
          const document = byId.get(id);
          const expected = expectedVersions.get(id);
          if (current.ambiguous.has(id) || !document || (expected !== undefined && document.versionKey !== expected)) { held.set(id, "source_changed"); continue; }
          if (!document.hasOcrJson || !document.sanitizedKey || !document.ocrJsonKey) { held.set(id, "source_unavailable"); continue; }
          const bound = Math.min(MAX_DERIVED_JSON_BYTES, budget - fetchedBytes);
          if (bound <= 0) { deferred.add(id); continue; }
          const fetched = await getWorkspaceOcrJson(signer, workspaceKey, document.ocrJsonKey, new Date(), bound);
          if (!fetched.ok) {
            if ("sizeLimit" in fetched) {
              // Over the object bound: it can never be read. Over what is left of this call's budget: read it in a call of its own.
              if (fetched.sizeLimit.bound === MAX_DERIVED_JSON_BYTES || fetchedBytes === 0) held.set(id, "source_too_large");
              else deferred.add(id);
            } else if ("code" in fetched && (fetched.code === "GET_FAILED" || fetched.code === "NOT_FOUND")) held.set(id, "source_unavailable");
            else if ("code" in fetched && (fetched.code === "BUCKET_NOT_FOUNDATION" || fetched.code === "OCR_JSON_PREFIX_REQUIRED")) return { ok: false, code: fetched.code, retryable: false };
            else held.set(id, "ocr_unusable");
            continue;
          }
          fetchedBytes += fetched.byteLength ?? 0;
          const body = fetched.json;
          if (body === null || typeof body !== "object" || ocrSchemaUnbound(body as Record<string, unknown>)) { held.set(id, "ocr_unusable"); continue; }
          const candidate = ocrCandidate(document, body as Record<string, unknown>);
          const input = documentsWithoutRegions([candidate]).length > 0 ? null : validateCollectionOcrInput(candidate);
          if (!input) { held.set(id, "ocr_unusable"); continue; }
          texts.set(id, { versionKey: document.versionKey, text: input.text });
        }
        return { ok: true, texts, held, deferred };
      } catch {
        return { ok: false, code: "SOURCE_TEXT_UNAVAILABLE", retryable: true };
      }
    },
  };
}
