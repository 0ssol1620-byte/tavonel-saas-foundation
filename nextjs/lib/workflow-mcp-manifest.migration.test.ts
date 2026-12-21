import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openDb, sqlOf, type Sql } from "./compile-job-ledger-sql-testkit";
import {
  MANIFEST_BUILDING_PER_PERSON, ManifestRpcError, createMemoryManifestPort, createSqlManifestPort, emptyAux,
  type ManifestEntry, type ManifestPatch, type ManifestPort,
} from "./workflow-mcp-manifest";
import { resolve } from "node:path";

/*
  W35-55: the manifest store, SQL against memory. One contract suite runs on both ports (the memory one is what the tool tests use, so it
  must keep the SQL one's rules); the SQL-only suite proves the migration itself: additive, re-applicable, closed to every client role,
  bounded by its CHECKs, and reversible.
*/

const UP = resolve(import.meta.dirname, "../../supabase/migrations/20261221150400_v35_workflow_scan_manifests.sql");
const DOWN = resolve(import.meta.dirname, "../../supabase/drafts/rollback-20261221150400-v35-workflow-scan-manifests.sql");
const FUNCTIONS = ["foundation_workflow_manifest_put", "foundation_workflow_manifest_seal", "foundation_workflow_manifest_read", "foundation_workflow_ledgers_save"] as const;

const SIGNATURES: Record<string, Array<[string, string]>> = {
  foundation_workflow_manifest_put: [["p_workspace", "text"], ["p_actor", "text"], ["p_manifest", "text"], ["p_expected", "bigint"], ["p_entries", "jsonb"], ["p_not_ready", "jsonb"], ["p_scan_after", "text"], ["p_scanned", "integer"], ["p_ttl_seconds", "integer"]],
  foundation_workflow_manifest_seal: [["p_workspace", "text"], ["p_actor", "text"], ["p_manifest", "text"], ["p_digest", "text"]],
  foundation_workflow_manifest_read: [["p_workspace", "text"], ["p_actor", "text"], ["p_manifest", "text"], ["p_digest", "text"]],
  foundation_workflow_ledgers_save: [["p_workspace", "text"], ["p_actor", "text"], ["p_manifest", "text"], ["p_expected", "bigint"], ["p_ledgers", "jsonb"], ["p_aux", "jsonb"]],
};
/** PostgREST over PGlite for these four functions: named arguments, a failure as {code, message}. */
const postgrest = (db: Sql, onCall?: (fn: string) => void) => async (path: string, init: RequestInit): Promise<Response | null> => {
  const fn = path.replace("/rest/v1/rpc/", "");
  const signature = SIGNATURES[fn];
  if (!signature) return new Response(JSON.stringify({ code: "PGRST202", message: "no such function" }), { status: 404 });
  onCall?.(fn);
  const body = JSON.parse(String(init.body)) as Record<string, unknown>;
  const params = signature.map(([name, cast]) => {
    const value = body[name];
    return value === null || value === undefined ? null : cast === "jsonb" ? JSON.stringify(value) : String(value);
  });
  try {
    const rows = (await db.query<{ r: unknown }>(`select public.${fn}(${signature.map(([name, cast], i) => `${name} => $${i + 1}::${cast}`).join(", ")}) as r`, params)).rows;
    return new Response(JSON.stringify(rows[0]?.r ?? null), { status: 200 });
  } catch (error) {
    return new Response(JSON.stringify({ code: (error as { code?: string }).code ?? "XX000", message: "database error" }), { status: 400 });
  }
};

const WS = "pilot-alpha";
const A = "a".repeat(32);
const B = "b".repeat(32);
const id = (n: number) => `manifest-${String(n).padStart(8, "0")}`;
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const entry = (n: number): ManifestEntry => ({ d: `${n.toString(16).padStart(8, "0")}-aaaa-4aaa-8aaa-${n.toString(16).padStart(12, "0")}`, vk: `vk${n}`, o: "upload", p: null, m: "application/pdf", b: 10 + n, a: null });
const patch = (n: number, over: Partial<ManifestPatch> = {}): ManifestPatch => ({ entries: Array.from({ length: n }, (_, i) => entry(i + 1)), notReady: { OCR_NOT_READY: 1 }, scanAfter: null, scannedCount: n, ...over });
const TTL = 3600;

