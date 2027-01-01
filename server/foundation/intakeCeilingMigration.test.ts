/**
 * The ceiling exists in four places, so the four have to agree.
 *
 * They did not. Migration 0048 raised the admission function's guard to 250 MiB and left the
 * column CHECK from 0008 at 5 MiB, so every upload between the two died on a raw constraint
 * violation the route reported as a bare 503 -- the published 250 MiB capability did not exist in
 * production at all. And the number 0048 wanted was never reachable anyway: the CDR worker reads
 * at most 5 MiB and the Cloud Run rasterizer at most 5 MiB and 80 pages, both in other trees, and
 * nothing in CI related any of them.
 *
 * The migration's own earlier test greps its SQL text, which is how a defect of exactly this shape
 * survived review: the text was right about itself and wrong about everything else. So this test
 * reads the *other* three sources -- the worker constant, the rasterizer constant, and the shared
 * module the route imports -- and asserts the SQL matches what they say. Executing the migration
 * is the F-1 lane's Postgres job; agreeing with reality is this one's.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { INTAKE_CEILING_STAGE, INTAKE_CEILING_STAGES, PROCESSING_CEILING, PROCESSING_CEILING_LIMITATIONS } from "../../shared/intakeCeiling";
import { CAPABILITY_MANIFEST } from "../../shared/capabilityManifest";

const root = join(import.meta.dirname, "..", "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");

const migration = read(join("supabase", "migrations", "0051_intake_ceiling_and_gate_evidence.sql"));
/*
  WO-CEILING-2: at stage "1b" the bound the database enforces is the one the migration applied
  immediately before the flip writes (20261206010000), not 0051's 5 MiB. The file, not the live
  database, is what this lane can read; the rehearsal lane applies it.
*/
const stage1bMigration = read(join("supabase", "migrations", "20261206010000_intake_ceiling_stage_1b.sql")).replace(/\r\n/g, "\n");
const admissionSql = PROCESSING_CEILING.maxSourceBytes > 5 * 1024 * 1024 ? stage1bMigration : migration;

