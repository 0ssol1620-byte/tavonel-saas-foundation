/*
  Flag for the v2 cross-World ask (verdict engine v2-cross-world-verdict.ts, migration 20261229070000).

  On, the remote MCP serves `ask_across_worlds` (lib/remote-mcp-v2-tools.ts). Nothing writes the answer tables yet.
*/

/** Off unless the value is exactly `true`; unset, `false`, `1` and typos all keep today's behaviour. */
export function crossWorldAskEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TAVONEL_CROSS_WORLD_ASK === "true";
}
