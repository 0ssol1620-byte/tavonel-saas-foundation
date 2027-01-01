import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
  The native text gate is mocked on for this file. It is off in the product, so this is the only
  place the gated listing, reading and intake paths run; each also has its gate-off case.
*/
vi.mock("../../shared/nativeTextInputs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../shared/nativeTextInputs")>()),
  NATIVE_TEXT_INPUTS_LIVE: true,
}));

const mocks = vi.hoisted(() => ({
  listObjects: vi.fn(),
  getPdf: vi.fn(),
  getText: vi.fn(),
  sourceAccess: vi.fn(),
  presign: vi.fn(),
  reserveIntake: vi.fn(),
}));
const workspaceId = "pilot-969dc192daa24119";
const userId = "969dc192-daa2-4119-a5d9-9a7621f171a1";

vi.mock("@/lib/workspace-operation-guard", () => ({
  acquireWorkspaceOperation: async () => ({ ok: true, replay: false, release: async () => undefined }),
}));
vi.mock("@/lib/connector-source-access", () => ({ checkConnectorSourceAccessForViewer: mocks.sourceAccess }));
vi.mock("@/lib/foundation-pilot", () => ({
  getRequestUser: async () => ({ id: userId }),
  foundationPilotAccess: () => ({ membership: { workspaceId } }),
}));
vi.mock("@/lib/billing-product-access", () => ({ authorizeFoundationProduct: async () => ({ ok: true }) }));
vi.mock("@/lib/r2-objects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./r2-objects")>()),
  listImmutableWorkspaceObjects: mocks.listObjects,
  getWorkspaceSanitizedPdf: mocks.getPdf,
  getWorkspaceSanitizedText: mocks.getText,
}));
vi.mock("@/lib/r2-synthetic-canary", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./r2-synthetic-canary")>()),
  readR2SignerEnv: () => ({ accountId: "account", bucket: "tavonel-foundation-pilot", accessKeyId: "key", secretAccessKey: "secret" }),
  headFoundationQuarantineObject: vi.fn(),
}));
vi.mock("@/lib/developer-auth", () => ({
  authorizeFoundationRequest: async () => ({ ok: true, principal: {
    kind: "session", workspaceKey: workspaceId, userId, authorizationRevision: 1, accessSource: "subscription", workspaceRole: "owner",
  } }),
}));
vi.mock("@/lib/activation-policy", () => ({ activationPolicy: { customerIntake: { enabled: true, reason: "open" } } }));
vi.mock("@/lib/customer-data-admission", () => ({ canAdmitCustomerSource: async () => true }));
vi.mock("@/lib/developer-store", () => ({ uploadConnectionRefusal: async () => null }));
vi.mock("@/lib/intake-admission", () => ({ reserveFoundationIntake: mocks.reserveIntake, releaseFoundationIntake: vi.fn() }));
vi.mock("@/lib/r2-presign", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./r2-presign")>()),
  presignFoundationQuarantinePut: mocks.presign,
}));

import { exceedsNativeTextCeiling, validateQualifiedDocumentInput } from "../../shared/qualifiedDocumentInputs";
import { GET as sourceGet } from "../app/api/documents/[id]/source/route";
import { POST as capabilityPost } from "../app/api/uploads/capability/route";
import { groupImmutableDocuments, parseSanitizedTextKey } from "./immutable-keys";
import { FOUNDATION_R2_BUCKET } from "./r2-synthetic-canary";
import { quoteIntakeFile } from "./usage-pricing";

const documentId = "doc-text-1";
const bytes = new TextEncoder().encode("# title\nbody\n");
const version = createHash("sha256").update(bytes).digest("hex");
const prefix = `immutable/${workspaceId}/${workspaceId}/${documentId}/${version}`;
const textKey = `${prefix}/sanitized.utf8`;
const objects = () => [
  { key: textKey, size: bytes.byteLength, lastModified: "2026-12-30T00:00:00.000Z" },
  { key: `${prefix}/text-manifest.json`, size: 10 },
  { key: `${prefix}/cdr-receipt.json`, size: 10 },
];
const FIVE_MIB = 5 * 1024 * 1024;

beforeEach(() => {
  mocks.listObjects.mockReset().mockResolvedValue({ ok: true, objects: objects() });
  mocks.getPdf.mockReset();
  mocks.getText.mockReset().mockResolvedValue({ ok: true, bytes });
  mocks.sourceAccess.mockReset().mockResolvedValue({ ok: true });
  mocks.presign.mockReset();
  mocks.reserveIntake.mockReset();
});
afterEach(() => vi.unstubAllGlobals());

