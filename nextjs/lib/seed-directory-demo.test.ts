import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { foundationWorkspaceId } from "./foundation-pilot";
import {
  COHORT_MAX, EXPECTED_ANSWERS, FIXTURES, GRANT_NOTE_PREFIX, buildPlan, composeCohort, grantRow, main, verifyFixtures, verifySql, workspaceKeyFor, writeGate,
} from "../scripts/seed-directory-demo.mjs";

const USER = "123e4567-e89b-42d3-a456-426614174000";
const NOW = new Date("2026-11-30T00:00:00Z");
const read = (name: string) => readFileSync(new URL(`../public/explore-sample/${name}`, import.meta.url));

describe("seed-directory-demo pure parts", () => {
  it("pins the four synthetic documents to the bytes the site serves", () => {
    expect(FIXTURES).toHaveLength(4);
    expect(verifyFixtures(read).map((row) => row.name)).toEqual(FIXTURES.map((fixture) => fixture.name));
  });

  it("refuses a fixture whose bytes changed", () => {
    expect(() => verifyFixtures(() => Buffer.from("tampered"))).toThrow(/does not match the pinned/);
  });

  it("derives the workspace key exactly as the product does", () => {
    expect(workspaceKeyFor(USER)).toBe(foundationWorkspaceId(USER));
    expect(() => workspaceKeyFor("not-a-uuid")).toThrow(/uuid/);
  });

  it("composes the cohort with the reviewer's own key and refuses every unsafe shape", () => {
    const key = workspaceKeyFor(USER);
    expect(composeCohort("pilot-aaaa", key)).toBe(`pilot-aaaa,${key}`);
    expect(composeCohort("", key)).toBe(key);
    expect(() => composeCohort("all", key)).toThrow(/already 'all'/);
    expect(() => composeCohort(`pilot-aaaa,${key}`, key)).toThrow(/already in the cohort/);
    expect(() => composeCohort("pilot-a,pilot-b,pilot-c", key)).toThrow(new RegExp(`limit is ${COHORT_MAX}`));
    expect(() => composeCohort("pilot-a,not a key", key)).toThrow(/comma list/);
  });

  it("builds one entitlement row with the expiry in its note, and bounds the expiry", () => {
    const row = grantRow(USER, "2026-12-31", NOW);
    expect(row).toMatchObject({ user_id: USER, grant_kind: "owner", access_plan: "studio_access", billing_exempt: true, trial_exempt: true, active: true });
    expect(row.note.startsWith(GRANT_NOTE_PREFIX)).toBe(true);
    expect(row.note).toContain("expires 2026-12-31");
    expect(row.note.length).toBeLessThanOrEqual(240);
    expect(() => grantRow(USER, "2026-11-29", NOW)).toThrow(/past/);
    expect(() => grantRow(USER, "2027-03-01", NOW)).toThrow(/at most 60 days/);
    expect(() => grantRow(USER, "31/12/2026", NOW)).toThrow(/YYYY-MM-DD/);
  });

  it("writes nothing without --apply and the env var naming the target host", () => {
    const env = { NEXT_PUBLIC_SUPABASE_URL: "https://abcd.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "x".repeat(40) };
    expect(() => writeGate([], env)).toThrow(/dry run/);
    expect(() => writeGate(["--apply"], env)).toThrow(/must name the Supabase host/);
    expect(() => writeGate(["--apply"], { ...env, TAVONEL_DIRECTORY_DEMO_TARGET: "other.supabase.co" })).toThrow(/refusing/);
    expect(() => writeGate(["--apply"], { TAVONEL_DIRECTORY_DEMO_TARGET: "abcd.supabase.co" })).toThrow(/not set/);
    expect(writeGate(["--apply"], { ...env, TAVONEL_DIRECTORY_DEMO_TARGET: "abcd.supabase.co" }).host).toBe("abcd.supabase.co");
  });

  it("plans without a secret and keeps every expected answer tied to a pinned document", () => {
    const plan = buildPlan({ userId: USER, expires: "2026-12-31", currentCohort: "pilot-aaaa", now: NOW, read });
    expect(JSON.stringify(plan)).not.toMatch(/service_role|SUPABASE_SERVICE/i);
    expect(plan.cohort?.after).toBe(`pilot-aaaa,${plan.workspaceKey}`);
    const names = new Set(FIXTURES.map((fixture) => fixture.name));
    for (const answer of EXPECTED_ANSWERS) {
      for (const source of answer.source.split(" / ")) expect(names.has(source)).toBe(true);
    }
    expect(verifySql(USER).join("\n")).toContain(plan.workspaceKey);
  });

  it("the CLI dry run and a refused apply both leave the database alone", async () => {
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => { lines.push(line); };
    try {
      const soon = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
      expect(await main(["plan", "--user-id", USER, "--expires", soon], {} as NodeJS.ProcessEnv)).toBe(0);
      await expect(main(["teardown", "--user-id", USER, "--apply"], {} as NodeJS.ProcessEnv)).rejects.toThrow(/not set/);
    } finally {
      console.log = log;
    }
    expect(lines.join("\n")).toContain('"mode": "dry-run"');
  });
});