describe("intake ceiling", () => {
  it("is the smallest thing downstream will actually read", () => {
    const worker = read(join("quarantine-sidecar", "foundation-cdr-worker", "src", "keys.ts"));
    const rasterizer = read(join("quarantine-sidecar", "cdr-cloudrun", "app.py"));

    // The copies a processor deployed at the active stage reads: "1b" takes stage 1's bytes and
    // stage 0's pages (keys.ts STAGE_BOUNDS, app.py's "1b" Limits row), so the literals to compare
    // are stage 1's, not the stage-0 defaults beside them.
    const stageOne = INTAKE_CEILING_STAGES[INTAKE_CEILING_STAGE].maxSourceBytes > INTAKE_CEILING_STAGES[0].maxSourceBytes;
    const workerMax = new RegExp(`^export const ${stageOne ? "STAGE_1_MAX_SOURCE_BYTES" : "MAX_SOURCE_BYTES"} = (\\d+) \\* 1024 \\* 1024;$`, "m").exec(worker)?.[1];
    const cdrMax = new RegExp(`^${stageOne ? "STAGE_1_MAX_INPUT_BYTES" : "MAX_INPUT_BYTES"}: Final = (\\d+) \\* 1024 \\* 1024$`, "m").exec(rasterizer)?.[1];
    // Pages follow the stage the same way: only stage 1 moves them (200); "1b" keeps stage 0's 80.
    const pagesStageOne = INTAKE_CEILING_STAGES[INTAKE_CEILING_STAGE].maxSourcePages > INTAKE_CEILING_STAGES[0].maxSourcePages;
    const cdrPages = new RegExp(`^${pagesStageOne ? "STAGE_1_MAX_PAGES" : "MAX_PAGES"}: Final = (\\d+)$`, "m").exec(rasterizer)?.[1];
    expect(workerMax, "the worker no longer states a source ceiling").toBeDefined();
    expect(cdrMax, "the rasterizer no longer states an input ceiling").toBeDefined();
    expect(cdrPages, "the rasterizer no longer states a page ceiling").toBeDefined();

    expect(PROCESSING_CEILING.maxSourceBytes).toBe(
      Math.min(Number(workerMax) * 1024 * 1024, Number(cdrMax) * 1024 * 1024),
    );
    expect(PROCESSING_CEILING.maxSourcePages).toBe(Number(cdrPages));
  });

  it("is the same number the admission table and its function enforce", () => {
    const ceiling = String(PROCESSING_CEILING.maxSourceBytes);
    expect(admissionSql).toContain(`check (requested_bytes between 1 and ${ceiling})`);
    expect(admissionSql).toContain(`if p_requested_bytes > ${ceiling} then`);
    // The 0008 CHECK is dropped by name; leaving it in place is how 0048 broke production.
    expect(migration).toContain("drop constraint if exists foundation_intake_admissions_requested_bytes_check");
    // And the number 0048 guarded at is gone from the function this migration replaces.
    expect(migration).not.toContain("262144000");
  });

  it("is stated on the capability surface a customer reads before uploading", () => {
    expect(PROCESSING_CEILING_LIMITATIONS).toEqual([
      `at_most_${PROCESSING_CEILING.maxSourceBytes / (1024 * 1024)}_mib_per_source`,
      `at_most_${PROCESSING_CEILING.maxSourcePages}_pages_per_source`,
    ]);
    const pdf = CAPABILITY_MANIFEST.entries.find((entry) => entry.mime === "application/pdf");
    for (const limitation of PROCESSING_CEILING_LIMITATIONS) {
      expect(pdf?.knownLimitations, "/sources does not disclose the live ceiling").toContain(limitation);
    }
    // Every tier that is accepted at upload meets the same processors, so every one says so.
    for (const entry of CAPABILITY_MANIFEST.entries) {
      if (entry.status === "UNSUPPORTED") continue;
      // A native text row never reaches those processors: it states its own, lower ceiling.
      if ((entry.readerPlan as readonly string[]).includes("cdr_text_sanitizer_v1")) {
        expect(entry.knownLimitations, `${entry.mime} hides the text ceiling`).toContain("at_most_5_mib_per_text_source");
        continue;
      }
      for (const limitation of PROCESSING_CEILING_LIMITATIONS) {
        expect(entry.knownLimitations, `${entry.mime} hides the processing ceiling`).toContain(limitation);
      }
    }
  });
});

describe("migration 0051", () => {
  it("gives the admitted object a digest and a terminal refusal", () => {
    expect(migration).toContain("add column if not exists source_sha256 text");
    expect(migration).toContain("foundation_intake_content_length_mismatch");
    expect(migration).toContain("foundation_intake_observed_mime_mismatch");
    expect(migration).toContain("foundation_intake_source_digest_conflict");
    expect(migration).toContain("create or replace function public.refuse_foundation_intake_admission");
    expect(migration).toContain("set state = 'rejected'");
  });

  it("replaces the confirm function rather than overloading it", () => {
    // Two candidates, one with a defaulted parameter, make a three-argument call ambiguous.
    expect(migration).toContain("drop function if exists public.confirm_foundation_intake_admission(text, uuid, uuid);");
    expect(migration).toContain("p_source_sha256 text default null");
  });

  it("ties a customer-data gate approval to the evidence it claims to rest on", () => {
    expect(migration).toContain("customer_data_gate_evidence_matches_count");
    expect(migration).toContain("jsonb_array_length(evidence) = 17");
    // All seventeen named, so seventeen copies of one precondition cannot pass the length check.
    const named = [...migration.matchAll(/@\.precondition == "([a-z_]+)"/g)].map(([, value]) => value);
    expect(new Set(named).size).toBe(17);
    expect(named).toContain("founder_approval_receipt_recorded");
  });

  it("keeps every write behind the service role", () => {
    expect(migration).toContain("revoke all on function public.refuse_foundation_intake_admission");
    expect(migration).toContain("grant execute on function public.refuse_foundation_intake_admission");
    expect(migration).toContain("revoke all on function public.confirm_foundation_intake_admission");
  });
});

