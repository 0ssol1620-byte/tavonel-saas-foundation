import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { applyUp, openDb } from "./compile-job-ledger-sql-testkit";
import { applyAuditRateDown, applyAuditRateUp, auditRateRpc, postgrestOver } from "./workflow-mcp-durable-testkit";
import { actorRef, auditRequired, createMemoryAuditSink, createSqlAuditSink } from "./workflow-mcp-audit";
import { WORKFLOW_RATE_CLASSES, bucketOf, createMemoryRateLimiter, createSqlRateLimiter, rateClassOf } from "./workflow-mcp-ratelimit";
import { createPostgrestRpc } from "./workflow-mcp-durable";

/*
  R7: a durable audit sink and an atomic rate limiter, proven on PGlite (real PostgreSQL semantics), through the same PostgREST-shaped
  adapter production uses. Supabase itself is NOT assessed.
*/
vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

let db: PGlite;
beforeAll(async () => {
  db = await openDb();
  await applyUp(db); // the ledger migration first: the audit migration is independent but is applied in the same database in production
  await applyAuditRateUp(db);
}, 60_000);
afterAll(async () => { await db.close(); });
beforeEach(async () => { await db.exec("truncate public.foundation_workflow_audit, public.foundation_workflow_rate_windows restart identity"); });

const one = async (sql: string, params: unknown[] = []) => (await db.query(sql, params)).rows as Array<Record<string, unknown>>;

describe("migration: additive, re-applicable, reversible", () => {
  it("adds exactly two tables and two functions, and applying twice changes nothing", async () => {
    const before = await one("select count(*)::int as n from pg_class where relnamespace = 'public'::regnamespace");
    await applyAuditRateUp(db);
    const after = await one("select count(*)::int as n from pg_class where relnamespace = 'public'::regnamespace");
    expect(after).toEqual(before);
    const tables = (await one("select relname from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and relname like 'foundation_workflow_%' order by 1")).map((r) => r.relname);
    expect(tables).toEqual(["foundation_workflow_audit", "foundation_workflow_rate_windows"]);
  });

  it("names no existing table (no foreign key, no reference outside its own two tables)", () => {
    const sql = readFileSync(resolve(import.meta.dirname, "../../supabase/migrations/20261201000000_v35_workflow_mcp_audit_rate.sql"), "utf8");
    expect(sql).not.toMatch(/references\s/i);
    expect(sql).not.toMatch(/foundation_compile_jobs|foundation_api_keys|foundation_job_/);
    expect(sql).not.toMatch(/\balter table public\.(?!foundation_workflow_)/i);
    expect(sql).not.toMatch(/\bdrop (table|function)\b/i);
  });

  it("rollback refuses while the audit table holds a row, and drops exactly the migration's objects once it is empty", async () => {
    await db.query("select public.record_foundation_workflow_audit($1::jsonb)", [JSON.stringify({ event: "oauth_token_issued" })]);
    await expect(applyAuditRateDown(db)).rejects.toMatchObject({ message: expect.stringContaining("rollback_refused_workflow_audit_rows_exist") });
    await db.exec("truncate public.foundation_workflow_audit");
    await applyAuditRateDown(db);
    expect(await one("select count(*)::int as n from pg_class where relname like 'foundation_workflow_%'")).toEqual([{ n: 0 }]);
    await applyAuditRateUp(db); // and back
    expect((await one("select count(*)::int as n from pg_class where relname like 'foundation_workflow_%' and relkind = 'r'"))[0]).toEqual({ n: 2 });
  });

  it("grants nothing to a client role and only the two functions to service_role", async () => {
    for (const role of ["anon", "authenticated", "service_role"]) {
      await expect(db.exec(`set role ${role}; select * from public.foundation_workflow_audit; reset role;`)).rejects.toThrow();
      await db.exec("reset role");
    }
    await db.exec("set role service_role");
    await expect(db.query("select public.record_foundation_workflow_audit($1::jsonb)", [JSON.stringify({ event: "oauth_token_issued" })])).resolves.toBeTruthy();
    await expect(db.query("select public.consume_foundation_workflow_rate($1, 5, 60)", ["a".repeat(64)])).resolves.toBeTruthy();
    await db.exec("reset role");
    await db.exec("set role anon");
    await expect(db.query("select public.record_foundation_workflow_audit($1::jsonb)", [JSON.stringify({ event: "oauth_token_issued" })])).rejects.toThrow();
    await db.exec("reset role");
  });
});

