import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/*
  WO-MCP-3H: the migration and its drafts, read as text (the hosted DB rehearsal is what executes them). This holds the
  properties a review would otherwise check by eye: unique ordered version, expand-only, RLS on, no API-role privilege, every
  function security definer with an empty search_path and service_role-only execute, the closed sets of the audit table
  equal to the TypeScript outcome set, a rollback draft that refuses to destroy audit rows, and a pgTAP plan equal to
  its assertions.
*/

const root = resolve(import.meta.dirname, "../..");
const VERSION = "20261130014000";
const migrations = readdirSync(resolve(root, "supabase/migrations")).filter((name) => name.endsWith(".sql")).sort();
const migration = readFileSync(resolve(root, `supabase/migrations/${VERSION}_mcp_audit_and_limiter.sql`), "utf8");
const rollback = readFileSync(resolve(root, `supabase/drafts/rollback-${VERSION}-mcp-audit-and-limiter.sql`), "utf8");
const pgtap = readFileSync(resolve(root, "supabase/tests/mcp_audit_and_limiter.sql"), "utf8");
const matrix = readFileSync(resolve(root, "supabase/tests/service_role_grant_matrix.sql"), "utf8");
const TABLES = ["foundation_mcp_audit_events", "foundation_mcp_audit_rollup", "foundation_mcp_rate_windows"];
const FUNCTIONS = ["record_mcp_audit_event", "consume_mcp_rate_limit", "purge_mcp_operational_rows", "delete_mcp_audit_for_workspace", "summarize_mcp_audit"];

describe("the migration", () => {
  it("is no one's duplicate version and sorts after the migration before it", () => {
    // Train 1212 puts later migrations (source grants, ingest plans) above this one, so it is no longer the last file; what has to
    // hold is that its version is unique and strictly above its predecessor, exactly as before.
    const index = migrations.indexOf(`${VERSION}_mcp_audit_and_limiter.sql`);
    expect(index).toBeGreaterThan(0);
    const versions = migrations.map((name) => name.split("_")[0]);
    expect(new Set(versions).size).toBe(versions.length);
    expect(VERSION > migrations[index - 1]!.split("_")[0]!).toBe(true);
  });

  it("is expand-only: nothing dropped, altered or widened, every create guarded", () => {
    expect(migration).not.toMatch(/\bdrop\s+(table|function|column|constraint|index)\b/i);
    expect(migration).not.toMatch(/\balter\s+table\s+(?!public\.foundation_mcp_\w+\s+enable row level security)/i);
    expect(migration).not.toMatch(/\btruncate\b|\bdelete\s+from\s+public\.foundation_(?!mcp_)/i);
    for (const table of TABLES) expect(migration).toContain(`create table if not exists public.${table}`);
    expect((migration.match(/create (?:unique )?index/g) ?? []).length).toBe((migration.match(/create (?:unique )?index if not exists/g) ?? []).length);
    expect((migration.match(/create (?:or replace )?function/g) ?? []).length).toBe((migration.match(/create or replace function/g) ?? []).length);
    expect(migration.trim().startsWith("--")).toBe(true);
    expect(migration).toMatch(/\nbegin;\n/);
    expect(migration.trimEnd().endsWith("commit;")).toBe(true);
  });

  it("turns row level security on and grants no API role anything on the three tables", () => {
    for (const table of TABLES) {
      expect(migration).toContain(`alter table public.${table} enable row level security;`);
      expect(migration).toContain(`revoke all on public.${table} from public, anon, authenticated, service_role;`);
      expect(migration).not.toMatch(new RegExp(`grant\\s+[a-z, ]+\\s+on\\s+(table\\s+)?public\\.${table}`, "i"));
      expect(matrix).toContain(`table_privs_are('public', '${table}', 'service_role', array[]::text[])`);
    }
    expect(migration).not.toMatch(/create policy/i);
  });

  it("makes every function security definer with an empty search_path, executable by service_role alone", () => {
    for (const name of FUNCTIONS) {
      const body = new RegExp(`create or replace function public\\.${name}\\([\\s\\S]*?\\$\\$;`).exec(migration)?.[0] ?? "";
      expect(body, name).toContain("security definer");
      expect(body, name).toContain("set search_path = ''");
      expect(migration).toMatch(new RegExp(`revoke all on function public\\.${name}\\([^)]*\\) from public, anon, authenticated;`));
      expect(migration).toMatch(new RegExp(`grant execute on function public\\.${name}\\([^)]*\\) to service_role;`));
      // Every catalog reference inside is schema-qualified: no bare call to a function a search path could shadow.
      expect(body, name).not.toMatch(/(?<![.\w])(now|date_trunc|to_timestamp|floor|ceil|date_part|make_interval|jsonb_build_object|sum)\s*\(/);
    }
    expect(migration).not.toMatch(/\bgrant\b[^;]*\bto (anon|authenticated|public)\b/i);
  });

  it("keeps the audit columns closed: no free text, no jsonb, no token", () => {
    const events = /create table if not exists public\.foundation_mcp_audit_events \([\s\S]*?\n\);/.exec(migration)![0];
    expect(events).not.toMatch(/\bjsonb?\b|\bbytea\b|\barguments?\b|\bquery\b|\bresult\b|\btoken\b|\bprompt\b|\bcontent\b/i);
    for (const column of ["workspace_key", "workspace_ref", "method", "tool", "outcome", "code"]) expect(events).toMatch(new RegExp(`${column} text[^,]*check`));
  });

  it("admits exactly the outcomes the endpoint writes", async () => {
    const { REMOTE_MCP_AUDIT_OUTCOMES } = await import("./remote-mcp-observability");
    for (const table of ["events", "rollup"] as const) {
      const block = new RegExp(`create table if not exists public\\.foundation_mcp_audit_${table} \\([\\s\\S]*?\\n\\);`).exec(migration)![0];
      const listed = /outcome in \(([\s\S]*?)\)\)/.exec(block)![1]!.match(/'([a-z_]+)'/g)!.map((value) => value.slice(1, -1));
      expect([...listed].sort()).toEqual([...REMOTE_MCP_AUDIT_OUTCOMES].sort());
    }
  });

  it("counts the anonymous rollup in five-minute buckets and reads only buckets that start inside the window", () => {
    expect(migration).toContain("bucket_start timestamptz not null");
    expect(migration).not.toContain("bucket_hour");
    expect(migration).toContain("pg_catalog.floor(pg_catalog.date_part('epoch', pg_catalog.now()) / 300) * 300");
    expect(migration).toContain("where r.bucket_start >= p_since and r.bucket_start < p_until");
    expect(pgtap).toContain("a bucket that started twenty minutes ago is not in a fifteen-minute window");
  });

  it("holds a retention floor of thirty days that refuses rather than clamps", () => {
    expect(migration).toContain("interval '30 days'");
    expect(migration).toMatch(/raise exception 'mcp_retention_floor'/);
  });
});

