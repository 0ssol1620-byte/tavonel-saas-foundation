import { afterEach, describe, expect, it, vi } from "vitest";
import { registerClient, sha256 } from "./remote-mcp";
import type { checkConnectorSourceAccessForViewer } from "./connector-source-access";
import { WORKFLOW_SCOPES, WORKFLOW_SOURCE_SCOPES, WORKFLOW_WRITE_SCOPES, isWorkflowScope, workflowScopesFor, workflowSourcesEnabled } from "./workflow-mcp";
import { checkWorkflowAuthorizationRequest, workflowResourceMetadata } from "./workflow-mcp-oauth";
import { workflowAuthorizationServerMetadata } from "./workflow-mcp-issuer";
import { createSourceCatalog } from "./workflow-mcp-sources";
import { createViewerAccessPort } from "./workflow-mcp-sources-tools";
import { EFFECT_TOOLS, rateClassOf } from "./workflow-mcp-ratelimit";
import { KEY, ORIGIN, USER, WS, principal } from "./workflow-mcp-testkit";

/*
  W35-55: the pieces around the two tools -- the flag and what it offers, the consent screen's scopes, the access check's
  bisection, the source list's page query and the rate class.
*/

afterEach(() => vi.unstubAllEnvs());

const OFF = { TAVONEL_WORKFLOW_MCP_ENABLED: "true", TAVONEL_WORKFLOW_MCP_COHORT: WS };
const ON = { ...OFF, TAVONEL_WORKFLOW_MCP_SOURCES_ENABLED: "true" };
const SOURCE = ["source:classify", "source:scan"];

describe("the flag and what it offers", () => {
  it("is on only for the exact string true", () => {
    expect(workflowSourcesEnabled(ON)).toBe(true);
    for (const value of [undefined, "", "1", "TRUE", "yes", " true"]) expect(workflowSourcesEnabled({ TAVONEL_WORKFLOW_MCP_SOURCES_ENABLED: value })).toBe(false);
  });

  it("offers five scopes without it and seven with it, and the source scopes are write scopes either way", () => {
    expect(workflowScopesFor(OFF)).toEqual(WORKFLOW_SCOPES);
    expect([...workflowScopesFor(ON)]).toEqual([...WORKFLOW_SCOPES, ...WORKFLOW_SOURCE_SCOPES].sort());
    expect(workflowScopesFor(ON)).toHaveLength(7);
    for (const scope of SOURCE) expect(WORKFLOW_WRITE_SCOPES).toContain(scope);
    // A token already issued is read as it was, whatever the flag says today.
    for (const scope of SOURCE) expect(isWorkflowScope(scope)).toBe(true);
    expect(isWorkflowScope("source:write")).toBe(false);
  });

  it("is what the two metadata documents list", () => {
    expect(workflowResourceMetadata(ORIGIN, OFF).scopes_supported).toEqual([...WORKFLOW_SCOPES]);
    expect(workflowResourceMetadata(ORIGIN, ON).scopes_supported).toEqual([...workflowScopesFor(ON)]);
    vi.stubEnv("TAVONEL_WORKFLOW_MCP_SOURCES_ENABLED", "");
    expect(workflowAuthorizationServerMetadata(ORIGIN).scopes_supported).toEqual([...WORKFLOW_SCOPES]);
    vi.stubEnv("TAVONEL_WORKFLOW_MCP_SOURCES_ENABLED", "true");
    expect(workflowAuthorizationServerMetadata(ORIGIN).scopes_supported).toEqual([...workflowScopesFor(ON)]);
  });
});

describe("the consent screen", () => {
  const REDIRECT = "https://client.example/callback";
  const clientId = (registerClient({ redirect_uris: [REDIRECT], client_name: "Test host" }, KEY, Date.parse("2026-11-30T00:00:00.000Z")) as { ok: true; registration: { client_id: string } }).registration.client_id;
  const params = (scope: string) => ({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: sha256("v".repeat(64)), code_challenge_method: "S256", state: "st", resource: `${ORIGIN}/api/mcp-workflow`, scope });

  it("refuses the source scopes while the flag is off and offers them as write scopes while it is on", () => {
    expect(checkWorkflowAuthorizationRequest(params("job:read source:scan"), KEY, ORIGIN, OFF)).toMatchObject({ ok: false, error: "invalid_scope" });
    expect(checkWorkflowAuthorizationRequest(params("source:classify"), KEY, ORIGIN, OFF)).toMatchObject({ ok: false, error: "invalid_scope" });
    const on = checkWorkflowAuthorizationRequest(params("job:read source:scan source:classify"), KEY, ORIGIN, ON);
    expect(on).toMatchObject({ ok: true, view: { scopes: ["job:read", "source:classify", "source:scan"], writeScopes: ["source:classify", "source:scan"] } });
    expect(checkWorkflowAuthorizationRequest(params("job:read workflow:plan"), KEY, ORIGIN, OFF)).toMatchObject({ ok: true, view: { writeScopes: [] } });
  });
});

