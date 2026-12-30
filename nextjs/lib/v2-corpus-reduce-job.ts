/*
  One cron tick of corpus_reduce (TAVONEL_CORPUS_REDUCE): a bounded number of corpora, each synced (when the caller can
  read its documents) and then advanced by a bounded number of runner turns. app/api/internal/corpus-reduce-tick runs it, through v2-corpus-reduce-runtime.
*/
import { corpusReduceEnabled } from "./v2-corpus-reduce";
import { syncCorpusPlan, type CorpusSyncPorts, type CorpusSyncResult } from "./v2-corpus-reduce-planner-sync";
import { runCorpusReduceTurn, type CorpusRunnerPorts, type CorpusTurnResult } from "./v2-corpus-reduce-runner";
import type { StoredCorpusPlan } from "./v2-corpus-reduce-store";
import { fail, selectAll, v2Transport, type V2Result, type V2StoreOptions } from "./v2-postgrest";

export const MAX_CORPORA_PER_TICK = 4;
export const MAX_TURNS_PER_CORPUS = 3;

export type CorpusCandidate = { workspaceKey: string; corpusId: string };

export type CorpusPlanStatus = StoredCorpusPlan["status"];

/** Rows a runner turn can move. The default of listCorpusReduceCandidates. */
export const CORPUS_BUILD_STATUSES: readonly CorpusPlanStatus[] = ["planned", "building"];

/**
 * Every row syncCorpusPlan may have to plan again: a `ready` or `failed` corpus whose documents changed, and one a
 * source deletion `invalidated`. A tick listing these needs `sync` ports from `open`, or those three do not move.
 */
export const CORPUS_SYNC_STATUSES: readonly CorpusPlanStatus[] = [...CORPUS_BUILD_STATUSES, "ready", "failed", "invalidated"];

/**
 * Stored corpora in one of `statuses` (CORPUS_BUILD_STATUSES unless given; pass CORPUS_SYNC_STATUSES to also sync
 * settled and invalidated ones), in a stable order. A corpus with no row yet is not here: its first
 * syncCorpusPlan call comes from whatever knows its documents.
 */
export async function listCorpusReduceCandidates(
  options: V2StoreOptions = {},
  statuses: readonly CorpusPlanStatus[] = CORPUS_BUILD_STATUSES,
): Promise<V2Result<CorpusCandidate[]>> {
  if (!corpusReduceEnabled((options.env ?? process.env) as NodeJS.ProcessEnv)) return fail("V2_STORE_DISABLED");
  const request = v2Transport(options);
  if (!request.ok) return request;
  // Deliberately across workspaces: the cron is infrastructure, and each row is then worked under its own key.
  const rows = await selectAll<{ workspace_key: string; corpus_id: string }>(request.value, "v2_corpus_reduce_plans", {
    status: `in.(${statuses.join(",")})`,
    select: "workspace_key,corpus_id",
    order: "workspace_key.asc,corpus_id.asc",
  });
  if (!rows.ok) return rows;
  return { ok: true, value: rows.value.map((row) => ({ workspaceKey: row.workspace_key, corpusId: row.corpus_id })) };
}

export type CorpusJobPorts = {
  listCandidates(): Promise<V2Result<CorpusCandidate[]>>;
  /** `null` to leave the corpus alone, for example when no member can be named for its compiles. */
  open(candidate: CorpusCandidate): Promise<{ runner: CorpusRunnerPorts; sync?: CorpusSyncPorts } | null>;
  now(): number;
};

export type CorpusJobReport = CorpusCandidate & {
  sync?: CorpusSyncResult["outcome"];
  turns: number;
  outcome: CorpusTurnResult["outcome"] | "skipped" | "error";
};

export type CorpusJobResult =
  | { outcome: "disabled" }
  | { outcome: "store_error"; errorCode: string }
  | { outcome: "ran"; corpora: CorpusJobReport[] };

export async function runCorpusReduceJob(
  ports: CorpusJobPorts,
  options: { env?: NodeJS.ProcessEnv; deadline?: number; maxCorpora?: number; maxTurnsPerCorpus?: number } = {},
): Promise<CorpusJobResult> {
  const env = options.env ?? process.env;
  if (!corpusReduceEnabled(env)) return { outcome: "disabled" };
  const { deadline = Number.POSITIVE_INFINITY, maxCorpora = MAX_CORPORA_PER_TICK, maxTurnsPerCorpus = MAX_TURNS_PER_CORPUS } = options;

  const listed = await ports.listCandidates();
  if (!listed.ok) return { outcome: "store_error", errorCode: listed.code };
  const all = listed.value;
  // A waiting corpus writes nothing, so "oldest first" would pick the same few for ever. The window moves each minute.
  const start = all.length > maxCorpora ? (Math.floor(ports.now() / 60_000) * maxCorpora) % all.length : 0;

  const corpora: CorpusJobReport[] = [];
  for (let i = 0; i < Math.min(maxCorpora, all.length); i += 1) {
    if (ports.now() >= deadline) break;
    const candidate = all[(start + i) % all.length];
    const report: CorpusJobReport = { ...candidate, turns: 0, outcome: "skipped" };
    corpora.push(report);
    // One corpus that throws must not stop the others.
    try {
      const opened = await ports.open(candidate);
      if (!opened) continue;
      if (opened.sync) report.sync = (await syncCorpusPlan(opened.sync, candidate, { env })).outcome;
      while (report.turns < maxTurnsPerCorpus && ports.now() < deadline) {
        const result = await runCorpusReduceTurn(opened.runner, { env, deadline });
        report.turns += 1;
        report.outcome = result.outcome;
        // Another turn now only helps if this one lost a race or filled its enqueue batch.
        if (result.outcome !== "conflict" && !(result.outcome === "progress" && result.enqueued > 0)) break;
      }
    } catch (error) {
      report.outcome = "error";
      console.error(JSON.stringify({ event: "corpus_reduce_job_failed",
        message: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
    }
  }
  return { outcome: "ran", corpora };
}
