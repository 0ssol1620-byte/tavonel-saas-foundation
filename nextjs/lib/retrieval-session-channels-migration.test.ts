import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Text-level contract for 20261222090000_retrieval_session_channels.sql. This does not execute
// SQL (supabase/tests/retrieval_session_channels.sql does, in the db-rehearsal job); it pins the
// properties that must not drift silently: additive-only, service_role-only, tenant/run scoping,
// the empty-search_path operator qualification that 0052 had to repair, and the world-size guard.

const root = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const migration = read("supabase/migrations/20261222090000_retrieval_session_channels.sql");
const rollback = read("supabase/drafts/rollback-20261222090000-retrieval-session-channels.sql");

const SESSIONS_SIGNATURE =
  "public.search_foundation_retrieval_sessions(\n  text, text, text, text, double precision[], text[], integer\n)";
const HOP_SIGNATURE =
  "public.search_foundation_retrieval_session_hop(\n  text, text, text, text[], double precision[], integer, double precision\n)";

// Strip `--` comment lines so a header sentence that mentions a forbidden construct does not
// count as the construct itself.
const code = migration
  .split("\n")
  .filter((line) => !line.trim().startsWith("--"))
  .join("\n");

describe("retrieval session channels migration", () => {
  it("is purely additive: exactly two new functions and no DDL on any table", () => {
    expect(code.match(/create or replace function/g)?.length).toBe(2);
    expect(code).toContain("create or replace function public.search_foundation_retrieval_sessions(");
    expect(code).toContain("create or replace function public.search_foundation_retrieval_session_hop(");
    for (const forbidden of [
      /\bcreate\s+table\b/i,
      /\balter\s+table\b/i,
      /\bdrop\s+(?:table|function|index|column)\b/i,
      /\bcreate\s+(?:unique\s+)?index\b/i,
      /\bcreate\s+extension\b/i,
      /\binsert\s+into\b/i,
      /\bupdate\s+public\./i,
      /\bdelete\s+from\b/i,
    ]) {
      expect(code).not.toMatch(forbidden);
    }
    // No pre-existing function is replaced, so no predecessor-hash header is owed.
    expect(migration).not.toMatch(/^-- predecessor-hash:/m);
  });

  it("does not ride a general-purpose SQL execution path along", () => {
    expect(code).not.toMatch(/\bexecute\s+(?:format|p_|v_|sql|query)/i);
  });

  it("is security definer with an empty search_path on both functions", () => {
    expect(code.match(/^security definer$/gm)?.length).toBe(2);
    expect(code.match(/^set search_path = ''$/gm)?.length).toBe(2);
  });

  it("qualifies every pgvector operator and the vector avg() so an empty search_path resolves them", () => {
    // The bug class fixed by 0052: a bare <=> under search_path = '' does not resolve.
    expect(code).not.toMatch(/(?<![(\w.])<=>(?!\s*\))/);
    expect(code.match(/operator\(public\.<=>\)/g)?.length).toBe(3);
    expect(code).not.toMatch(/\s<->\s|\s<#>\s/);
    expect(code.match(/public\.avg\(/g)?.length).toBe(2);
    expect(code).not.toMatch(/(?<![.\w])avg\(\s*e\.embedding/);
    expect(code).toContain("v_query public.vector");
    expect(code).toContain("p_query_embedding::public.vector");
  });

  it("grants execute to service_role only, never to anon/authenticated/public", () => {
    expect(code).toContain(`revoke all on function ${SESSIONS_SIGNATURE} from public, anon, authenticated;`);
    expect(code).toContain(`grant execute on function ${SESSIONS_SIGNATURE} to service_role;`);
    expect(code).toContain(`revoke all on function ${HOP_SIGNATURE} from public, anon, authenticated;`);
    expect(code).toContain(`grant execute on function ${HOP_SIGNATURE} to service_role;`);
    expect(code.match(/revoke all on function/g)?.length).toBe(2);
    expect(code.match(/grant execute on function/g)?.length).toBe(2);
    expect(code).not.toMatch(/grant\s+execute[\s\S]{0,300}?to\s+(?:authenticated|anon|public)\b/i);
  });

  it("requires an explicit workspace and compile run and scopes every table read to them", () => {
    expect(code).toContain("retrieval_session_search_requires_scope");
    expect(code).toContain("retrieval_session_hop_requires_scope");
    // Every read of the units / embeddings tables is bounded by the workspace key argument.
    const fromUnits = code.match(/from public\.foundation_retrieval_units \w+/g)?.length ?? 0;
    expect(fromUnits).toBeGreaterThanOrEqual(4);
    expect(code.match(/\.workspace_key = p_workspace_key/g)?.length).toBeGreaterThanOrEqual(fromUnits);
    expect(code.match(/\.compile_run_id = p_compile_run_id/g)?.length).toBeGreaterThanOrEqual(fromUnits);
    expect(code.match(/e\.workspace_key = p_workspace_key/g)?.length).toBeGreaterThanOrEqual(2);
  });

  it("excludes quarantined units from every statistic", () => {
    expect(code.match(/from public\.foundation_retrieval_unit_quarantines q/g)?.length).toBe(3);
    expect(code.match(/and q\.cleared_at is null/g)?.length).toBe(3);
  });

  it("restricts session statistics to section units", () => {
    expect(code.match(/u\.unit_type = 'section'/g)?.length).toBeGreaterThanOrEqual(4);
  });

  it("guards the world size so on-the-fly aggregation cannot scan a large corpus", () => {
    expect(code.match(/c_max_world_units constant integer := 5000;/g)?.length).toBe(2);
    expect(code).toContain("retrieval_session_search_world_too_large");
    expect(code).toContain("retrieval_session_hop_world_too_large");
    expect(code.match(/limit c_max_world_units \+ 1/g)?.length).toBe(2);
  });

  it("bounds every caller-controlled size", () => {
    expect(code).toContain("p_limit < 1 or p_limit > 50");
    expect(code).toContain("cardinality(p_query_tokens) > 256");
    expect(code).toContain("c_max_input_units constant integer := 200;");
    expect(code).toContain("p_seed_sessions < 1 or p_seed_sessions > 10");
    expect(code).toContain("p_offset < -1 or p_offset > 1");
    expect(code).toContain("retrieval_session_hop_input_out_of_bounds");
  });

  it("fails closed on an embedding-space mismatch and returns empty when a profile is absent", () => {
    expect(code).toContain("retrieval_session_search_dimension_mismatch");
    expect(code).toContain("retrieval_session_hop_dimension_mismatch");
    expect(code.match(/if v_min_dimension is null then\s+return;/g)?.length).toBe(3);
  });

  it("uses the research harness's session BM25 and rank fusion constants", () => {
    // k1 = 1.2, b = 0.75 => (k1 + 1) = 2.2 and k1 * (1 - b + b * len / avg).
    expect(code).toContain("(tf.f * 2.2) / (tf.f + 1.2 * (0.25 + 0.75 * (d.len / c.avg_len)))");
    expect(code).toContain("ln(1 + (c.n_docs - df.n + 0.5) / (df.n + 0.5))");
    expect(code).toContain("0.5 * coalesce(max(ru.ucos) filter (where ru.rn = 1), 0)");
    expect(code).toContain("0.25 * coalesce(max(ru.ucos) filter (where ru.rn = 2), 0)");
    expect(code).toContain("0.25 * coalesce(max(cc.ccos), 0)");
    expect(code).toContain("0.5 / (60 + r.r_bm25) + 0.5 / (60 + r.r_dense)");
    // Session-level BM25, not Postgres full-text ranking.
    expect(code).not.toContain("ts_rank");
    expect(code).not.toContain("to_tsquery");
  });

  it("makes ordering deterministic with a byte-order tie-break", () => {
    expect(code.match(/collate "C" asc/g)?.length).toBeGreaterThanOrEqual(6);
  });

  it("never lets the hop introduce a unit: output is the caller's own unit ids", () => {
    // The final select joins scoped (derived from the caller's input) to the per-document add.
    expect(code).toMatch(/select sc\.unit_id, da\.add_score\s+from scoped sc\s+join doc_add da on da\.document_id = sc\.document_id/);
    expect(code).toContain("join centroid o on o.document_id <> sd.document_id");
  });

  it("is paired with exactly one rollback draft that drops only these two functions", () => {
    expect(rollback.match(/^drop function /gm)?.length).toBe(2);
    expect(rollback).toContain("drop function public.search_foundation_retrieval_sessions(text, text, text, text, double precision[], text[], integer);");
    expect(rollback).toContain("drop function public.search_foundation_retrieval_session_hop(text, text, text, text[], double precision[], integer, double precision);");
    const rollbackCode = rollback
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(rollbackCode).not.toMatch(/\bcascade\b/i);
    expect(rollback).toContain("delete from supabase_migrations.schema_migrations where version = '20261222090000';");
    expect(rollback).toMatch(/^begin;$/m);
    expect(rollback.trimEnd().endsWith("commit;")).toBe(true);
  });
});
