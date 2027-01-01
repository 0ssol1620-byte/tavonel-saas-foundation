import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FOUNDATION_R2_BUCKET,
  assertFoundationDeletionKey,
  deleteFoundationSourceObject,
  inspectFoundationSourceObject,
  assertFoundationSyntheticKey,
  authorizeSyntheticCanary,
  foundationQuarantineRejectKey,
  headFoundationQuarantineObject,
  listFoundationQuarantineRejects,
  readR2SignerEnv,
  validateCdrRejectReceipt,
} from "./r2-synthetic-canary";

afterEach(() => vi.unstubAllGlobals());

/*
 * G2: the quarantine listing is where the documents with no immutable object are found -- the
 * refused ones and the ones still stored with nothing after them. A refusal must never be shown
 * as a stored source, even past the twenty-refusal cap, and a page R2 cut short must say so.
 */
describe("quarantine listing", () => {
  const workspace = "pilot-969dc192daa24119";
  const env = { accountId: "account", bucket: FOUNDATION_R2_BUCKET, accessKeyId: "access", secretAccessKey: "secret" };
  const page = (keys: string[], truncated = false) => `<ListBucketResult><IsTruncated>${truncated}</IsTruncated>${
    keys.map((key) => `<Contents><Key>${key}</Key><Size>1</Size></Contents>`).join("")}</ListBucketResult>`;
  const listing = (xml: string, status = 200) => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(xml, { status })));
    return listFoundationQuarantineRejects(env, workspace);
  };

  it("separates refused sources from stored ones and ignores triage staging", async () => {
    const result = await listing(page([
      `quarantine/${workspace}/doc-a/source`,
      `quarantine/${workspace}/doc-a/cdr-reject.json`,
      `quarantine/${workspace}/doc-b/source`,
      `quarantine/${workspace}/triage-staging/stage-1/upload`,
    ]));
    expect(result).toEqual({ ok: true, documentIds: ["doc-a"], storedDocumentIds: ["doc-b"], truncated: false });
  });

  it("never lists a refusal past the cap as a stored source, and says the list is truncated", async () => {
    const ids = Array.from({ length: 21 }, (_, index) => `doc-${index}`);
    const result = await listing(page(ids.flatMap((id) => [
      `quarantine/${workspace}/${id}/source`,
      `quarantine/${workspace}/${id}/cdr-reject.json`,
    ])));
    expect(result).toMatchObject({ ok: true, storedDocumentIds: [], truncated: true });
    expect(result.ok && result.documentIds).toHaveLength(20);
  });

  it("reports a page R2 cut short as truncated", async () => {
    const result = await listing(page([`quarantine/${workspace}/doc-b/source`], true));
    expect(result).toMatchObject({ ok: true, storedDocumentIds: ["doc-b"], truncated: true });
  });

  it("fails rather than returning an empty listing when the store refuses", async () => {
    await expect(listing("<Error/>", 500)).resolves.toEqual({ ok: false, code: "LIST_FAILED" });
  });

  /*
    REVIEW-2026-10-17 N1. A source is never deleted after preparation, so one 1,000-key page is
    cut short for every workspace past 1,000 quarantine objects. Reporting that page as
    `truncated` marked such a workspace incomplete forever. The listing pages; only a listing
    still cut short at its bound is `truncated`.
  */
  const cursorPage = (keys: string[], cursor: string) => page(keys, true)
    .replace("</ListBucketResult>", `<NextContinuationToken>${cursor}</NextContinuationToken></ListBucketResult>`);
  const pagedListing = (xmls: string[]) => {
    let served = 0;
    const fetchMock = vi.fn(async (..._args: unknown[]) => new Response(xmls[served++] ?? ""));
    vi.stubGlobal("fetch", fetchMock);
    return { fetchMock, result: listFoundationQuarantineRejects(env, workspace) };
  };

  it("follows the cursor to a complete listing, which is not truncated", async () => {
    const { fetchMock, result } = pagedListing([
      cursorPage([`quarantine/${workspace}/doc-a/cdr-reject.json`, `quarantine/${workspace}/doc-a/source`], "next+1/="),
      page([`quarantine/${workspace}/doc-b/source`]),
    ]);
    await expect(result).resolves.toEqual({ ok: true, documentIds: ["doc-a"], storedDocumentIds: ["doc-b"], truncated: false });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0][0])).not.toContain("continuation-token");
    expect(String(fetchMock.mock.calls[1][0])).toContain(`continuation-token=${encodeURIComponent("next+1/=")}`);
  });

  it("is truncated only when it is still cut short at its eight-page bound", async () => {
    const { fetchMock, result } = pagedListing(Array.from({ length: 9 }, (_, index) =>
      cursorPage([`quarantine/${workspace}/doc-${index}/source`], `cursor-${index}`)));
    const listed = await result;
    expect(listed).toMatchObject({ ok: true, documentIds: [], truncated: true });
    expect(listed.ok && listed.storedDocumentIds).toHaveLength(8);
    expect(fetchMock).toHaveBeenCalledTimes(8);
  });

  it("fails rather than reading a page that does not say whether it is complete as complete", async () => {
    await expect(listing(`<ListBucketResult><Contents><Key>quarantine/${workspace}/doc-b/source</Key></Contents></ListBucketResult>`))
      .resolves.toEqual({ ok: false, code: "LIST_INVALID" });
  });

  it("fails when a later page cannot be read, instead of returning the pages before it", async () => {
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new Response(cursorPage([`quarantine/${workspace}/doc-a/source`], "next")))
      .mockResolvedValueOnce(new Response("<Error/>", { status: 500 })));
    await expect(listFoundationQuarantineRejects(env, workspace)).resolves.toEqual({ ok: false, code: "LIST_FAILED" });
  });
});

