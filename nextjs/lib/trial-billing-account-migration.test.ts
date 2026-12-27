import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Text-level contract for 20261228000000. It does not execute SQL:
// supabase/tests/trial_billing_account_placeholder.sql does, in the db-rehearsal job.
const root = resolve(import.meta.dirname, "../..");
const migration = readFileSync(
  resolve(root, "supabase/migrations/20261228000000_trial_billing_account_placeholder.sql"),
  "utf8",
).replace(/\r\n/g, "\n");
const code = migration.split("\n").filter((line) => !line.trim().startsWith("--")).join("\n");

describe("trial billing account placeholder migration", () => {
  it("only ever inserts identity columns, so no plan, credit or Paddle value is granted", () => {
    const inserts = code.match(/insert into public\.foundation_billing_accounts \([^)]*\)/g) ?? [];
    expect(inserts).toHaveLength(4);
    for (const insert of inserts) {
      expect(insert).toBe("insert into public.foundation_billing_accounts (workspace_key, user_id)");
    }
    expect(code).not.toMatch(/(update|delete from) public\.foundation_billing_accounts/);
  });

  it("is idempotent and leaves the foreign key, tables and grants alone", () => {
    expect(code.match(/on conflict do nothing;/g)?.length).toBeGreaterThanOrEqual(4);
    expect(code).not.toMatch(/\b(alter|drop|create)\s+table\b/i);
    expect(code).not.toMatch(/\bconstraint\b|\bgrant\s+(execute|select|insert)\b|\brevoke\b/i);
  });

  it("keeps a trial placeholder out of the unplanned-purchase allowance in both meters", () => {
    expect(code.match(/a\.paddle_customer_id is null and exists \(/g)).toHaveLength(2);
  });
});
