import { AGENT_PAGE } from "./agent-access";
import { qualifiedDocumentInputs } from "../../shared/qualifiedDocumentInputs";
import { LINKS, INPUT_INVALID, JOB_ID, NOT_FOUND, READ, READ_FAILED, SHA256, UNAVAILABLE, UUID, access, accessCache, activePointer, deciding, exact, object, readableCandidates, stateOf, text, workspaceDocuments, type AgentTool, type AgentToolContext, type AgentToolResult } from "./agent-mcp-tools";
import { MAX_FILES } from "./archive-expand";
import { admitsDerivedCustomerData } from "./derived-data-admission";
import { COLLECTION_ID_PATTERN, collectionCandidateKey } from "./immutable-keys";
import { PROCESSING_CEILING, FOUNDATION_INTAKE_MAX_BYTES, FOUNDATION_TRIAL_INTAKE_MAX_BYTES } from "./r2-presign";
import { getWorkspaceCollectionCandidate } from "./r2-objects";
import { readR2SignerEnv } from "./r2-synthetic-canary";
import { CLEARANCE_NOTE_MAX, CLEARANCE_NOTE_MIN, classifyReviewReason, reviewReasonCode } from "./review-clearance";
import { gateArtifactOf, gateStoredCandidate } from "./review-clearance-store";
import { guarded } from "./agent-mcp-tools-guard";
import { toAgentProposalView, type AgentProposalView } from "./agent-proposal-view";
import { listProposalsPage } from "./change-proposals";
import { isRestingCompileState, isTerminalCompileState, listWorkspaceCompileJobs, readCompileJob } from "./compile-job-store";
import { connectBridgeEnabled, connectCohortRefusal, connectPlansEnabled } from "./connect/connect-flags";
import { listIngestPlans } from "./ingest-plans";
import { readCustomerSourceDeletionStatus, readSourceLegalHoldState } from "./customer-source-lifecycle";
import { lastRunOf, sourceReprocessEnabled, sourceRefusal, type LastRun, type RunView, type SourceAct } from "./source-reprocess";
import { listSourceGrants } from "./source-grants";
import { listFoundationActiveWorlds } from "./world-store";

/*
  WO-CN-09 (the AN05.2 tools decision L-5 keeps), behind TAVONEL_AGENT_WORKFLOW_TOOLS_ENABLED (exactly "true"):
  get_pending_decisions, get_knowledge_status, request_disconnect, cancel_compile; and (W-E2E-7, same flag) get_source_status,
  request_reprocess_source, request_recover_source, request_cleanup_source; and (MCP audit 2026-12-11, same flag) the two reads
  get_upload_instructions and get_review_status, below.

  Every one is read-only; none decides, spends, revokes, cancels or activates. `request_disconnect` and `cancel_compile`
  are REQUESTS: each checks that the id is this person's to act on and answers where the person does it, with
  `performed: false`. The act is the person's, in the signed-in web app (AN05.2: activation and spend stay a person's act).
  They are not proposals: a proposal needs an action type, an executor and a database CHECK, which is a migration this
  work order does not make (deferred, see the PR). `start_knowledge_build` is deliberately not a tool at all: a compile starts
  by a person confirming the propose_compile proposal.

  request_disconnect needs the Connect bridge stage and cohort (a computer exists only there); the pending plans in
  get_pending_decisions need the Connect plan stage; the rest need the flag alone. A tool a workspace may not have is not
  listed and answers as an unknown tool. Same DTO rules as lib/agent-mcp-tools-connect.ts: built field by field, counts with
  their denominators, nothing a person could not read themselves.
*/

type Env = Readonly<Record<string, string | undefined>>;
export const AGENT_WORKFLOW_TOOLS_FLAG = "TAVONEL_AGENT_WORKFLOW_TOOLS_ENABLED";
/** Exactly "true" turns the four tools on; anything else, unset included, is off. */
export const agentWorkflowToolsEnabled = (env: Env = process.env): boolean => env[AGENT_WORKFLOW_TOOLS_FLAG] === "true";
const connectStage = (workspaceKey: string, env: Env) => connectBridgeEnabled(env) && connectCohortRefusal(workspaceKey, env) === null;
const planStage = (workspaceKey: string, env: Env) => connectPlansEnabled(env) && connectCohortRefusal(workspaceKey, env) === null;

