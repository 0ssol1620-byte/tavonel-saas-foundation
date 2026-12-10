#!/usr/bin/env node
/**
 * Read-only activation cohort report: §15.3's A1/A2/A3/R1 over the rows this deployment keeps,
 * with §15.4's decision table and the per-workspace processing spend beside it.
 *
 *   pnpm exec node --experimental-transform-types --import ./scripts/router/register-ts-loader.mjs \
 *     scripts/activation-cohort-report.mjs -- [--since 2026-09-01] [--limit 25] [--json]
 *
 * (Run from `nextjs/`. There is no `package.json` script for it on purpose: that file is a
 * reviewed marketing-tooling surface in `scripts/repair-scope.mjs`, and an operator command does
 * not need to move it.)
 *
 * It never writes, never mints a token, never calls a model provider and never prints a document,
 * a filename or a question. Every column it reads is named in `lib/activation-cohorts-source.ts`;
 * the assembly is `lib/activation-cohorts-report.ts`, which `activation-cohorts-report.test.ts`
 * holds without a database so a wrong number fails there rather than in a report somebody read.
 *
 * What a reader should expect before running it:
 *
 *   - A1 is a compile job that reached `review_required` or `ready`; R1 is a second promoted
 *     version of the same collection. Both name the person who did it.
 *   - A2 is the monthly knowledge-query meter and A3 is the remote MCP audit. Neither names a
 *     member, so both are attributed to the workspace owner and the report says so; a workspace
 *     whose owner cannot be resolved is counted under `unattributed` and dropped.
 *   - The spend half is the retrieval ledger (`model_provider_spend_ledger`), which is the only
 *     processing cost recorded in money per workspace. OCR, CDR and Compile are not, and the
 *     report prints that list rather than a margin that would look complete.
 *
 * Needs NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (the service role: these tables
 * grant no browser role anything, which is why this is an operator command and not a route).
 */

import { pathToFileURL } from "node:url";

import { readSupabaseAdminConfig, supabaseAdminRequest } from "../lib/supabase-admin.ts";
import { buildActivationCohortReport } from "../lib/activation-cohorts-report.ts";
import { findOfferByPriceId } from "../lib/billing-catalog.ts";

const WORKSPACE = /^pilot-[A-Za-z0-9]{1,16}$/;
const PAGE = 1000;
const MAX_ROWS = 20_000;

export const ACTIVATION_COHORT_CLI = "tavonel.activation_cohort_report.cli.v1";

export function args(argv) {
  const options = { since: null, limit: 25, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === "--json") { options.json = true; continue; }
    if (value === "--since") {
      options.since = argv[index + 1] ?? null;
      index += 1;
      continue;
    }
    if (value === "--limit") {
      const parsed = Number(argv[index + 1]);
      if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 500) options.limit = parsed;
      index += 1;
      continue;
    }
    throw new Error(`unknown argument: ${value}`);
  }
  if (options.since !== null && !/^\d{4}-\d{2}-\d{2}$/.test(options.since)) throw new Error("--since takes YYYY-MM-DD");
  return options;
}

/** One bounded PostgREST read. `table` may carry its own filters; this adds `select`/paging. */
async function readAll(config, table, select) {
  const separator = table.includes("?") ? "&" : "?";
  const rows = [];
  for (let offset = 0; offset < MAX_ROWS; offset += PAGE) {
    const response = await supabaseAdminRequest(
      config,
      `/rest/v1/${table}${separator}select=${select}&limit=${PAGE}&offset=${offset}`,
      { signal: AbortSignal.timeout(20_000) },
    );
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      throw new Error(`${table} ${response.status}: ${body.slice(0, 200)}`);
    }
    const page = await response.json();
    if (!Array.isArray(page)) throw new Error(`${table} did not answer with a row list`);
    rows.push(...page);
    if (page.length < PAGE) break;
  }
  return rows;
}

const workspace = (value) => (typeof value === "string" && WORKSPACE.test(value) ? value : null);

const iso = (value) => {
  if (typeof value !== "string") return "";
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : "";
};

const integer = (value) => (Number.isSafeInteger(value) ? value : 0);

