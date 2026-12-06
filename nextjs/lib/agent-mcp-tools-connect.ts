import { INPUT_INVALID, LINKS, NOT_FOUND, READ, READ_FAILED, UNAVAILABLE, deciding, exact, object, text, UUID, type AgentTool, type AgentToolContext, type AgentToolResult } from "./agent-mcp-tools";
import { guarded } from "./agent-mcp-tools-guard";
import { connectCohortRefusal, connectPlansEnabled } from "./connect/connect-flags";
import { DEFAULT_DEPS, listIngestPlans, readIngestPlan, type PlanSummary, type StoredPlan } from "./ingest-plans";
import { listSourceGrants, type SourceGrantView } from "./source-grants";

/*
  WO-CN-09 -- agent-side connect tools (surface A additions), behind TAVONEL_CONNECT_AGENT_TOOLS_ENABLED (exactly "true").

  Five reads of what a person's computers and ingest plans are doing, for the assistant to answer "where is my upload?" with:
  get_connect_status, list_ingest_plans, get_ingest_plan, get_ingest_progress, get_allowance. Each is read-only: it calls
  the same libraries the signed-in routes call (lib/source-grants.ts, lib/ingest-plans.ts) and performs no write. Nothing here
  approves a plan, raises an envelope, spends or revokes: those stay a person's act in the web app.

  The tool exists for a workspace only when the flag is on AND the Connect plan flag is on AND the workspace is in the Connect
  cohort (lib/connect/connect-flags.ts); otherwise tools/list does not name it and a call answers as an unknown tool does.

  Public and internal types are separate: every answer below is built field by field from a closed DTO; a stored plan, a grant row, a
  quote or a digest is never spread into it. What an answer never holds: a file name or path (a plan has none), a manifest or quote
  digest, the pricing fingerprint, a price in money, the bridge credential, the computer's label unless the person set
  `share_with_agent` above `aggregates`. Counts carry their denominators (`total`, `shown`, `truncated`).

  Scope of "mine": a person's computers are theirs alone (a grant is per person, as revoke is), so plans are shown only for the
  grants of the person this connection acts for. Another person's plan is an unknown id here.
*/

type Env = Readonly<Record<string, string | undefined>>;
export const CONNECT_AGENT_TOOLS_FLAG = "TAVONEL_CONNECT_AGENT_TOOLS_ENABLED";
/** Exactly "true" turns the five tools on; anything else, unset included, is off. */
export const connectAgentToolsEnabled = (env: Env = process.env): boolean => env[CONNECT_AGENT_TOOLS_FLAG] === "true";
/** The stage check of every tool in this file, for one workspace. */
export const connectAgentToolsAvailable = (workspaceKey: string, env: Env = process.env): boolean =>
  connectAgentToolsEnabled(env) && connectPlansEnabled(env) && connectCohortRefusal(workspaceKey, env) === null;

/** Computers and plans listed in one answer. Start values, uncalibrated. */
export const CONNECT_AGENT_PAGE = { computers: 20, plans: 50 } as const;

// ---- the agent's DTOs: closed, built field by field --------------------------------------------------------------------------

export type AgentComputerView = Readonly<{
  grantId: string; live: boolean; label: string | null; validUntil: string; lastUsedAt: string | null; routePolicy: string; shareWithAgent: string;
  filesLeft: number; creditsLeft: number; creditsPerPlanMax: number;
}>;
export type AgentPlanState = "draft" | "proposed" | "approved" | "transferring" | "paused" | "complete" | "withdrawn" | "expired" | "other";
export type AgentPlanSummaryView = Readonly<{
  planId: string; grantId: string; state: AgentPlanState; itemCount: number; cloudItemCount: number; quoted: boolean;
  createdAt: string; expiresAt: string; approvedAt: string | null;
}>;

