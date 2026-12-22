/* eslint-disable @typescript-eslint/no-explicit-any -- test code reads untyped JSON bodies and rows */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { applyUp, openDb, resetLedger } from "./compile-job-ledger-sql-testkit";
import { applyAuditRateUp, makeDurableStack, type DurableStack } from "./workflow-mcp-durable-testkit";
import { DOC_A, DOC_B, WS, call, principal, structured } from "./workflow-mcp-testkit";
import { handleWorkflowRpc } from "./workflow-mcp-tools";
import { createSourceCatalog, type SourceCatalog } from "./workflow-mcp-sources";

/*
  W35-03b review D2: the trusted screen must let a person recognise WHAT they approve. The server holds no file names (names live only in
  the uploader's browser, lib/document-names.ts); it does hold, per document, its origin, declared type, size and when it was added. The
  screen shows those, fetched by the plan the person is being asked about (the sealed plan, never a query parameter or the model's words),
  escaped, and still tied to the displayed digest. A catalog that cannot answer for every bound source stops the approval (no blind approval).
*/
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

const D1 = "11111111-1111-4111-8111-111111111111";
const D2 = "22222222-2222-4222-8222-222222222222";
const D3 = "33333333-3333-4333-8333-333333333333";

type Row = Record<string, unknown>;
/** A PostgREST-shaped fake: the two intake tables, filtered the way the query asks. */
function fakeRest(tables: { uploads?: Row[]; connectors?: Row[] }, seen: string[] = []) {
  return async (path: string): Promise<Response | null> => {
    seen.push(path);
    const url = new URL(`http://x${path}`);
    const table = url.pathname.split("/").pop();
    const rows = (table === "foundation_intake_admissions" ? tables.uploads : table === "connector_document_bindings" ? tables.connectors : []) ?? [];
    const ids = (url.searchParams.get("document_id") ?? "").replace(/^in\.\(|\)$/g, "").split(",");
    const ws = (url.searchParams.get("workspace_key") ?? "").replace(/^eq\./, "");
    const hit = rows.filter((row) => ids.includes(String(row.document_id)) && row.workspace_key === ws);
    return new Response(JSON.stringify(hit), { status: 200, headers: { "content-range": `0-${Math.max(0, hit.length - 1)}/${hit.length}` } });
  };
}
const upload = (id: string, over: Row = {}): Row => ({ workspace_key: WS, document_id: id, declared_mime_type: "application/pdf", requested_bytes: 2048, confirmed_at: "2026-11-29T10:00:00.000Z", ...over });
const connector = (id: string, over: Row = {}): Row => ({ workspace_key: WS, document_id: id, provider: "google_drive", mime_type: "text/markdown", byte_length: 512, recorded_at: "2026-11-28T09:00:00.000Z", ...over });