const PENDING_PAGE = 20;
const JOB_SCAN = 50;
const WORLD_SCAN = 25;

// ---- get_pending_decisions ---------------------------------------------------------------------------------------------------

async function getPendingDecisions({ principal }: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  if (!exact(args, [])) return INPUT_INVALID;
  // This connection's own open proposals, access-filtered before the page is cut (listProposalsPage), as get_workflow_status does.
  const listed = await listProposalsPage(principal, { cursor: null, grantId: principal.grantId });
  if (!listed.ok) return UNAVAILABLE;
  const now = Date.now();
  const open = listed.rows.filter((row) => row.agent_grant_id === principal.grantId && row.state === "proposed" && Date.parse(row.expires_at) > now)
    .map((row) => toAgentProposalView(row, true)).filter((view): view is AgentProposalView => view !== null);
  let plans: { available: boolean; waiting: number | null; ids: string[]; truncated: boolean } = { available: false, waiting: null, ids: [], truncated: false };
  if (planStage(principal.workspaceKey, process.env)) {
    const grants = await deciding(() => listSourceGrants(principal.workspaceKey, principal.userId));
    const all = await deciding(() => listIngestPlans(principal.workspaceKey));
    if (!grants?.ok || !all?.ok) return UNAVAILABLE;
    const own = new Set(grants.grants.map((g) => g.grantId));
    const waiting = all.plans.filter((p) => own.has(p.grantId) && p.state === "proposed" && !p.expired);
    plans = { available: true, waiting: waiting.length, ids: waiting.slice(0, PENDING_PAGE).map((p) => p.planId), truncated: all.truncated || waiting.length > PENDING_PAGE };
  }
  return {
    ok: true,
    output: {
      proposals: { open: open.length, shown: Math.min(open.length, PENDING_PAGE), truncated: open.length > PENDING_PAGE, items: open.slice(0, PENDING_PAGE) },
      plans,
      // The decision is made in the signed-in app, never here.
      links: { changes: LINKS.inbox, connections: LINKS.connectSource },
    },
  };
}

// ---- get_knowledge_status ----------------------------------------------------------------------------------------------------

async function getKnowledgeStatus({ principal }: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  if (!exact(args, [])) return INPUT_INVALID;
  const worlds = await listFoundationActiveWorlds(principal.workspaceKey, { limit: WORLD_SCAN });
  if (!worlds.ok) return UNAVAILABLE;
  const jobs = await listWorkspaceCompileJobs(principal.workspaceKey, JOB_SCAN);
  if (!jobs.ok) return UNAVAILABLE;
  const check = accessCache(principal);
  // A job naming a document the person cannot read is dropped before the cut and not counted: its existence is not told.
  const verdicts = await Promise.all(jobs.value.map((job) => check(job.documentIds)));
  if (verdicts.includes("unavailable")) return UNAVAILABLE;
  const readable = jobs.value.filter((_, index) => verdicts[index] === "readable");
  const counted = readable.slice(0, AGENT_PAGE.jobs);
  return {
    ok: true,
    output: {
      worlds: { active: worlds.worlds.length, truncated: worlds.worlds.length >= WORLD_SCAN,
        items: worlds.worlds.map((world) => ({ collectionId: world.collectionId, revision: world.revision, manifestDigest: world.manifestDigest })) },
      jobs: { counted: counted.length, truncated: readable.length > counted.length, running: counted.filter((job) => !isTerminalCompileState(job.state) && !isRestingCompileState(job.state)).length,
        waitingForYou: counted.filter((job) => isRestingCompileState(job.state)).length, settled: counted.filter((job) => isTerminalCompileState(job.state)).length, withBlockers: counted.filter((job) => job.blocked.length > 0).length },
      links: { addFiles: LINKS.addFiles, changes: LINKS.inbox },
    },
  };
}

// ---- request_disconnect / cancel_compile: requests, not acts -------------------------------------------------------------------

async function requestDisconnect({ principal }: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  const input = exact(args, ["grantId"]);
  if (!input || !text(input.grantId, UUID)) return INPUT_INVALID;
  const { grantId } = input;
  // Absent, another person's, another workspace's, already ended and a store that cannot answer are one answer.
  const grants = await deciding(() => listSourceGrants(principal.workspaceKey, principal.userId));
  if (!grants?.ok) return READ_FAILED;
  const grant = grants.grants.find((g) => g.grantId === grantId && g.live);
  if (!grant) return NOT_FOUND;
  return { ok: true, output: { grantId: grant.grantId, performed: false, requiresPerson: true, where: LINKS.connectSource } };
}