describe("audit: append-only, shape-checked, durable", () => {
  it("records an event and refuses update and delete", async () => {
    const sink = createSqlAuditSink(auditRateRpc(db));
    await sink.record({ event: "approval_issued", workspaceKey: "pilot-alpha", actor: "11111111-1111-4111-8111-111111111111", code: "OK", state: "accepted", ref: "ab".repeat(16) });
    const rows = await one("select event, phase, workspace_key, actor_ref, code, ref from public.foundation_workflow_audit");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event: "approval_issued", phase: "outcome", workspace_key: "pilot-alpha", code: "OK" });
    // the actor is stored as a hash, never the user id
    expect(JSON.stringify(rows)).not.toContain("11111111-1111-4111");
    expect(rows[0]!.actor_ref).toBe(actorRef("11111111-1111-4111-8111-111111111111"));
    await expect(db.query("update public.foundation_workflow_audit set code = 'X1'")).rejects.toMatchObject({ message: expect.stringContaining("WORKFLOW_AUDIT_APPEND_ONLY") });
    await expect(db.query("delete from public.foundation_workflow_audit")).rejects.toMatchObject({ message: expect.stringContaining("WORKFLOW_AUDIT_APPEND_ONLY") });
  });

  it("refuses a free-text, token-shaped or path-shaped field (the table cannot hold what must never be logged)", async () => {
    const sink = createSqlAuditSink(auditRateRpc(db));
    for (const bad of [
      { event: "oauth_token_issued", code: "tvwfl_at_secret" }, { event: "oauth_token_issued", code: "has space" }, { event: "oauth_token_issued", workspaceKey: "C:/secret/path" },
      { event: "oauth_token_issued", tool: "x/../y" }, { event: "Bad Event" }, { event: "oauth_token_issued", ref: "not-hex" }, { event: "oauth_token_issued", state: "SELECT 1" },
    ]) await expect(sink.record(bad as never)).rejects.toThrow();
    expect(await one("select count(*)::int as n from public.foundation_workflow_audit")).toEqual([{ n: 0 }]);
  });

  it("a write the database refused or never answered is a failure of record(), so no effect follows it (auditRequired reads false)", async () => {
    for (const request of [async () => null, async () => new Response("{}", { status: 500 }), async () => new Response("{\"code\":\"42501\"}", { status: 403 })]) {
      const sink = createSqlAuditSink(createPostgrestRpc(request));
      await expect(sink.record({ event: "oauth_token_issued", code: "OK" } as never)).rejects.toThrow();
      expect(await auditRequired(sink, { event: "oauth_token_issued", code: "OK" } as never)).toBe(false);
    }
  });

  it("auditRequired reports false (never throws) when the sink cannot record, so the caller can fail closed", async () => {
    const broken = { record: async () => { throw new Error("db down"); } };
    expect(await auditRequired(broken, { event: "approval_issued" })).toBe(false);
    expect(await auditRequired(createMemoryAuditSink(), { event: "approval_issued" })).toBe(true);
    expect(await auditRequired(null, { event: "approval_issued" })).toBe(false);
  });

  it("the memory sink keeps the same shape the SQL sink stores", async () => {
    const memory = createMemoryAuditSink();
    await memory.record({ event: "tool_call", phase: "attempt", tool: "request_compile", workspaceKey: "pilot-alpha", actor: "u-1" });
    expect(memory.rows[0]).toMatchObject({ event: "tool_call", phase: "attempt", tool: "request_compile", workspaceKey: "pilot-alpha" });
    expect(memory.rows[0]!.actorRef).toBe(actorRef("u-1"));
    expect(JSON.stringify(memory.rows)).not.toContain("u-1");
  });
});

