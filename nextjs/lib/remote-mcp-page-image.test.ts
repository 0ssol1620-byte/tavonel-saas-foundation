import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
  The page image of an evidence card, through POST /api/mcp: what is rendered, for whom, and that every
  refusal or failure leaves the card without an image. Auth, the World read, source access and storage are
  stand-ins (their rules are tested with them); the rendering is real. How a host draws it is not proved here.
*/

const A = "pilot-alpha";
const WORLD = `collection-${"a".repeat(32)}`;
const DIGEST = `sha256:${"2".repeat(64)}`;
const VERSION = "9".repeat(64);
const DOCUMENT = "11111111-1111-4111-8111-111111111111";
const KEY = `immutable/${A}/${A}/${DOCUMENT}/${VERSION}/sanitized.pdf`;

type Json = Record<string, unknown>;
const m = vi.hoisted(() => ({
  authenticateKey: vi.fn(), worldGrant: vi.fn(), sourceAccess: vi.fn(), listObjects: vi.fn(), getPdf: vi.fn(), loadModel: vi.fn(), evidence: [] as unknown[],
}));

vi.mock("@/lib/operations-alert-triggers", async (importOriginal) => ({ ...(await importOriginal<typeof import("./operations-alert-triggers")>()), recordMcpToolCall: async () => null }));
vi.mock("@/lib/operations-e2e-timing", async (importOriginal) => ({ ...(await importOriginal<typeof import("./operations-e2e-timing")>()), recordFirstMcpAnswerTiming: async () => "not_recorded" }));
vi.mock("@/lib/developer-store", async (importOriginal) => ({ ...(await importOriginal<typeof import("./developer-store")>()), authenticateDeveloperApiKey: m.authenticateKey, consumeDeveloperApiRateLimit: async () => ({ ok: true }) }));
vi.mock("@/lib/developer-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./developer-auth")>()),
  authorizeFoundationRequest: async () => ({ ok: true, principal: { kind: "api-key", workspaceKey: A, userId: "u-1", workspaceRole: "owner", scopes: ["worlds:read"], authorizationRevision: 1 } }),
}));
vi.mock("@/lib/remote-mcp-world-grants", async (importOriginal) => ({ ...(await importOriginal<typeof import("./remote-mcp-world-grants")>()), readWorldGrant: m.worldGrant }));
vi.mock("@/lib/connector-source-access", async (importOriginal) => ({ ...(await importOriginal<typeof import("./connector-source-access")>()), checkConnectorSourceAccessForViewer: m.sourceAccess }));
vi.mock("@/lib/world-read-model", async (importOriginal) => ({ ...(await importOriginal<typeof import("./world-read-model")>()), loadWorldReadModel: m.loadModel }));
vi.mock("@/lib/r2-synthetic-canary", async (importOriginal) => ({ ...(await importOriginal<typeof import("./r2-synthetic-canary")>()), readR2SignerEnv: () => ({ bucket: "b" }) }));
vi.mock("@/lib/r2-objects", async (importOriginal) => ({ ...(await importOriginal<typeof import("./r2-objects")>()), listImmutableWorkspaceObjects: m.listObjects, getWorkspaceSanitizedPdf: m.getPdf }));
vi.mock("../app/api/v1/world/[id]/[lens]/route", () => ({
  GET: async () => Response.json({ code: "OK", world: { manifestDigest: `sha256:${"2".repeat(64)}` }, evidence: m.evidence }),
}));

import { POST as mcp } from "../app/api/mcp/route";
import { PREVIEW_MAX_IMAGE_BASE64_BYTES, renderPagePreviews } from "./ask-vision-pages";
import { EVIDENCE_CARD_HTML } from "./remote-mcp-ui-html";
import { resetLocalWorkspaceOperationsForTest } from "./workspace-operation-guard";