describe("the access check", () => {
  type Verdict = Awaited<ReturnType<typeof checkConnectorSourceAccessForViewer>>;
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `${i.toString(16).padStart(8, "0")}-aaaa-4aaa-8aaa-${i.toString(16).padStart(12, "0")}`);
  const checker = (denied: Set<string>, over?: (ids: string[]) => Verdict | undefined) => {
    const calls: string[][] = [];
    const check = (async (_ws: string, documentIds: string[], _user: string) => {
      calls.push([...documentIds]);
      return over?.(documentIds) ?? (documentIds.some((id) => denied.has(id)) ? { ok: false, code: "CONNECTOR_SOURCE_ACCESS_DENIED" } : { ok: true });
    }) as unknown as typeof checkConnectorSourceAccessForViewer;
    return { check, calls };
  };

  it("asks once when nothing is denied, and finds exactly the denied ones by halving when some are", async () => {
    const all = ids(50);
    const none = checker(new Set());
    expect(await createViewerAccessPort(none.check).readable(principal(), all)).toEqual({ ok: true, readable: new Set(all) });
    expect(none.calls).toHaveLength(1);

    const denied = new Set([all[3]!, all[40]!]);
    const some = checker(denied);
    const out = await createViewerAccessPort(some.check).readable(principal(), all);
    expect(out).toEqual({ ok: true, readable: new Set(all.filter((id) => !denied.has(id))) });
    expect(some.calls.length).toBeLessThan(30);
    expect(some.calls[0]).toHaveLength(50);
  });

  it("asks for this person in this workspace, and nothing for an empty list", async () => {
    const seen: unknown[][] = [];
    const check = (async (...args: unknown[]) => { seen.push(args); return { ok: true }; }) as unknown as typeof checkConnectorSourceAccessForViewer;
    await createViewerAccessPort(check).readable(principal(), ids(2));
    expect(seen[0]).toEqual([WS, ids(2), USER]);
    expect(await createViewerAccessPort(check).readable(principal(), [])).toEqual({ ok: true, readable: new Set() });
    expect(seen).toHaveLength(1);
  });

  it("does not know is not denied: any other answer, a throw, or too many questions fails the whole check", async () => {
    const all = ids(8);
    for (const answer of [{ ok: false, code: "CONNECTOR_SOURCE_ACCESS_UNAVAILABLE" }, { ok: false, code: "anything" }]) {
      expect(await createViewerAccessPort(checker(new Set(), () => answer as Verdict).check).readable(principal(), all)).toEqual({ ok: false });
    }
    const throws = (async () => { throw new Error("db"); }) as unknown as typeof checkConnectorSourceAccessForViewer;
    expect(await createViewerAccessPort(throws).readable(principal(), all)).toEqual({ ok: false });
    // The unknown comes after some were learned: still the whole call fails, never a partial list.
    const late = checker(new Set(), (documentIds) => (documentIds.length === 1 ? ({ ok: false, code: "CONNECTOR_SOURCE_ACCESS_UNAVAILABLE" } as Verdict) : ({ ok: false, code: "CONNECTOR_SOURCE_ACCESS_DENIED" } as Verdict)));
    expect(await createViewerAccessPort(late.check).readable(principal(), all)).toEqual({ ok: false });
    const everyDenied = checker(new Set(ids(300)));
    expect(await createViewerAccessPort(everyDenied.check).readable(principal(), ids(300))).toEqual({ ok: false });
    expect(everyDenied.calls.length).toBeLessThanOrEqual(120);
  });
});