describe("the rollback draft", () => {
  it("refuses while an audit event exists, then drops the five functions and the three tables, with no if-exists", () => {
    expect(rollback).toContain("rollback_refused_mcp_audit_events_exist");
    expect(rollback.indexOf("rollback_refused")).toBeLessThan(rollback.indexOf("drop function"));
    for (const name of FUNCTIONS) expect(rollback).toContain(`drop function public.${name}(`);
    for (const table of TABLES) expect(rollback).toContain(`drop table public.${table};`);
    expect(rollback).not.toMatch(/\bdrop\s+\w+\s+if exists/i);
    expect(rollback).toContain("\\set ON_ERROR_STOP on");
    expect(rollback).toMatch(/begin;[\s\S]*commit;/);
    // The refusal names a recorded backup first: audit rows are evidence.
    expect(rollback).toMatch(/recorded backup/);
  });

  it("drops each function with the argument types the migration created it with", () => {
    for (const name of FUNCTIONS) {
      const created = new RegExp(`create or replace function public\\.${name}\\(([\\s\\S]*?)\\)\\s*(?:returns|\\n)`).exec(migration)![1]!;
      const types = created.split(",").map((part) => part.trim().split(/\s+/).slice(1).join(" ")).filter(Boolean);
      const dropped = new RegExp(`drop function public\\.${name}\\(([^)]*)\\);`).exec(rollback)![1]!.split(",").map((part) => part.trim()).filter(Boolean);
      expect(dropped, name).toEqual(types);
    }
  });
});

describe("the pgTAP file", () => {
  it("plans exactly the assertions it makes", () => {
    const plan = Number(/select plan\((\d+)\);/.exec(pgtap)![1]);
    const assertions = pgtap.match(/^select (?:lives_ok|throws_ok|is|ok|has_table|table_privs_are|is_empty|results_eq)\(/gm) ?? [];
    expect(assertions.length).toBe(plan);
    expect(pgtap.trimEnd().endsWith("rollback;")).toBe(true);
    expect(pgtap).toContain("select * from finish();");
  });

  it("raises the service-role matrix plan by the three tables it adds", () => {
    const plan = Number(/select plan\((\d+)\);/.exec(matrix)![1]);
    const counted = (matrix.match(/^select (?:table_privs_are|is_empty|is)\(/gm) ?? []).length;
    expect(plan).toBeGreaterThanOrEqual(81);
    expect(counted).toBeLessThanOrEqual(plan);
  });
});