type Harness = { port: ManifestPort; reset(): Promise<void>; expire(manifestId: string): Promise<void>; name: string };

function contract(make: () => Promise<Harness>) {
  let h: Harness;
  beforeAll(async () => { h = await make(); });
  beforeEach(async () => { await h.reset(); });
  const port = () => h.port;

  it("creates at version 1 and advances by compare-and-swap; a stale writer is told conflict and changes nothing", async () => {
    expect(await port().put(WS, A, id(1), 0, patch(2), TTL)).toEqual({ ok: true, version: 1 });
    expect(await port().put(WS, A, id(1), 0, patch(5), TTL)).toEqual({ ok: false, reason: "conflict" });
    expect(await port().put(WS, A, id(1), 1, patch(3, { scanAfter: "x" }), TTL)).toEqual({ ok: true, version: 2 });
    expect(await port().put(WS, A, id(1), 1, patch(4), TTL)).toEqual({ ok: false, reason: "conflict" });
    const row = await port().readById(WS, A, id(1));
    expect(row).toMatchObject({ manifestId: id(1), state: "building", manifestDigest: null, entriesVersion: 2, scanAfter: "x", scannedCount: 3, notReady: { OCR_NOT_READY: 1 }, ledgerVersion: 0, ledgers: [], aux: emptyAux() });
    expect(row?.entries).toHaveLength(3);
    expect(await port().put(WS, A, id(9), 4, patch(1), TTL)).toEqual({ ok: false, reason: "conflict" });
  });

  it("is per person and per workspace: another person's or workspace's id and digest read as nothing", async () => {
    await port().put(WS, A, id(1), 0, patch(1), TTL);
    await port().seal(WS, A, id(1), digest("1"));
    expect(await port().readById(WS, B, id(1))).toBeNull();
    expect(await port().readByDigest(WS, B, digest("1"))).toBeNull();
    expect(await port().readById("pilot-beta", A, id(1))).toBeNull();
    expect(await port().readByDigest(WS, A, digest("1"))).toMatchObject({ manifestId: id(1), state: "sealed" });
    expect(await port().put(WS, B, id(1), 1, patch(2), TTL)).toEqual({ ok: false, reason: "conflict" });
    expect(await port().seal(WS, B, id(1), digest("2"))).toEqual({ ok: false, reason: "conflict" });
  });

  it("seals a building row once, under one digest, and a sealed row takes no more pages", async () => {
    await port().put(WS, A, id(1), 0, patch(2), TTL);
    expect(await port().seal(WS, A, id(1), digest("1"))).toEqual({ ok: true, existing: false });
    expect(await port().seal(WS, A, id(1), digest("2"))).toEqual({ ok: false, reason: "conflict" });
    expect(await port().put(WS, A, id(1), 1, patch(3), TTL)).toEqual({ ok: false, reason: "conflict" });
    expect(await port().seal(WS, A, id(7), digest("3"))).toEqual({ ok: false, reason: "conflict" });
  });

  it("folds a second scan of the same sources into the sealed one: the new building row goes, the old ledgers stay", async () => {
    await port().put(WS, A, id(1), 0, patch(2), TTL);
    await port().seal(WS, A, id(1), digest("1"));
    expect(await port().saveLedgers(WS, A, id(1), 0, [], { retry: { x: 1 }, held: { y: "ocr_unusable" } })).toEqual({ ok: true, version: 1 });
    await port().put(WS, A, id(2), 0, patch(2), TTL);
    expect(await port().seal(WS, A, id(2), digest("1"))).toEqual({ ok: true, existing: true });
    expect(await port().readById(WS, A, id(2))).toBeNull();
    expect(await port().readByDigest(WS, A, digest("1"))).toMatchObject({ manifestId: id(1), ledgerVersion: 1, aux: { retry: { x: 1 }, held: { y: "ocr_unusable" } } });
    // Another person sealing the same digest is a different row.
    await port().put(WS, B, id(3), 0, patch(2), TTL);
    expect(await port().seal(WS, B, id(3), digest("1"))).toEqual({ ok: true, existing: false });
  });

  it("stores ledgers of a SEALED row by compare-and-swap, and not of a building one", async () => {
    await port().put(WS, A, id(1), 0, patch(1), TTL);
    expect(await port().saveLedgers(WS, A, id(1), 0, [], emptyAux())).toEqual({ ok: false, reason: "conflict" });
    await port().seal(WS, A, id(1), digest("1"));
    expect(await port().saveLedgers(WS, A, id(1), 0, [], emptyAux())).toEqual({ ok: true, version: 1 });
    expect(await port().saveLedgers(WS, A, id(1), 0, [], emptyAux())).toEqual({ ok: false, reason: "conflict" });
    expect(await port().saveLedgers(WS, A, id(1), 1, [], { retry: { a: 2 }, held: {} })).toEqual({ ok: true, version: 2 });
    expect((await port().readById(WS, A, id(1)))?.aux).toEqual({ retry: { a: 2 }, held: {} });
    expect(await port().saveLedgers(WS, B, id(1), 2, [], emptyAux())).toEqual({ ok: false, reason: "conflict" });
  });

  it("two writers racing for one version: exactly one wins", async () => {
    await port().put(WS, A, id(1), 0, patch(1), TTL);
    const results = await Promise.all([port().put(WS, A, id(1), 1, patch(2), TTL), port().put(WS, A, id(1), 1, patch(3), TTL)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    await port().seal(WS, A, id(1), digest("1"));
    const saves = await Promise.all([port().saveLedgers(WS, A, id(1), 0, [], emptyAux()), port().saveLedgers(WS, A, id(1), 0, [], emptyAux())]);
    expect(saves.filter((r) => r.ok)).toHaveLength(1);
  });

  it("keeps at most three building manifests per person: a fourth create drops the oldest; sealed ones are not counted", async () => {
    await port().put(WS, A, id(1), 0, patch(1), TTL);
    await port().seal(WS, A, id(1), digest("1"));
    for (let n = 2; n <= 2 + MANIFEST_BUILDING_PER_PERSON; n += 1) {
      await port().put(WS, A, id(n), 0, patch(1), TTL);
      await new Promise((done) => setTimeout(done, 5));
    }
    expect(await port().readById(WS, A, id(2))).toBeNull();
    for (const n of [3, 4, 5]) expect(await port().readById(WS, A, id(n)), `id ${n}`).not.toBeNull();
    expect(await port().readById(WS, A, id(1))).toMatchObject({ state: "sealed" });
    await port().put(WS, B, id(6), 0, patch(1), TTL);
    expect(await port().readById(WS, B, id(6))).not.toBeNull();
  });

  it("an expired row is not read, not written, not sealed, and the person's next create sweeps it", async () => {
    await port().put(WS, A, id(1), 0, patch(1), TTL);
    await port().put(WS, A, id(2), 0, patch(1), TTL);
    await port().seal(WS, A, id(2), digest("2"));
    await h.expire(id(1));
    await h.expire(id(2));
    expect(await port().readById(WS, A, id(1))).toBeNull();
    expect(await port().readByDigest(WS, A, digest("2"))).toBeNull();
    expect(await port().put(WS, A, id(1), 1, patch(2), TTL)).toEqual({ ok: false, reason: "conflict" });
    expect(await port().seal(WS, A, id(1), digest("3"))).toEqual({ ok: false, reason: "conflict" });
    expect(await port().saveLedgers(WS, A, id(2), 0, [], emptyAux())).toEqual({ ok: false, reason: "conflict" });
    // The same sources scanned again after the old seal expired seal fresh (no unique-key clash with the expired row).
    expect(await port().put(WS, A, id(3), 0, patch(1), TTL)).toEqual({ ok: true, version: 1 });
    expect(await port().seal(WS, A, id(3), digest("2"))).toEqual({ ok: true, existing: false });
    expect(await port().readByDigest(WS, A, digest("2"))).toMatchObject({ manifestId: id(3) });
  });

  it("returns what it stored, whole: entries, counts, ledgers, aux and an expiry in milliseconds", async () => {
    const before = Date.now();
    await port().put(WS, A, id(1), 0, patch(3, { scanAfter: entry(3).d, notReady: { OCR_NOT_READY: 2, SOURCE_VERSION_AMBIGUOUS: 1 } }), TTL);
    const row = await port().readById(WS, A, id(1));
    expect(row?.entries.map((e) => e.d)).toEqual([entry(1).d, entry(2).d, entry(3).d]);
    expect(row?.entries[0]).toEqual(entry(1));
    expect(row?.notReady).toEqual({ OCR_NOT_READY: 2, SOURCE_VERSION_AMBIGUOUS: 1 });
    expect(row?.expiresAt).toBeGreaterThanOrEqual(before + TTL * 1000 - 2000);
    expect(row?.expiresAt).toBeLessThanOrEqual(Date.now() + TTL * 1000 + 2000);
  });
}

describe("manifest store, memory port", () => {
  contract(async () => {
    let at = Date.now();
    const port = createMemoryManifestPort(() => (at += 1));
    return {
      name: "memory", port,
      async reset() { port.rows.clear(); at = Date.now(); },
      async expire(manifestId) { for (const row of port.rows.values()) if (row.manifestId === manifestId) row.expiresAt = at - 1; },
    };
  });
});

describe("manifest store, SQL port over the migration (PGlite)", () => {
  let db: PGlite;
  beforeAll(async () => {
    db = await openDb();
    await db.exec(sqlOf(UP));
  }, 60_000);
  afterAll(async () => { await db.close(); });

  contract(async () => {
    const port = createSqlManifestPort(postgrest(db as unknown as Sql));
    return {
      name: "sql", port,
      async reset() { await db.exec("truncate public.foundation_workflow_manifests"); },
      async expire(manifestId) { await db.query("update public.foundation_workflow_manifests set expires_at = now() - interval '1 second' where manifest_id = $1", [manifestId]); },
    };
  });

  describe("the migration itself", () => {
    const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows;
    beforeEach(async () => { await db.exec("truncate public.foundation_workflow_manifests"); });

    it("applies twice without error and changes nothing the second time", async () => {
      await db.exec(sqlOf(UP));
      expect((await q<{ n: number }>("select count(*)::int as n from pg_proc where proname like 'foundation_workflow_%manifest%' or proname = 'foundation_workflow_ledgers_save'"))[0]!.n).toBe(4);
      expect((await q<{ n: number }>("select count(*)::int as n from pg_class where relname = 'foundation_workflow_manifests'"))[0]!.n).toBe(1);
    });

    it("is closed to every client role: no table access, no function access, RLS on; service_role runs the four functions only", async () => {
      expect((await q<{ rls: boolean }>("select relrowsecurity as rls from pg_class where relname = 'foundation_workflow_manifests'"))[0]!.rls).toBe(true);
      for (const role of ["anon", "authenticated", "service_role", "public"]) {
        for (const privilege of ["select", "insert", "update", "delete"]) {
          const has = await q<{ ok: boolean }>(`select has_table_privilege($1, 'public.foundation_workflow_manifests', $2) as ok`, [role === "public" ? "anon" : role, privilege]);
          expect(has[0]!.ok, `${role} ${privilege}`).toBe(false);
        }
      }
      const executable = await q<{ proname: string; role: string; ok: boolean }>(
        `select p.proname, r.rolname as role, has_function_privilege(r.rolname, p.oid, 'execute') as ok
           from pg_proc p cross join (values ('anon'), ('authenticated'), ('service_role')) as r(rolname)
          where p.proname in (${FUNCTIONS.map((f) => `'${f}'`).join(",")})`);
      expect(executable).toHaveLength(FUNCTIONS.length * 3);
      for (const row of executable) expect(row.ok, `${row.role} ${row.proname}`).toBe(row.role === "service_role");
      expect((await q<{ secdef: boolean; config: string[] }>("select prosecdef as secdef, proconfig as config from pg_proc where proname = 'foundation_workflow_manifest_put'"))[0]).toMatchObject({ secdef: true, config: ['search_path=""'] });
    });

    it("bounds a row by its CHECKs: no more than 256 entries, a well-formed workspace, person and digest", async () => {
      const put = (over: Record<string, unknown> = {}) => postgrest(db as unknown as Sql)("/rest/v1/rpc/foundation_workflow_manifest_put", { method: "POST", body: JSON.stringify({
        p_workspace: WS, p_actor: A, p_manifest: id(1), p_expected: 0, p_entries: [], p_not_ready: {}, p_scan_after: null, p_scanned: 0, p_ttl_seconds: TTL, ...over }) });
      expect((await put({ p_entries: Array.from({ length: 256 }, (_, i) => entry(i)) }))?.status).toBe(200);
      await db.exec("truncate public.foundation_workflow_manifests");
      expect((await put({ p_entries: Array.from({ length: 257 }, (_, i) => entry(i)) }))?.status).toBe(400);
      expect((await put({ p_workspace: "not-a-workspace" }))?.status).toBe(400);
      expect((await put({ p_actor: "XYZ" }))?.status).toBe(400);
      expect((await put({ p_manifest: "short" }))?.status).toBe(400);
      expect((await put({ p_ttl_seconds: 5 }))?.status).toBe(400);
      expect((await put({ p_ttl_seconds: 10_000_000 }))?.status).toBe(400);
      expect((await put({ p_expected: -1 }))?.status).toBe(400);
      await expect(db.exec(`insert into public.foundation_workflow_manifests (workspace_key, actor_ref, manifest_id, state, expires_at)
        values ('${WS}', '${A}', 'manifest-sealed-nodigest', 'sealed', now() + interval '1 hour')`)).rejects.toThrow();
      await expect(db.exec(`insert into public.foundation_workflow_manifests (workspace_key, actor_ref, manifest_id, manifest_digest, expires_at)
        values ('${WS}', '${A}', 'manifest-building-digest', '${digest("1")}', now() + interval '1 hour')`)).rejects.toThrow();
    });

    it("refuses a malformed digest when sealing, and a failure reaches the port as a ManifestRpcError with only the function and the status", async () => {
      const port = createSqlManifestPort(postgrest(db as unknown as Sql));
      await port.put(WS, A, id(1), 0, patch(1), TTL);
      const error = await port.seal(WS, A, id(1), "sha256:nothex").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ManifestRpcError);
      expect(error).toMatchObject({ fn: "foundation_workflow_manifest_seal", status: 400 });
      expect(String((error as Error).message)).not.toMatch(/nothex|pilot-alpha/);
      expect(await createSqlManifestPort(async () => null).readById(WS, A, id(1)).catch((e: unknown) => e)).toBeInstanceOf(ManifestRpcError);
    });

    it("holds no document text: the columns are ids, version keys, sizes, counts, ledgers and codes", async () => {
      const columns = (await q<{ column_name: string }>("select column_name from information_schema.columns where table_name = 'foundation_workflow_manifests' order by ordinal_position")).map((c) => c.column_name);
      expect(columns).toEqual(["workspace_key", "actor_ref", "manifest_id", "state", "manifest_digest", "entries", "not_ready", "scan_after", "scanned_count", "entries_version", "ledgers", "ledger_version", "classify_aux", "created_at", "expires_at"]);
    });

    it("rolls back to nothing, and applies again after", async () => {
      await db.exec(sqlOf(DOWN));
      expect((await q<{ n: number }>("select count(*)::int as n from pg_class where relname = 'foundation_workflow_manifests'"))[0]!.n).toBe(0);
      expect((await q<{ n: number }>(`select count(*)::int as n from pg_proc where proname in (${FUNCTIONS.map((f) => `'${f}'`).join(",")})`))[0]!.n).toBe(0);
      // A rollback names what it drops and stops at a missing object (no `if exists`), like the other W35 rollbacks.
      await expect(db.exec(sqlOf(DOWN))).rejects.toThrow(/does not exist/);
      await db.exec("rollback").catch(() => undefined);
      await db.exec(sqlOf(UP));
      expect((await q<{ n: number }>("select count(*)::int as n from pg_class where relname = 'foundation_workflow_manifests'"))[0]!.n).toBe(1);
    });
  });
});