describe("the source list", () => {
  const D = (n: number) => `${n.toString(16).padStart(8, "0")}-aaaa-4aaa-8aaa-${n.toString(16).padStart(12, "0")}`;
  const upload = (n: number, over: Record<string, unknown> = {}) => ({ workspace_key: WS, document_id: D(n), declared_mime_type: "application/pdf", requested_bytes: 100 + n, confirmed_at: "2026-11-29T10:00:00.000Z", ...over });
  const bound = (n: number, over: Record<string, unknown> = {}) => ({ workspace_key: WS, document_id: D(n), provider: "dropbox", mime_type: "text/plain", byte_length: 7, recorded_at: "2026-11-28T10:00:00.000Z", ...over });
  const rest = (tables: { uploads?: Record<string, unknown>[]; connectors?: Record<string, unknown>[] }, seen: string[] = []) => async (path: string): Promise<Response | null> => {
    seen.push(path);
    const url = new URL(`http://x${path}`);
    const table = url.pathname.split("/").pop();
    const rows = ((table === "foundation_intake_admissions" ? tables.uploads : tables.connectors) ?? []).filter((r) => r.workspace_key === (url.searchParams.get("workspace_key") ?? "").replace("eq.", ""));
    const after = (url.searchParams.get("document_id") ?? "").replace("gt.", "");
    const limit = Number(url.searchParams.get("limit"));
    return new Response(JSON.stringify(rows.filter((r) => !after || String(r.document_id) > after).sort((a, b) => (String(a.document_id) < String(b.document_id) ? -1 : 1)).slice(0, limit)), { status: 200 });
  };

  it("lists in id order, a page at a time, keyset after the last id, and says whether there is more", async () => {
    const seen: string[] = [];
    const lister = createSourceCatalog(rest({ uploads: [1, 2, 3, 4, 5].map((n) => upload(n)) }, seen));
    const first = await lister.list(WS, null, 2);
    expect(first).toMatchObject({ ok: true, more: true });
    if (!first.ok) throw new Error();
    expect(first.sources.map((s) => s.id)).toEqual([D(1), D(2)]);
    const second = await lister.list(WS, D(2), 2);
    if (!second.ok) throw new Error();
    expect(second.sources.map((s) => s.id)).toEqual([D(3), D(4)]);
    const last = await lister.list(WS, D(4), 2);
    expect(last).toMatchObject({ ok: true, more: false, sources: [{ id: D(5) }] });
    expect(seen.some((p) => p.includes(`document_id=gt.${D(2)}`) && p.includes("order=document_id.asc"))).toBe(true);
    expect(seen.filter((p) => p.includes("foundation_intake_admissions")).every((p) => p.includes("confirmed_at=not.is.null"))).toBe(true);
  });

  it("lets a connector binding win over an upload of the same document, and carries origin, provider, size and type", async () => {
    const lister = createSourceCatalog(rest({ uploads: [upload(1), upload(2)], connectors: [bound(2)] }));
    const out = await lister.list(WS, null, 10);
    if (!out.ok) throw new Error();
    expect(out.sources).toEqual([
      { id: D(1), handle: expect.any(String), origin: "upload", provider: null, mimeType: "application/pdf", bytes: 101, addedAt: "2026-11-29T10:00:00.000Z" },
      { id: D(2), handle: expect.any(String), origin: "connector", provider: "dropbox", mimeType: "text/plain", bytes: 7, addedAt: "2026-11-28T10:00:00.000Z" },
    ]);
  });

  it("does not list another workspace, and fails the page on an answer it cannot trust", async () => {
    expect(await createSourceCatalog(rest({ uploads: [upload(1, { workspace_key: "pilot-beta" })] })).list(WS, null, 10)).toMatchObject({ ok: true, sources: [] });
    const unavailable = { ok: false, code: "SOURCE_DETAILS_UNAVAILABLE" };
    const bad = (body: unknown, status = 200) => async () => new Response(JSON.stringify(body), { status });
    expect(await createSourceCatalog(bad({ not: "an array" })).list(WS, null, 5)).toEqual(unavailable);
    expect(await createSourceCatalog(bad([], 500)).list(WS, null, 5)).toEqual(unavailable);
    expect(await createSourceCatalog(async () => null).list(WS, null, 5)).toEqual(unavailable);
    expect(await createSourceCatalog(bad([upload(2), upload(1)])).list(WS, null, 5)).toEqual(unavailable); // out of order
    expect(await createSourceCatalog(bad([upload(1, { workspace_key: "pilot-beta" })])).list(WS, null, 5)).toEqual(unavailable); // another workspace's row
    expect(await createSourceCatalog(bad([upload(1, { requested_bytes: -3 })])).list(WS, null, 5)).toEqual(unavailable);
    expect(await createSourceCatalog(bad([upload(1), upload(2), upload(3)])).list(WS, null, 2)).toEqual(unavailable); // more rows than asked
    expect(await createSourceCatalog(rest({})).list(WS, null, 0)).toEqual(unavailable);
    expect(await createSourceCatalog(rest({})).list(WS, null, 101)).toEqual(unavailable);
    expect(await createSourceCatalog(rest({})).list(WS, "not-a-uuid", 5)).toEqual(unavailable);
    expect(await createSourceCatalog(rest({})).list("../etc", null, 5)).toEqual(unavailable);
  });
});

describe("the rate class", () => {
  it("counts the two tools as effects, in their own class, and one list of effect tools serves the route and the limiter", () => {
    for (const name of ["scan_sources", "classify_sources"]) {
      expect(EFFECT_TOOLS.has(name), name).toBe(true);
      expect(rateClassOf(name)).toBe("source");
    }
    expect(rateClassOf("get_job_status")).toBe("read");
    expect(rateClassOf("request_compile")).toBe("request");
  });
});
