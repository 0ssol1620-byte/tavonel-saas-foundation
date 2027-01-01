import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/derived-data-admission", () => ({
  admitsDerivedCustomerData: async () => true, derivedCustomerDataRefusal: async () => null,
  DERIVED_DATA_REFUSED: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE",
}));

const { authorize, revalidate, activeWorld, listWorlds, sourceGroups, memberRefusal, sourceAccess, pipeline } = vi.hoisted(() => ({
  authorize: vi.fn(), revalidate: vi.fn(), activeWorld: vi.fn(), listWorlds: vi.fn(),
  sourceGroups: vi.fn(), memberRefusal: vi.fn(), sourceAccess: vi.fn(), pipeline: vi.fn(),
}));
vi.mock("@/lib/developer-auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./developer-auth")>()),
  authorizeFoundationRequest: authorize, revalidateFoundationAuthorization: revalidate,
}));
vi.mock("@/lib/world-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./world-store")>()),
  getFoundationActiveWorld: activeWorld, listFoundationActiveWorlds: listWorlds,
}));
vi.mock("@/lib/member-source-scope", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./member-source-scope")>()),
  collectionSourceGroups: sourceGroups, memberSourcesRefusal: memberRefusal,
}));
vi.mock("@/lib/connector-source-access", () => ({ checkConnectorSourceAccess: sourceAccess, checkConnectorSourceAccessForViewer: sourceAccess }));
vi.mock("@/lib/customer-data-admission", () => ({ canAdmitCustomerSource: async () => true }));
vi.mock("@/lib/developer-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./developer-store")>()), uploadConnectionRefusal: async () => null,
}));
vi.mock("@/lib/self-service-trial", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./self-service-trial")>()),
  authorizeFoundationSessionProduct: async () => ({ ok: true, access: { source: "subscription" } }),
}));
vi.mock("@/lib/r2-synthetic-canary", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./r2-synthetic-canary")>()),
  readR2SignerEnv: () => ({}),
  headFoundationQuarantineObject: async () => ({ ok: true, exists: true, sizeBytes: 8, contentType: "application/pdf", etag: "e" }),
  headFoundationQuarantineSignature: async () => ({ ok: true, exists: true, bytes: new TextEncoder().encode("%PDF-1.7") }),
}));
vi.mock("@/lib/active-world-source-access", () => ({
  loadActiveWorldSourceIds: async () => ({ ok: true, documentIds: ["11111111-1111-4111-8111-111111111111"] }),
}));
vi.mock("@/lib/world-read-model", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./world-read-model")>()),
  loadWorldReadModel: async (_w: string, collectionId: string) => ({ ok: true, model: {
    world: { manifestDigest: `sha256:${collectionId.at(-1)!.repeat(64)}` }, contract: {}, freshness: {}, evidence: [], objects: [],
  } }),
}));
vi.mock("@/lib/retrieval-pipeline", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./retrieval-pipeline")>()),
  runRetrievalPipeline: pipeline,
}));

import { POST as confirmRoute } from "../app/api/uploads/confirm/route";
import { GET as listRoute } from "../app/api/v1/collections/route";
import { POST as askRoute } from "../app/api/collections/[id]/ask/route";
import { POST as searchRoute } from "../app/api/collections/[id]/search/route";
import { GET as worldRoute } from "../app/api/v1/world/[id]/route";
import { GET as lensRoute } from "../app/api/v1/world/[id]/[lens]/route";
import { GET as openapiRoute } from "../app/api/openapi/route";
import { newerVersions, readConnectorDocumentIds, supersessionText, readSourceReplacements, recordSourceReplacement, supersessionOf, type SourceReplacement } from "./source-replacement";
import { resetLocalWorkspaceOperationsForTest } from "./workspace-operation-guard";

const WORKSPACE = "pilot-replace";
const V1 = "11111111-1111-4111-8111-111111111111";
const V2 = "22222222-2222-4222-8222-222222222222";
const V3 = "33333333-3333-4333-8333-333333333333";
const USER = "44444444-4444-4444-8444-444444444444";
const OLD = `collection-${"a".repeat(32)}`;
const NEW = `collection-${"b".repeat(32)}`;
const DIGEST = (c: string) => `sha256:${c.repeat(64)}`;
const world = (collectionId: string, documentIds: string[]) => ({ collectionId, manifestDigest: DIGEST(collectionId.at(-1)!), documentIds });