describe("the source catalog (real tables, PostgREST shape)", () => {
  it("describes uploads and connector documents: origin, provider, type, size, date, a handle that is not an id", async () => {
    const catalog = createSourceCatalog(fakeRest({ uploads: [upload(D1)], connectors: [connector(D2)] }));
    const out = await catalog.describe(WS, [D1, D2]);
    if (!out.ok) throw new Error(out.code);
    expect(out.sources).toEqual([
      { id: D1, handle: "Source 111111", origin: "upload", provider: null, mimeType: "application/pdf", bytes: 2048, addedAt: "2026-11-29T10:00:00.000Z" },
      { id: D2, handle: "Source 222222", origin: "connector", provider: "google_drive", mimeType: "text/markdown", bytes: 512, addedAt: "2026-11-28T09:00:00.000Z" },
    ]);
  });

  it("asks only for the workspace and the plan's ids, in the URL's own filters (no id outside a UUID shape ever reaches a query)", async () => {
    const seen: string[] = [];
    const catalog = createSourceCatalog(fakeRest({ uploads: [upload(D1)] }, seen));
    await catalog.describe(WS, [D1]);
    expect(seen.length).toBeGreaterThan(0);
    for (const path of seen) { expect(path).toContain(`workspace_key=eq.${WS}`); expect(path).toContain(D1); }
    seen.length = 0;
    for (const bad of ["1) or (1=1", `${D1},${D2}`, "../x", "", "x".repeat(60)]) {
      expect(await catalog.describe(WS, [bad])).toMatchObject({ ok: false });
    }
    expect(await catalog.describe("pilot-alpha) or (1=1", [D1])).toMatchObject({ ok: false });
    expect(seen).toEqual([]);
  });

  it.each([
    ["a source with no row", { uploads: [upload(D1)] }, [D1, D2]],
    ["a row of another workspace", { uploads: [upload(D1, { workspace_key: "pilot-beta" })] }, [D1]],
    ["an unconfirmed-looking row without a size", { uploads: [upload(D1, { requested_bytes: "big" })] }, [D1]],
    ["a negative size", { uploads: [upload(D1, { requested_bytes: -4 })] }, [D1]],
    ["an absurd size", { uploads: [upload(D1, { requested_bytes: 2 ** 60 })] }, [D1]],
  ])("fails closed on %s", async (_name, tables, ids) => {
    expect(await createSourceCatalog(fakeRest(tables as any)).describe(WS, ids)).toMatchObject({ ok: false, code: "SOURCE_DETAILS_UNAVAILABLE" });
  });

  it("does not trust the database's own filter: a row of another workspace or for an id nobody asked for is a failure", async () => {
    const lying = (rows: Row[]) => async (path: string) => { const mine = path.includes("foundation_intake_admissions") ? rows : []; return new Response(JSON.stringify(mine), { status: 200, headers: { "content-range": `0-0/${mine.length}` } }); };
    expect(await createSourceCatalog(lying([upload(D1, { workspace_key: "pilot-beta" })])).describe(WS, [D1])).toMatchObject({ ok: false });
    expect(await createSourceCatalog(lying([upload(D2)])).describe(WS, [D1])).toMatchObject({ ok: false });
    expect(await createSourceCatalog(lying([upload(D1)])).describe(WS, [D1])).toMatchObject({ ok: true });
  });

  it("fails closed when the database does not answer, answers an error, or truncates the page", async () => {
    expect(await createSourceCatalog(async () => null).describe(WS, [D1])).toMatchObject({ ok: false });
    expect(await createSourceCatalog(async () => new Response("{}", { status: 500 })).describe(WS, [D1])).toMatchObject({ ok: false });
    const truncated = async () => new Response(JSON.stringify([upload(D1)]), { status: 200, headers: { "content-range": "0-0/9" } });
    expect(await createSourceCatalog(truncated).describe(WS, [D1])).toMatchObject({ ok: false });
    // a server-side row cap: the page holds the one row the caller asked for but the exact count says more matched
    const capped = async (path: string) => (path.includes("foundation_intake_admissions")
      ? new Response(JSON.stringify([upload(D1)]), { status: 200, headers: { "content-range": "0-0/2" } })
      : new Response("[]", { status: 200, headers: { "content-range": "*/0" } }));
    expect(await createSourceCatalog(capped).describe(WS, [D1])).toMatchObject({ ok: false });
    const exact = async (path: string) => (path.includes("foundation_intake_admissions")
      ? new Response(JSON.stringify([upload(D1)]), { status: 200, headers: { "content-range": "0-0/1" } })
      : new Response("[]", { status: 200, headers: { "content-range": "*/0" } }));
    expect(await createSourceCatalog(exact).describe(WS, [D1])).toMatchObject({ ok: true });
  });

  it("neutralises what a row says: a type that is not a type, a provider that is not one, control characters, absurd sizes", async () => {
    const catalog = createSourceCatalog(fakeRest({
      uploads: [upload(D1, { declared_mime_type: "<img src=x onerror=alert(1)>" })],
      connectors: [connector(D2, { provider: "evil<script>", mime_type: "text/plain\u0000\n" })],
    }));
    const out = await catalog.describe(WS, [D1, D2]);
    if (!out.ok) throw new Error(out.code);
    const byId = Object.fromEntries(out.sources.map((s) => [s.id, s]));
    expect(byId[D1]!.mimeType).toBe("application/octet-stream");
    expect(byId[D2]).toMatchObject({ provider: null, mimeType: "application/octet-stream" });
    expect(JSON.stringify(out)).not.toMatch(/[<>\u0000]/);
  });
});

let db: PGlite;
let stack: DurableStack;
let asked: Array<{ workspaceKey: string; ids: string[] }>;
beforeAll(async () => { db = await openDb(); await applyUp(db); await applyAuditRateUp(db); }, 60_000);
afterAll(async () => { await db.close(); });
beforeEach(async () => { await resetLedger(db); asked = []; });

const catalogOf = (rows: Row[]): SourceCatalog => createSourceCatalog(async (path) => {
  const ids = (new URL(`http://x${path}`).searchParams.get("document_id") ?? "").replace(/^in\.\(|\)$/g, "").split(",");
  asked.push({ workspaceKey: WS, ids });
  return fakeRest({ uploads: rows })(path);
});
const planOf = async (docs = [DOC_A, DOC_B]) => structured(await handleWorkflowRpc(stack.deps, principal(), call("plan_knowledge_setup", { purpose: "Support wiki", mode: "hosted", scope_handles: docs })));

