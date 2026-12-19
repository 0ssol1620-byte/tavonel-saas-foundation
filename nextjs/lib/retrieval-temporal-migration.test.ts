import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const migration = readFileSync(
  resolve(import.meta.dirname, "../../supabase/migrations/20261219050000_retrieval_temporal_validity.sql"),
  "utf8",
);

describe("retrieval temporal validity migration", () => {
  it("adds half-open valid_from/valid_to to retrieval units with an ordering check", () => {
    expect(migration).toContain("alter table public.foundation_retrieval_units");
    expect(migration).toContain("add column valid_from date");
    expect(migration).toContain("add column valid_to date");
    expect(migration).toContain(
      "check (valid_from is null or valid_to is null or valid_to > valid_from)",
    );
  });

  it("creates the bitemporal claim ledger with interval and transaction-time checks", () => {
    expect(migration).toContain("create table public.foundation_compiled_claims");
    for (const column of [
      "subject_stable_id",
      "canonical_predicate",
      "object_value",
      "is_functional_predicate",
      "valid_from date not null",
      "valid_to date",
      "expired_at timestamptz",
      "source_version_id",
      "page_number1",
      "bbox1000",
    ]) {
      expect(migration).toContain(column);
    }
    expect(migration).toContain("check (valid_to is null or valid_to > valid_from)");
    expect(migration).toContain("check ((valid_to is null) = (expired_at is null))");
  });

  it("implements the scoped atomic valid_to CTE with the functional-predicate guard", () => {
    // One statement: update older open functional claims, then insert the new claim.
    expect(migration).toMatch(/with invalidated as \(\s*update public\.foundation_compiled_claims/);
    expect(migration).toContain("set valid_to = p_valid_from");
    expect(migration).toContain("expired_at = now()");
    for (const scope of [
      "c.workspace_key = p_workspace_key",
      "c.collection_id = p_collection_id",
      "c.world_id = p_world_id",
      "c.subject_stable_id = p_subject_stable_id",
      "c.canonical_predicate = p_canonical_predicate",
      "p_is_functional_predicate = true",
      "c.is_functional_predicate = true",
      "c.valid_to is null",
      "c.valid_from < p_valid_from",
    ]) {
      expect(migration).toContain(scope);
    }
    expect(migration).toContain("insert into public.foundation_compiled_claims");
    expect(migration).toContain("returning c.claim_id");
    expect(migration).toContain("array_agg(invalidated.claim_id)");
  });

  it("locks the ledger and RPC to service_role only", () => {
    expect(migration).toContain("alter table public.foundation_compiled_claims enable row level security;");
    expect(migration).toContain("revoke all on public.foundation_compiled_claims from public, anon, authenticated;");
    expect(migration).toContain("grant select on public.foundation_compiled_claims to service_role;");
    expect(migration).toMatch(
      /revoke all on function public\.record_foundation_compiled_claim\([\s\S]*?from public, anon, authenticated;/,
    );
    expect(migration).toMatch(
      /grant execute on function public\.record_foundation_compiled_claim\([\s\S]*?to service_role;/,
    );
    expect(migration).not.toMatch(/grant .* to (authenticated|anon|public);/);
  });
});
