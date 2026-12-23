import { randomBytes } from "node:crypto";
import { admitCompile } from "./compile-admission";
import { COLLECTION_ID_PATTERN } from "./immutable-keys";
import { memberCollectionScopeRefusal, memberSourcesRefusal, SCOPE_DENIED } from "./member-source-scope";
import { getFoundationActiveWorld, getWorldFreshness } from "./world-store";
import { enqueueCompileJob, isRestingCompileState, readCompileJob, type CompileJobFailure } from "./compile-job-store";
import { googleDriveViewerLinkEnabled } from "./connector-oauth";
import { readLatestCompileJobSequence } from "./v36/compile-job-sequence";
import {
  COMPILE_PLAN_MAX_DOCUMENTS, COMPILE_PLAN_MAX_TTL_MS, compilePlanDigest, compilePlanRefusal, compileScopeHash,
  createCompilePlan, policyEpochRefusal,
} from "./v36/compile-plan";
import { bindCompilePlanJob, insertCompilePlan, readCompilePlan } from "./v36/compile-plan-store";
import { readPlanApprovalSecret, verifyPlanApproval } from "./v36/compile-plan-receipt";
import { estimateRoutes, readPolicyEpoch, readRouteCard, scopeHandleFor, scopeSnapshotId } from "./v36/compile-routes";
import { createOntologyQuestion, ONTOLOGY_QUESTION_STATES, type OntologyQuestionState } from "./v36/ontology-question";
import { insertOntologyQuestion, listOntologyQuestions, ONTOLOGY_LIST_MAX } from "./v36/ontology-question-store";
import { ontologyRecordingEnabled } from "./v36/ontology-recording-flag";
import { planRoutesEnabled } from "./v36/plan-routes-flag";
import {
  JOB_ID, NOT_FOUND, READ, READ_FAILED, RECORD, UNAVAILABLE, UUID, access, agentCodeOf, deciding, exact, object, refuse, text,
  type AgentTool, type AgentToolContext, type AgentToolResult,
} from "./agent-mcp-tools";
import { guarded } from "./agent-mcp-tools-guard";


/*
  W36-11 — `request_activation`: the agent-facing half of the Governance operation, and nothing more.

  The blueprint's Governance row is "trusted explicit approval + CAS". The CAS already exists where the act
  happens: POST /api/collections/{id}/promote takes `expectedCurrentRevision` and the transition RPC refuses a
  revision that moved. What an agent lacked is a way to ask *about* that act: which revision it must name, and
  whether the one its request was built on is still the current one.

  So this tool decides nothing. It reads the active pointer, compares it with the `expectedRevision` the
  caller names, and answers `performed: false` with where the person activates. A mismatch is not hidden and
  not retried: `matches: false` says the request is stale, which is exactly the CAS the person's route will
  refuse. No tool in this surface activates, and this one does not either.

  Behind its own flag, TAVONEL_AGENT_WORKFLOW_V36_TOOLS_ENABLED (exactly "true"): a workspace can have the
  existing workflow table without this operation, and the pins on the existing tables (lib/agent-mcp-tools-connect.test.ts) stay exactly as they were.
  Off, the name is an unknown tool.
*/

export const AGENT_WORKFLOW_V36_TOOLS_FLAG = "TAVONEL_AGENT_WORKFLOW_V36_TOOLS_ENABLED";
export const agentWorkflowV36ToolsEnabled = (env: Readonly<Record<string, string | undefined>> = process.env): boolean =>
  env[AGENT_WORKFLOW_V36_TOOLS_FLAG] === "true";

const SCHEMA = object({
  collectionId: { type: "string", pattern: COLLECTION_ID_PATTERN.source },
  expectedRevision: { type: "integer", minimum: 0 },
}, ["collectionId", "expectedRevision"]);

/*
  P1 (MCP E2E 2026-12-09): the link an agent hands its person has to open the screen where they can act. The
  workspace home is reachable at any path under /workspace, so a link that looked right rendered the home with no
  activation or approval control on it. Both links name the real surfaces:

    approval   /workspace/compile-plan/{64 hex}   app/workspace/compile-plan/[digest]/page.tsx
    activation /workspace/review?collection=…&manifest=…   app/workspace/[surface]/page.tsx, surface "review"

  The activation link carries the candidate's manifest when the newest compile recorded one, so the person lands
  on the revision this request was about rather than whichever candidate is newest later; without it the page
  resolves the latest candidate itself, which is why the manifest is optional rather than required.
*/
function activationLink(collectionId: string, manifestDigest: string | null): string {
  const query = new URLSearchParams({ collection: collectionId });
  if (manifestDigest !== null) query.set("manifest", manifestDigest);
  return `/workspace/review?${query.toString()}`;
}