/*
  WO-CEILING-2: the database bound moves to the largest stage, 25 MiB, ahead of any flip. The active
  stage is still 0, so the application route (not the database) is what refuses 5 MiB + 1.
*/
describe("stage 1b migration (20261206010000)", () => {
  const stage1b = stage1bMigration;
  const rollback = read(join("supabase", "drafts", "rollback-20261206010000-intake-ceiling-stage-1b.sql")).replace(/\r\n/g, "\n");
  const largest = Math.max(...Object.values(INTAKE_CEILING_STAGES).map((stage) => stage.maxSourceBytes));

  it("bounds the CHECK and both guards of the admission function at the largest stage, and no stage exceeds it", () => {
    expect(largest).toBe(26_214_400);
    expect(stage1b).toContain(`check (requested_bytes between 1 and ${largest})`);
    expect(stage1b.match(new RegExp(`if p_requested_bytes > ${largest} then`, "g"))).toHaveLength(2);
    // In statements, not in the comments that say what moved.
    const statements = stage1b.split("\n").filter((line) => !line.trimStart().startsWith("--")).join("\n");
    expect(statements).not.toMatch(/\b5242880\b/);
    expect(PROCESSING_CEILING.maxSourceBytes).toBeLessThanOrEqual(largest);
  });

  it("is one transaction, so the CHECK is never absent and a failure after the drop keeps the old one", () => {
    const lines = stage1b.split("\n").filter((line) => line.trim() !== "" && !line.trimStart().startsWith("--"));
    expect(lines[0]).toBe("begin;");
    expect(lines.at(-1)).toBe("commit;");
    expect(stage1b.match(/^begin;$/gm)).toHaveLength(1);
    expect(stage1b.match(/^commit;$/gm)).toHaveLength(1);
    expect(stage1b.indexOf("drop constraint")).toBeGreaterThan(stage1b.indexOf("begin;"));
    expect(stage1b.indexOf("add constraint")).toBeLessThan(stage1b.lastIndexOf("commit;"));
  });

  it("says in its own header that it is applied last, just before the flip, because the DB stops being a fence at 5 MiB", () => {
    const header = stage1b.split("\n").filter((line) => line.startsWith("--")).join("\n");
    expect(header).toContain("APPLY IT LAST");
    expect(header).toContain("immediately before the constant");
    expect(header).not.toContain("safe to apply before the processors");
  });

  it("replaces only the unchecked function, never the wrapper that carries the tombstone guard", () => {
    const definitions = [...stage1b.matchAll(/^create or replace function (public\.[a-z_]+)\(/gm)].map(([, name]) => name);
    expect(definitions).toEqual(["public.reserve_foundation_intake_admission_unchecked"]);
    expect(stage1b).toMatch(/^-- predecessor-hash: public\.reserve_foundation_intake_admission_unchecked [0-9a-f]{64}$/m);
    expect(stage1b).toMatch(/^-- predecessor: public\.reserve_foundation_intake_admission_unchecked 20261127060000$/m);
  });

  it("changes exactly the two guards of the body it replaces and nothing else", () => {
    const previous = read(join("supabase", "migrations", "20261127060000_trial_intake_release_on_refusal.sql")).replace(/\r\n/g, "\n");
    const body = (sql: string) => {
      const start = sql.indexOf("create or replace function public.reserve_foundation_intake_admission_unchecked(");
      return sql.slice(start, sql.indexOf("\n$$;", start) + 4);
    };
    // The two guards, and the two comment lines this migration adds above the first one.
    const own = /p_requested_bytes > \d+ then|^ {2}-- 25 MiB: the largest per-source|^ {2}-- application route enforces the ACTIVE/;
    const rest = (sql: string) => body(sql).split("\n").filter((line) => !own.test(line));
    expect(rest(stage1b)).toEqual(rest(previous));
  });

  it("has a rollback that refuses over a row the old CHECK cannot hold, and restores the 5 MiB bound and the old body", () => {
    expect(rollback).toContain("requested_bytes > 5242880");
    expect(rollback).toContain("check (requested_bytes between 1 and 5242880)");
    expect(rollback).toContain("largest per-source ceiling any stage defines");
    expect(rollback.match(/if p_requested_bytes > 5242880 then/g)).toHaveLength(2);
  });
});
