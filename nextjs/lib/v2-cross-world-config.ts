/*
  Flag for the v2 cross-World ask (verdict engine v2-cross-world-verdict.ts, migration 20261229190000).

  Nothing in the product reads this module yet: there is no `ask_across_worlds` tool, fan-out runner or route, so
  turning the flag on changes no behaviour in this change.
*/

/** Off unless the value is exactly `true`; unset, `false`, `1` and typos all keep today's behaviour. */
export function crossWorldAskEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TAVONEL_CROSS_WORLD_ASK === "true";
}