async function cancelCompile({ principal }: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  const input = exact(args, ["jobId"]);
  if (!input || !text(input.jobId, JOB_ID)) return INPUT_INVALID;
  const { jobId } = input;
  // The same deciding reads as get_compile_job: the job and the person's access to every document it names.
  const read = await deciding(() => readCompileJob(principal.workspaceKey, jobId));
  if (!read?.ok) return read?.code === "COMPILE_JOB_NOT_FOUND" ? NOT_FOUND : READ_FAILED;
  const job = read.value;
  if (job.workspaceKey !== principal.workspaceKey) return NOT_FOUND;
  const readable = await access(principal, job.documentIds);
  if (readable !== "readable") return readable === "denied" ? NOT_FOUND : READ_FAILED;
  return { ok: true, output: { jobId: job.jobId, state: job.state, cancellable: !isTerminalCompileState(job.state), performed: false, requiresPerson: true, where: LINKS.addFiles } };
}

// ---- get_source_status / request_reprocess_source / request_recover_source / request_cleanup_source --------------------------------
/*
  W-E2E-7. A source is an uploaded document. get_source_status reads one source's state; the three request_* tools are REQUESTS like
  request_disconnect: each checks the source is this person's, says whether the request fits, and answers performed:false and
  where the person does it. Nothing is written, queued or started here: no re-run, no recovery, no deletion, so no spend. The act is the
  person's, in the signed-in app, through its own credit and envelope checks. No table holds the request: a proposal needs an executor and a
  database CHECK (a migration this work order does not make), so the answer is the whole outcome.

  W-E2E-11 closes the loop on the person's side. Re-running or recovering a source is now a signed-in person's approved POST
  (app/api/documents/{id}/reprocess, behind TAVONEL_SOURCE_REPROCESS_ENABLED), which starts one new compile job. So every "can" here is
  lib/source-reprocess.ts sourceRefusal, the one function the route calls too: the route being on, a deletion in flight, a legal hold, the source's
  state, its last run (a corpus part or global collection is refused, a run still going is refused), and the viewer's access to every source in
  that run. get_source_status carries `lastRun`, the state of the newest compile job that includes the source, so after the person acts the agent
  reads the result there. A source that is refused or held for review, or not yet read, fits neither: cleanup (remove, add the corrected file) is the way.

  The states are list_documents': stored and refused (never sanitized), sanitized (waiting for OCR), ocr_ready, operator_review (OCR needs a person).
  An absent, deleted (tombstoned), unreadable, another person's or another workspace's id is one answer, NOT_FOUND.
*/

type Own = { documentId: string; state: string; addedAt: string | null; lastRun: LastRun; run: RunView | null; hold: "inactive" | "active" | "unknown"; deletion: "none" | "pending" | "unavailable" };
/** The person's page for this source: the Sources board opens its row. */
const sourceLink = (documentId: string) => `${LINKS.addFiles}?source=${documentId}`;
/** Whether one request fits: the route's own rule over the facts read, with anything unreadable meaning no. */
const fits = async (principal: AgentToolContext["principal"], request: SourceAct, source: Own) =>
  await sourceRefusal({ enabled: sourceReprocessEnabled(), state: source.state, run: source.run, hold: source.hold, deletion: source.deletion }, request,
    async (ids) => { const read = await access(principal, ids); return read === "readable" ? "ok" : read; }) === null;