async function requestActivation({ principal }: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  const input = exact(args, ["collectionId", "expectedRevision"]);
  if (!input) return refuse("INPUT_INVALID");
  const collectionId = input.collectionId;
  const expectedRevision = input.expectedRevision;
  if (typeof collectionId !== "string" || !COLLECTION_ID_PATTERN.test(collectionId)) return refuse("INPUT_INVALID");
  if (!Number.isSafeInteger(expectedRevision) || (expectedRevision as number) < 0) return refuse("INPUT_INVALID");

  // Existence and the viewer's scope in one check: a collection the person cannot read is not found, and a
  // check that could not answer is a failed deciding read, not "no revision".
  let scope: Awaited<ReturnType<typeof memberCollectionScopeRefusal>>;
  try {
    scope = await memberCollectionScopeRefusal(principal, collectionId);
  } catch {
    return READ_FAILED;
  }
  if (scope !== null) return scope.code === SCOPE_DENIED.code ? refuse("NOT_FOUND") : UNAVAILABLE;

  let active: Awaited<ReturnType<typeof getFoundationActiveWorld>>;
  try {
    active = await getFoundationActiveWorld(principal.workspaceKey, collectionId);
  } catch {
    return UNAVAILABLE;
  }
  // Expected-revision 0 is the first activation: no active pointer is the state it names, not a missing collection.
  const currentRevision = active.ok ? active.world.revision : active.code === "ACTIVE_WORLD_NOT_FOUND" ? 0 : null;
  if (currentRevision === null) return UNAVAILABLE;

  // Which candidate the person is being sent to. A freshness read that cannot answer leaves the link without a
  // manifest rather than failing the request: the review page resolves the latest candidate from the collection.
  let candidateManifestDigest: string | null = null;
  try {
    candidateManifestDigest = (await getWorldFreshness(principal.workspaceKey, collectionId)).candidateManifestDigest;
  } catch { /* the link below is still the right screen */ }

  return {
    ok: true,
    output: {
      collectionId,
      expectedRevision,
      currentRevision,
      matches: currentRevision === expectedRevision,
      // What the person's route will do with the revision this request names.
      activation: currentRevision === expectedRevision
        ? "ready_for_person"
        : "stale_request",
      performed: false,
      requiresPerson: true,
      where: activationLink(collectionId, candidateManifestDigest),
    },
  };
}

// ---- get_job ---------------------------------------------------------------------------------------------------

const GET_JOB_SCHEMA = object({ jobId: { type: "string", pattern: JOB_ID.source } }, ["jobId"]);

/**
 * `get_job`: one compile job, with the durable monotonic sequence the contract's result envelope names.
 *
 * `get_compile_job` on the nine-tool surface answers state, counts and blockers; the ledger's sequence is not in
 * it, and adding a field there would change a shipped answer that other suites pin byte for byte. This tool is the
 * Workflow MCP's own `get_job`, behind its own flag: the same job read, the same access decision, plus the highest
 * `event_sequence` the events route would resume from. A job whose ledger cannot be read is UNAVAILABLE, never a
 * job reported with no progress: a caller resuming from an invented number would skip frames.
 */
async function getJob({ principal }: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  const input = exact(args, ["jobId"]);
  if (!input || !text(input.jobId, JOB_ID)) return refuse("INPUT_INVALID");
  const { jobId } = input;
  const read = await deciding(() => readCompileJob(principal.workspaceKey, jobId));
  if (!read?.ok) return read?.code === "COMPILE_JOB_NOT_FOUND" ? NOT_FOUND : READ_FAILED;
  const job = read.value;
  if (job.workspaceKey !== principal.workspaceKey) return NOT_FOUND;
  const readable = await access(principal, job.documentIds);
  if (readable !== "readable") return readable === "denied" ? NOT_FOUND : READ_FAILED;
  const sequence = await readLatestCompileJobSequence(principal.workspaceKey, job.jobId);
  if (!sequence.ok) return UNAVAILABLE;
  return {
    ok: true,
    output: {
      jobId: job.jobId, state: job.state, sequence: sequence.sequence, events: `/api/compile-jobs/${job.jobId}/events`,
      collectionId: job.collectionId, documentsTotal: job.documentsTotal, documentsReady: job.documentsReady,
      blocked: job.blocked.map((blocker) => ({ documentId: blocker.documentId, kind: blocker.kind, reason: blocker.reason })),
      blockedResolution: job.blockedResolution, resting: isRestingCompileState(job.state),
    },
  };
}

