import { compileIdempotencyKey, compileRerunIdempotencyKey } from "./compile-job-store";
import { COMPILE_MAX_DOCUMENTS, TRIAL_COMPILE_SET_REFUSAL } from "./compile-limits";
import { assertFoundationIntakeCompileSet } from "./compute-reservation";
import { checkConnectorSourceAccessForViewer } from "./connector-source-access";
import { canAdmitCustomerSource } from "./customer-data-admission";
import { readCustomerSourceScope } from "./customer-source-scope";
import { checkTrialCompileCapacity } from "./self-service-trial";

/*
  What has to hold before a person's document set may be queued for compile. Shared by POST /api/compile-jobs, its
  /{jobId}/retry and both `request_compile` paths for an approved plan, so neither a retry nor an approval can admit what a
  direct submission would refuse.
  Every call here is a read; the enqueue RPC still captures connector binding and ACL evidence itself.
*/

/** `documentIds` is set only for CUSTOMER_SOURCE_ORIGIN_UNPROVEN: the documents whose origin nothing proves. */
export type CompileAdmission = { ok: true } | { ok: false; code: string; status: number; documentIds?: string[]; message?: string };

export async function admitCompile(input: {
  workspaceKey: string;
  userId: string;
  documentIds: readonly string[];
  /** The caller was admitted through a self-service trial. Agent credentials never are (authorizeAgentRequest). */
  trial: boolean;
  /** Set for a re-run: the settled job it follows, as passed to enqueueCompileJob. */
  rerunOfJobId?: string;
}): Promise<CompileAdmission> {
  const { workspaceKey, userId, trial } = input;
  const documentIds = [...input.documentIds];

  // Past one compile the selection becomes a corpus of separate Worlds, and the evaluation activates
  // only one. Refused before any read or queue write, so no part is compiled for nothing.
  if (trial && documentIds.length > COMPILE_MAX_DOCUMENTS) {
    return { ok: false, code: "TRIAL_COMPILE_SET_TOO_LARGE", status: 402, message: TRIAL_COMPILE_SET_REFUSAL };
  }

  const intakeSet = await assertFoundationIntakeCompileSet({ workspaceKey, userId, documentIds });
  if (!intakeSet.ok) return { ok: false, code: intakeSet.code, status: intakeSet.status };

  // Do not enqueue work the compiler must later reject for a missing or revoked receipt.
  let sourceScope: "direct_upload" | "connector" = "direct_upload";
  if (process.env.TAVONEL_CUSTOMER_DATA_GATE_VERSION === "v2") {
    const source = await readCustomerSourceScope(workspaceKey, documentIds);
    if (!source.ok) {
      return source.code === "CUSTOMER_SOURCE_ORIGIN_UNPROVEN"
        ? { ok: false, code: source.code, status: 409, documentIds: source.documentIds }
        : { ok: false, code: source.code, status: 503 };
    }
    sourceScope = source.scope;
  }
  if (!await canAdmitCustomerSource(workspaceKey, sourceScope)) {
    return { ok: false, code: "CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE", status: 403 };
  }

  // A deleted or suspended source would be refused by the worker anyway, but a queued job for it
  // also holds its deletion inventory open ("not quiescent") until the job is terminal.
  const sourceAccess = await checkConnectorSourceAccessForViewer(workspaceKey, documentIds, userId);
  if (!sourceAccess.ok) {
    return { ok: false, code: sourceAccess.code, status: sourceAccess.code === "CONNECTOR_SOURCE_ACCESS_DENIED" ? 403 : 503 };
  }

  // The evaluation includes one Compiled World. A retry of the exact same document set must
  // remain idempotent rather than becoming "World #2", so the capacity check is given the same
  // identity the enqueue function will use. The evaluation's file allowance is larger than one
  // compile; the size check above is what keeps it off the corpus path. A re-run has its own identity: under the first submission's,
  // the failed job's own row would answer "already queued" and skip the limit.
  if (trial) {
    const key = input.rerunOfJobId === undefined
      ? compileIdempotencyKey(workspaceKey, documentIds)
      : compileRerunIdempotencyKey(workspaceKey, documentIds, input.rerunOfJobId);
    const capacity = await checkTrialCompileCapacity(workspaceKey, userId, key);
    if (!capacity.ok) return { ok: false, code: capacity.code, status: 503 };
    // TRIAL_WORLD_LIMIT_REACHED, or TRIAL_COMPILE_ATTEMPTS_EXHAUSTED once its compiles nobody can activate are spent.
    if (!capacity.allowed) return { ok: false, code: capacity.code, status: 402 };
  }
  return { ok: true };
}
