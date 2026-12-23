import { describe, expect, it } from "vitest";
import { COMPILE_CORE_RETRY_REASON, MAX_COMPILE_JOB_RETRIES, isRetryableCompileFailure, isTransientCoreCompileFailure } from "./compile-job-retry";
import { compileRetryOffer } from "./compile-job-retry";
import { readCompileRetryOffer, requestCompileRetry } from "./compile-job-client";

describe("the failed compile retry boundary", () => {
  it("retries a Core timeout, an unavailable runtime, a failed artifact write and a 5xx answer", () => {
    for (const code of ["CORE_V2_TIMEOUT", "CORE_V2_UNAVAILABLE", "PUT_FAILED", "CORE_V2_HTTP_500", "CORE_V2_HTTP_502", "CORE_V2_HTTP_503", "CORE_V2_HTTP_599"]) {
      expect(isTransientCoreCompileFailure(code), code).toBe(true);
    }
  });

  it("does not retry a 4xx Core answer, a rejection, an invalid receipt or a deterministic defect", () => {
    for (const code of [
      "CORE_V2_HTTP_400", "CORE_V2_HTTP_404", "CORE_V2_HTTP_429",
      "CORE_V2_REJECTED", "CORE_V2_RECEIPT_INVALID", "CORE_OUTPUT_TOO_LARGE",
      "COMPILE_DOCUMENT_DEFECTS", "OCR_BINDING_INVALID", "OCR_REGIONS_REQUIRED",
      "JSON_TOO_LARGE", "COMPILE_INPUT_TOO_LARGE", "NO_DOCUMENT_COULD_BE_READ",
    ]) {
      expect(isTransientCoreCompileFailure(code), code).toBe(false);
    }
  });

  it("does not retry a budget signal or an ambiguous source version on its own", () => {
    // A budget signal is a property of the selection, not of the attempt: retrying the
    // same selection spends the same budget. An ambiguous source version is a blocker the
    // customer has to resolve, not a condition that clears by waiting.
    for (const code of [
      "GLOBAL_COLLECTION_TIME_BUDGET_EXHAUSTED",
      "GLOBAL_COLLECTION_RESOURCE_LIMIT",
      "COLLECTION_ARTIFACT_PUBLICATION_LEASE_EXPIRED",
      "SOURCE_VERSION_AMBIGUOUS",
      "BLOCKED_DECISION_EXPIRED",
    ]) {
      expect(isTransientCoreCompileFailure(code), code).toBe(false);
    }
  });

  it("lets a customer retry every transient failure the worker retried, and the failures that only a person can wait out", () => {
    for (const code of [
      "CORE_V2_TIMEOUT", "CORE_V2_UNAVAILABLE", "PUT_FAILED", "CORE_V2_HTTP_503",
      "OCR_NOT_READY", "SOURCE_VERSION_CHANGED", "OCR_RESULT_UNREADABLE",
      "SCOPED_RELEASE_NOT_FOUND", "SCOPED_GATE_STORE_FAILED",
      "READING_LISTING_DISAGREEMENT", "BLOCKED_DECISION_EXPIRED",
    ]) {
      expect(isRetryableCompileFailure(code), code).toBe(true);
    }
  });

  it("refuses a manual retry for a failure no retry can change", () => {
    for (const code of [
      "COMPILE_DOCUMENT_DEFECTS", "OCR_BINDING_INVALID", "JSON_TOO_LARGE", "COMPILE_INPUT_TOO_LARGE",
      "CORE_V2_REJECTED", "CORE_V2_RECEIPT_INVALID", "CORE_OUTPUT_TOO_LARGE",
      "GLOBAL_COLLECTION_TIME_BUDGET_EXHAUSTED", "GLOBAL_COLLECTION_RESOURCE_LIMIT",
      "SOURCE_VERSION_AMBIGUOUS", "COMPILE_JOB_SCOPE_INVALID",
    ]) {
      expect(isRetryableCompileFailure(code), code).toBe(false);
    }
  });

  it("bounds the automatic retry at three, under one shared ledger reason", () => {
    expect(MAX_COMPILE_JOB_RETRIES).toBe(3);
    expect(COMPILE_CORE_RETRY_REASON).toBe("COMPILE_CORE_RETRY");
  });
});

describe("what the panel may offer", () => {
  const row = { state: "failed", errorCode: "CORE_V2_TIMEOUT", corpusId: null as string | null, documentIds: ["a", "b"], blocked: [] as { documentId: string }[] };
  const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;

  it("follows the retry route's refusals", () => {
    expect(compileRetryOffer(row)).toBe("all");
    expect(compileRetryOffer({ ...row, state: "cancelled" })).toBeNull();
    expect(compileRetryOffer({ ...row, errorCode: "JSON_TOO_LARGE" })).toBeNull();
    expect(compileRetryOffer({ ...row, errorCode: null })).toBeNull();
    expect(compileRetryOffer({ ...row, corpusId: "corpus-1" })).toBe("grouped");
    expect(compileRetryOffer({ ...row, compilationMode: "global_collection" })).toBe("grouped");
  });
  it("needs a readable source after an expired decision", () => {
    const expired = { ...row, errorCode: "BLOCKED_DECISION_EXPIRED" };
    expect(compileRetryOffer({ ...expired, blocked: [{ documentId: "a" }] })).toBe("readable_only");
    expect(compileRetryOffer({ ...expired, blocked: [{ documentId: "a" }, { documentId: "b" }] })).toBeNull();
  });
  it("reads eligibility from the job row and offers nothing when it cannot", async () => {
    await expect(readCompileRetryOffer("j", "t", reply(200, { job: row }))).resolves.toBe("all");
    await expect(readCompileRetryOffer("j", "t", reply(503, {}))).resolves.toBeNull();
    await expect(readCompileRetryOffer("j", "t", (async () => { throw new Error("offline"); }) as typeof fetch)).resolves.toBeNull();
  });
  it("posts to the retry endpoint and reports the rerun, a refusal, or a lost request", async () => {
    let seen: [string, string | undefined] | undefined;
    const accepted = (async (url: string, init?: RequestInit) => {
      seen = [url, init?.method];
      return new Response(JSON.stringify({ code: "OK", documentIds: ["a"], job: { jobId: "new", state: "preflight" } }), { status: 202 });
    }) as typeof fetch;
    await expect(requestCompileRetry("old", "t", accepted)).resolves.toEqual({ ok: true, job: { jobId: "new", state: "preflight" }, sources: 1 });
    expect(seen).toEqual(["/api/compile-jobs/old/retry", "POST"]);
    await expect(requestCompileRetry("old", "t", reply(409, { code: "COMPILE_JOB_NOT_RETRYABLE" })))
      .resolves.toEqual({ ok: false, status: 409, code: "COMPILE_JOB_NOT_RETRYABLE" });
    await expect(requestCompileRetry("old", "t", (async () => { throw new Error("offline"); }) as typeof fetch))
      .resolves.toEqual({ ok: false, status: 0, code: null });
  });
});
