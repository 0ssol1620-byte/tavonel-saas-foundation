import { describe, expect, it } from "vitest";
import { ACTIVATION_COHORT_REPORT_SCHEMA, buildActivationCohortReport } from "./activation-cohorts-report";

/*
  Masterplan §0-2 #4: the operator report, held without a database.

  The report is the surface somebody reads instead of the tables, so what it says about itself
  matters as much as the counts: which half of a decision row is missing, which cost is not in
  the ledger, and which join does not exist. Each of those is asserted here, because the failure
  mode of an internal report is not a crash -- it is a complete-looking number.
*/

const report = buildActivationCohortReport({
  compileJobs: [
    { job_id: "cjob-1", workspace_key: "pilot-1", created_by_user_id: "user-1", collection_id: "collection-0123456789abcdef0123456789abcdef", state: "ready", created_at: "2026-11-20T09:00:00.000Z" },
    { job_id: "cjob-2", workspace_key: "pilot-1", created_by_user_id: "user-1", collection_id: "collection-fedcba9876543210fedcba9876543210", state: "review_required", created_at: "2026-11-22T09:00:00.000Z" },
    // An owner grant: counted as an exclusion, never as an activation.
    { job_id: "cjob-3", workspace_key: "pilot-2", created_by_user_id: "user-2", collection_id: null, state: "ready", created_at: "2026-11-23T09:00:00.000Z" },
  ],
  queryWindows: [{ workspace_key: "pilot-1", window_started_at: "2026-12-01T00:00:00.000Z", used_units: 4 }],
  mcpToolCalls: [{ workspace_key: "pilot-1", created_at: "2026-12-02T00:00:00.000Z", tool: "search", outcome: "ok" }],
  access: new Map([["pilot-2", "owner" as const]]),
  attribution: { basis: "workspace_owner", resolve: (key: string) => (key === "pilot-1" ? "user-1" : null) },
  spend: [
    { tenant_id: "pilot-1", entry_kind: "settle", spent_delta_microusd: 40_000, created_at: "2026-12-03T00:00:00.000Z" },
    { tenant_id: "pilot-2", entry_kind: "settle", spent_delta_microusd: 10_000, created_at: "2026-12-03T00:00:00.000Z" },
  ],
  revenueUsdByWorkspace: new Map([["pilot-1", 29]]),
});

describe("the activation cohort report", () => {
  it("counts each cohort and states what it excluded", () => {
    expect(report.schema).toBe(ACTIVATION_COHORT_REPORT_SCHEMA);
    // One user, two corpora: A1, A2 and A3 are one member each, R1 is the second corpus.
    expect(report.cohorts).toEqual({ A1: 1, A2: 1, A3: 1, R1: 1 });
    expect(report.excluded.internal_grant).toBe(1);
  });

  it("says how many rows it read, so a zero cohort is explainable", () => {
    // Three candidate rows were read; one is excluded afterwards as an operator grant.
    expect(report.rowsRead).toMatchObject({ candidate_created: "3", grounded_answer: "1", external_consumption: "1" });
  });

  it("prints recorded spend per workspace, with the contribution over recorded cost only", () => {
    expect(report.cost.workspacesWithRecordedSpend).toBe(2);
    expect(report.cost.totalSpentUsd).toBeCloseTo(0.05, 6);
    const primary = report.cost.perWorkspace.find((row) => row.workspaceKey === "pilot-1")!;
    expect(primary.monthlyUsd).toBe(29);
    expect(primary.recordedContributionUsd).toBeCloseTo(28.96, 6);
    // No mapped price means no contribution figure: null is not zero.
    expect(report.cost.perWorkspace.find((row) => row.workspaceKey === "pilot-2")?.recordedContributionUsd).toBeNull();
  });

  it("names the cost it cannot see instead of a total that reads as a margin", () => {
    expect(report.cost.notRecorded.length).toBeGreaterThan(2);
    expect(report.cost.notRecorded.join(" ")).toContain("OCR pages");
  });

  it("marks the sample join as unavailable with the reason, never as a rate", () => {
    expect(report.unjoinable.map((row) => row.id)).toEqual(["sample_view_to_compile"]);
    expect(report.unjoinable[0].refusal).toContain("no identifier");
  });

  it("names which half of each computable decision row this report does not hold", () => {
    expect(report.decision.computable.map((row) => row.id)).toEqual([
      "starts_without_candidate_or_approval",
      "first_success_without_payment",
      "payment_without_next_month_use",
    ]);
    for (const row of report.decision.computable) expect(row.missingHalf, row.id).toContain("funnel");
    expect(report.decision.unavailable.map((row) => row.id)).toEqual([
      "impressions_without_clicks",
      "visits_without_sample_opens",
      "samples_without_own_documents",
      "growth_without_contribution",
    ]);
    for (const row of report.decision.unavailable) expect(row.note.length).toBeGreaterThan(20);
  });

  it("caps the named rows without capping the totals", () => {
    const capped = buildActivationCohortReport({
      spend: [
        { tenant_id: "pilot-1", entry_kind: "settle", spent_delta_microusd: 5_000, created_at: "2026-12-03T00:00:00.000Z" },
        { tenant_id: "pilot-2", entry_kind: "settle", spent_delta_microusd: 7_000, created_at: "2026-12-03T00:00:00.000Z" },
      ],
      limit: 1,
    });
    expect(capped.cost.perWorkspace).toHaveLength(1);
    expect(capped.cost.workspacesWithRecordedSpend).toBe(2);
    expect(capped.cost.totalSpentUsd).toBeCloseTo(0.012, 6);
  });
});