describe("native text intake ceiling", () => {
  it.each(["text/markdown", "text/x-markdown", "text/plain", "text/csv", "application/json"])("holds %s to 5 MiB", (mime) => {
    expect(exceedsNativeTextCeiling(mime, FIVE_MIB)).toBe(false);
    expect(exceedsNativeTextCeiling(mime, FIVE_MIB + 1)).toBe(true);
    expect(exceedsNativeTextCeiling(mime, FIVE_MIB + 1, { nativeTextLive: false })).toBe(false);
  });

  it("leaves other types to the processing ceiling", () => {
    expect(exceedsNativeTextCeiling("application/pdf", FIVE_MIB + 1)).toBe(false);
    expect(quoteIntakeFile({ bytes: FIVE_MIB + 1, mimeType: "text/plain", claimedPages: null, claimedBasis: null }))
      .toEqual({ ok: false, code: "SOURCE_EXCEEDS_PROCESSING_CEILING" });
  });

  it.each([
    ["rows.jsonl", "application/jsonl"],
    ["rows.jsonl", "application/x-ndjson"],
    ["rows.jsonl", "application/x-jsonlines"],
    ["rows.jsonl", "application/json"],
    ["rows.jsonl", "text/plain"],
    ["rows.jsonl", ""],
  ])("refuses %s declared as '%s' before any byte moves", (originalFilename, declaredMimeType) => {
    expect(validateQualifiedDocumentInput({ originalFilename, declaredMimeType })).toMatchObject({ valid: false });
  });

  it("refuses an oversized text source at the capability route with no admission and no URL", async () => {
    const body = JSON.stringify({ requestedBytes: FIVE_MIB + 1, originalFilename: "a.md", declaredMimeType: "text/markdown" });
    const response = await capabilityPost(new Request("https://tavonel.com/api/uploads/capability", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(body.length) },
      body,
    }));
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ code: "SOURCE_EXCEEDS_PROCESSING_CEILING", maxBytes: FIVE_MIB });
    expect(mocks.reserveIntake).not.toHaveBeenCalled();
    expect(mocks.presign).not.toHaveBeenCalled();
  });
});

describe("native text listing", () => {
  it("lists a complete text version apart from the PDF fields", () => {
    expect(groupImmutableDocuments(workspaceId, objects())).toEqual([expect.objectContaining({
      documentId, versionKey: version, sanitizedKey: null, hasOcrJson: false, processingState: "sanitized",
      nativeText: { key: textKey, size: bytes.byteLength }, sanitizedObservedAt: "2026-12-30T00:00:00.000Z",
    })]);
  });

  it("offers no text with the gate off", () => {
    expect(groupImmutableDocuments(workspaceId, objects(), { nativeTextLive: false }).some((item) => item.nativeText)).toBe(false);
  });

  it.each([0, 1, 2])("offers no text when object %i of the three is missing", (missing) => {
    const listed = groupImmutableDocuments(workspaceId, objects().filter((_, index) => index !== missing));
    expect(listed.some((item) => item.nativeText)).toBe(false);
  });

  it("offers no text that is oversized, or that shares its version with a PDF", () => {
    const [text, ...rest] = objects();
    expect(groupImmutableDocuments(workspaceId, [{ ...text!, size: FIVE_MIB + 1 }, ...rest]).some((item) => item.nativeText)).toBe(false);
    expect(groupImmutableDocuments(workspaceId, [...objects(), { key: `${prefix}/sanitized.pdf`, size: 1 }])
      .some((item) => item.nativeText)).toBe(false);
  });

  it("parses only the exact key shape in the caller's workspace", () => {
    expect(parseSanitizedTextKey(workspaceId, textKey)).toEqual({ documentId, versionKey: version });
    expect(parseSanitizedTextKey("pilot-other", textKey)).toBeNull();
    expect(parseSanitizedTextKey(workspaceId, `${prefix}/nested/sanitized.utf8`)).toBeNull();
    expect(parseSanitizedTextKey(workspaceId, textKey.replace(version, version.slice(0, 32)))).toBeNull();
  });
});