/** Rows the report is built from, projected field by field so a new column cannot reach the terminal. */
export function projectRows(raw) {
  return {
    compileJobs: raw.compileJobs.map((row) => ({
      job_id: String(row.job_id ?? ""),
      workspace_key: workspace(row.workspace_key) ?? "",
      created_by_user_id: String(row.created_by_user_id ?? ""),
      collection_id: typeof row.collection_id === "string" ? row.collection_id : null,
      state: String(row.state ?? ""),
      created_at: iso(row.created_at),
    })).filter((row) => row.workspace_key && row.created_by_user_id && row.created_at),
    worldVersions: raw.worldVersions.map((row) => ({
      workspace_key: workspace(row.workspace_key) ?? "",
      collection_id: String(row.collection_id ?? ""),
      manifest_digest: String(row.manifest_digest ?? ""),
      created_by: String(row.created_by ?? ""),
      created_at: iso(row.created_at),
      first_promoted_at: iso(row.first_promoted_at),
    })).filter((row) => row.workspace_key && row.collection_id && row.created_by && row.created_at && row.first_promoted_at),
    queryWindows: raw.queryWindows.map((row) => ({
      workspace_key: workspace(row.workspace_key) ?? "",
      window_started_at: iso(row.window_started_at),
      used_units: integer(row.used_units),
    })).filter((row) => row.workspace_key && row.window_started_at),
    mcpToolCalls: raw.mcpToolCalls.map((row) => ({
      workspace_key: workspace(row.workspace_key) ?? "",
      created_at: iso(row.created_at),
      tool: typeof row.tool === "string" ? row.tool : null,
      outcome: String(row.outcome ?? ""),
    })).filter((row) => row.workspace_key && row.created_at),
    spend: raw.spend.map((row) => ({
      tenant_id: workspace(row.tenant_id) ?? "",
      entry_kind: String(row.entry_kind ?? ""),
      spent_delta_microusd: integer(row.spent_delta_microusd),
      created_at: iso(row.created_at),
    })).filter((row) => row.tenant_id),
  };
}

/**
 * The access tier per workspace, in the same vocabulary `/workspace` uses: an operator grant is
 * `owner` (the grant table is per user, so it is read against the workspace's owner), a live
 * trial is `trial`, an active subscription is `paid`, and anything else stays `unknown` rather
 * than being guessed into a bucket.
 */
export function accessTiers({ billingAccounts, trials, grantedUserIds, ownerByWorkspace }) {
  const access = new Map();
  for (const [workspaceKey, userId] of ownerByWorkspace) {
    if (grantedUserIds.has(userId)) access.set(workspaceKey, "owner");
  }
  for (const row of trials) {
    const workspaceKey = workspace(row.workspace_key);
    if (workspaceKey && row.status === "trialing" && !access.has(workspaceKey)) access.set(workspaceKey, "trial");
  }
  for (const row of billingAccounts) {
    const workspaceKey = workspace(row.workspace_key);
    if (workspaceKey && row.subscription_status === "active") access.set(workspaceKey, "paid");
  }
  return access;
}

/** The plan's monthly price per workspace, from the price id its subscription carries. */
export function revenueByWorkspace({ billingAccounts, subscriptions }, env) {
  const priceBySubscription = new Map();
  for (const row of subscriptions) {
    if (typeof row.paddle_subscription_id === "string" && typeof row.paddle_price_id === "string") {
      priceBySubscription.set(row.paddle_subscription_id, row.paddle_price_id);
    }
  }
  const revenue = new Map();
  for (const row of billingAccounts) {
    const workspaceKey = workspace(row.workspace_key);
    const priceId = typeof row.paddle_subscription_id === "string" ? priceBySubscription.get(row.paddle_subscription_id) : null;
    if (!workspaceKey || !priceId) continue;
    const offer = findOfferByPriceId(priceId, env);
    if (offer && typeof offer.priceUsd === "number") revenue.set(workspaceKey, offer.priceUsd);
  }
  return revenue;
}