// A PostgREST stand-in: the admissions the workspace holds, and the replacement table.
let table: Array<Record<string, string>> | null;
const admitted = [V1, V2, V3];
function fakeFetch(url: string | URL, init?: RequestInit) {
  const target = new URL(String(url));
  if (target.pathname.endsWith("/confirm_foundation_intake_admission")) {
    const { p_document_id: documentId } = JSON.parse(String(init!.body));
    return Response.json({ documentId, status: "confirmed", confirmedAt: "2027-01-01T00:00:00.000Z" });
  }
  if (target.pathname.endsWith("/foundation_intake_admissions")) {
    const id = target.searchParams.get("document_id")!.slice(3);
    return Response.json(admitted.includes(id) ? [{ document_id: id }] : []);
  }
  if (target.pathname.endsWith("/foundation_source_replacements")) {
    if (table === null) return new Response("{}", { status: 404 });
    if (init?.method === "POST") {
      const row = JSON.parse(String(init.body));
      if (!table.some((held) => held.document_id === row.document_id)) {
        table.push({ ...row, created_at: `2027-01-01T00:00:0${table.length}.000Z` });
      }
      return new Response(null, { status: 201 });
    }
    return Response.json([...table].reverse());
  }
  return new Response("[]", { status: 200 });
}
const record = (documentId: string, replacesDocumentId: string) =>
  recordSourceReplacement({ workspaceKey: WORKSPACE, documentId, replacesDocumentId, userId: USER });

beforeEach(() => {
  vi.clearAllMocks();
  resetLocalWorkspaceOperationsForTest();
  table = [];
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://db.tavonel.test");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "k".repeat(40));
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => fakeFetch(url, init)));
  const principal = { kind: "api-key", workspaceKey: WORKSPACE, userId: USER, scopes: [], authorizationRevision: 1, workspaceRole: "owner" };
  authorize.mockResolvedValue({ ok: true, principal });
  revalidate.mockResolvedValue({ ok: true, principal });
  sourceAccess.mockResolvedValue({ ok: true });
  memberRefusal.mockResolvedValue(null);
  sourceGroups.mockImplementation(async (_w: string, collectionId: string) => [[collectionId === OLD ? V1 : V2]]);
  listWorlds.mockResolvedValue({ ok: true, nextCursor: null, worlds: [OLD, NEW].map((collectionId) => ({
    collectionId, manifestDigest: DIGEST(collectionId.at(-1)!), revision: 1, updatedAt: "2027-01-01T00:00:00.000Z" })) });
  activeWorld.mockResolvedValue({ ok: true, world: { manifestDigest: DIGEST("a"), revision: 1, worldStateId: "state-1", candidateObjectKey: "k" } });
  pipeline.mockResolvedValue({
    ok: true,
    packet: { worldId: OLD, worldVersion: "1", retrievalProfile: "p", question: "q", items: [], heldConflicts: [], abstentionReasons: [] },
    diagnostics: { compileRunId: "run-1", retrievalProfileId: "p", rerankerApplied: false, gateRejections: [], degradations: [] },
  });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const list = async () => (await (await listRoute(new Request("https://tavonel.test/api/v1/collections"))).json()).collections;
const ask = async () => (await askRoute(new Request(`https://tavonel.test/api/collections/${OLD}/ask`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ question: "what changed?" }),
}), { params: Promise.resolve({ id: OLD }) })).json();

describe("succession", () => {
  it("inherits the first document of the chain as the logical source", async () => {
    expect(await record(V2, V1)).toEqual({ recorded: true, replacesDocumentId: V1, logicalSourceId: V1 });
    expect(await record(V3, V2)).toEqual({ recorded: true, replacesDocumentId: V2, logicalSourceId: V1 });
  });

  it("refuses a target this workspace never uploaded, itself, and a cycle", async () => {
    expect(await record(V2, "55555555-5555-4555-8555-555555555555")).toMatchObject({ recorded: false, code: "REPLACEMENT_TARGET_NOT_FOUND" });
    expect(await record(V2, V2)).toMatchObject({ recorded: false, code: "REPLACEMENT_TARGET_INVALID" });
    await record(V2, V1);
    expect(await record(V1, V2)).toMatchObject({ recorded: false, code: "REPLACEMENT_TARGET_INVALID" });
  });

  it("reads and writes nothing, without failing, before the migration is applied", async () => {
    table = null;
    expect(await record(V2, V1)).toEqual({ recorded: false, code: "REPLACEMENT_NOT_RECORDED" });
    expect(await readSourceReplacements(WORKSPACE)).toEqual([]);
    expect((await list()).every((row: object) => !("freshnessWarning" in row) && !("supersededBy" in row))).toBe(true);
    expect(await ask()).not.toHaveProperty("freshnessWarning");
  });
});

