/*
  Flag for the v2 entity registry and document tags (migration 20261229041000).

  Nothing in the product reads this module yet: no route, compile step or retrieval path touches the four tables, so
  turning the flag on changes no behaviour in this change.
*/

/** Off unless the value is exactly `true`; unset, `false`, `1` and typos all keep today's behaviour. */
export function entityRegistryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TAVONEL_ENTITY_REGISTRY === "true";
}
