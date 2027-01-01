import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(resolve(import.meta.dirname, "../../supabase", path), "utf8");
const sql = (path: string) => read(path).replace(/^\s*--.*$/gm, "");

const migration = sql("migrations/20270101090000_native_text_source_anchor.sql");
const rollback = sql("drafts/rollback-20270101090000-native-text-source-anchor.sql");

describe("native text source anchor migration (static)", () => {
  it("only adds: a column and a check on two tables, and a new function name", () => {
    expect(migration).not.toMatch(/\bdrop\b|create or replace|alter column|\bupdate public\.foundation_retrieval_units/i);
    expect(migration.match(/add column source_anchor jsonb;/g)).toHaveLength(2);
    expect(migration).toContain("create function public.record_foundation_compiled_claim_with_anchor(");
    expect(migration).not.toMatch(/function public\.record_foundation_compiled_claim\(/);
  });

  it("allows an anchor only on a row with no page and no box, and refuses one with no kind", () => {
    const checks = migration.match(/check \(source_anchor is null[\s\S]*?bbox1000 is null\)\);/g)!;
    expect(checks).toHaveLength(2);
    for (const check of checks) {
      expect(check).toContain("coalesce(source_anchor ->> 'kind', '') in ('text_lines', 'table_rows', 'json_pointer')");
      expect(check).toContain("page_number1 is null");
    }
  });

  it("keeps the function on service_role only with an empty search path", () => {
    expect(migration).toContain("set search_path = ''");
    expect(migration).toMatch(/revoke all on function[\s\S]*?from public, anon, authenticated;/);
    expect(migration).toMatch(/grant execute on function[\s\S]*?to service_role;/);
  });

  it("rolls back only while no row depends on an anchor", () => {
    expect(rollback).toContain("where source_anchor is not null");
    expect(rollback).not.toMatch(/cascade/i);
  });
});
