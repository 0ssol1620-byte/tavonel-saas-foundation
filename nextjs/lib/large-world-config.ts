/*
  Flag and bounds for the large-World build path (docs/adr/ADR-incremental-multi-doc-world-compile.md).

  The product reads the flag in one place: retrieval-store.ts orders the structure candidates when it is
  on. It changes no limit: COMPILE_MAX_DOCUMENTS stays in compile-limits.ts, and the retrieval index is
  still built inline by retrieval-compile.ts.
*/

/** Off unless the value is exactly `true`; unset, `false`, `1` and typos all keep today's behaviour. */
export function largeWorldCompileEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TAVONEL_LARGE_WORLD_COMPILE === "true";
}

/*
  Start values, uncalibrated. The one rate available is a single build reported on 2026-12-29: 6,766
  units in 254.4 s, about 37.6 ms a unit over the whole build (read, unit insert, embed, vector
  insert). At that rate a 128-unit batch is about 5 s and eight of them about 39 s, inside the 52 s a
  60 s worker turn has left after its settlement reserve (execution-budget.ts). The character bound
  exists because a section unit may carry 20,000 characters, so a unit count alone bounds nothing.
*/
export const RETRIEVAL_BUILD_BATCH_LIMITS = { maxUnits: 128, maxTextChars: 200_000 } as const;
export const RETRIEVAL_BUILD_MAX_BATCHES_PER_TICK = 8;
