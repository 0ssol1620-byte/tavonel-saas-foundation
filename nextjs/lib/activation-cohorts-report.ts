import {
  activationCohorts,
  cohortCounts,
  computableDecisionRows,
  DECISION_TABLE,
  type CohortName,
  type ExclusionReason,
} from "./activation-cohorts";
import {
  activationRecordsFromRows,
  processingCostByWorkspace,
  SAMPLE_VIEW_TO_COMPILE,
  UNRECORDED_PROCESSING_COST,
  type CohortSourceRows,
  type ProcessingSpendRow,
} from "./activation-cohorts-source";

/*
  §15.4's decision table, assembled into one report an operator can read.

  Masterplan §0-2 #4: the cohorts and the table existed, and nothing printed them, so the rows
  were "computable" in a test and unread in practice. This module is the assembly and
  `scripts/activation-cohort-report.mjs` is the reader; keeping the assembly pure is what lets
  `activation-cohorts-report.test.ts` hold the answers without a database.

  What the report is careful to say:

  - **The funnel half is not here.** Three rows compare a cohort with a server funnel event
    (`compile_started`, `candidate_ready`, `world_activated`, `subscription_started`). Those are
    one structured log line each, read from the platform's log drain, not from a table. Printing
    a ratio of one half of the comparison to the other would invent the other half, so the report
    names the half it has and the half it does not.
  - **Cost is a slice.** `processingCostByWorkspace` reads the retrieval ledger and nothing else;
    the costs it cannot see are printed beside it.
  - **The sample join does not exist.** `SAMPLE_VIEW_TO_COMPILE` is printed as a refusal with its
    reason, never as a rate.
*/

export const ACTIVATION_COHORT_REPORT_SCHEMA = "tavonel.activation_cohort_report.v1";

export type WorkspaceContributionRow = {
  workspaceKey: string;
  spentUsd: number;
  settlements: number;
  /** The plan's published monthly price, when a subscription names a configured price id. */
  monthlyUsd: number | null;
  /** `monthlyUsd - spentUsd` over recorded cost only; null when the price is unknown. */
  recordedContributionUsd: number | null;
};

export type ActivationCohortReport = {
  schema: typeof ACTIVATION_COHORT_REPORT_SCHEMA;
  cohorts: Record<CohortName, number>;
  excluded: Record<ExclusionReason, number>;
  /** Workspace-only rows that named no person this reading could resolve. */
  unattributed: Record<string, number>;
  /** Rows read per step before exclusions, so a zero cohort is explainable. */
  rowsRead: Record<string, number>;
  cost: {
    workspacesWithRecordedSpend: number;
    totalSpentUsd: number;
    perWorkspace: WorkspaceContributionRow[];
    notRecorded: readonly string[];
  };
  unjoinable: readonly { id: string; refusal: string }[];
  decision: {
    /** Rows this deployment can compute, with the inputs each compares. */
    computable: readonly { id: string; inputs: readonly string[]; missingHalf: string | null }[];
    /** Rows it cannot, with the reason the table gives. */
    unavailable: readonly { id: string; availability: string; note: string }[];
  };
};

const toUsd = (microusd: number) => Math.round(microusd) / 1_000_000;
const round6 = (value: number) => Math.round(value * 1_000_000) / 1_000_000;

/** The funnel half each computable row still needs, and why it is not in this report. */
const FUNNEL_HALF: Record<string, string | null> = {
  starts_without_candidate_or_approval: "funnel.compile_started, funnel.candidate_ready and funnel.world_activated are one log line each on the process log, not a table",
  first_success_without_payment: "funnel.subscription_started is a Paddle receipt applied to the billing projection",
  payment_without_next_month_use: "funnel.subscription_started is a Paddle receipt applied to the billing projection",
};

export function buildActivationCohortReport(input: CohortSourceRows & {
  spend?: readonly ProcessingSpendRow[];
  revenueUsdByWorkspace?: ReadonlyMap<string, number>;
  /** How many workspaces the cost table names. The rest are counted in the totals, not listed. */
  limit?: number;
}): ActivationCohortReport {
  const reading = activationRecordsFromRows(input);
  const cohortReading = activationCohorts(reading.records);
  const counts = cohortCounts(cohortReading);
  const costs = processingCostByWorkspace(input.spend ?? []);
  const perWorkspace: WorkspaceContributionRow[] = [...costs.entries()]
    .map(([workspaceKey, cost]) => {
      const monthlyUsd = input.revenueUsdByWorkspace?.get(workspaceKey) ?? null;
      const spentUsd = toUsd(cost.spentMicrousd);
      return {
        workspaceKey,
        spentUsd,
        settlements: cost.settlements,
        monthlyUsd,
        recordedContributionUsd: monthlyUsd === null ? null : round6(monthlyUsd - spentUsd),
      };
    })
    .sort((left, right) => right.spentUsd - left.spentUsd);

  return {
    schema: ACTIVATION_COHORT_REPORT_SCHEMA,
    cohorts: counts,
    excluded: cohortReading.excluded,
    unattributed: Object.fromEntries(Object.entries(reading.unattributed).map(([step, count]) => [step, String(count)])),
    rowsRead: Object.fromEntries(Object.entries(reading.rowsRead).map(([step, count]) => [step, String(count)])),
    cost: {
      workspacesWithRecordedSpend: perWorkspace.length,
      totalSpentUsd: round6(perWorkspace.reduce((total, row) => total + row.spentUsd, 0)),
      perWorkspace: perWorkspace.slice(0, Math.max(0, input.limit ?? 25)),
      notRecorded: UNRECORDED_PROCESSING_COST,
    },
    unjoinable: [SAMPLE_VIEW_TO_COMPILE].map(({ id, refusal }) => ({ id, refusal })),
    decision: {
      computable: computableDecisionRows().map((row) => ({
        id: row.id,
        inputs: row.inputs,
        missingHalf: FUNNEL_HALF[row.id] ?? null,
      })),
      unavailable: DECISION_TABLE.filter((row) => row.availability !== "computable").map((row) => ({
        id: row.id,
        availability: row.availability,
        note: row.availabilityNote,
      })),
    },
  };
}