const GET_JOB: AgentTool = {
  name: "get_job",
  mode: "read",
  scope: "agent:read",
  annotations: READ,
  description: "One compile job: state, exact counts, blockers, and the durable sequence its progress stream resumes from.",
  inputSchema: GET_JOB_SCHEMA,
  handler: guarded("get_job", () => agentWorkflowV36ToolsEnabled(), getJob),
};

const REQUEST_ACTIVATION: AgentTool & { stage: () => boolean } = {
  name: "request_activation",
  mode: "read",
  scope: "agent:read",
  annotations: READ,
  description: "Checks the revision one World activation must name and whether it is still current, and says where the person activates. It activates nothing: only the person does that, in the TAVONEL app.",
  inputSchema: SCHEMA,
  stage: () => true,
  handler: guarded("request_activation", () => agentWorkflowV36ToolsEnabled(), requestActivation),
};

// ---- preflight_compile and request_compile ---------------------------------------------------------------

/*
  The two Compile operations the contract names, as agent tools.

  Until now they existed only as a signed-in person's routes (app/api/v1/compile-plans/**), so an agent could
  propose a compile (`propose_compile`) but could not take part in the plan the person is asked to approve. These
  two tools are that part, and they keep the contract's split of authority:

    preflight_compile  cuts a plan from the route card and stores it. It dispatches nothing, returns no document
                       list, and refuses an over-budget plan instead of storing one the person cannot pay for.
    request_compile    points at an approved plan: the plan digest, the approval receipt the person's approval
                       returned, and an idempotency key. It may not restate the scope, the budget or the
                       revision. Without a valid receipt nothing starts, so the agent cannot spend by itself.

  Both are listed only while TAVONEL_AGENT_WORKFLOW_V36_TOOLS_ENABLED is exactly "true", and both also require
  TAVONEL_WORKFLOW_PLAN_ROUTES_ENABLED: a plan whose approval route is dark is a plan the person cannot approve,
  and handing an agent one would be a dead end.

  The workflow contract names these fields in snake_case (`plan_digest`, `approval_receipt`, `idempotency_key`,
  `budget_limit`); this surface's own style is camelCase, and every answer here is the camelCase of the same
  field, so the two are one contract with two spellings rather than two contracts.
*/

const CURRENCY = /^[A-Z]{3}$/;
const IDEMPOTENCY = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const OPAQUE_RECEIPT = /^[A-Za-z0-9._~+=/-]{16,2048}$/;
const PLAN_DIGEST = /^sha256:[a-f0-9]{64}$/;
/** How long a plan waits for its approval. A person who comes back later preflights again. */
const PLAN_APPROVAL_WINDOW_MS = 15 * 60 * 1_000;

const planSurfaceEnabled = (): boolean => agentWorkflowV36ToolsEnabled() && planRoutesEnabled();

function approvalLink(planDigest: string): string {
  // The route carries the digest's 64 hex characters, not `sha256:<hex>` (app/workspace/compile-plan/[digest]).
  return `/workspace/compile-plan/${planDigest.replace(/^sha256:/, "")}`;
}

/** Why an enqueue failed, in the codes this surface answers with. A slot conflict is retryable work, not a mistake. */
function enqueueRefusal(code: CompileJobFailure) {
  return code === "COMPILE_JOB_WORKSPACE_LIMIT_REACHED" ? refuse("RATE_LIMITED") : UNAVAILABLE;
}

const PREFLIGHT_SCHEMA = object({
  collectionId: { type: "string", pattern: COLLECTION_ID_PATTERN.source },
  documentIds: {
    type: "array", minItems: 1, maxItems: COMPILE_PLAN_MAX_DOCUMENTS, uniqueItems: true,
    items: { type: "string", pattern: UUID.source },
  },
  budgetLimit: object({ currency: { type: "string", pattern: CURRENCY.source }, units: { type: "integer", minimum: 1 } }, [
    "currency", "units",
  ]),
}, ["collectionId", "documentIds", "budgetLimit"]);