describe("rate limit: atomic, fixed window", () => {
  it("admits exactly the limit and then refuses with a retry-after", async () => {
    const limiter = createSqlRateLimiter(auditRateRpc(db));
    const bucket = bucketOf(["t", "tok-1", "request"]);
    const verdicts = [];
    for (let i = 0; i < 6; i += 1) verdicts.push(await limiter.consume(bucket, 4, 60));
    expect(verdicts.map((v) => v.allowed)).toEqual([true, true, true, true, false, false]);
    expect(verdicts[4]!.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(verdicts[4]!.retryAfterSeconds).toBeLessThanOrEqual(60);
  });

  it("50 concurrent callers on one bucket admit at most the limit between them", async () => {
    const limiter = createSqlRateLimiter(auditRateRpc(db));
    const bucket = bucketOf(["t", "tok-2", "request"]);
    const results = await Promise.all(Array.from({ length: 50 }, () => limiter.consume(bucket, 10, 60)));
    expect(results.filter((v) => v.allowed)).toHaveLength(10);
    expect(await one("select request_count from public.foundation_workflow_rate_windows")).toEqual([{ request_count: 10 }]);
  });

  it("buckets are independent and the bucket key reveals nothing (a hash)", async () => {
    const limiter = createSqlRateLimiter(auditRateRpc(db));
    const a = bucketOf(["t", "tok-A", "request"]);
    const b = bucketOf(["t", "tok-B", "request"]);
    expect(a).toMatch(/^[a-f0-9]{64}$/);
    expect(a).not.toContain("tok-A");
    expect((await limiter.consume(a, 1, 60)).allowed).toBe(true);
    expect((await limiter.consume(a, 1, 60)).allowed).toBe(false);
    expect((await limiter.consume(b, 1, 60)).allowed).toBe(true);
  });

  it("rejects an out-of-range limit or window instead of treating it as unlimited", async () => {
    const limiter = createSqlRateLimiter(auditRateRpc(db));
    for (const [limit, window] of [[0, 60], [-1, 60], [1, 0], [100001, 60], [1, 86401], [1.5, 60]] as const) {
      await expect(limiter.consume(bucketOf(["x"]), limit, window)).rejects.toThrow();
    }
    await expect(limiter.consume("not-a-bucket", 1, 60)).rejects.toThrow();
  });

  it("the memory limiter agrees with the SQL limiter on a sequence", async () => {
    let clock = 1_000_000_000_000;
    const memory = createMemoryRateLimiter(() => clock);
    const bucket = bucketOf(["m"]);
    const seen: boolean[] = [];
    for (let i = 0; i < 5; i += 1) seen.push((await memory.consume(bucket, 3, 60)).allowed);
    expect(seen).toEqual([true, true, true, false, false]);
    clock += 61_000;
    expect((await memory.consume(bucket, 3, 60)).allowed).toBe(true); // the next window
  });

  it("classifies tools: effects are the strict class, everything else reads", () => {
    expect(rateClassOf("request_compile")).toBe("request");
    expect(rateClassOf("request_cancel")).toBe("request");
    expect(rateClassOf("plan_knowledge_setup")).toBe("read");
    expect(rateClassOf("get_job_status")).toBe("read");
    expect(rateClassOf("not_a_tool")).toBe("read");
    expect(WORKFLOW_RATE_CLASSES.request.limit).toBeLessThan(WORKFLOW_RATE_CLASSES.read.limit);
  });
});

describe("the PostgREST-shaped adapter (what production calls) behaves like the direct connection", () => {
  it("round-trips audit, rate and tombstones through /rest/v1/rpc/<fn> and maps a SQLSTATE error to `code`", async () => {
    const calls: string[] = [];
    const rpc = createPostgrestRpc(postgrestOver(db, (path) => calls.push(path)));
    await rpc.recordAudit({ event: "oauth_token_issued", phase: "outcome", workspaceKey: "pilot-alpha", actorRef: "ab".repeat(8), tool: null, state: "ok", code: "OK", ref: null });
    expect((await rpc.consumeRate(bucketOf(["pg"]), 2, 60)).allowed).toBe(true);
    expect(await rpc.record("auth_code", `sha256:${"1".repeat(64)}`, null, "CONSUMED")).toBe(true);
    expect(await rpc.record("auth_code", `sha256:${"1".repeat(64)}`, null, "CONSUMED")).toBe(false);
    expect(await rpc.exists("auth_code", `sha256:${"1".repeat(64)}`)).toBe(true);
    expect(calls.every((path) => path.startsWith("/rest/v1/rpc/"))).toBe(true);
    // a malformed row reaches the caller as an error carrying the SQLSTATE, never as success
    await expect(rpc.recordAudit({ event: "Bad Event" } as never)).rejects.toMatchObject({ code: "23514" });
    // a transport failure (no response at all) is an error too: nothing may read it as "not revoked" / "not limited"
    const down = createPostgrestRpc(async () => null);
    await expect(down.exists("token_jti", `sha256:${"2".repeat(64)}`)).rejects.toThrow();
    await expect(down.consumeRate(bucketOf(["x"]), 1, 60)).rejects.toThrow();
  });
});