/** A PDF of `pages` US Letter pages, each with one filled square. */
function pdfOf(pages: number): Uint8Array {
  const objects = ["<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Count ${pages} /Kids [${Array.from({ length: pages }, (_, i) => `${3 + i * 2} 0 R`).join(" ")}] >>`];
  for (let i = 0; i < pages; i += 1) {
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + i * 2} 0 R >>`, "<< /Length 18 >>\nstream\n0 0 100 100 re f\n\nendstream");
  }
  let body = "%PDF-1.7\n";
  const offsets = objects.map((object, index) => { const at = body.length; body += `${index + 1} 0 obj\n${object}\nendobj\n`; return at; });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((at) => `${String(at).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(body));
}

const row = (id: string, page: number, extra: Json = {}) => ({ id, sourceId: DOCUMENT, sourceVersionId: VERSION, page, bbox: [100, 200, 900, 260], blockId: "b", excerpt: "Total revenue was $1.2B.", authority: "primary", digest: `sha256:${VERSION}`, ...extra });

async function evidence() {
  const response = await mcp(new Request("https://tavonel.test/api/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer tvnl_live_a" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_evidence", arguments: { collectionId: WORLD } } }),
  }));
  const result = ((await response.json()) as { result: { isError: boolean; content: unknown; structuredContent?: unknown; _meta: Record<string, Json> } }).result;
  return { result, card: result._meta["tavonel.com/card"] as Json & { items: Json[]; images?: Array<{ sourceVersionId: string; page: number; dataUrl: string }> } };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetLocalWorkspaceOperationsForTest();
  vi.stubEnv("TAVONEL_REMOTE_MCP_ENABLED", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_SIGNING_SECRET", "remote-mcp-unit-test-sealing-secret-value");
  vi.stubEnv("TAVONEL_REMOTE_MCP_COHORT", A);
  vi.stubEnv("TAVONEL_REMOTE_MCP_UI", "true");
  vi.stubEnv("TAVONEL_REMOTE_MCP_UI_PAGE_IMAGES", "true");
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  m.authenticateKey.mockResolvedValue({ ok: true, principal: { kind: "api-key", keyId: "key-a", workspaceKey: A, userId: "u-1", scopes: ["worlds:read", "collections:read"], authorizationRevision: 1 } });
  m.evidence = [row("ev_1:c1", 1), row("ev_2:c1", 1), row("ev_3:c1", 2), row("ev_4:c1", 3)];
  m.loadModel.mockImplementation(async () => ({ ok: true, model: { world: { manifestDigest: DIGEST }, evidence: m.evidence } }));
  m.sourceAccess.mockResolvedValue({ ok: true });
  m.listObjects.mockResolvedValue({ ok: true, objects: [{ key: KEY, size: 1000 }] });
  m.getPdf.mockResolvedValue({ ok: true, bytes: pdfOf(3) });
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("page images on the evidence card", () => {
  it("draws the first two cited pages once each, as JPEG data URLs under the cap", async () => {
    const { result, card } = await evidence();
    expect(card.images!.map((image) => [image.sourceVersionId, image.page])).toEqual([[VERSION, 1], [VERSION, 2]]);
    for (const image of card.images!) {
      expect(image.dataUrl).toMatch(/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+=*$/);
      expect(image.dataUrl.length).toBeLessThanOrEqual(PREVIEW_MAX_IMAGE_BASE64_BYTES + 23);
    }
    expect(m.getPdf).toHaveBeenCalledTimes(1);
    expect(m.getPdf).toHaveBeenCalledWith(expect.anything(), A, KEY);
    expect(m.sourceAccess).toHaveBeenCalledTimes(2);
    expect(JSON.stringify([result.content, result.structuredContent])).not.toContain("data:image");
  }, 30_000);

  it.each(["", "TRUE", "1", "false"])("reads no source when the flag is %j", async (value) => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_UI_PAGE_IMAGES", value);
    const { card } = await evidence();
    expect(card.images).toBeUndefined();
    expect(card.items).toHaveLength(4);
    expect(m.listObjects).not.toHaveBeenCalled();
    expect(m.getPdf).not.toHaveBeenCalled();
  });

  it.each([
    ["the source access is refused", () => m.sourceAccess.mockResolvedValue({ ok: false, code: "CONNECTOR_SOURCE_ACCESS_DENIED" })],
    ["access is revoked while rendering", () => m.sourceAccess.mockResolvedValueOnce({ ok: true }).mockResolvedValue({ ok: false, code: "CONNECTOR_SOURCE_ACCESS_DENIED" })],
    ["the World read is refused", () => m.loadModel.mockResolvedValue({ ok: false, code: "CONNECTOR_SOURCE_ACCESS_DENIED", status: 403 })],
    ["there is no sanitized PDF", () => m.listObjects.mockResolvedValue({ ok: true, objects: [] })],
    ["the PDF cannot be read", () => m.getPdf.mockResolvedValue({ ok: false, code: "SOURCE_DIGEST_MISMATCH" })],
    ["the bytes are not a PDF", () => m.getPdf.mockResolvedValue({ ok: true, bytes: new Uint8Array([1, 2, 3]) })],
    ["storage throws", () => m.listObjects.mockRejectedValue(new Error(KEY))],
  ])("keeps the card, without an image, when %s", async (_name, arrange) => {
    arrange();
    const { result, card } = await evidence();
    expect(result.isError).toBe(false);
    expect(card.items).toHaveLength(4);
    expect(card.images).toBeUndefined();
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(KEY);
  }, 30_000);

  it("renders nothing for a World outside the key's grant", async () => {
    vi.stubEnv("TAVONEL_REMOTE_MCP_WORLD_GRANTS", "true");
    m.worldGrant.mockResolvedValue({ ok: true, state: "active", grant: { worldIds: [`collection-${"c".repeat(32)}`], expiresAt: "2027-01-01T00:00:00.000Z", grantRevision: 1 } });
    m.loadModel.mockImplementation(async (_workspace: string, id: string) => (id === WORLD ? { ok: true, model: { world: { manifestDigest: DIGEST }, evidence: m.evidence } } : { ok: false, code: "NOT_FOUND", status: 404 }));
    const { card } = await evidence();
    expect(card.images).toBeUndefined();
    expect(m.loadModel.mock.calls.map((call) => call[1])).not.toContain(WORLD);
    expect(m.getPdf).not.toHaveBeenCalled();
  });

  it("returns null for a page the PDF does not have", async () => {
    const [first, missing] = await renderPagePreviews(pdfOf(1), [1, 2]);
    expect(first).toBeTruthy();
    expect(missing).toBeNull();
  }, 30_000);

  it("draws only a JPEG data URL, and captions the schematic and the image differently", () => {
    expect(EVIDENCE_CARD_HTML).toContain("^data:image\\/jpeg;base64,");
    expect(EVIDENCE_CARD_HTML).toContain("Actual page image with highlighted citation region.");
    expect(EVIDENCE_CARD_HTML).toContain("it is not a page image.");
  });
});
