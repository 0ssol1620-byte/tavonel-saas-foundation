import type { ActivationRecord, ActivationStep } from "./activation-cohorts";

/*
  §15.3's cohorts, read from the rows this product already keeps.

  `lib/activation-cohorts.ts` computes A1/A2/A3/R1 from `ActivationRecord`s and deliberately
  carries no store: the calculation is pure, and persistence is a decision. Masterplan §0-2 #4
  found the consequence -- three of the seven §15.4 rows were marked computable and nothing in
  the deployment computed them, because nothing turned a compile job or a query meter into a
  record. This module is that turn, and `scripts/activation-cohort-report.mjs` is the operator
  surface that prints it.

  Three rules, and each one is a way the reading could have been wrong:

  1. **An actor is never invented.** A1 and R1 happen on rows that name the person
     (`foundation_compile_jobs.created_by_user_id`, `foundation_world_versions.created_by`). A2 and
     A3 happen on rows that name only a workspace -- the monthly knowledge-query meter has no user
     column, and the MCP audit names the workspace and the tool, not the member who connected an
     assistant. So the caller must pass an `attribution` function and say on what basis it
     attributes; a workspace whose owner cannot be resolved is counted as `unattributed` and its
     record is dropped rather than keyed to a guess.
  2. **A row that is not evidence is not a record.** A compile job in `draft` is not a candidate; a
     query window with no units used is not an answer; an MCP call that ended in `tool_error` is an
     attempt. §15.2's rule -- a product event is a server state or a real consumer receipt -- is
     the same rule here.
  3. **A corpus keeps its identity.** A1's corpus key is the collection the candidate belongs to,
     and a job with no collection yet is keyed by the job, because two jobs that produced two
     candidates really are two corpora for R1's purposes. R1 is a second version of the same
     collection, which is what "the World was promoted again over the manifest it replaced" means
     in `foundation_world_versions`.

  The public sample is absent on purpose and cannot be added here: sample views are a
  consent-gated browser measurement with no identifier, so there is nothing to join A1 to and this
  module will not manufacture one (see `SAMPLE_VIEW_TO_COMPILE` below and §15.1).
*/

/** The states in which a compile job has produced something a person can review or activate. */
const CANDIDATE_STATES: ReadonlySet<string> = new Set(["review_required", "ready"]);

export type CompileJobRow = {
  job_id: string;
  workspace_key: string;
  created_by_user_id: string;
  collection_id: string | null;
  state: string;
  created_at: string;
};

export type WorldVersionRow = {
  workspace_key: string;
  collection_id: string;
  manifest_digest: string;
  created_by: string;
  created_at: string;
  first_promoted_at: string;
};

/** `foundation_knowledge_query_windows`: one row per workspace per month, with the units used. */
export type QueryWindowRow = {
  workspace_key: string;
  window_started_at: string;
  used_units: number;
};

/** `foundation_mcp_audit_events`: the remote MCP's own receipt of a tool call. */
export type McpToolCallRow = {
  workspace_key: string;
  created_at: string;
  tool: string | null;
  outcome: string;
};

/**
 * How a workspace-only row becomes a cohort member. `resolve` returns the person the row is
 * attributed to, or null; `basis` is printed in the report so a reader knows what the number is.
 */
export type WorkspaceAttribution = {
  resolve: (workspaceKey: string) => string | null;
  /** "workspace_owner" is the only basis this deployment can offer today. */
  basis: "workspace_owner";
};

export type CohortSourceRows = {
  compileJobs?: readonly CompileJobRow[];
  worldVersions?: readonly WorldVersionRow[];
  queryWindows?: readonly QueryWindowRow[];
  mcpToolCalls?: readonly McpToolCallRow[];
  /** Workspace access tier, from the billing projection, the trial table or an owner grant. */
  access?: ReadonlyMap<string, ActivationRecord["accessSource"]>;
  attribution?: WorkspaceAttribution;
};

export type CohortSourceReading = {
  records: readonly ActivationRecord[];
  /** Workspace-only rows this reading could not attribute to a person, by step. */
  unattributed: Partial<Record<ActivationStep, number>>;
  /** Rows read per step, before exclusions: what the query returned, so a zero is explainable. */
  rowsRead: Partial<Record<ActivationStep, number>>;
};

const accessOf = (rows: CohortSourceRows, workspaceKey: string) => rows.access?.get(workspaceKey) ?? "unknown";

