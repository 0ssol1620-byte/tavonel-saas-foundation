/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const reserveFoundationIntake = vi.fn<(...args: any[]) => Promise<any>>();
const reserveFoundationCompute = vi.fn<(...args: any[]) => Promise<any>>();
const confirmFoundationIntake = vi.fn<(...args: any[]) => Promise<any>>();
const presignFoundationQuarantinePut = vi.fn<(...args: any[]) => any>();
const recordConnectorDocumentBinding = vi.fn<(...args: any[]) => Promise<any>>();
const readConnectorLatestBinding = vi.fn<(...args: any[]) => Promise<any>>();
const canAdmitCustomerSource = vi.fn<(...args: any[]) => Promise<boolean>>();
const captureGoogleDriveUserAcl = vi.fn<(...args: any[]) => Promise<any>>();
const recordGoogleDriveSourceAclCaptureFailure = vi.fn<(...args: any[]) => Promise<any>>();
const recordGoogleDriveSourceAclSnapshot = vi.fn<(...args: any[]) => Promise<any>>();
/** What the reservation fit reads when the full hold is refused. Empty means the read fails. */
const ledger = vi.hoisted(() => ({ rows: {} as Record<string, unknown[]> }));
vi.mock("./supabase-admin", () => ({
  readSupabaseAdminConfig: () => ({ url: "https://project.supabase.co", serviceRoleKey: "s".repeat(40) }),
  supabaseAdminRequest: async (_config: unknown, path: string) => {
    const rows = ledger.rows[path.replace("/rest/v1/", "").split("?")[0]!];
    return rows ? Response.json(rows) : Response.json({}, { status: 500 });
  },
}));
vi.mock("./connector-binding-store", () => ({ readConnectorLatestBinding, recordConnectorDocumentBinding }));
vi.mock("./customer-data-admission", () => ({ canAdmitCustomerSource }));
vi.mock("./google-drive-acl-capture", () => ({ captureGoogleDriveUserAcl }));
vi.mock("./connector-source-access", () => ({ recordGoogleDriveSourceAclCaptureFailure, recordGoogleDriveSourceAclSnapshot }));

vi.mock("./intake-admission", () => ({ confirmFoundationIntake, reserveFoundationIntake }));
vi.mock("./compute-reservation", () => ({ reserveFoundationCompute }));
vi.mock("./r2-presign", () => ({
  FOUNDATION_INTAKE_MAX_BYTES: 5 * 1024 * 1024,
  presignFoundationQuarantinePut,
}));

const { importSourceObject } = await import("./source-import");

function withGoogleMetadata(fetcher: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    if (url.searchParams.has("fields")) return Response.json({ id: url.pathname.split("/").at(-1), version: "1",
      mimeType: "application/pdf", size: "3", md5Checksum: "5289df737df57326fcdd22597afb1fac", capabilities: { canDownload: true } });
    return fetcher(input, init);
  };
}

afterEach(() => { vi.unstubAllEnvs(); });

beforeEach(() => {
  vi.clearAllMocks();
  ledger.rows = {};
  vi.stubEnv("TAVONEL_GOOGLE_VIEWER_LINK_ENABLED", "true");
  canAdmitCustomerSource.mockResolvedValue(true);
  captureGoogleDriveUserAcl.mockResolvedValue({ principals: [{ kind: "user", principalId: "drive-id", permission: "read" }], snapshotSha256: `sha256:${"a".repeat(64)}` });
  recordGoogleDriveSourceAclSnapshot.mockResolvedValue({ ok: true });
  recordGoogleDriveSourceAclCaptureFailure.mockResolvedValue({ ok: true });
  recordConnectorDocumentBinding.mockResolvedValue({ ok: true });
  readConnectorLatestBinding.mockResolvedValue({ ok: true, sourceVersionIds: [] });
  reserveFoundationIntake.mockResolvedValue({
    ok: true,
    result: {
      documentId: "existing",
      objectKey: "existing",
      expiresAt: "2026-09-01T00:00:00Z",
      idempotentReplay: true,
    },
  });
  reserveFoundationCompute.mockResolvedValue({ ok: true, result: {} });
  confirmFoundationIntake.mockResolvedValue({ ok: true, result: {} });
  presignFoundationQuarantinePut.mockReturnValue({ ok: true, uploadUrl: "https://r2.example/upload" });
});