async function preflightCompile({ principal }: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  const input = exact(args, ["collectionId", "documentIds", "budgetLimit"]);
  if (!input) return refuse("INPUT_INVALID");
  const collectionId = input.collectionId;
  const documents = input.documentIds;
  const budget = input.budgetLimit;
  if (!text(collectionId, COLLECTION_ID_PATTERN)) return refuse("INPUT_INVALID");
  if (!Array.isArray(documents) || documents.length < 1 || documents.length > COMPILE_PLAN_MAX_DOCUMENTS) return refuse("INPUT_INVALID");
  if (!documents.every((id) => text(id, UUID))) return refuse("INPUT_INVALID");
  if (typeof budget !== "object" || budget === null || Array.isArray(budget)) return refuse("INPUT_INVALID");
  if (Object.keys(budget).some((key) => key !== "currency" && key !== "units")) return refuse("INPUT_INVALID");
  const { currency, units } = budget as Record<string, unknown>;
  if (!text(currency, CURRENCY) || !Number.isSafeInteger(units) || (units as number) < 1) return refuse("INPUT_INVALID");
  const documentIds = [...new Set(documents as string[])].sort();
  if (documentIds.length !== documents.length) return refuse("INPUT_INVALID");

  // The plan names the sources it covers, so the person's access to every one of them is checked before it is cut.
  const scopeRefusal = await memberSourcesRefusal(principal, documentIds);
  if (scopeRefusal) return scopeRefusal.code === SCOPE_DENIED.code ? NOT_FOUND : UNAVAILABLE;

  const estimate = estimateRoutes(readRouteCard(), documentIds.length);
  if (estimate === null) return refuse("ROUTE_UNAVAILABLE");

  const now = new Date();
  const built = createCompilePlan({
    workspaceKey: principal.workspaceKey,
    collectionId,
    documentIds,
    scopeHandle: scopeHandleFor(principal.workspaceKey, collectionId, documentIds),
    snapshotId: scopeSnapshotId(principal.workspaceKey, collectionId, documentIds, principal.authorizationRevision),
    policyEpoch: readPolicyEpoch(),
    routes: estimate.routes.map((route) => ({ routeId: route.routeId, provider: route.provider, region: route.region })),
    costInterval: estimate.costInterval,
    budgetCap: { currency, units: units as number },
    expiresAt: new Date(now.getTime() + Math.min(PLAN_APPROVAL_WINDOW_MS, COMPILE_PLAN_MAX_TTL_MS)).toISOString(),
    nonce: randomBytes(16).toString("hex"),
    createdAt: now.toISOString(),
  });
  if (!built.ok) return refuse("INPUT_INVALID");
  const digest = compilePlanDigest(built.plan);
  // The cheapest eligible route already costs more than the cap: held here, before a row is written.
  if (compilePlanRefusal(built.plan, { digest, workspaceKey: principal.workspaceKey, now }) === "BUDGET_EXCEEDED") {
    return refuse("BUDGET_EXCEEDED");
  }

  const stored = await insertCompilePlan(built.plan, digest, principal.userId);
  if (!stored.ok) return UNAVAILABLE;
  const plan = stored.value.record.plan;
  return {
    ok: true,
    output: {
      planDigest: digest,
      // The contract's `scope_hash`: an identifier for the scope, not a signature. The receipt is the signature.
      scopeHash: compileScopeHash(plan),
      collectionId,
      policyEpoch: plan.policyEpoch,
      eligibleRoutes: plan.routes.map((route) => ({ ...route })),
      costInterval: { ...plan.costInterval },
      budgetCap: { ...plan.budgetCap },
      expiresAt: plan.expiresAt,
      created: stored.value.created,
      // A preflight is a promise about cost, not a permission: the person approves it in the app.
      requiresPerson: true,
      where: approvalLink(digest),
    },
  };
}

const REQUEST_COMPILE_SCHEMA = object({
  planDigest: { type: "string", pattern: PLAN_DIGEST.source },
  approvalReceipt: { type: "string", pattern: OPAQUE_RECEIPT.source },
  idempotencyKey: { type: "string", pattern: IDEMPOTENCY.source },
}, ["planDigest", "approvalReceipt", "idempotencyKey"]);