export function activationRecordsFromRows(rows: CohortSourceRows): CohortSourceReading {
  const records: ActivationRecord[] = [];
  const unattributed: Partial<Record<ActivationStep, number>> = {};
  const rowsRead: Partial<Record<ActivationStep, number>> = {};
  const noteUnattributed = (step: ActivationStep) => {
    unattributed[step] = (unattributed[step] ?? 0) + 1;
  };
  const noteRead = (step: ActivationStep, count = 1) => {
    rowsRead[step] = (rowsRead[step] ?? 0) + count;
  };

  /* A1 -- a candidate exists for this corpus. The actor is the row's own creator. */
  for (const job of rows.compileJobs ?? []) {
    if (!CANDIDATE_STATES.has(job.state)) continue;
    noteRead("candidate_created");
    records.push({
      workspaceKey: job.workspace_key,
      userId: job.created_by_user_id,
      accessSource: accessOf(rows, job.workspace_key),
      origin: "customer_documents",
      corpusKey: job.collection_id ?? `job:${job.job_id}`,
      step: "candidate_created",
      at: job.created_at,
    });
  }

  /* R1 -- the same collection promoted again. Every version after the first is a revision. */
  const versions = new Map<string, WorldVersionRow[]>();
  for (const version of rows.worldVersions ?? []) {
    const key = JSON.stringify([version.workspace_key, version.collection_id]);
    versions.set(key, [...(versions.get(key) ?? []), version]);
  }
  for (const [, list] of versions) {
    if (list.length < 2) continue;
    const ordered = [...list].sort((left, right) => Date.parse(left.first_promoted_at) - Date.parse(right.first_promoted_at));
    for (const revision of ordered.slice(1)) {
      noteRead("source_revision");
      records.push({
        workspaceKey: revision.workspace_key,
        userId: revision.created_by,
        accessSource: accessOf(rows, revision.workspace_key),
        origin: "customer_documents",
        corpusKey: revision.collection_id,
        step: "source_revision",
        at: revision.created_at,
      });
    }
  }

  /* A2 and A3 -- workspace-level rows. Attributed only through the caller's stated basis. */
  const attributed = (workspaceKey: string): string | null => rows.attribution?.resolve(workspaceKey) ?? null;

  for (const window of rows.queryWindows ?? []) {
    if (!Number.isSafeInteger(window.used_units) || window.used_units < 1) continue;
    noteRead("grounded_answer");
    const userId = attributed(window.workspace_key);
    if (userId === null) {
      noteUnattributed("grounded_answer");
      continue;
    }
    records.push({
      workspaceKey: window.workspace_key,
      userId,
      accessSource: accessOf(rows, window.workspace_key),
      // The meter counts a workspace's answers per month; the corpus they were asked over is not
      // on the row, so this record does not claim one.
      origin: "customer_documents",
      corpusKey: `workspace:${window.workspace_key}`,
      step: "grounded_answer",
      at: window.window_started_at,
    });
  }

  for (const call of rows.mcpToolCalls ?? []) {
    if (call.outcome !== "ok") continue;
    noteRead("external_consumption");
    const userId = attributed(call.workspace_key);
    if (userId === null) {
      noteUnattributed("external_consumption");
      continue;
    }
    records.push({
      workspaceKey: call.workspace_key,
      userId,
      accessSource: accessOf(rows, call.workspace_key),
      origin: "customer_documents",
      corpusKey: `workspace:${call.workspace_key}`,
      step: "external_consumption",
      at: call.created_at,
    });
  }

  return { records, unattributed, rowsRead };
}

/*
  "The sample is viewed, but the reader never uses their own documents" (§15.4, row 3).

  The row is `not_joinable` and this constant is why, written once so the report can state it
  instead of an operator concluding the number is missing by accident. Sample views are counted
  by the consent-gated marketing analytics with no identifier, on purpose (§15.1): the price of
  learning whether a sample viewer came back is tracking a person who declined analytics, which
  is the trade this deployment refuses. So the two sides are reported apart and never divided.
*/
export const SAMPLE_VIEW_TO_COMPILE = {
  id: "sample_view_to_compile",
  refusal:
    "A sample view is a consent-gated browser event with no identifier; an A1 record is a server row with a user and a workspace. No join key exists between them, so the two are reported side by side and never as a rate.",
} as const;

/*
  Per-workspace processing cost, from the one ledger that records it.

  `model_provider_spend_ledger` holds a row per reservation and settlement in micro-USD, keyed by
  `tenant_id`, which is the workspace key (`lib/model-provider-spend.ts` passes the value the
  retrieval governance passes, and `lib/retrieval-runtime-config.ts` passes `workspaceKey`). That
  makes recorded spend attributable per workspace, which is what §15.4's last row said did not
  exist.

  What it is not: the whole cost. It is the embedder and reranker this deployment runs through
  RunPod. OCR (Mistral, per page), the CDR and the Compile turn are recorded as credits and
  pages, not as money, so a "contribution" computed from this ledger alone is a slice of cost and
  must not be printed as a margin. `processingCostByWorkspace` therefore returns what it has and
  names what it does not.
*/
export type ProcessingSpendRow = {
  tenant_id: string;
  entry_kind: string;
  spent_delta_microusd: number;
  created_at: string;
};

export type WorkspaceProcessingCost = {
  /** Settled spend, in micro-USD. Reservations are not spend and are not added. */
  spentMicrousd: number;
  /** Settlements counted, so a single zero-cost settle is not read as "no usage". */
  settlements: number;
};

export function processingCostByWorkspace(rows: readonly ProcessingSpendRow[]): Map<string, WorkspaceProcessingCost> {
  const byWorkspace = new Map<string, WorkspaceProcessingCost>();
  for (const row of rows) {
    if (row.entry_kind !== "settle") continue;
    if (!Number.isFinite(row.spent_delta_microusd) || row.spent_delta_microusd < 0) continue;
    const current = byWorkspace.get(row.tenant_id) ?? { spentMicrousd: 0, settlements: 0 };
    byWorkspace.set(row.tenant_id, {
      spentMicrousd: current.spentMicrousd + row.spent_delta_microusd,
      settlements: current.settlements + 1,
    });
  }
  return byWorkspace;
}

/** The costs this deployment does not record as money per workspace, named so no total hides them. */
export const UNRECORDED_PROCESSING_COST = [
  "OCR pages (Mistral, billed per page)",
  "content disarm and reconstruction (Google Cloud Run)",
  "the Compile turn and its retries (recorded as credits, not money)",
  "support time",
] as const;
