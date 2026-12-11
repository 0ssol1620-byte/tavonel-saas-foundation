import { describe, expect, it } from "vitest";
import { COMPILE_CORE_RETRY_REASON, MAX_COMPILE_JOB_RETRIES, isRetryableCompileFailure, isTransientCoreCompileFailure } from "./compile-job-retry";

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