async function ownSource({ principal }: AgentToolContext, args: unknown): Promise<({ ok: true } & Own) | Extract<AgentToolResult, { ok: false }>> {
  const input = exact(args, ["documentId"]);
  if (!input || !text(input.documentId, UUID)) return INPUT_INVALID;
  const id = input.documentId;
  // The listing is the existence decision (deleted sources are not in it); the access check then keeps another person's source out.
  const listed = await deciding(() => workspaceDocuments(principal.workspaceKey));
  if (!listed?.ok) return READ_FAILED;
  const found = listed.documents.find((document) => document.documentId.toLowerCase() === id);
  if (!found) return NOT_FOUND;
  const readable = await access(principal, [found.documentId]);
  if (readable !== "readable") return readable === "denied" ? NOT_FOUND : READ_FAILED;
  // The newest compile job that includes this source, read the way get_compile_job reads one: the person's own access to it is the access just checked.
  const jobs = await deciding(() => listWorkspaceCompileJobs(principal.workspaceKey, JOB_SCAN));
  if (!jobs?.ok) return READ_FAILED;
  const run = lastRunOf(jobs.value, found.documentId);
  // The two reads the route also makes. A read that fails is "unknown"/"unavailable", which the rule turns into "not eligible", never into a guess.
  const hold = await deciding(() => readSourceLegalHoldState(principal.workspaceKey)) ?? "unknown";
  const status = await deciding(() => readCustomerSourceDeletionStatus(principal.workspaceKey, found.documentId));
  const deletion = !status?.ok ? "unavailable" : status.status ? "pending" : "none";
  return { ok: true, documentId: found.documentId, state: found.state, addedAt: found.addedAt, lastRun: run ? run.state : "none", run, hold, deletion };
}

async function getSourceStatus(context: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  const source = await ownSource(context, args);
  if (!source.ok) return source;
  return {
    ok: true,
    output: {
      documentId: source.documentId, state: source.state, addedAt: source.addedAt, lastRun: source.lastRun,
      canRequest: { reprocess: await fits(context.principal, "reprocess", source), recover: await fits(context.principal, "recover", source), cleanup: await fits(context.principal, "cleanup", source) },
      links: { sources: sourceLink(source.documentId) },
    },
  };
}

const sourceRequest = (request: SourceAct) => async (context: AgentToolContext, args: unknown): Promise<AgentToolResult> => {
  const source = await ownSource(context, args);
  if (!source.ok) return source;
  return {
    ok: true,
    output: { documentId: source.documentId, request, state: source.state, eligible: await fits(context.principal, request, source), performed: false, requiresPerson: true, where: sourceLink(source.documentId) },
  };
};

// ---- get_upload_instructions ---------------------------------------------------------------------------------------------------
/*
  An agent cannot upload: no tool here takes a file or its bytes, and the upload is a signed-in person's act in the Sources screen. This answers
  where that is, what it takes and how the agent then finds the file. Nothing is read or written. Every number is read from the module the
  capability route reads, never restated: the formats from shared/qualifiedDocumentInputs.ts, the bytes from lib/r2-presign.ts, the pages from
  shared/intakeCeiling.ts, the archive bound from lib/archive-expand.ts.
*/

async function getUploadInstructions(_context: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  if (!exact(args, [])) return INPUT_INVALID;
  return {
    ok: true,
    output: {
      performed: false,
      requiresPerson: true,
      where: LINKS.addFiles,
      humanOnly: [
        "Open the link while signed in to TAVONEL.",
        "Add the files there. The page checks the type and the size before it stores anything, and refuses a file outside the limits below.",
        "Wait until the file's state has moved past stored: its pages are read after the upload, and a file still stored has no addedAt yet.",
      ],
      accepts: Object.entries(qualifiedDocumentInputs).map(([mime, extensions]) => ({ mime, extensions: [...extensions] })),
      archives: { expandedIn: "the person's browser, before any upload", maxFilesPerArchive: MAX_FILES },
      limits: {
        maxBytesPerFile: FOUNDATION_INTAKE_MAX_BYTES,
        maxBytesPerFileFreeEvaluation: FOUNDATION_TRIAL_INTAKE_MAX_BYTES,
        maxPagesPerFile: PROCESSING_CEILING.maxSourcePages,
        pagesAreCheckedAfterTheFileIsRead: true,
      },
      identify: {
        tool: "list_documents",
        how: "Call it after the person says the file is added. `latest` is the newest document by addedAt over everything you can read, so it is the file just added. The original filename is not stored on the server; it is remembered only in the browser that uploaded it: name the file to the person by its reference and addedAt, and use documentId in tool calls.",
      },
    },
  };
}

// ---- get_review_status ---------------------------------------------------------------------------------------------------------
/*
  One candidate's review and activation gate, read and never moved. The artifact and the stored decisions go through gateStoredCandidate, the
  function the promote route calls, so the verdict here is the route's. A decision store that cannot be read is the gate's own
  WORLD_CANDIDATE_REVIEW_UNAVAILABLE and the decision fields are null, never an empty list: nothing is assumed. The tool never records a
  decision, proposes one or activates anything; each of those is a person's act on the review screen.

  The candidate is found the way get_candidate_objects finds one (readableCandidates, then the derived-data admission). Defects leave as their
  codes only, as the promote route reports them; a decision leaves as its note and time, never the person who made it.
*/