async function requestCompile({ principal }: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  const input = exact(args, ["planDigest", "approvalReceipt", "idempotencyKey"]);
  if (!input || !text(input.planDigest, PLAN_DIGEST) || !text(input.approvalReceipt, OPAQUE_RECEIPT)
    || !text(input.idempotencyKey, IDEMPOTENCY)) return refuse("INPUT_INVALID");
  const planDigest = input.planDigest;

  const current = await readCompilePlan(principal.workspaceKey, planDigest);
  if (!current.ok) return current.code === "PLAN_NOT_FOUND" ? NOT_FOUND : UNAVAILABLE;

  const now = new Date();
  // A server without the signing secret cannot verify any approval: that is our state, not the caller's mistake.
  const secret = readPlanApprovalSecret();
  if (secret === null) return UNAVAILABLE;
  // The receipt first: a request without a valid approval learns nothing about the plan beyond its own 404.
  const verified = verifyPlanApproval(secret, input.approvalReceipt, {
    planDigest, workspaceKey: principal.workspaceKey, principalRef: principal.userId, now,
  });
  if (!verified.ok) return refuse(verified.code);

  const refusal = compilePlanRefusal(current.value.plan, { digest: planDigest, workspaceKey: principal.workspaceKey, now })
    ?? policyEpochRefusal(current.value.plan, readPolicyEpoch());
  if (refusal !== null) {
    // CONFLICT is the plan having been cut for another workspace, which this read cannot return; anything else
    // is one of the contract's own dispositions, so it is answered as itself.
    return refusal === "CONFLICT" ? NOT_FOUND : refuse(refusal);
  }
  // A row that already carries a job is the same approval arriving again: answer that job, do not start another.
  if (current.value.state === "requested" && current.value.jobId !== null) {
    return { ok: true, output: { jobId: current.value.jobId, planDigest, created: false } };
  }
  // Approved is the person's act, so a plan that is still preflighted is answered, not refused: the agent has
  // nothing to retry, and its person is the one who can move it.
  if (current.value.state !== "approved") {
    return {
      ok: true,
      output: {
        planDigest, state: current.value.state, performed: false, requiresPerson: true,
        expiresAt: current.value.expiresAt, where: approvalLink(planDigest),
      },
    };
  }
  // Re-checked at the queue, not only where the plan was cut: a member whose scope moved since loses the request.
  const scopeRefusal = await memberSourcesRefusal(principal, current.value.plan.documentIds);
  if (scopeRefusal) return scopeRefusal.code === SCOPE_DENIED.code ? NOT_FOUND : UNAVAILABLE;
  // The same admission a direct submission passes. No trial: an agent credential is never admitted through one.
  const admission = await admitCompile({
    workspaceKey: principal.workspaceKey, userId: principal.userId, documentIds: current.value.plan.documentIds, trial: false,
  });
  if (!admission.ok) return admission.code === "CONNECTOR_SOURCE_ACCESS_DENIED" ? NOT_FOUND : refuse(agentCodeOf(admission.code));

  const enqueued = await enqueueCompileJob({
    workspaceKey: principal.workspaceKey,
    createdByUserId: principal.userId,
    authorizationRevision: principal.authorizationRevision,
    connectorViewerEnabled: googleDriveViewerLinkEnabled(),
    documentIds: current.value.plan.documentIds,
  });
  if (!enqueued.ok) return enqueueRefusal(enqueued.code);

  const bound = await bindCompilePlanJob({ workspaceKey: principal.workspaceKey, planDigest, jobId: enqueued.value.jobId, now });
  if (!bound.ok) {
    // The job exists and is idempotent for this document set: report it, so the caller reads the job it started
    // rather than starting a second one.
    return { ok: true, output: { jobId: enqueued.value.jobId, planDigest, created: false } };
  }
  return {
    ok: true,
    output: {
      jobId: enqueued.value.jobId, planDigest, created: enqueued.value.created,
      documentCount: current.value.plan.documentIds.length,
    },
  };
}

const PREFLIGHT_COMPILE: AgentTool = {
  name: "preflight_compile",
  // Not a proposal: no proposal row and no proposal action type. It stores a plan and returns what it could cost.
  mode: "read",
  // Propose scope, because the plan it cuts is the one a person is then asked to pay for.
  scope: "agent:propose",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description: "Prepare a compile of these documents: the eligible routes, the cost interval, the budget cap, the plan digest and when it expires. It starts nothing and returns no document list; the person approves the plan in the TAVONEL app.",
  inputSchema: PREFLIGHT_SCHEMA,
  handler: guarded("preflight_compile", planSurfaceEnabled, preflightCompile),
};