describe("upload confirmation", () => {
  const confirm = async (extra: object) => (await confirmRoute(new Request("https://tavonel.test/api/uploads/confirm", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ documentId: V2, ...extra }),
  }))).json();

  it("records the stated replacement, which the old World then reports", async () => {
    expect(await confirm({ replacesDocumentId: V1 })).toMatchObject({ code: "UPLOAD_CONFIRMED", replacement: { recorded: true, logicalSourceId: V1 } });
    expect((await list())[0]).toMatchObject({ supersededBy: { collectionId: NEW } });
  });

  it("answers as before without the field, and still confirms when the link is refused", async () => {
    expect(await confirm({})).not.toHaveProperty("replacement");
    memberRefusal.mockResolvedValue({ code: "DENIED", status: 403 });
    expect(await confirm({ replacesDocumentId: V1 })).toMatchObject({ code: "UPLOAD_CONFIRMED", replacement: { recorded: false } });
    expect(table).toEqual([]);
  });
});

describe("judgment", () => {
  const rows: SourceReplacement[] = [
    { documentId: V2, replacesDocumentId: V1, logicalSourceId: V1, createdAt: "1" },
    { documentId: V3, replacesDocumentId: V2, logicalSourceId: V1, createdAt: "2" },
  ];
  it("marks older versions only, and not a World that already holds the newest", () => {
    expect(newerVersions(rows, [V1])).toEqual([V2, V3]);
    expect(newerVersions(rows, [V2])).toEqual([V3]);
    expect(newerVersions(rows, [V3])).toEqual([]);
    expect(newerVersions(rows, [V1, V3])).toEqual([]);
  });
  it("names the World holding the latest version, else warns that it is only uploaded", () => {
    const old = world(OLD, [V1]);
    expect(supersessionOf(rows, old, [old, world(NEW, [V3])]).supersededBy?.collectionId).toBe(NEW);
    expect(supersessionOf(rows, old, [old]).freshnessWarning?.code).toBe("NEWER_SOURCE_VERSION_UPLOADED");
    expect(supersessionOf(rows, world(NEW, [V3]), [old])).toEqual({});
  });
});

describe("list_worlds and ask_world", () => {
  it("say nothing until a replacement is recorded", async () => {
    expect((await list())[0]).not.toHaveProperty("freshnessWarning");
    expect(await ask()).not.toHaveProperty("freshnessWarning");
    expect(sourceGroups).not.toHaveBeenCalled();
  });

  it("warn on the old World and name its successor", async () => {
    await record(V2, V1);
    const [old, fresh] = await list();
    expect(old).toMatchObject({ collectionId: OLD, supersededBy: { collectionId: NEW }, freshnessWarning: { code: "SOURCE_SUPERSEDED" } });
    expect(fresh).not.toHaveProperty("freshnessWarning");
    expect(await ask()).toMatchObject({ code: "ANSWER_ABSTAINED", supersededBy: { collectionId: NEW }, freshnessWarning: { code: "SOURCE_SUPERSEDED" } });
  });

  it("warn before the new version has a World", async () => {
    await record(V2, V1);
    listWorlds.mockResolvedValue({ ok: true, nextCursor: null, worlds: [{ collectionId: OLD, manifestDigest: DIGEST("a"), revision: 1, updatedAt: "x" }] });
    const [old] = await list();
    expect(old.freshnessWarning.code).toBe("NEWER_SOURCE_VERSION_UPLOADED");
    expect(old).not.toHaveProperty("supersededBy");
  });

  it("tell a member nothing about a newer upload outside their scope", async () => {
    await record(V2, V1);
    memberRefusal.mockImplementation(async (_viewer: unknown, ids: string[]) => ids.includes(V2) ? { code: "DENIED", status: 403 } : null);
    expect(await ask()).not.toHaveProperty("freshnessWarning");
  });

  it("warn without naming a successor the viewer cannot read", async () => {
    await record(V2, V1);
    sourceAccess.mockImplementation(async (_w: string, ids: string[]) => ({ ok: !ids.includes(V2), code: "CONNECTOR_SOURCE_ACCESS_DENIED" }));
    const answer = await ask();
    expect(answer.freshnessWarning.code).toBe("NEWER_SOURCE_VERSION_UPLOADED");
    expect(answer).not.toHaveProperty("supersededBy");
  });
});