describe("source import replay safety", () => {
  it("does not read provider bytes or reserve intake after workspace approval is revoked", async () => {
    canAdmitCustomerSource.mockResolvedValue(false);
    const fetcher = vi.fn();
    const result = await importSourceObject({ workspaceKey: "pilot-acme01", userId: "11111111-1111-4111-8111-111111111111",
      connectionId: "22222222-2222-4222-8222-222222222222", provider: "google_drive", accessToken: "access", target: {},
      signer: { accountId: "a", bucket: "b", accessKeyId: "k", secretAccessKey: "s" }, fetcher },
    { nativeId: "file", name: "file.pdf", revision: "1", mimeType: "application/pdf", sizeBytes: 3, modifiedAt: null, kind: "file" });
    expect(result).toEqual({ ok: false, nativeId: "file", code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE" });
    expect(canAdmitCustomerSource).toHaveBeenCalledWith("pilot-acme01", "connector");
    expect(fetcher).not.toHaveBeenCalled();
    expect(reserveFoundationIntake).not.toHaveBeenCalled();
  });
  it("refuses a Google change during download before source binding or intake", async () => {
    const metadata = { id: "file", version: "1", mimeType: "application/pdf", size: "3",
      md5Checksum: "900150983cd24fb0d6963f7d28e17f72", capabilities: { canDownload: true } };
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json(metadata))
      .mockResolvedValueOnce(new Response(new TextEncoder().encode("abc")))
      .mockResolvedValueOnce(Response.json({ ...metadata, version: "2" }));
    const result = await importSourceObject({ workspaceKey: "pilot-acme01", userId: "11111111-1111-4111-8111-111111111111",
      connectionId: "22222222-2222-4222-8222-222222222222", provider: "google_drive", accessToken: "access", target: {},
      signer: { accountId: "a", bucket: "b", accessKeyId: "k", secretAccessKey: "s" }, fetcher },
    { nativeId: "file", name: "file.pdf", revision: "1", mimeType: "application/pdf", sizeBytes: 3, modifiedAt: null, kind: "file" });
    expect(result).toMatchObject({ ok: false, code: "SOURCE_REVISION_MISMATCH" });
    expect(recordConnectorDocumentBinding).not.toHaveBeenCalled();
    expect(reserveFoundationIntake).not.toHaveBeenCalled();
    expect(reserveFoundationCompute).not.toHaveBeenCalled();
  });
  // Synthetic responses shaped by Dropbox's documented `files/get_metadata` and `files/download` contracts.
  const ABC_HASH = "4f8b42c22dd3729b519ba6f68d2da7cc5b2d606d05daed5ad5128cc03e6c6358";
  const dropboxFile = (rev: string) => ({ ".tag": "file", id: "id:file", name: "file.pdf", rev, size: 3, content_hash: ABC_HASH, is_downloadable: true });
  function dropbox(currentRevs: Array<string | Response>, downloadRev = "a1c10ce0dd78") {
    const metadata = [...currentRevs];
    return vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "https://api.dropboxapi.com/2/files/get_metadata") {
        const next = metadata.shift();
        if (next === undefined) throw new Error("unexpected metadata read");
        return typeof next === "string" ? Response.json(dropboxFile(next)) : next;
      }
      if (url === "https://content.dropboxapi.com/2/files/download") return new Response(new TextEncoder().encode("abc"), { headers: {
        "Dropbox-API-Result": JSON.stringify({ id: "id:file", rev: downloadRev, size: 3, content_hash: ABC_HASH }) } });
      throw new Error(`unexpected request ${url}`);
    });
  }
  const importDropbox = (fetcher: ReturnType<typeof dropbox>) => importSourceObject({ workspaceKey: "pilot-acme01", userId: "11111111-1111-4111-8111-111111111111",
    connectionId: "22222222-2222-4222-8222-222222222222", provider: "dropbox", accessToken: "access", target: {},
    signer: { accountId: "a", bucket: "b", accessKeyId: "k", secretAccessKey: "s" }, fetcher: fetcher as unknown as typeof fetch },
  { nativeId: "id:file", name: "file.pdf", revision: "a1c10ce0dd78", mimeType: "application/pdf", sizeBytes: 3, modifiedAt: null, kind: "file" });
  const expectNothingBound = () => {
    expect(recordConnectorDocumentBinding).not.toHaveBeenCalled();
    expect(reserveFoundationIntake).not.toHaveBeenCalled();
    expect(reserveFoundationCompute).not.toHaveBeenCalled();
  };

  it("binds a Dropbox revision that is current before and after its pinned download", async () => {
    const fetcher = dropbox(["a1c10ce0dd78", "a1c10ce0dd78"]);
    const result = await importDropbox(fetcher);
    expect(result.ok).toBe(true);
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(["https://api.dropboxapi.com/2/files/get_metadata",
      "https://content.dropboxapi.com/2/files/download", "https://api.dropboxapi.com/2/files/get_metadata"]);
    const [, metadataInit] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(metadataInit.body))).toEqual({ path: "id:file", include_deleted: false });
    const [, downloadInit] = fetcher.mock.calls[1] as unknown as [string, RequestInit];
    expect(JSON.parse((downloadInit.headers as Headers).get("Dropbox-API-Arg")!)).toEqual({ path: "rev:a1c10ce0dd78" });
    expect(recordConnectorDocumentBinding).toHaveBeenCalledOnce();
    expect(recordConnectorDocumentBinding.mock.calls[0][0]).toMatchObject({ provider: "dropbox", nativeId: "id:file", revision: "a1c10ce0dd78" });
  });
  it("snapshots the latest binding before any provider read and records against it", async () => {
    const order: string[] = [];
    const latest = `sv-${"c".repeat(64)}`;
    readConnectorLatestBinding.mockImplementation(async () => { order.push("snapshot"); return { ok: true, sourceVersionIds: [latest] }; });
    const provider = dropbox(["a1c10ce0dd78", "a1c10ce0dd78"]);
    const fetcher = vi.fn(async (input: RequestInfo | URL) => { order.push(String(input)); return provider(input); });
    expect((await importDropbox(fetcher as unknown as ReturnType<typeof dropbox>)).ok).toBe(true);
    expect(order[0]).toBe("snapshot");
    expect(readConnectorLatestBinding.mock.calls[0][0]).toMatchObject({ provider: "dropbox", nativeId: "id:file", revision: "a1c10ce0dd78" });
    expect(recordConnectorDocumentBinding.mock.calls[0][0]).toMatchObject({ expectedLatestSourceVersionIds: [latest] });
  });
  it("reads no provider bytes when the latest binding cannot be read", async () => {
    readConnectorLatestBinding.mockResolvedValue({ ok: false, code: "CONNECTOR_BINDING_READ_FAILED" });
    const fetcher = dropbox([]);
    expect(await importDropbox(fetcher)).toMatchObject({ ok: false, code: "CONNECTOR_BINDING_READ_FAILED" });
    expect(fetcher).not.toHaveBeenCalled();
    expectNothingBound();
  });
  it("admits nothing when another revision was bound after the snapshot", async () => {
    recordConnectorDocumentBinding.mockResolvedValue({ ok: false, code: "CONNECTOR_SOURCE_REVISION_CONTESTED" });
    expect(await importDropbox(dropbox(["a1c10ce0dd78", "a1c10ce0dd78"]))).toMatchObject({ ok: false, code: "CONNECTOR_SOURCE_REVISION_CONTESTED" });
    expect(reserveFoundationIntake).not.toHaveBeenCalled();
    expect(reserveFoundationCompute).not.toHaveBeenCalled();
  });
  it("refuses a pinned download whose result names another revision", async () => {
    const result = await importDropbox(dropbox(["a1c10ce0dd78", "a1c10ce0dd78"], "newer"));
    expect(result).toMatchObject({ ok: false, code: "SOURCE_REVISION_MISMATCH" });
    expectNothingBound();
  });
  it("refuses a stale listed Dropbox revision before downloading it", async () => {
    const fetcher = dropbox(["b2d20ce0dd79"]);
    const result = await importDropbox(fetcher);
    expect(result).toMatchObject({ ok: false, code: "SOURCE_REVISION_SUPERSEDED" });
    expect(fetcher).toHaveBeenCalledOnce();
    expectNothingBound();
  });
  it("refuses a Dropbox revision superseded during its download", async () => {
    const result = await importDropbox(dropbox(["a1c10ce0dd78", "b2d20ce0dd79"]));
    expect(result).toMatchObject({ ok: false, code: "SOURCE_REVISION_SUPERSEDED" });
    expectNothingBound();
  });
  it.each([
    ["deleted before download", [Response.json({ error_summary: "path/not_found/.", error: { ".tag": "path", path: { ".tag": "not_found" } } }, { status: 409 })], "SOURCE_REVISION_SUPERSEDED"],
    ["deleted during download", ["a1c10ce0dd78", Response.json({ error_summary: "path/not_found/.", error: { ".tag": "path", path: { ".tag": "not_found" } } }, { status: 409 })], "SOURCE_REVISION_SUPERSEDED"],
    ["unreadable metadata", [new Response("unavailable", { status: 503 })], "SOURCE_VERSION_READ_FAILED"],
    ["other path error", [Response.json({ error_summary: "path/restricted_content/.", error: { ".tag": "path", path: { ".tag": "restricted_content" } } }, { status: 409 })], "SOURCE_VERSION_READ_FAILED"],
  ] as const)("fails closed when the Dropbox file is %s", async (_label, responses, code) => {
    const result = await importDropbox(dropbox([...responses]));
    expect(result).toMatchObject({ ok: false, code });
    expectNothingBound();
  });
  it("does not admit or upload a source whose stream fails", async () => {
    const fetcher = vi.fn(async () => new Response(new ReadableStream({
      start(controller) { controller.error(new Error("connection closed")); },
    }))) as unknown as typeof fetch;
    const result = await importSourceObject({
      workspaceKey: "pilot-acme01", userId: "11111111-1111-4111-8111-111111111111",
      connectionId: "22222222-2222-4222-8222-222222222222", provider: "google_drive",
      accessToken: "access", target: {},
      signer: { accountId: "a", bucket: "b", accessKeyId: "k", secretAccessKey: "s" }, fetcher: withGoogleMetadata(fetcher),
    }, { nativeId: "file", name: "file.pdf", revision: "1", mimeType: "application/pdf",
      sizeBytes: null, modifiedAt: null, kind: "file" });
    expect(result).toEqual({ ok: false, nativeId: "file", code: "SOURCE_DOWNLOAD_FAILED" });
    expect(reserveFoundationIntake).not.toHaveBeenCalled();
    expect(reserveFoundationCompute).not.toHaveBeenCalled();
    expect(presignFoundationQuarantinePut).not.toHaveBeenCalled();
  });

  it("does not call the draft capture RPC or provider ACL endpoint while the feature is disabled", async () => {
    vi.stubEnv("TAVONEL_GOOGLE_VIEWER_LINK_ENABLED", "false");
    const fetcher = vi.fn(async (_input: string | URL | Request) => new Response(new Uint8Array([37, 80, 68]), {
      status: 200, headers: { "content-type": "application/pdf" },
    }));
    await importSourceObject({ workspaceKey: "pilot-acme01", userId: "11111111-1111-4111-8111-111111111111",
      connectionId: "22222222-2222-4222-8222-222222222222", provider: "google_drive", accessToken: "access", target: {},
      signer: { accountId: "a", bucket: "b", accessKeyId: "k", secretAccessKey: "s" }, fetcher: withGoogleMetadata(fetcher) },
      { nativeId: "drive-file", name: "Paper.pdf", revision: "1", mimeType: "application/pdf", sizeBytes: 3,
        modifiedAt: null, kind: "file" });
    expect(captureGoogleDriveUserAcl).not.toHaveBeenCalled();
    expect(recordGoogleDriveSourceAclSnapshot).not.toHaveBeenCalled();
    expect(recordGoogleDriveSourceAclCaptureFailure).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledOnce();
    expect(String(fetcher.mock.calls[0][0])).not.toContain("/permissions");
  });

  it("does not reserve compute or overwrite R2 for an admitted revision", async () => {
    const fetcher = vi.fn(async () => new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { "content-type": "application/pdf" },
    })) as unknown as typeof fetch;

    const outcome = await importSourceObject({
      workspaceKey: "pilot-acme01",
      userId: "11111111-1111-4111-8111-111111111111",
      connectionId: "22222222-2222-4222-8222-222222222222",
      provider: "google_drive",
      accessToken: "access",
      target: {},
      signer: { accountId: "a", bucket: "b", accessKeyId: "k", secretAccessKey: "s" },
      fetcher: withGoogleMetadata(fetcher),
    }, {
      nativeId: "drive-file",
      name: "Paper.pdf",
      revision: "1",
      mimeType: "application/pdf",
      sizeBytes: 3,
      modifiedAt: null,
      kind: "file",
    });

      expect(outcome.ok).toBe(true);
      expect(recordConnectorDocumentBinding).toHaveBeenCalledOnce();
      expect(captureGoogleDriveUserAcl).toHaveBeenCalledWith(expect.objectContaining({ fileId: "drive-file", accessToken: "access" }));
      expect(recordGoogleDriveSourceAclSnapshot).toHaveBeenCalledWith(expect.objectContaining({
        sourceVersionId: expect.stringMatching(/^sv-[a-f0-9]{64}$/),
        principals: [{ kind: "user", principalId: "drive-id", permission: "read" }],
      }));
    expect(reserveFoundationCompute).not.toHaveBeenCalled();
    expect(presignFoundationQuarantinePut).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("confirms a fresh admission only after the quarantine PUT succeeds", async () => {
    reserveFoundationIntake.mockResolvedValue({
      ok: true,
      result: {
        documentId: "fresh",
        objectKey: "fresh",
        expiresAt: "2026-09-01T00:00:00Z",
        idempotentReplay: false,
        confirmed: false,
      },
    });
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-type": "application/pdf" },
      }))
      .mockResolvedValueOnce(new Response(null, { status: 200 })) as unknown as typeof fetch;

    const outcome = await importSourceObject({
      workspaceKey: "pilot-acme01",
      userId: "11111111-1111-4111-8111-111111111111",
      connectionId: "22222222-2222-4222-8222-222222222222",
      provider: "google_drive",
      accessToken: "access",
      target: {},
      signer: { accountId: "a", bucket: "b", accessKeyId: "k", secretAccessKey: "s" },
      fetcher: withGoogleMetadata(fetcher),
    }, {
      nativeId: "drive-file",
      name: "Paper.pdf",
      revision: "1",
      mimeType: "application/pdf",
      sizeBytes: 3,
      modifiedAt: null,
      kind: "file",
    });

    expect(outcome.ok).toBe(true);
    expect(confirmFoundationIntake).toHaveBeenCalledOnce();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe("an imported PDF on an account with less than the page ceiling", () => {
  const trialRefusal = "TRIAL_PAGE_LIMIT_EXCEEDED";
  const paidRefusal = "GPU_CREDITS_REQUIRED";
  /** Refuses any hold above `pagesLeft`, as the ledger does. */
  const onLedger = (pagesLeft: number, code: string) => reserveFoundationCompute.mockImplementation(async (v) =>
    v.estimatedPages <= pagesLeft ? { ok: true, result: {} } : { ok: false, code });
  const held = () => reserveFoundationCompute.mock.calls.map(([v]) => v.estimatedPages);
  const importOnePagePdf = async () => {
    reserveFoundationIntake.mockResolvedValue({ ok: true, result: { idempotentReplay: false, confirmed: false } });
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      new Response(init?.method === "PUT" || String(input).startsWith("https://r2.example") ? null : new Uint8Array([1, 2, 3])));
    const result = await importSourceObject({ workspaceKey: "pilot-acme01", userId: "11111111-1111-4111-8111-111111111111",
      connectionId: "22222222-2222-4222-8222-222222222222", provider: "google_drive", accessToken: "access", target: {},
      signer: { accountId: "a", bucket: "b", accessKeyId: "k", secretAccessKey: "s" }, fetcher: withGoogleMetadata(fetcher as unknown as typeof fetch) },
    { nativeId: "file", name: "one-page.pdf", revision: "1", mimeType: "application/pdf", sizeBytes: 3, modifiedAt: null, kind: "file" });
    return { result, fetcher };
  };

  it("free evaluation: holds the 50 pages it has, and uploads", async () => {
    ledger.rows = { foundation_trial_policy: [{ page_limit: 50 }], foundation_compute_reservations: [] };
    onLedger(50, trialRefusal);
    expect((await importOnePagePdf()).result.ok).toBe(true);
    expect(held()).toEqual([200, 50]);
    expect(confirmFoundationIntake).toHaveBeenCalledOnce();
  });

  it("paid balance under 200 pages: holds the whole balance", async () => {
    ledger.rows = { foundation_billing_accounts: [{ credit_balance: 40 }], foundation_compute_reservations: [] };
    onLedger(10, paidRefusal);
    expect((await importOnePagePdf()).result.ok).toBe(true);
    expect(held()).toEqual([200, 10]);
  });

  it.each([
    ["a hold is in flight", { foundation_billing_accounts: [{ credit_balance: 40 }], foundation_compute_reservations: [{ reservation_id: "h", state: "reserved", expires_at: "2999-01-01T00:00:00Z", reserved_credits: 800 }] }],
    ["under one page is left", { foundation_billing_accounts: [{ credit_balance: 3 }], foundation_compute_reservations: [] }],
    ["what is left cannot be read", {}],
  ])("keeps the refusal and sends nothing when %s", async (_name, rows) => {
    ledger.rows = rows;
    onLedger(0, paidRefusal);
    const { result, fetcher } = await importOnePagePdf();
    expect(result).toEqual({ ok: false, nativeId: "file", code: paidRefusal });
    expect(held()).toEqual([200]);
    expect(presignFoundationQuarantinePut).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
  });
});
