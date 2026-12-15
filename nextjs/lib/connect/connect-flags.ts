/*
  WO-CN-05 / WO-CN-06 — the two switches of the Connect server routes. Both default OFF: only the exact string "true" turns a
  flag on, and anything else, unset included, is off (design 13). A workspace is in the cohort when its
  exact key is listed, the list is at most CONNECT_COHORT_MAX long, and a malformed or over-long list admits nobody.
  General availability is the one other cohort value: exactly `all`, alone. It drops the workspace list and
  nothing else -- both flags, the signed-in session and every approval still hold -- and `all` beside a
  workspace key is still a configuration error that admits nobody.

  TAVONEL_CONNECT_BRIDGE_ENABLED   device login, source grants, the Bridge credential and every route a Bridge calls
  TAVONEL_CONNECT_PLAN_ENABLED     ingest plans and their quote and approval; needs the Bridge flag as well
  TAVONEL_CONNECT_COHORT           comma-separated workspace keys, at most CONNECT_COHORT_MAX, or exactly `all`

  The kill switch is the revoke-all route (it works with every flag off); unsetting a flag is the reversible lever.
*/
type Env = Readonly<Record<string, string | undefined>>;

/** Workspaces in TAVONEL_CONNECT_COHORT. Start value, uncalibrated. */
export const CONNECT_COHORT_MAX = 20;
const COHORT_WORKSPACE = /^pilot-[A-Za-z0-9]{1,16}$/;

export const connectBridgeEnabled = (env: Env = process.env): boolean => env.TAVONEL_CONNECT_BRIDGE_ENABLED === "true";
export const connectPlansEnabled = (env: Env = process.env): boolean =>
  connectBridgeEnabled(env) && env.TAVONEL_CONNECT_PLAN_ENABLED === "true";

export type ConnectCohortRefusal = "CONNECT_COHORT_EXCLUDED" | "CONNECT_COHORT_CONFIG_INVALID";
export const CONNECT_COHORT_ALL = "all";
/** Null when the workspace is listed, or the cohort is `all` and the key is a workspace key. Both refusals mean "outside the cohort", and callers answer them exactly like a route that does not exist. */
export function connectCohortRefusal(workspaceKey: string, env: Env = process.env): ConnectCohortRefusal | null {
  if (env.TAVONEL_CONNECT_COHORT === CONNECT_COHORT_ALL) return COHORT_WORKSPACE.test(workspaceKey) ? null : "CONNECT_COHORT_EXCLUDED";
  const ids = (env.TAVONEL_CONNECT_COHORT ?? "").split(",").map((id) => id.trim());
  if (ids.length > CONNECT_COHORT_MAX || !ids.every((id) => COHORT_WORKSPACE.test(id))) return "CONNECT_COHORT_CONFIG_INVALID";
  return ids.includes(workspaceKey) ? null : "CONNECT_COHORT_EXCLUDED";
}