describe("r2 synthetic canary guards", () => {
  it("refuses a missing signer env", () => {
    expect(readR2SignerEnv({ NODE_ENV: "test" })).toBeNull();
  });

  it("refuses any bucket other than the Foundation quarantine", () => {
    expect(assertFoundationSyntheticKey("tavonel-prod-quarantine", "synthetic/x.txt")).toBe("BUCKET_NOT_FOUNDATION");
    expect(assertFoundationSyntheticKey(FOUNDATION_R2_BUCKET, "workspace/x.pdf")).toBe("SYNTHETIC_PREFIX_REQUIRED");
    expect(assertFoundationSyntheticKey(FOUNDATION_R2_BUCKET, "synthetic/qualification/ok.txt")).toBeNull();
  });

  it("requires a bearer token of matching length", () => {
    expect(authorizeSyntheticCanary(null, "token-value-ok")).toBe(false);
    expect(authorizeSyntheticCanary("Bearer token-value-ok", "token-value-ok")).toBe(true);
    expect(authorizeSyntheticCanary("Bearer token-value-no", "token-value-ok")).toBe(false);
  });

  it("allows deletion only inside the named workspace quarantine or immutable prefix", () => {
    const workspace = "pilot-969dc192daa24119";
    expect(assertFoundationDeletionKey(FOUNDATION_R2_BUCKET, workspace,
      `quarantine/${workspace}/doc-1/source`)).toBeNull();
    expect(assertFoundationDeletionKey(FOUNDATION_R2_BUCKET, workspace,
      `immutable/${workspace}/${workspace}/doc-1/${"a".repeat(64)}/sanitized.pdf`)).toBeNull();
    expect(assertFoundationDeletionKey(FOUNDATION_R2_BUCKET, workspace,
      "quarantine/another-workspace/doc-1/source")).toBe("SOURCE_DELETION_KEY_OUTSIDE_WORKSPACE");
    expect(assertFoundationDeletionKey(FOUNDATION_R2_BUCKET, workspace,
      `quarantine/${workspace}/../other/source`)).toBe("SOURCE_DELETION_KEY_INVALID");
  });

  it("HEADs before deletion and treats a missing object as an idempotent success", async () => {
    const workspace = "pilot-969dc192daa24119";
    const key = `quarantine/${workspace}/doc-1/source`;
    const env = { accountId: "account", bucket: FOUNDATION_R2_BUCKET,
      accessKeyId: "access", secretAccessKey: "secret" };
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetcher);
    await expect(inspectFoundationSourceObject(env, workspace, key))
      .resolves.toEqual({ ok: true, exists: false });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ method: "HEAD" });
  });

  it.each([204, 404])("accepts DELETE %s after the durable begin transition", async deleteStatus => {
    const workspace = "pilot-969dc192daa24119";
    const key = `quarantine/${workspace}/doc-1/source`;
    const env = { accountId: "account", bucket: FOUNDATION_R2_BUCKET,
      accessKeyId: "access", secretAccessKey: "secret" };
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(null, { status: deleteStatus }));
    vi.stubGlobal("fetch", fetcher);
    await expect(deleteFoundationSourceObject(env, workspace, key)).resolves.toEqual({
      ok: true, alreadyAbsent: deleteStatus === 404,
    });
    expect(fetcher.mock.calls.map(call => call[1]?.method)).toEqual(["DELETE"]);
  });

  it("retains a safe R2 error status and provider code for a failed DELETE", async () => {
    const workspace = "pilot-969dc192daa24119";
    const key = `immutable/${workspace}/${workspace}/doc-1/source`;
    const env = { accountId: "account", bucket: FOUNDATION_R2_BUCKET,
      accessKeyId: "access", secretAccessKey: "secret" };
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 })));
    await expect(deleteFoundationSourceObject(env, workspace, key)).resolves.toEqual({
      ok: false, code: "SOURCE_DELETE_FAILED", status: 403, providerCode: "AccessDenied",
    });
  });

  it("names a bucket object-lock refusal instead of reporting a generic failure", async () => {
    const workspace = "pilot-969dc192daa24119";
    const key = `immutable/${workspace}/${workspace}/doc-1/source`;
    const env = { accountId: "account", bucket: FOUNDATION_R2_BUCKET,
      accessKeyId: "access", secretAccessKey: "secret" };
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response("<Error><Code>ObjectLockedByBucketPolicy</Code></Error>", { status: 409 })));
    await expect(deleteFoundationSourceObject(env, workspace, key)).resolves.toEqual({
      ok: false, code: "SOURCE_DELETE_OBJECT_LOCKED", status: 409, providerCode: "ObjectLockedByBucketPolicy",
    });
  });

  it("does not issue DELETE when HEAD is ambiguous", async () => {
    const workspace = "pilot-969dc192daa24119";
    const key = `quarantine/${workspace}/doc-1/source`;
    const env = { accountId: "account", bucket: FOUNDATION_R2_BUCKET,
      accessKeyId: "access", secretAccessKey: "secret" };
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetcher);
    await expect(inspectFoundationSourceObject(env, workspace, key)).resolves.toEqual({
      ok: false, code: "SOURCE_DELETE_HEAD_FAILED",
    });
    expect(fetcher).toHaveBeenCalledOnce();
  });
});