const PLAN_STATES: readonly AgentPlanState[] = ["draft", "proposed", "approved", "transferring", "paused", "complete", "withdrawn", "expired", "other"];
/** A plan that is still draft or proposed past its end is expired; a state this code does not know is "other", so the counts always sum to the total. */
export function planStateOf(state: string, expired: boolean): AgentPlanState {
  if (expired && (state === "draft" || state === "proposed")) return "expired";
  return (PLAN_STATES as readonly string[]).includes(state) && state !== "other" ? state as AgentPlanState : "other";
}
const countsOf = (states: readonly AgentPlanState[]) => Object.fromEntries(PLAN_STATES.map((s) => [s, states.filter((x) => x === s).length])) as Record<AgentPlanState, number>;

export function computerView(grant: SourceGrantView): AgentComputerView {
  return {
    grantId: grant.grantId, live: grant.live, label: grant.shareWithAgent === "aggregates" ? null : grant.deviceLabel, validUntil: grant.validUntil,
    lastUsedAt: grant.lastUsedAt, routePolicy: grant.routePolicy, shareWithAgent: grant.shareWithAgent,
    filesLeft: Math.max(0, grant.envelope.maxFiles - grant.used.files), creditsLeft: Math.max(0, grant.envelope.maxCredits - grant.used.credits),
    creditsPerPlanMax: grant.envelope.maxCreditsPerPlan,
  };
}
function planSummaryView(plan: PlanSummary): AgentPlanSummaryView {
  return {
    planId: plan.planId, grantId: plan.grantId, state: planStateOf(plan.state, plan.expired), itemCount: plan.itemCount, cloudItemCount: plan.cloudItemCount,
    quoted: plan.quoted, createdAt: plan.createdAt, expiresAt: plan.expiresAt, approvedAt: plan.approvedAt,
  };
}

const num = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);
const rec = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null);
const slice = (value: unknown) => {
  const s = rec(value);
  return s === null ? null : { items: num(s.items), pages: num(s.pages), credits: num(s.credits) };
};

/** The quote as the assistant may tell it: figures in pages and credits and what still needs the person. No digest, fingerprint or money. */
export function quoteView(quote: StoredPlan["quote"]) {
  const q = rec(quote);
  if (q === null) return null;
  const totals = rec(q.totals);
  const credits = rec(totals?.credits);
  const fit = rec(q.fit);
  const consent = rec(q.consent);
  const missing = Array.isArray(consent?.missing) ? (consent!.missing as unknown[]).filter((x): x is "cloud_native" | "cloud_ocr" => x === "cloud_native" || x === "cloud_ocr") : [];
  const limitedBy = fit?.limitedBy === "pages" || fit?.limitedBy === "files" || fit?.limitedBy === "envelope" ? fit.limitedBy : null;
  return {
    quotedAt: typeof q.quotedAt === "string" ? q.quotedAt : null, expiresAt: typeof q.expiresAt === "string" ? q.expiresAt : null,
    cloudItems: num(totals?.cloudItems), pages: num(totals?.pages), credits: { estimate: num(credits?.estimate), max: num(credits?.max) },
    coveredNow: slice(fit?.coveredNow), needsMore: slice(fit?.needsMore), limitedBy,
    withinAllowance: typeof fit?.withinAllowance === "boolean" ? fit.withinAllowance : null,
    withinEnvelope: typeof fit?.withinEnvelope === "boolean" ? fit.withinEnvelope : null,
    consentMissing: missing,
  };
}

// ---- shared reads -----------------------------------------------------------------------------------------------------------

type Mine = { grants: SourceGrantView[]; plans: PlanSummary[]; grantsTruncated: boolean; plansTruncated: boolean };
async function readMine({ principal }: AgentToolContext): Promise<{ ok: true; mine: Mine } | { ok: false }> {
  const grants = await deciding(() => listSourceGrants(principal.workspaceKey, principal.userId));
  if (!grants?.ok) return { ok: false };
  const plans = await deciding(() => listIngestPlans(principal.workspaceKey));
  if (!plans?.ok) return { ok: false };
  const own = new Set(grants.grants.map((g) => g.grantId));
  return { ok: true, mine: { grants: grants.grants, plans: plans.plans.filter((p) => own.has(p.grantId)), grantsTruncated: grants.truncated, plansTruncated: plans.truncated } };
}