describe("the approval screen's view", () => {
  it("carries the metadata of exactly the plan's sources, in the plan's order, plus a summary and the short quote digest", async () => {
    stack = await makeDurableStack(db, { sources: catalogOf([upload(DOC_A, { requested_bytes: 1000 }), upload(DOC_B, { requested_bytes: 24, declared_mime_type: "text/plain" })]) });
    const planned = await planOf();
    const out = await stack.approvals.describe(stack.session(), planned.data.plan_id);
    if (!out.ok) throw new Error(out.code);
    const { view } = out;
    expect(view.sources.map((s: any) => s.id)).toEqual(view.documentIds);
    expect(view.sources.map((s: any) => s.id)).toEqual([DOC_A, DOC_B].sort());
    expect(view.sourceSummary).toEqual({ count: 2, totalBytes: 1024, uploads: 2, connectors: 0 });
    expect(view.quote.digest.startsWith(view.quoteDigestShort)).toBe(true);
    expect(view.quoteDigestShort).toMatch(/^sha256:[0-9a-f]{12}$/);
    expect([...new Set(asked.flatMap((a) => a.ids))].sort()).toEqual([DOC_A, DOC_B].sort());
  });

  it("reads the sources from the SEALED PLAN only: nothing else in the request names a source", async () => {
    stack = await makeDurableStack(db, { sources: catalogOf([upload(DOC_A), upload(DOC_B), upload(D3)]) });
    const planned = await planOf([DOC_A]);
    const out = await (stack.approvals.describe as any)(stack.session(), planned.data.plan_id, { documentIds: [D3], sources: [D3] });
    if (!out.ok) throw new Error(out.code);
    expect(out.view.sources.map((s: any) => s.id)).toEqual([DOC_A]);
    expect([...new Set(asked.flatMap((a) => a.ids))]).toEqual([DOC_A]);
  });

  it("stops the approval when a source cannot be shown: no blind approval, no csrf token handed out", async () => {
    stack = await makeDurableStack(db, { sources: catalogOf([upload(DOC_A)]) }); // DOC_B has no row
    const planned = await planOf();
    const out = await stack.approvals.describe(stack.session(), planned.data.plan_id);
    expect(out).toMatchObject({ ok: false, status: 503, code: "SOURCE_DETAILS_UNAVAILABLE" });
    expect(JSON.stringify(out)).not.toContain("wfcsrf_");
  });

  it("refuses a catalog that answers for other ids, another order or another number of sources than the plan binds", async () => {
    const wrong: Array<(ids: readonly string[]) => string[]> = [(ids) => [...ids].reverse(), (ids) => ids.slice(0, 1), (ids) => [...ids, D3], (ids) => ids.map(() => D3)];
    for (const pick of wrong) {
      const lying: SourceCatalog = { describe: async (_ws, ids) => ({ ok: true, sources: pick(ids).map((id) => ({ id, handle: "Source X", origin: "upload" as const, provider: null, mimeType: "application/pdf", bytes: 1, addedAt: null })) }) };
      stack = await makeDurableStack(db, { sources: lying });
      const planned = await planOf();
      expect(await stack.approvals.describe(stack.session(), planned.data.plan_id)).toMatchObject({ ok: false, status: 503, code: "SOURCE_DETAILS_UNAVAILABLE" });
    }
  });

  it("is a 503 too when the catalog is configured away (null), never an empty list", async () => {
    stack = await makeDurableStack(db, { sources: null });
    const planned = await planOf();
    expect(await stack.approvals.describe(stack.session(), planned.data.plan_id)).toMatchObject({ ok: false, status: 503, code: "SOURCE_DETAILS_UNAVAILABLE" });
  });

  it("hands the person nothing hostile, and the token it hands out approves only the displayed digest", async () => {
    stack = await makeDurableStack(db, { sources: catalogOf([upload(DOC_A, { declared_mime_type: "<b>x</b>" }), upload(DOC_B)]) });
    const planned = await planOf();
    const out = await stack.approvals.describe(stack.session(), planned.data.plan_id);
    if (!out.ok) throw new Error(out.code);
    expect(JSON.stringify(out.view)).not.toMatch(/<b>/);
    // approving a view that was displayed works only with the token of THAT plan's digest
    const approved = await stack.approvals.approve(stack.session(), { planId: planned.data.plan_id, costCapUnits: out.view.quote.units, ttlSeconds: 900, csrf: out.view.csrf });
    expect(approved).toMatchObject({ ok: true, planDigest: out.view.planDigest, quoteDigest: out.view.quote.digest });
  });
});

describe("the page", () => {
  const page = readFileSync(resolve(import.meta.dirname, "../app/approvals/workflow/page.tsx"), "utf8");
  it("shows every source with its handle, origin, type, size and date, the summary and the short quote digest; all as React text", () => {
    for (const needle of ["view.sources", "sourceSummary", "quoteDigestShort", "mimeType", "bytes", "origin", "handle"]) expect(page, needle).toContain(needle);
    expect(page).not.toMatch(/dangerouslySetInnerHTML|innerHTML|document\.write|eval\(/);
  });
  it("may add the name this browser remembers for an id (the id comes from the server's view, never from the address bar)", () => {
    expect(page).toContain("document-names");
    expect(page).not.toMatch(/searchParams|location\.search|URLSearchParams/);
  });
});