/** The review screen for one candidate; the same shape request_activation links to (app/workspace/[surface]/page.tsx, surface "review"). */
const reviewLink = (collectionId: string, manifestDigest: string) => `/workspace/review?${new URLSearchParams({ collection: collectionId, manifest: manifestDigest })}`;

const REVIEW_NEXT_STEP: Readonly<Record<string, string>> = {
  OPEN: "Nothing is left to decide. A person can activate it on the review screen; activation checks the current revision.",
  WORLD_CANDIDATE_REVIEW_OPEN: `A person records one decision for each remaining reason on the review screen, in a note of ${CLEARANCE_NOTE_MIN} to ${CLEARANCE_NOTE_MAX} characters. You cannot record it for them.`,
  WORLD_CANDIDATE_REVIEW_DEFECT: "No decision opens this candidate. A new compile makes a new candidate, and it starts with every reason open.",
  WORLD_CANDIDATE_REVIEW_UNAVAILABLE: "The recorded decisions could not be read, so none is assumed. Ask again later.",
  WORLD_CANDIDATE_NOT_PROMOTABLE: "This is not a candidate that can be activated, and a person cannot change that on the review screen.",
};

async function getReviewStatus({ principal }: AgentToolContext, args: unknown): Promise<AgentToolResult> {
  const input = exact(args, ["collectionId"], ["manifestDigest"]);
  if (!input || !text(input.collectionId, COLLECTION_ID_PATTERN) || (input.manifestDigest !== undefined && !text(input.manifestDigest, SHA256))) return INPUT_INVALID;
  const { collectionId } = input;
  const found = await readableCandidates(principal, collectionId);
  if (!found.ok) return found;
  // Newest first. Without a digest the newest readable candidate is the one; a digest outside the readable set is not found.
  const candidate = input.manifestDigest === undefined ? found.candidates[0] : found.candidates.find((item) => item.manifestDigest === input.manifestDigest);
  if (!candidate || !await admitsDerivedCustomerData(principal.workspaceKey, candidate.documentIds)) return NOT_FOUND;
  const signer = readR2SignerEnv();
  const key = collectionCandidateKey(principal.workspaceKey, collectionId, candidate.manifestDigest.slice(7));
  if (!signer || !key) return UNAVAILABLE;
  const loaded = await deciding(() => getWorkspaceCollectionCandidate(signer, principal.workspaceKey, key));
  if (!loaded?.ok) return UNAVAILABLE;
  const gated = await deciding(() => gateStoredCandidate(principal.workspaceKey, collectionId, loaded.json));
  if (!gated || (gated.artifact !== null && gated.artifact.manifestDigest !== candidate.manifestDigest)) return UNAVAILABLE;
  const pointer = await activePointer(principal.workspaceKey, collectionId);
  if (!pointer.ok) return pointer;
  const { artifact, verdict } = gated;
  const unreadable = !verdict.open && verdict.code === "WORLD_CANDIDATE_REVIEW_UNAVAILABLE";
  const code = verdict.open ? "OPEN" : verdict.code;
  return {
    ok: true,
    output: {
      collectionId,
      manifestDigest: candidate.manifestDigest,
      state: stateOf(candidate.manifestDigest, pointer.active),
      lifecycle: artifact?.lifecycle ?? null,
      // Every reason the compile gave, with its class; `cleared` is the recorded decision, null when none is recorded or when none could be read.
      reasons: (artifact ? gateArtifactOf(artifact).reviewReasons : []).map((reason) => {
        const record = unreadable ? undefined : verdict.cleared.find((item) => item.reasonKey === reason);
        return { reasonKey: reason, reasonCode: reviewReasonCode(reason), class: classifyReviewReason(reason), cleared: record ? { note: record.note, clearedAt: record.clearedAt } : null };
      }),
      decisionsRead: !unreadable,
      remaining: unreadable ? null : verdict.open ? [] : verdict.remaining,
      defects: verdict.open ? [] : [...new Set(verdict.defects.map(reviewReasonCode))],
      // A compile-job security blocker has no reason string: the gate reports it as a defect with none listed.
      securityBlocked: !verdict.open && verdict.code === "WORLD_CANDIDATE_REVIEW_DEFECT" && verdict.defects.length === 0,
      activation: { open: verdict.open, code },
      nextStep: REVIEW_NEXT_STEP[code] ?? REVIEW_NEXT_STEP.WORLD_CANDIDATE_NOT_PROMOTABLE,
      where: reviewLink(collectionId, candidate.manifestDigest),
    },
  };
}