/*
 * A refusal receipt is the only record a refused source leaves, so it is checked like one.
 *
 * Two things could go wrong if it were trusted as written. An object dropped into the bucket
 * under a plausible name could make one workspace display another's refusal, so the receipt has
 * to name the source key this workspace and document actually own. And a reason code outside the
 * frozen `FailureClass` set would put an invented failure vocabulary on a customer's screen, so
 * only the frozen values are accepted.
 */
describe("CDR refusal receipt", () => {
  const workspaceKey = "pilot-969dc192daa24119";
  const documentId = "969dc192-daa2-4119-a5d9-9a7621f171a1";
  const receipt = {
    schemaVersion: "tavonel.cdr_reject_receipt.v1",
    sourceKey: `quarantine/${workspaceKey}/${documentId}/source`,
    observedBytes: 6291456,
    declaredBytes: null,
    reasonCode: "PARSER_OOM",
    provider: "tavonel_pdf_raster",
    occurredAt: "2026-09-06T00:00:00.000Z",
  };

  it("sits beside the source it refused, never under the immutable prefix", () => {
    expect(foundationQuarantineRejectKey(workspaceKey, documentId))
      .toBe(`quarantine/${workspaceKey}/${documentId}/cdr-reject.json`);
  });

  it("accepts a complete receipt", () => {
    expect(validateCdrRejectReceipt(receipt, workspaceKey, documentId)).toMatchObject({
      reasonCode: "PARSER_OOM",
      observedBytes: 6291456,
      declaredBytes: null,
    });
  });

  it("refuses a receipt that names another workspace or another document", () => {
    expect(validateCdrRejectReceipt(receipt, "pilot-someoneelse00000", documentId)).toBeNull();
    expect(validateCdrRejectReceipt(receipt, workspaceKey, "969dc192-daa2-4119-a5d9-9a7621f171a2")).toBeNull();
  });

  it("refuses a reason code that is not in the frozen failure vocabulary", () => {
    expect(validateCdrRejectReceipt({ ...receipt, reasonCode: "TOO_BIG" }, workspaceKey, documentId)).toBeNull();
    expect(validateCdrRejectReceipt({ ...receipt, reasonCode: "" }, workspaceKey, documentId)).toBeNull();
  });

  it("refuses a receipt that is missing or malformed rather than showing half of it", () => {
    expect(validateCdrRejectReceipt(null, workspaceKey, documentId)).toBeNull();
    expect(validateCdrRejectReceipt({ ...receipt, schemaVersion: "v2" }, workspaceKey, documentId)).toBeNull();
    expect(validateCdrRejectReceipt({ ...receipt, occurredAt: "whenever" }, workspaceKey, documentId)).toBeNull();
    expect(validateCdrRejectReceipt({ ...receipt, observedBytes: -1 }, workspaceKey, documentId)).toBeNull();
    expect(validateCdrRejectReceipt({ ...receipt, observedBytes: "6291456" }, workspaceKey, documentId)).toBeNull();
  });
});