describe("reading a sanitized.utf8", () => {
  const env = { accountId: "account", bucket: FOUNDATION_R2_BUCKET, accessKeyId: "key", secretAccessKey: "secret" };
  const inputSha256 = `sha256:${"c".repeat(64)}`;
  const manifest = { schema: "tavonel.sanitized_text.v1", sha256: `sha256:${version}`, byteLength: bytes.byteLength, sourceSha256: inputSha256 };
  // Every field the CDR worker's storeSanitizedText writes (foundation-cdr-worker/src/sanitize.ts).
  const receipt = {
    schemaVersion: "tavonel.cdr_receipt.v2", status: "clean", sourceKey: `quarantine/${workspaceId}/${documentId}/source`,
    immutableKey: textKey, inputSha256, outputSha256: `sha256:${version}`, provider: "cloud-run-cdr",
    targetSha256: `sha256:${"e".repeat(64)}`, requestId: "request-0000000000000001",
    occurredAt: "2026-12-30T00:00:00.000Z", candidatePromotion: false,
  };

  async function read(overrides: { text?: Uint8Array; manifest?: unknown; receipt?: unknown } = {}, key = textKey) {
    const fetched = vi.fn(async (url: string | URL | Request) => {
      const path = new URL(String(url)).pathname;
      if (path.endsWith("/sanitized.utf8")) return new Response(new Uint8Array(overrides.text ?? bytes));
      const value = path.endsWith("/text-manifest.json") ? ("manifest" in overrides ? overrides.manifest : manifest)
        : ("receipt" in overrides ? overrides.receipt : receipt);
      return value === undefined ? new Response(null, { status: 404 }) : Response.json(value);
    });
    vi.stubGlobal("fetch", fetched);
    const actual = await vi.importActual<typeof import("./r2-objects")>("./r2-objects");
    return { result: await actual.getWorkspaceSanitizedText(env, workspaceId, key), fetched };
  }

  it("returns bytes that the name, the manifest and the receipt agree on", async () => {
    const { result } = await read();
    expect(result).toEqual({ ok: true, bytes });
  });

  it.each([
    ["changed bytes", { text: new TextEncoder().encode("other") }, "SOURCE_DIGEST_MISMATCH"],
    ["no manifest", { manifest: undefined }, "NOT_FOUND"],
    ["no receipt", { receipt: undefined }, "NOT_FOUND"],
    ["a manifest for other bytes", { manifest: { ...manifest, byteLength: 1 } }, "TEXT_EVIDENCE_MISMATCH"],
    ["a receipt that is not clean", { receipt: { ...receipt, status: "rejected" } }, "TEXT_EVIDENCE_MISMATCH"],
    ["another document's receipt", { receipt: { ...receipt, sourceKey: `quarantine/${workspaceId}/other/source` } }, "TEXT_EVIDENCE_MISMATCH"],
    ["another source digest", { receipt: { ...receipt, inputSha256: `sha256:${"d".repeat(64)}` } }, "TEXT_EVIDENCE_MISMATCH"],
    ["a v1 receipt", { receipt: { ...receipt, schemaVersion: "tavonel.cdr_receipt.v1" } }, "TEXT_EVIDENCE_MISMATCH"],
    ["an unknown receipt version", { receipt: { ...receipt, schemaVersion: "tavonel.cdr_receipt.v3" } }, "TEXT_EVIDENCE_MISMATCH"],
    ...["schemaVersion", "status", "sourceKey", "immutableKey", "inputSha256", "outputSha256", "provider", "targetSha256"]
      .map((field) => [`a receipt without ${field}`, { receipt: { ...receipt, [field]: undefined } as unknown }, "TEXT_EVIDENCE_MISMATCH"] as [string, { receipt: unknown }, string]),
  ])("refuses %s", async (_name, overrides, code) => {
    const { result } = await read(overrides);
    expect(result).toEqual({ ok: false, code });
  });

  it("never fetches a key outside the workspace", async () => {
    const { result, fetched } = await read({}, textKey.replaceAll(workspaceId, "pilot-other"));
    expect(result).toEqual({ ok: false, code: "KEY_NOT_QUALIFIED" });
    expect(fetched).not.toHaveBeenCalled();
  });
});

describe("the document source route for a text source", () => {
  const url = `https://tavonel.com/api/documents/${documentId}/source?version=${version}`;
  const call = (suffix = "") => sourceGet(new Request(url + suffix), { params: Promise.resolve({ id: documentId }) });

  it("names a text read URL, then serves plain text", async () => {
    await expect((await call()).json()).resolves.toMatchObject({
      format: "text", readUrl: `/api/documents/${documentId}/source?version=${version}&format=text`,
    });
    const response = await call("&format=text");
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    expect(mocks.getText).toHaveBeenCalledWith(expect.any(Object), workspaceId, textKey);
    expect(mocks.getPdf).not.toHaveBeenCalled();
  });

  it("reads nothing when the source is not accessible", async () => {
    mocks.sourceAccess.mockResolvedValue({ ok: false, code: "CONNECTOR_SOURCE_ACCESS_DENIED" });
    expect((await call("&format=text")).status).toBe(403);
    expect(mocks.getText).not.toHaveBeenCalled();
  });
});