// ---- the table ----------------------------------------------------------------------------------------------------------------

type Stage = (workspaceKey: string, env: Env) => boolean;
const flagOnly: Stage = () => true;
const tool = (name: string, stage: Stage, description: string, inputSchema: AgentTool["inputSchema"], handler: AgentTool["handler"]): AgentTool & { stage: Stage } => ({
  name, mode: "read", scope: "agent:read", annotations: READ, description, inputSchema, stage,
  handler: guarded(name, (workspaceKey) => agentWorkflowToolsEnabled() && stage(workspaceKey, process.env), handler),
});

const SOURCE_ID = { type: "string", pattern: UUID.source } as const;

const WORKFLOW_TOOLS = [
  tool("get_pending_decisions", flagOnly, "What waits for you: this connection's open proposals and the ingest plans waiting for your approval. Deciding is done in the TAVONEL app. Nothing is changed.", object({}), getPendingDecisions),
  tool("get_knowledge_status", flagOnly, "Active Worlds and a count of readable compile jobs: running, waiting for you, settled. Nothing is changed.", object({}), getKnowledgeStatus),
  tool("request_disconnect", connectStage, "Checks that one of your computers can be disconnected and says where you do it. It disconnects nothing: only you do that, in the TAVONEL app.",
    object({ grantId: { type: "string", pattern: UUID.source } }, ["grantId"]), requestDisconnect),
  tool("cancel_compile", flagOnly, "Checks whether one compile job can still be cancelled and says where you do it. It cancels nothing: only you do that, in the TAVONEL app.",
    object({ jobId: { type: "string", pattern: JOB_ID.source } }, ["jobId"]), cancelCompile),
  tool("get_source_status", flagOnly, "One of your sources: its processing state, the state of the newest compile that includes it, and which of re-running, recovering or removing it fits. Nothing is changed.", object({ documentId: SOURCE_ID }, ["documentId"]), getSourceStatus),
  tool("request_reprocess_source", flagOnly, "Checks that one of your read sources can be compiled again (its last compile succeeded) and says where you do it. It starts nothing and spends nothing: only you do that, in the TAVONEL app.",
    object({ documentId: SOURCE_ID }, ["documentId"]), sourceRequest("reprocess")),
  tool("request_recover_source", flagOnly, "Checks that one of your read sources whose last compile failed or was cancelled can be recovered, and says where you do it. It recovers nothing: only you do that, in the TAVONEL app.",
    object({ documentId: SOURCE_ID }, ["documentId"]), sourceRequest("recover")),
  tool("request_cleanup_source", flagOnly, "Checks that one of your sources can be removed, to be replaced by a corrected file, and says where you do it. It removes nothing: only you do that, in the TAVONEL app.",
    object({ documentId: SOURCE_ID }, ["documentId"]), sourceRequest("cleanup")),
  tool("get_upload_instructions", flagOnly, "Where and how a person uploads a file, which formats and sizes are accepted, and how you find the file afterwards with list_documents. You cannot upload: only the person does, in the TAVONEL app. Nothing is changed.", object({}), getUploadInstructions),
  tool("get_review_status", flagOnly, "One candidate's review and activation gate: each reason the compile gave and whether a person may clear it, the decisions recorded so far, what remains, any defect, whether activation is open, and the person's next step. Without manifestDigest it reads the newest candidate. It records, proposes and activates nothing.",
    object({ collectionId: { type: "string", pattern: COLLECTION_ID_PATTERN.source }, manifestDigest: { type: "string", pattern: SHA256.source } }, ["collectionId"]), getReviewStatus),
] as const;

/** The tools this workspace has right now: none unless the flag holds, and each only at its own stage. */
export const workflowAgentToolsFor = (workspaceKey: string, env: Env = process.env): readonly AgentTool[] =>
  (agentWorkflowToolsEnabled(env) ? WORKFLOW_TOOLS.filter((entry) => entry.stage(workspaceKey, env)) : []);
export const WORKFLOW_AGENT_TOOLS: readonly AgentTool[] = WORKFLOW_TOOLS;