function stubHead(headers: Record<string, string>) {
  const fetched = vi.fn(async (_url: string, _init: RequestInit) => new Response(null, { status: 200, headers }));
  vi.stubGlobal("fetch", fetched);
  return fetched;
}

describe("quarantine HEAD length", () => {
  const env = { accountId: "account", bucket: FOUNDATION_R2_BUCKET, accessKeyId: "key", secretAccessKey: "secret" };
  const workspaceId = "pilot-969dc192daa24119";
  const documentId = "doc-text-1";

  it("asks R2 for the stored bytes and leaves accept-encoding unsigned", async () => {
    const fetched = stubHead({ "content-length": "12", "content-type": "text/plain" });
    await headFoundationQuarantineObject(env, workspaceId, documentId);
    const sent = fetched.mock.calls[0]![1].headers as Record<string, string>;
    expect(sent["accept-encoding"]).toBe("identity");
    expect(sent.authorization).toContain("SignedHeaders=host;x-amz-content-sha256;x-amz-date,");
  });

  it.each(["text/markdown", "text/plain", "application/json"])("reports the size of a %s object", async (mime) => {
    stubHead({ "content-length": "12", "content-type": mime });
    await expect(headFoundationQuarantineObject(env, workspaceId, documentId))
      .resolves.toMatchObject({ ok: true, exists: true, sizeBytes: 12, contentType: mime });
  });

  it.each([undefined, "", "abc", "-1", "1.5", "0x10", "12, 12", "99999999999999999999"])(
    "fails closed on content-length %j", async (length) => {
      stubHead({ "content-type": "text/plain", ...(length === undefined ? {} : { "content-length": length }) });
      await expect(headFoundationQuarantineObject(env, workspaceId, documentId))
        .resolves.toEqual({ ok: false, code: "HEAD_CONTENT_LENGTH_UNAVAILABLE", status: 200 });
    });
});
