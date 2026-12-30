/*
  Publishes one compiled corpus_reduce revision through the activate_v2_corpus_reduce_plan RPC (migration
  20261230030000), in one transaction. TAVONEL_CORPUS_REDUCE; no route or cron calls this yet.

  It takes the runner's CorpusActivation. The retired ids in it are not sent: the database derives them from the
  stored plan's run.active, in the same transaction.

  It is the runner's activate port: createCorpusReducePorts binds it by default.

  Success returns the plan row's new version. The RPC has already recorded run.active and status `ready`, so a caller
  must not save over `planVersion` again.
*/

import { corpusReduceEnabled } from "./v2-corpus-reduce";
import type { CorpusActivation } from "./v2-corpus-reduce-runner";
import { fail, v2Transport, validWorkspace, type V2StoreCode, type V2StoreOptions } from "./v2-postgrest";

export type CorpusActivateCode = V2StoreCode | "V2_CORPUS_NOT_READY" | "V2_CORPUS_DOCUMENT_DELETED";
export type CorpusActivateResult = { ok: true; version: number } | { ok: false; code: CorpusActivateCode };

const REFUSALS: Record<string, CorpusActivateCode> = {
  conflict: "V2_STORE_CONFLICT",
  not_ready: "V2_CORPUS_NOT_READY",
  document_deleted: "V2_CORPUS_DOCUMENT_DELETED",
};

export async function activateCorpusReducePlan(
  workspaceKey: string,
  corpusId: string,
  activation: CorpusActivation,
  options: V2StoreOptions = {},
): Promise<CorpusActivateResult> {
  if (!corpusReduceEnabled((options.env ?? process.env) as NodeJS.ProcessEnv)) return fail("V2_STORE_DISABLED");
  const { revision, planVersion, projection } = activation;
  if (
    !validWorkspace(workspaceKey) || corpusId.length < 1 || corpusId.length > 200
    || !Number.isSafeInteger(planVersion) || planVersion < 1
    // A revision with an unbound shard is not whole.
    || projection.unboundShardKeys.length > 0
  ) return fail("V2_STORE_INPUT_INVALID");
  const request = v2Transport(options);
  if (!request.ok) return request;

  try {
    const response = await request.value("/rest/v1/rpc/activate_v2_corpus_reduce_plan", {
      method: "POST",
      body: JSON.stringify({
        p_workspace_key: workspaceKey,
        p_corpus_id: corpusId,
        p_plan_version: planVersion,
        p_revision: revision,
        p_projection: { catalog: projection.catalog, worldSets: projection.worldSets },
      }),
    });
    if (!response.ok) return fail("V2_STORE_FAILED");
    const result = JSON.parse(await response.text()) as { status?: string; version?: unknown } | null;
    if (result?.status === "activated" && Number.isSafeInteger(result.version)) {
      return { ok: true, version: result.version as number };
    }
    return { ok: false, code: REFUSALS[result?.status ?? ""] ?? "V2_STORE_FAILED" };
  } catch {
    return fail("V2_STORE_FAILED");
  }
}
