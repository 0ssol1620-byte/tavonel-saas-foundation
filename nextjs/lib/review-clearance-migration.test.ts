import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CLEARANCE_NOTE_MAX, CLEARANCE_NOTE_MIN, REVIEWABLE_REASON_CODES } from "./review-clearance";

/*
  The table that stores review clearances (migration 20261210090000) refuses, on its own, every reason the
  application rule calls a defect. This holds the two lists together: a code added to one and not the other
  fails here, not in production as a decision the table will not take.
*/
const root = resolve(import.meta.dirname, "../../supabase");
const migration = readFileSync(resolve(root, "migrations/20261210090000_foundation_review_clearances.sql"), "utf8");
const sql = migration.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");

describe("foundation_review_clearances migration", () => {
  it("accepts exactly the reviewable reason codes, with an id after the code", () => {
    const listed = /reason_key ~ '\^\(([A-Z_|]+)\):'/.exec(sql)?.[1]?.split("|");
    expect(listed).toEqual([...REVIEWABLE_REASON_CODES]);
  });

  it("holds the decision text to the same bounds the route enforces", () => {
    expect(sql).toContain(`char_length(btrim(note)) between ${CLEARANCE_NOTE_MIN} and ${CLEARANCE_NOTE_MAX}`);
  });

  it("binds a decision to a digest and keeps one per reason", () => {
    expect(sql).toMatch(/manifest_digest text not null check \(manifest_digest ~ '\^sha256:\[a-f0-9\]\{64\}\$'\)/);
    expect(sql).toMatch(/unique \(workspace_key, collection_id, manifest_digest, reason_key\)/);
  });

  it("is service-role only and append-only: RLS on, nothing for the API roles, select and insert for the service role", () => {
    expect(sql).toContain("alter table public.foundation_review_clearances enable row level security");
    expect(sql).toContain("revoke all on public.foundation_review_clearances from public, anon, authenticated");
    expect(sql).toContain("grant select, insert on public.foundation_review_clearances to service_role");
    expect(sql).not.toMatch(/grant[^;]*\b(update|delete|truncate)\b[^;]*foundation_review_clearances/i);
    expect(sql).not.toMatch(/create policy/i);
  });

  it("has a rollback draft that refuses while decisions exist, and a pgTAP fixture", () => {
    const rollback = resolve(root, "drafts/rollback-20261210090000-foundation-review-clearances.sql");
    expect(existsSync(rollback)).toBe(true);
    expect(readFileSync(rollback, "utf8")).toContain("review_clearances_rollback_refused");
    expect(existsSync(resolve(root, "tests/foundation_review_clearances.sql"))).toBe(true);
  });
});