const REQUEST_COMPILE: AgentTool = {
  name: "request_compile",
  mode: "read",
  scope: "agent:propose",
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  description: "Start the compile of a plan the person already approved, naming the plan digest, the approval receipt and an idempotency key. It cannot name the documents, the budget or the revision: those are in the approved plan.",
  inputSchema: REQUEST_COMPILE_SCHEMA,
  handler: guarded("request_compile", planSurfaceEnabled, requestCompile),
};

// ---- ask_ontology_question and list_ontology_questions -----------------------------------------------------

/*
  W36-11 — the agent's half of the ontology question loop.

  The contract (lib/v36/ontology-question.ts) has always allowed two askers: a person in their own session and an
  agent through one of the person's grants. Only the person's routes existed, so an agent reading a World could see
  a gap -- two labels it cannot tell apart -- and had no way to ask about it, and nothing to read an answer back from.

    ask_ontology_question   records the agent's question against a basis digest, through the grant it was asked
                            through (askedByRef is the grant, never a user id). It answers no question and decides
                            nothing; the person answers in the app.
    list_ontology_questions the questions one collection holds, newest first, so an agent can read the answer the
                            person recorded instead of asking the same question again.

  Both need this surface's flag AND TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED: the rows live in the table the
  recording routes write, and an agent's question is useless where the person has no screen to answer it on.
*/

const ONTOLOGY_GRANT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ONTOLOGY_EVIDENCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const MAX_QUESTION = 500;
const MAX_EVIDENCE = 20;

const ontologySurfaceEnabled = (): boolean => agentWorkflowV36ToolsEnabled() && ontologyRecordingEnabled();

/** Where the person answers: the World lens that carries the ontology question card. */
function ontologyLink(collectionId: string): string {
  return `/workspace/world?collection=${encodeURIComponent(collectionId)}`;
}

const ASK_ONTOLOGY_SCHEMA = object({
  collectionId: { type: "string", pattern: COLLECTION_ID_PATTERN.source },
  basisDigest: { type: "string", pattern: PLAN_DIGEST.source },
  question: { type: "string", minLength: 1, maxLength: MAX_QUESTION },
  evidenceIds: { type: "array", maxItems: MAX_EVIDENCE, uniqueItems: true, items: { type: "string", pattern: ONTOLOGY_EVIDENCE_ID.source } },
}, ["collectionId", "basisDigest", "question"]);

async function askOntologyQuestion({ principal }: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  const input = exact(args, ["collectionId", "basisDigest", "question"], ["evidenceIds"]);
  if (!input) return refuse("INPUT_INVALID");
  const { collectionId, basisDigest, question } = input;
  if (!text(collectionId, COLLECTION_ID_PATTERN) || !text(basisDigest, PLAN_DIGEST)) return refuse("INPUT_INVALID");
  if (typeof question !== "string" || question.trim().length < 1 || question.length > MAX_QUESTION) return refuse("INPUT_INVALID");
  // An agent's question is attributed to the grant it asked through; a grant this call cannot name is not a question.
  if (!text(principal.grantId, ONTOLOGY_GRANT)) return refuse("INPUT_INVALID");
  const evidence = input.evidenceIds ?? [];
  if (!Array.isArray(evidence) || evidence.length > MAX_EVIDENCE) return refuse("INPUT_INVALID");
  if (!evidence.every((id) => text(id, ONTOLOGY_EVIDENCE_ID))) return refuse("INPUT_INVALID");

  const scopeRefusal = await memberCollectionScopeRefusal(principal, collectionId);
  if (scopeRefusal) return scopeRefusal.code === SCOPE_DENIED.code ? NOT_FOUND : UNAVAILABLE;

  const built = createOntologyQuestion({
    collectionId,
    basisDigest,
    question,
    askedBy: "agent",
    askedByRef: principal.grantId,
    askedAt: new Date().toISOString(),
    evidenceIds: evidence as string[],
  });
  if (!built.ok) return refuse("INPUT_INVALID");

  const stored = await insertOntologyQuestion({ workspaceKey: principal.workspaceKey, question: built.question });
  if (!stored.ok) return UNAVAILABLE;
  return {
    ok: true,
    output: {
      questionId: stored.value.id,
      collectionId,
      basisDigest,
      askedBy: "agent",
      state: stored.value.state,
      // A question is a request for the person's answer, never an inferred one: nothing here answers it.
      requiresPerson: true,
      where: ontologyLink(collectionId),
    },
  };
}

