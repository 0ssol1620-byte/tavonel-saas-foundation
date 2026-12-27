import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { COMPILE_MAX_DOCUMENTS, TRIAL_COMPILE_SENTENCE, TRIAL_COMPILE_SET_REFUSAL, TRIAL_WORLD_SENTENCE } from "./compile-limits";
import { SELF_SERVE_CTA, START_FREE_LABEL, TRIAL_ALLOWANCE } from "./site-navigation";
import { trialAllowanceLine } from "./workspace-onboarding";

/*
  The free-evaluation numbers the public copy prints ("Start free — 50 pages, no card") are a copy of
  what the database enforces. The `default` row of `foundation_trial_policy` is inserted once, in
  migration 0045. 20261225020000 moved the file cap; no other migration may move a limit without this file noticing.
*/
const MIGRATIONS = resolve(process.cwd(), "../supabase/migrations");
const INSERT = readFileSync(resolve(MIGRATIONS, "0045_self_service_trial_and_owner_access.sql"), "utf8");

const OPEN = "20261225020000_trial_mcp_open.sql";

describe("TRIAL_ALLOWANCE", () => {
  it("matches the default trial policy row the database enforces", () => {
    const match = INSERT.match(
      /insert into public\.foundation_trial_policy \(\s*policy_key, enabled, trial_days, file_limit, page_limit,[^)]*\) values \('default', true, (\d+), (\d+), (\d+),/,
    );
    expect(match, "the 0045 insert no longer has the shape this test reads").not.toBeNull();
    const [, days, , pages] = match!.map(Number);
    const files = Number(readFileSync(resolve(MIGRATIONS, OPEN), "utf8").match(/^\s*set file_limit = (\d+)/m)?.[1]);
    expect(TRIAL_ALLOWANCE).toEqual({ days, files, pages });
  });

  it("is not changed by a later migration", () => {
    const later = readdirSync(MIGRATIONS)
      .filter((name) => name.endsWith(".sql") && name > "0045" && name !== OPEN)
      .filter((name) => /update\s+public\.foundation_trial_policy[\s\S]{0,200}?(trial_days|file_limit|page_limit)\s*=/i
        .test(readFileSync(resolve(MIGRATIONS, name), "utf8")));
    expect(later, "a migration moves the trial limits: update TRIAL_ALLOWANCE and the copy that prints it").toEqual([]);
  });

  it("says the file allowance is larger than one compile, wherever the sentence is shared", () => {
    expect(TRIAL_ALLOWANCE.files).toBeGreaterThan(COMPILE_MAX_DOCUMENTS);
    for (const sentence of [TRIAL_WORLD_SENTENCE, TRIAL_COMPILE_SET_REFUSAL]) expect(sentence).toContain(`up to ${COMPILE_MAX_DOCUMENTS} files`);
  });

  it("does not tell a free evaluation its files compile into one World", () => {
    const line = trialAllowanceLine({ files: TRIAL_ALLOWANCE.files, pages: TRIAL_ALLOWANCE.pages, worlds: 1 });
    expect(line).toContain(TRIAL_COMPILE_SENTENCE);
    expect(line).not.toContain("compiled into");
  });

  it("prints the allowance beside the start action, never a bigger one", () => {
    expect(START_FREE_LABEL).toBe(`${SELF_SERVE_CTA.label} — ${TRIAL_ALLOWANCE.pages} pages, no card`);
    expect(START_FREE_LABEL).not.toMatch(/;/);
  });
});

describe("pricing trial and privacy copy", () => {
  const source = readFileSync(resolve(process.cwd(), "components/pricing-page-client.tsx"), "utf8");

  it("states the trial facts as one line, derived from the enforced allowance", () => {
    expect(source).toContain(
      "`${TRIAL_ALLOWANCE.days} days free · No card required · Up to ${TRIAL_ALLOWANCE.files} files and ${TRIAL_ALLOWANCE.pages} standard pages`",
    );
  });

  it("states the training and ZDR facts, without the superseded provider-training caveat", () => {
    expect(source).toContain("A reader receives the sanitized document, never the upload. ${RETENTION_SCOPE_CLAIM}");
    expect(source).not.toContain("unless the account opts out");
  });

  it("offers the free evaluation one read-only key and one MCP connection", () => {
    expect(source).toContain("one read-only API key and one remote MCP connection");
    expect(source).not.toContain("neither API keys nor MCP");
    expect(source).toContain("every paid plan includes compiling");
  });
});
