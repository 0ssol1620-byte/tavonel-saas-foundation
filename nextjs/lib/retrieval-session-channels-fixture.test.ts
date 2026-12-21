import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Static consistency checks for the pgTAP fixture supabase/tests/retrieval_session_channels.sql.
//
// This does NOT execute the fixture -- that needs `supabase db test` against a real Postgres,
// which the db-rehearsal job provides. What it catches cheaply is the class of mistake that
// otherwise only surfaces there: a plan() that disagrees with the assertion count (pgTAP fails
// the whole file), an expected error string the migration no longer raises, or a fixture row
// that violates a schema CHECK. lib/pgtap-fixtures.test.ts applies the generic version of these
// checks to every fixture; this file adds the ones specific to the session channels.

const root = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const fixture = read("supabase/tests/retrieval_session_channels.sql");
const migration = read("supabase/migrations/20261222090000_retrieval_session_channels.sql");
const foundationMigration = read("supabase/migrations/0020_retrieval_foundation.sql");
const lifecycleMigration = read("supabase/migrations/0007_foundation_world_lifecycle.sql");

const ASSERTION = /^select (has_function|is|ok|throws_ok)\(/gm;

describe("retrieval session channels pgTAP fixture", () => {
  it("declares a plan matching its actual assertion count", () => {
    const planned = Number(/select plan\((\d+)\)/.exec(fixture)?.[1]);
    const actual = fixture.match(ASSERTION)?.length ?? 0;
    expect(actual).toBeGreaterThan(0);
    expect(planned).toBe(actual);
  });

  it("only expects error strings the migration actually raises", () => {
    const expected = [
      ...new Set([...fixture.matchAll(/'(retrieval_session_(?:search|hop)_[a-z_]+)/g)].map((match) => match[1])),
    ];
    expect(expected.length).toBeGreaterThanOrEqual(8);
    for (const message of expected) {
      expect(migration, `${message} is expected by the fixture but never raised`).toContain(`'${message}`);
    }
  });

  it("covers every guard the migration raises, so none is dead code nobody exercises", () => {
    const raised = [
      ...new Set([...migration.matchAll(/raise exception '(retrieval_session_(?:search|hop)_[a-z_]+)/g)].map((m) => m[1])),
    ];
    // Cheap argument checks whose sibling in the same family is covered, plus the two guards
    // that need an unrealistic fixture (a corrupt mixed-dimension profile). The list is explicit
    // so a new guard cannot be added without a decision about its test.
    const knowinglyUncovered = new Set([
      "retrieval_session_search_requires_embedding",
      "retrieval_session_search_dimension_out_of_bounds",
      "retrieval_session_search_token_limit_out_of_bounds",
      "retrieval_session_hop_requires_scope",
      "retrieval_session_hop_dimension_mismatch",
    ]);
    const covered = (message: string) => fixture.includes(`'${message}`);
    for (const message of raised) {
      expect(
        covered(message) || knowinglyUncovered.has(message),
        `${message} is raised by the migration but neither the fixture nor the allow-list covers it`,
      ).toBe(true);
    }
    for (const message of knowinglyUncovered) {
      expect(raised, `${message} is allow-listed but no longer raised`).toContain(message);
    }
  });

  it("exercises both tenants, so cross-tenant isolation is tested rather than assumed", () => {
    expect(fixture).toContain("pilot-sesschan1");
    expect(fixture).toContain("pilot-sesschan2");
    expect(fixture).toMatch(/never returns another tenant unit despite the same token and an identical embedding/);
    expect(fixture).toMatch(/another tenant unit id passed into this scope is dropped, never scored/);
    expect(fixture).toMatch(/an input made only of another tenant unit yields nothing/);
  });

  it("uses workspace keys and ids that satisfy the schema's own CHECK constraints", () => {
    const workspaceKeys = [...new Set([...fixture.matchAll(/'(pilot-[a-z0-9]+)'/g)].map((m) => m[1]))];
    expect(workspaceKeys.length).toBeGreaterThan(1);
    for (const key of workspaceKeys) {
      expect(key).toMatch(/^pilot-[A-Za-z0-9]{1,16}$/);
    }
    const repeats = [...fixture.matchAll(/repeat\('([^'])', 32\)/g)].map((m) => m[1]);
    expect(repeats.length).toBeGreaterThan(0);
    for (const character of repeats) {
      expect(character).toMatch(/^[a-f0-9]$/);
    }
    const profileIds = [...new Set([...fixture.matchAll(/'(bge-m3-v1[a-z-]*)'/g)].map((m) => m[1]))];
    expect(profileIds.length).toBeGreaterThanOrEqual(3);
    for (const id of profileIds) {
      expect(id).toMatch(/^[a-z0-9][a-z0-9-]{0,63}$/);
    }
  });

  it("binds every promoted fixture world to the candidate key the lifecycle RPC requires", () => {
    expect(lifecycleMigration).toContain("world_candidate_binding_invalid");
    const calls = [...fixture.matchAll(/select public\.promote_foundation_candidate\(([\s\S]*?)\n\);/g)];
    expect(calls).toHaveLength(2);
    for (const [, body] of calls) {
      const args = [...body.matchAll(/'([^']*)'/g)].map((match) => match[1]);
      const [workspaceKey, collectionId, manifestDigest, candidateKey] = args;
      expect(candidateKey).toBe(
        `immutable/${workspaceKey}/${workspaceKey}/collections/${collectionId}/${manifestDigest.slice(7)}/candidate-world.json`,
      );
      const reason = args[args.length - 1];
      expect(reason.length).toBeGreaterThanOrEqual(8);
      expect(reason.length).toBeLessThanOrEqual(500);
    }
  });

  it("inserts only columns that exist on foundation_retrieval_units", () => {
    const insertions = [...fixture.matchAll(/insert into public\.foundation_retrieval_units \(([\s\S]*?)\)/g)];
    expect(insertions.length).toBe(3);
    for (const [, columnList] of insertions) {
      const columns = columnList.split(",").map((column) => column.trim()).filter(Boolean);
      expect(columns.length).toBeGreaterThan(5);
      for (const column of columns) {
        // search_tokens is added by 0022, every other column by 0020.
        const declared =
          new RegExp(`^\\s*${column}\\s`, "m").test(foundationMigration) || column === "search_tokens";
        expect(declared, `column ${column} is not declared in the schema`).toBe(true);
      }
    }
  });

  it("plants the traps that make the assertions mean something", () => {
    // A claim unit with a user-profile vector identical to the best section unit: without the
    // section-only filter it would be returned.
    expect(fixture).toMatch(/c5 \(a CLAIM unit\)/);
    expect(fixture).toContain("'claim', 'doc-1'");
    // Quarantine goes through the real RPCs, not direct table writes.
    expect(fixture).toContain("public.quarantine_foundation_retrieval_unit(");
    expect(fixture).toContain("public.clear_foundation_retrieval_unit_quarantine(");
    // The oversized-world guard is run against real padding rows.
    expect(fixture).toContain("generate_series(1, 5001)");
  });

  it("asserts the RPCs are unreachable by browser-facing roles and pin an empty search_path", () => {
    expect(fixture).toMatch(/not has_function_privilege\('anon'/);
    expect(fixture).toMatch(/not has_function_privilege\('authenticated'/);
    expect(fixture).toContain("array['search_path=\"\"']");
  });

  it("runs inside a transaction it rolls back, leaving no fixture rows behind", () => {
    const firstStatement = fixture
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith("--"));
    expect(firstStatement).toBe("begin;");
    expect(fixture.trimEnd().endsWith("rollback;")).toBe(true);
    expect(fixture).toContain("select * from finish();");
  });
});