/** One plan this person's computers sent, or the one not-found answer (absent, another person's, another workspace's, or a read that failed). */
async function readOwnPlan(context: AgentToolContext, planId: string): Promise<{ ok: true; plan: StoredPlan; grant: SourceGrantView } | AgentToolResult & { ok: false }> {
  const { principal } = context;
  const found = await deciding(() => readIngestPlan(principal.workspaceKey, planId, null));
  if (!found?.ok) return found?.code === "NOT_FOUND" ? NOT_FOUND : READ_FAILED;
  const grants = await deciding(() => listSourceGrants(principal.workspaceKey, principal.userId));
  if (!grants?.ok) return READ_FAILED;
  const grant = grants.grants.find((g) => g.grantId === found.plan.grantId);
  return grant ? { ok: true, plan: found.plan, grant } : NOT_FOUND;
}

// ---- the five tools ---------------------------------------------------------------------------------------------------------

async function getConnectStatus(context: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  if (!exact(args, [])) return INPUT_INVALID;
  const read = await readMine(context);
  if (!read.ok) return UNAVAILABLE;
  const { grants, plans, grantsTruncated, plansTruncated } = read.mine;
  const byState = countsOf(plans.map((p) => planStateOf(p.state, p.expired)));
  return {
    ok: true,
    output: {
      computers: { total: grants.length, live: grants.filter((g) => g.live).length, shown: Math.min(grants.length, CONNECT_AGENT_PAGE.computers), truncated: grantsTruncated || grants.length > CONNECT_AGENT_PAGE.computers,
        items: grants.slice(0, CONNECT_AGENT_PAGE.computers).map(computerView) },
      plans: { total: plans.length, waitingForYou: byState.proposed, byState, truncated: plansTruncated },
      links: { connections: LINKS.connectSource, changes: LINKS.inbox },
    },
  };
}

async function listIngestPlansTool(context: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  if (!exact(args, [])) return INPUT_INVALID;
  const read = await readMine(context);
  if (!read.ok) return UNAVAILABLE;
  const { plans, plansTruncated } = read.mine;
  const shown = plans.slice(0, CONNECT_AGENT_PAGE.plans);
  return { ok: true, output: { plans: shown.map(planSummaryView), total: plans.length, shown: shown.length, truncated: plansTruncated || plans.length > shown.length } };
}

function planIdOf(args: unknown): string | null {
  const input = exact(args, ["planId"]);
  return input && text(input.planId, UUID) ? input.planId : null;
}

async function getIngestPlan(context: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  const planId = planIdOf(args);
  if (planId === null) return INPUT_INVALID;
  const own = await readOwnPlan(context, planId);
  if (!own.ok) return own;
  const { plan } = own;
  const approval = rec(plan.approval);
  return {
    ok: true,
    output: {
      planId: plan.planId, grantId: plan.grantId, state: planStateOf(plan.state, plan.expired), itemCount: plan.itemCount, cloudItemCount: plan.cloudItemCount,
      order: plan.order, quote: quoteView(plan.quote),
      approved: approval === null ? null : { items: Array.isArray(approval.approvedItemIds) ? approval.approvedItemIds.length : null, held: num(approval.heldItemCount), approvedAt: plan.approvedAt },
      createdAt: plan.createdAt, expiresAt: plan.expiresAt,
    },
  };
}