async function main() {
  const options = args(process.argv.slice(2));
  const config = readSupabaseAdminConfig();
  if (!config) {
    console.error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required; this report reads the database directly.");
    process.exitCode = 2;
    return;
  }
  const since = options.since ?? new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const sinceStamp = `gte.${since}T00:00:00Z`;

  const [compileJobs, worldVersions, queryWindows, mcpToolCalls, spend, owners, billingAccounts, trials, grants, subscriptions] = await Promise.all([
    readAll(config, `foundation_compile_jobs?created_at=${sinceStamp}`, "job_id,workspace_key,created_by_user_id,collection_id,state,created_at"),
    readAll(config, "foundation_world_versions", "workspace_key,collection_id,manifest_digest,created_by,created_at,first_promoted_at"),
    readAll(config, `foundation_knowledge_query_windows?window_started_at=${sinceStamp}`, "workspace_key,window_started_at,used_units"),
    readAll(config, `foundation_mcp_audit_events?created_at=${sinceStamp}`, "workspace_key,created_at,tool,outcome"),
    readAll(config, "model_provider_spend_ledger", "tenant_id,entry_kind,spent_delta_microusd,created_at"),
    readAll(config, "foundation_workspace_members?role=eq.owner&state=eq.active", "workspace_key,user_id"),
    readAll(config, "foundation_billing_accounts", "workspace_key,user_id,subscription_status,paddle_subscription_id"),
    readAll(config, "foundation_self_service_trials", "workspace_key,status"),
    readAll(config, "foundation_account_access_grants?active=eq.true", "user_id"),
    readAll(config, "paddle_subscriptions", "paddle_subscription_id,paddle_price_id"),
  ]);

  const ownerByWorkspace = new Map();
  for (const row of owners) {
    const workspaceKey = workspace(row.workspace_key);
    if (workspaceKey && typeof row.user_id === "string") ownerByWorkspace.set(workspaceKey, row.user_id);
  }
  const grantedUserIds = new Set(grants.map((row) => row.user_id).filter((value) => typeof value === "string"));

  const report = buildActivationCohortReport({
    ...projectRows({ compileJobs, worldVersions, queryWindows, mcpToolCalls, spend }),
    access: accessTiers({ billingAccounts, trials, grantedUserIds, ownerByWorkspace }),
    revenueUsdByWorkspace: revenueByWorkspace({ billingAccounts, subscriptions }, process.env),
    attribution: {
      basis: "workspace_owner",
      resolve: (workspaceKey) => ownerByWorkspace.get(workspaceKey) ?? null,
    },
    limit: options.limit,
  });

  if (options.json) {
    console.log(JSON.stringify({ cli: ACTIVATION_COHORT_CLI, since, report }, null, 2));
    return;
  }

  console.log(`Activation cohorts since ${since} (A1/A2/A3/R1, §15.3)`);
  console.log(`  A1 candidate   ${report.cohorts.A1}`);
  console.log(`  A2 answered    ${report.cohorts.A2}   (monthly query meter, attributed to the workspace owner)`);
  console.log(`  A3 external    ${report.cohorts.A3}   (MCP tool calls with outcome ok, same attribution)`);
  console.log(`  R1 repeat      ${report.cohorts.R1}`);
  console.log(`  excluded       ${Object.entries(report.excluded).map(([reason, count]) => `${reason}=${count}`).join(" ") || "none"}`);
  console.log(`  unattributed   ${Object.entries(report.unattributed).map(([step, count]) => `${step}=${count}`).join(" ") || "none"}`);
  console.log(`  rows read      ${Object.entries(report.rowsRead).map(([step, count]) => `${step}=${count}`).join(" ") || "none"}`);
  console.log("");
  console.log(`Recorded processing spend (retrieval ledger only): $${report.cost.totalSpentUsd.toFixed(4)} across ${report.cost.workspacesWithRecordedSpend} workspaces`);
  for (const row of report.cost.perWorkspace) {
    const money = row.monthlyUsd === null ? "no price id mapped" : `$${row.monthlyUsd}/mo, recorded contribution $${row.recordedContributionUsd?.toFixed(4)}`;
    console.log(`  ${row.workspaceKey}  $${row.spentUsd.toFixed(4)} over ${row.settlements} settlements  (${money})`);
  }
  console.log(`  not recorded: ${report.cost.notRecorded.join("; ")}`);
  console.log("");
  console.log("Decision rows this deployment can compute:");
  for (const row of report.decision.computable) {
    console.log(`  ${row.id}: ${row.inputs.join(" vs ")}${row.missingHalf ? ` -- the funnel half is ${row.missingHalf}` : ""}`);
  }
  console.log("Decision rows it cannot:");
  for (const row of report.decision.unavailable) console.log(`  ${row.id} (${row.availability}): ${row.note}`);
  console.log("");
  for (const row of report.unjoinable) console.log(`Not joinable -- ${row.id}: ${row.refusal}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