describe("search_world, get_world and the evidence lens", () => {
  const params = { params: Promise.resolve({ id: OLD }) };
  const search = async () => (await searchRoute(new Request(`https://tavonel.test/api/collections/${OLD}/search`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ query: "what changed?" }),
  }), params)).json();
  const getWorld = async () => (await worldRoute(new Request(`https://tavonel.test/api/v1/world/${OLD}`), params)).json();
  const lens = async (name: string) => (await lensRoute(new Request(`https://tavonel.test/api/v1/world/${OLD}/${name}`),
    { params: Promise.resolve({ id: OLD, lens: name }) })).json();

  it("add no key until a replacement is recorded", async () => {
    for (const body of [await search(), await getWorld(), await lens("evidence")]) {
      expect(body.code).toMatch(/^(OK|SEARCH_EMPTY)$/);
      expect(body).not.toHaveProperty("freshnessWarning");
      expect(body).not.toHaveProperty("supersededBy");
    }
  });

  it("warn on the old World and name its successor", async () => {
    await record(V2, V1);
    const expected = { supersededBy: { collectionId: NEW }, freshnessWarning: { code: "SOURCE_SUPERSEDED" } };
    expect(await search()).toMatchObject(expected);
    expect(await getWorld()).toMatchObject(expected);
    expect(await lens("evidence")).toMatchObject(expected);
    // Only the lens fetch and get_evidence read.
    expect(await lens("objects")).not.toHaveProperty("freshnessWarning");
  });

  it("says it in a sentence that names the newer World, and nothing otherwise", () => {
    expect(supersessionText({ code: "SEARCH_EMPTY" })).toBeNull();
    expect(supersessionText({ supersededBy: { collectionId: NEW, manifestDigest: DIGEST("b") }, freshnessWarning: { code: "SOURCE_SUPERSEDED", message: "Old." } }))
      .toBe(`Freshness warning (SOURCE_SUPERSEDED): Old. Newer World: ${NEW} (${DIGEST("b")}).`);
  });
});

describe("connector documents", () => {
  const answer = (rows: Record<string, unknown[] | number>) => vi.mocked(fetch).mockImplementation(async (url) => {
    const target = new URL(String(url));
    const held = rows[target.pathname.split("/").at(-1)!] ?? [];
    expect(target.searchParams.get("workspace_key")).toBe(`eq.${WORKSPACE}`);
    return typeof held === "number" ? new Response("{}", { status: held }) : Response.json(held);
  });

  it("are those either connector table holds, of the ids asked about", async () => {
    answer({ connector_document_bindings: [{ document_id: V1 }], foundation_connection_source_versions: [{ document_id: V3 }] });
    expect(await readConnectorDocumentIds(WORKSPACE, [V1, V2, V3, "doc-local-1"])).toEqual([V1, V3]);
    expect(vi.mocked(fetch).mock.calls.every(([url]) => !String(url).includes("doc-local-1"))).toBe(true);
  });

  it("reads a long listing in bounded requests, and flags nothing when a read fails", async () => {
    answer({ connector_document_bindings: 503, foundation_connection_source_versions: 404 });
    const many = Array.from({ length: 301 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    expect(await readConnectorDocumentIds(WORKSPACE, many)).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(6);
  });
});

describe("OpenAPI", () => {
  it("documents the optional replacesDocumentId and its outcome on the confirmation", async () => {
    const contract = await (await openapiRoute(new Request("https://tavonel.test/openapi.json"))).json();
    const post = contract.paths["/uploads/confirm"].post;
    const body = post.requestBody.content["application/json"].schema;
    expect(body.properties.replacesDocumentId).toMatchObject({ type: "string", format: "uuid" });
    expect(body.required).not.toContain("replacesDocumentId");
    expect(post.responses["200"].content["application/json"].schema.properties.replacement.properties.code.enum).toHaveLength(3);
  });
});
