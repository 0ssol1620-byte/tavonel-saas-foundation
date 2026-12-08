/* W36-11: the one flag the three compile-plan routes share. Read by the routes, never by the contract modules. */

export const PLAN_ROUTES_FLAG = "TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED";

/** Exactly "true" turns the routes on; anything else, unset included, leaves them 404 as before. */
export const planRoutesEnabled = (env: Readonly<Record<string, string | undefined>> = process.env): boolean =>
  env[PLAN_ROUTES_FLAG] === "true";