async function getIngestProgress(context: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  const planId = planIdOf(args);
  if (planId === null) return INPUT_INVALID;
  const own = await readOwnPlan(context, planId);
  if (!own.ok) return own;
  const { plan, grant } = own;
  const approval = rec(plan.approval);
  return {
    ok: true,
    output: {
      planId: plan.planId, state: planStateOf(plan.state, plan.expired), computerLive: grant.live,
      items: { inPlan: plan.itemCount, cloud: plan.cloudItemCount, approved: approval !== null && Array.isArray(approval.approvedItemIds) ? approval.approvedItemIds.length : null, held: approval === null ? null : num(approval.heldItemCount) },
      // Nothing records an item as sent yet (the upload step, CN-07, is not built): say so, never a zero that reads as a measurement.
      transfer: { recorded: false, itemsSent: null },
      approvedSpend: { files: plan.approvedFiles, bytes: plan.approvedBytes, credits: plan.approvedCredits },
      envelope: { filesLeft: Math.max(0, plan.grant.maxFiles - plan.grant.usedFiles), creditsLeft: Math.max(0, plan.grant.maxCredits - plan.grant.usedCredits), creditsPerPlanMax: plan.grant.maxCreditsPerPlan },
    },
  };
}

async function getAllowance(context: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  if (!exact(args, [])) return INPUT_INVALID;
  const { principal } = context;
  const allowance = await deciding(() => DEFAULT_DEPS.allowance(principal.workspaceKey, principal.userId));
  if (!allowance?.ok) return UNAVAILABLE;
  const grants = await deciding(() => listSourceGrants(principal.workspaceKey, principal.userId));
  if (!grants?.ok) return UNAVAILABLE;
  const live = grants.grants.filter((g) => g.live);
  const shown = live.slice(0, CONNECT_AGENT_PAGE.computers);
  return {
    ok: true,
    output: {
      // A display bound at the standard page price, not a reservation: a complex page can cost up to 1.5 times as much.
      pagesLeft: allowance.pagesLeft, basis: "standard_page_price_display_bound",
      computers: { live: live.length, shown: shown.length, truncated: grants.truncated || live.length > shown.length,
        envelopes: shown.map((g) => ({ grantId: g.grantId, filesLeft: Math.max(0, g.envelope.maxFiles - g.used.files), creditsLeft: Math.max(0, g.envelope.maxCredits - g.used.credits), creditsPerPlanMax: g.envelope.maxCreditsPerPlan })) },
      links: { upgrade: "/billing" },
    },
  };
}

// ---- the table ----------------------------------------------------------------------------------------------------------------

const PLAN_ID = { planId: { type: "string", pattern: UUID.source } } as const;
const tool = (name: string, description: string, inputSchema: AgentTool["inputSchema"], handler: AgentTool["handler"]): AgentTool => ({
  name, mode: "read", scope: "agent:read", annotations: READ, description, inputSchema, handler: guarded(name, connectAgentToolsAvailable, handler),
});

export const CONNECT_AGENT_TOOLS: readonly AgentTool[] = [
  tool("get_connect_status", "Your connected computers (live, limits left) and a count of your ingest plans by state. Nothing is changed.", object({}), getConnectStatus),
  tool("list_ingest_plans", "Ingest plans your computers sent: state, item counts, when each ends. No file names. Nothing is changed.", object({}), listIngestPlansTool),
  tool("get_ingest_plan", "One ingest plan: state, counts and the quote in pages and credits, and what still needs your agreement. Nothing is changed.", object(PLAN_ID, ["planId"]), getIngestPlan),
  tool("get_ingest_progress", "How far one ingest plan has got: items approved and held, what the approval reserved, what your computer's limits have left. Nothing is changed.", object(PLAN_ID, ["planId"]), getIngestProgress),
  tool("get_allowance", "Pages your allowance covers now and what each live computer may still send. Nothing is changed.", object({}), getAllowance),
];

/** The tools this workspace has right now: none unless the flag, the Connect plan stage and the cohort all hold. */
export const connectAgentToolsFor = (workspaceKey: string, env: Env = process.env): readonly AgentTool[] =>
  (connectAgentToolsAvailable(workspaceKey, env) ? CONNECT_AGENT_TOOLS : []);