const LIST_ONTOLOGY_SCHEMA = object({
  collectionId: { type: "string", pattern: COLLECTION_ID_PATTERN.source },
  state: { type: "string", enum: [...ONTOLOGY_QUESTION_STATES] },
  limit: { type: "integer", minimum: 1, maximum: ONTOLOGY_LIST_MAX },
}, ["collectionId"]);

async function listOntologyQuestionsTool({ principal }: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  const input = exact(args, ["collectionId"], ["state", "limit"]);
  if (!input) return refuse("INPUT_INVALID");
  const { collectionId, state, limit } = input;
  if (!text(collectionId, COLLECTION_ID_PATTERN)) return refuse("INPUT_INVALID");
  if (state !== undefined && (typeof state !== "string" || !(ONTOLOGY_QUESTION_STATES as readonly string[]).includes(state))) return refuse("INPUT_INVALID");
  if (limit !== undefined && (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > ONTOLOGY_LIST_MAX)) return refuse("INPUT_INVALID");

  const scopeRefusal = await memberCollectionScopeRefusal(principal, collectionId);
  if (scopeRefusal) return scopeRefusal.code === SCOPE_DENIED.code ? NOT_FOUND : UNAVAILABLE;

  const listed = await listOntologyQuestions({
    workspaceKey: principal.workspaceKey,
    collectionId,
    ...(state === undefined ? {} : { state: state as OntologyQuestionState }),
    ...(limit === undefined ? {} : { limit: limit as number }),
  });
  if (!listed.ok) return UNAVAILABLE;
  return {
    ok: true,
    output: {
      collectionId,
      questions: listed.value.map((stored) => ({
        id: stored.id,
        question: stored.question.question,
        basisDigest: stored.question.basisDigest,
        askedBy: stored.question.askedBy,
        askedAt: stored.question.askedAt,
        evidenceIds: [...stored.question.evidenceIds],
        state: stored.state,
        answer: stored.answer === null ? null : {
          state: stored.answer.state,
          text: stored.answer.text,
          recordedAt: stored.answer.attribution.recordedAt,
          displayName: stored.answer.attribution.displayName,
          deferUntil: stored.answer.deferUntil,
          supersedes: stored.answer.supersedes,
        },
      })),
    },
  };
}

const ASK_ONTOLOGY_QUESTION: AgentTool = {
  name: "ask_ontology_question",
  mode: "read",
  // Recording a question puts what the person is asked on their screen; it starts nothing and spends nothing, and
  // two identical asks are two questions, so it carries the record shape rather than the propose one.
  scope: "agent:propose",
  annotations: RECORD,
  description: "Ask the person one question about this World's ontology, against a basis digest. It records the question and answers nothing: the person answers it in the TAVONEL app.",
  inputSchema: ASK_ONTOLOGY_SCHEMA,
  handler: guarded("ask_ontology_question", ontologySurfaceEnabled, askOntologyQuestion),
};

const LIST_ONTOLOGY_QUESTIONS: AgentTool = {
  name: "list_ontology_questions",
  mode: "read",
  scope: "agent:read",
  annotations: READ,
  description: "The ontology questions one collection holds, newest first. Each carries its state and the person's recorded answer (state, text, who and when, defer date), or answer null while nobody has answered; so a question is not asked twice.",
  inputSchema: LIST_ONTOLOGY_SCHEMA,
  handler: guarded("list_ontology_questions", ontologySurfaceEnabled, listOntologyQuestionsTool),
};

export const WORKFLOW_V36_AGENT_TOOLS: readonly AgentTool[] = [
  GET_JOB, REQUEST_ACTIVATION, PREFLIGHT_COMPILE, REQUEST_COMPILE, ASK_ONTOLOGY_QUESTION, LIST_ONTOLOGY_QUESTIONS,
];

/** The W36-11 workflow tools this workspace has right now: none unless this surface's own flag holds. */
export const workflowV36AgentToolsFor = (workspaceKey: string, env: Readonly<Record<string, string | undefined>> = process.env): readonly AgentTool[] =>
  (agentWorkflowV36ToolsEnabled(env) && workspaceKey.length > 0 ? WORKFLOW_V36_AGENT_TOOLS : []);
