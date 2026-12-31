/*
  The production supplies of one corpus_reduce tick (TAVONEL_CORPUS_REDUCE): who a shard compile is created for, what
  a corpus's documents are, and the ports built from both. app/api/internal/corpus-reduce-tick is the only caller.

  Nothing is stored for corpus membership or document metadata, so both are derived per sync:
    membership  the document ids of the corpus compile's own parts (foundation_compile_jobs.corpus_id). Accepted only
                when they hash back to the corpus id, so a partly enqueued corpus is never read as the whole of it.
    metadata    each document's stored OCR result, read and validated as the compile itself reads it.
  sourceId, issuer and fiscalPeriod are not recorded for a direct upload and stay unknown. A corpus with a connector
  document is refused: reading it needs a job-bound viewer authority, and there is no job here.
*/
import { createHash } from "node:crypto";
import { documentsWithoutRegions } from "../../shared/compiledWorldValidation";
import { validateCollectionOcrInput } from "./collection-compiler";
import { ocrCandidate, ocrSchemaUnbound, readCompileAuthorization } from "./collection-compile-run";
import { classifyCompileJobSources } from "./compile-job-authority";
import { readCorpusParts } from "./compile-job-store";
import { googleDriveViewerLinkEnabled } from "./connector-oauth";
import { CORPUS_ID_PATTERN } from "./corpus-batching";
import { corpusIdFor } from "./corpus-id";
import { groupImmutableDocuments, selectCurrentDocumentVersions, type DocumentListItem } from "./immutable-keys";
import { getWorkspaceOcrJson, listImmutableWorkspaceObjects } from "./r2-objects";
import { readR2SignerEnv } from "./r2-synthetic-canary";
import { readSupabaseAdminConfig, supabaseAdminRequest } from "./supabase-admin";
import { corpusReduceEnabled, type CorpusDocument } from "./v2-corpus-reduce";
import { listCorpusAutoSyncCandidates, type AutoSyncCandidate } from "./v2-corpus-reduce-discovery";
import { runCorpusRetrievalIndex, type CorpusIndexReport } from "./v2-corpus-reduce-retrieval";
import {
  CORPUS_BUILD_STATUSES, CORPUS_SYNC_STATUSES, listCorpusReduceCandidates, runCorpusReduceJob,
  type CorpusCandidate, type CorpusJobPorts, type CorpusJobResult,
} from "./v2-corpus-reduce-job";
import {
  createCorpusReducePorts, createCorpusSyncPorts, readCorpusTombstones, type CorpusCompileActor,
} from "./v2-corpus-reduce-ports";
import { syncCorpusPlan, type CorpusSyncResult } from "./v2-corpus-reduce-planner-sync";
import { fail, validWorkspace, type V2Result } from "./v2-postgrest";
import { getWorkspaceMembership } from "./workspace-membership";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OCR_READ_FANOUT = 4;
/** The most of a plain tick's remaining budget the first plan of one new corpus may take before the builds start. */
const FIRST_PLAN_BUDGET_SHARE = 0.6;

/** `build` moves planned and building plans. `sync` also re-reads each corpus's documents and re-plans what changed. */
export type CorpusTickMode = "build" | "sync";

function skipped(candidate: CorpusCandidate, code: string) {
  // Ids and codes only, never document content.
  console.error(JSON.stringify({ event: "corpus_reduce_supply_refused", ...candidate, code }));
}

/**
 * The workspace's one active owner, at the authorization revision that membership has now. `null` when there is no
 * such owner or it cannot be read: no compile is then created in anybody's name.
 */
export async function resolveCorpusCompileActor(workspaceKey: string): Promise<CorpusCompileActor | null> {
  const config = readSupabaseAdminConfig();
  if (!config || !validWorkspace(workspaceKey)) return null;
  const query = new URLSearchParams({
    select: "user_id",
    workspace_key: `eq.${workspaceKey}`,
    role: "eq.owner",
    state: "eq.active",
    limit: "2",
  });
  let owners: unknown;
  try {
    const response = await supabaseAdminRequest(config, `/rest/v1/foundation_workspace_members?${query}`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return null;
    owners = await response.json();
  } catch {
    return null;
  }
  if (!Array.isArray(owners) || owners.length !== 1) return null;
  const userId = (owners[0] as { user_id?: unknown } | null)?.user_id;
  if (typeof userId !== "string" || !UUID.test(userId)) return null;
  // Read again by id: this is the read that validates the revision, and it sees a revocation in between.
  const found = await getWorkspaceMembership(workspaceKey, userId);
  if (!found.ok || found.membership?.state !== "active" || found.membership.role !== "owner") return null;
  return {
    createdByUserId: userId,
    authorizationRevision: found.membership.authorizationRevision,
    connectorViewerEnabled: googleDriveViewerLinkEnabled(),
  };
}

/** The corpus id a global-collection compile derives (enqueueCorpusCompile). */
const globalCorpusId = (baseId: string) =>
  `corpus-${createHash("sha256").update(`global-collection/1\n${baseId}`).digest("hex").slice(0, 32)}`;

/**
 * Every live document of the corpus with its compile figures, or a refusal. Never a partial list: the planner removes
 * whatever is left out. Deleted documents are dropped before anything of theirs is read.
 */
export async function readCorpusDocuments(
  candidate: CorpusCandidate,
  options: { deadline?: number } = {},
): Promise<V2Result<CorpusDocument[]>> {
  if (!corpusReduceEnabled()) return fail("V2_STORE_DISABLED");
  const { workspaceKey, corpusId } = candidate;
  const { deadline = Number.POSITIVE_INFINITY } = options;
  const refuse = (code: string) => {
    skipped(candidate, code);
    return fail("V2_STORE_FAILED");
  };
  if (!validWorkspace(workspaceKey) || !CORPUS_ID_PATTERN.test(corpusId)) return refuse("CORPUS_IDENTITY_UNSUPPORTED");

  const parts = await readCorpusParts(workspaceKey, corpusId);
  if (!parts.ok) return refuse(parts.code);
  const members = [...new Set(parts.value.flatMap((part) => part.documentIds))].sort();
  const baseId = corpusIdFor(workspaceKey, members);
  if (corpusId !== baseId && corpusId !== globalCorpusId(baseId)) return refuse("CORPUS_MEMBERSHIP_INCOMPLETE");

  const tombstones = await readCorpusTombstones(workspaceKey);
  if (!tombstones.ok) return refuse(tombstones.code);
  const dead = new Set([...tombstones.value].map((id) => id.toLowerCase()));
  const live = members.filter((documentId) => !dead.has(documentId.toLowerCase()));
  if (live.length === 0) return { ok: true, value: [] };

  const sources = await classifyCompileJobSources({ workspaceKey, documentIds: live });
  if (!sources.ok) return refuse(sources.code);
  if (sources.scope !== "direct_upload") return refuse("CORPUS_CONNECTOR_SOURCE_UNSUPPORTED");
  // The same customer-data receipt a compile needs before it reads these objects.
  const gate = await readCompileAuthorization(workspaceKey, live);
  if (!gate.ok) return refuse(gate.code);
  const signer = readR2SignerEnv();
  if (!signer) return refuse("SIGNER_NOT_CONFIGURED");
  const listed = await listImmutableWorkspaceObjects(signer, workspaceKey);
  if (!listed.ok) return refuse(listed.code);
  const current = selectCurrentDocumentVersions(groupImmutableDocuments(workspaceKey, listed.objects));
  if (live.some((id) => current.ambiguousDocumentIds.includes(id))) return refuse("SOURCE_VERSION_AMBIGUOUS");
  const byId = new Map(current.documents.map((document) => [document.documentId, document]));
  const selected: DocumentListItem[] = [];
  for (const documentId of live) {
    const document = byId.get(documentId);
    if (!document?.sanitizedKey || !document.ocrJsonKey || document.nativeText) return refuse("OCR_NOT_READY");
    selected.push(document);
  }

  // One part needs no grouping: the shard budget's document limit is already the part's.
  const partOf = new Map(parts.value.length > 1
    ? parts.value.flatMap((part, index) => part.documentIds.map((id) => [id, String(part.batchIndex ?? index)] as const))
    : []);

  const documents: CorpusDocument[] = [];
  for (let offset = 0; offset < selected.length; offset += OCR_READ_FANOUT) {
    if (Date.now() >= deadline) return refuse("CORPUS_READ_DEADLINE");
    const batch = await Promise.all(selected.slice(offset, offset + OCR_READ_FANOUT).map(async (document) => {
      const fetched = await getWorkspaceOcrJson(signer, workspaceKey, document.ocrJsonKey!);
      if (!fetched.ok || fetched.json === null || typeof fetched.json !== "object") return null;
      const body = fetched.json as Record<string, unknown>;
      if (ocrSchemaUnbound(body)) return null;
      const candidateInput = ocrCandidate(document, body);
      if (documentsWithoutRegions([candidateInput]).length > 0) return null;
      const input = validateCollectionOcrInput(candidateInput);
      const sha256 = /^sha256:([a-f0-9]{64})$/.exec(input?.inputSha256.toLowerCase() ?? "")?.[1];
      if (!input?.regions || !sha256) return null;
      return {
        documentId: document.documentId,
        documentSha256: sha256,
        regionCount: input.regions.length,
        inputBytes: Buffer.byteLength(JSON.stringify(input), "utf8"),
        ...(partOf.has(document.documentId) ? { compilePart: partOf.get(document.documentId)! } : {}),
      };
    }));
    for (const entry of batch) {
      if (!entry) return refuse("OCR_BINDING_INVALID");
      documents.push(entry);
    }
  }
  return { ok: true, value: documents };
}

export type CorpusAutoSyncResult =
  | { outcome: "store_error"; errorCode: string }
  | {
    outcome: "ran";
    corpora: (AutoSyncCandidate & { sync: CorpusSyncResult["outcome"] | "skipped" | "error" })[];
  };

type AutoSyncReport = Extract<CorpusAutoSyncResult, { outcome: "ran" }>["corpora"][number];

/**
 * Plans one corpus listCorpusAutoSyncCandidates named. It only writes the plan: no shard is enqueued and no runner
 * turn taken, so a refused read (owner, tombstones, documents) leaves the corpus exactly as it was. A `planned` row it
 * writes is built by the next tick.
 */
async function autoSyncCorpus(found: AutoSyncCandidate, deadline: number): Promise<AutoSyncReport> {
  const candidate = { workspaceKey: found.workspaceKey, corpusId: found.corpusId };
  const report: AutoSyncReport = { ...found, sync: "skipped" };
  // One corpus that throws must not stop the others.
  try {
    // A plan nobody can be named to build is not written.
    if (!await resolveCorpusCompileActor(candidate.workspaceKey)) {
      skipped(candidate, "CORPUS_ACTOR_UNRESOLVED");
      return report;
    }
    report.sync = (await syncCorpusPlan(
      createCorpusSyncPorts({ ...candidate, readDocuments: () => readCorpusDocuments(candidate, { deadline }) }),
      candidate,
    )).outcome;
  } catch (error) {
    report.sync = "error";
    console.error(JSON.stringify({ event: "corpus_reduce_auto_sync_failed",
      message: error instanceof Error ? error.message.slice(0, 200) : "unknown" }));
  }
  return report;
}

export function createCorpusReduceJobPorts(
  input: { mode?: CorpusTickMode; only?: CorpusCandidate; deadline?: number } = {},
): CorpusJobPorts {
  const { mode = "build", only, deadline } = input;
  return {
    listCandidates: async () => only
      ? { ok: true, value: [only] }
      : listCorpusReduceCandidates({}, mode === "sync" ? CORPUS_SYNC_STATUSES : CORPUS_BUILD_STATUSES),
    async open(candidate) {
      const actor = await resolveCorpusCompileActor(candidate.workspaceKey);
      if (!actor) {
        skipped(candidate, "CORPUS_ACTOR_UNRESOLVED");
        return null;
      }
      return {
        runner: createCorpusReducePorts({ ...candidate, actor }),
        ...(mode === "sync"
          ? { sync: createCorpusSyncPorts({ ...candidate, readDocuments: () => readCorpusDocuments(candidate, { deadline }) }) }
          : {}),
      };
    },
    now: Date.now,
  };
}

/**
 * One bounded tick. `only` names a single corpus (with mode `sync`), and mode `sync` alone re-plans every stored row
 * in its window. A plain build tick first writes the plan of one new corpus, within FIRST_PLAN_BUDGET_SHARE of the
 * budget, so old plans that keep the builds busy cannot starve an upload. Then it builds, spends what is left on the
 * other corpora that need a first plan or a new one (`autoSync`), and then on the retrieval index of published Worlds
 * (`retrievalIndex`).
 */
export async function runCorpusReduceTick(
  input: { mode?: CorpusTickMode; only?: CorpusCandidate; deadline?: number } = {},
): Promise<CorpusJobResult & { autoSync?: CorpusAutoSyncResult; retrievalIndex?: CorpusIndexReport }> {
  if (!corpusReduceEnabled()) return { outcome: "disabled" };
  const { deadline = Number.POSITIVE_INFINITY } = input;
  if (input.only || input.mode === "sync") {
    return runCorpusReduceJob(createCorpusReduceJobPorts(input), { deadline: input.deadline });
  }

  const listed = Date.now() < deadline ? await listCorpusAutoSyncCandidates() : { ok: true as const, value: [] };
  if (!listed.ok) console.error(JSON.stringify({ event: "corpus_reduce_discovery_failed", code: listed.code }));
  const found = listed.ok ? listed.value : [];
  const corpora: AutoSyncReport[] = [];
  const autoSync: CorpusAutoSyncResult = listed.ok
    ? { outcome: "ran", corpora }
    : { outcome: "store_error", errorCode: listed.code };

  const first = found.find((candidate) => candidate.reason === "enroll");
  if (first && Date.now() < deadline) {
    const now = Date.now();
    corpora.push(await autoSyncCorpus(first, now + (deadline - now) * FIRST_PLAN_BUDGET_SHARE));
  }
  // A plan written just now is left to the next tick.
  const fresh = corpora[0]?.sync === "planned" ? corpora[0] : undefined;
  const ports = createCorpusReduceJobPorts(input);
  const result = await runCorpusReduceJob({
    ...ports,
    async listCandidates() {
      const all = await ports.listCandidates();
      return all.ok && fresh
        ? { ok: true, value: all.value.filter((c) => c.workspaceKey !== fresh.workspaceKey || c.corpusId !== fresh.corpusId) }
        : all;
    },
  }, { deadline: input.deadline });
  if (result.outcome !== "ran") return { ...result, autoSync };

  for (const candidate of found) {
    if (Date.now() >= deadline) break;
    if (candidate !== first) corpora.push(await autoSyncCorpus(candidate, deadline));
    // A read that did not fit its share gets what the builds left over.
    else if (corpora[0]?.sync === "store_error" || corpora[0]?.sync === "error") {
      corpora[0] = await autoSyncCorpus(candidate, deadline);
    }
  }
  // Last, with what is left of the budget. Its failure is reported and never loses the tick's other work.
  const retrievalIndex = await runCorpusRetrievalIndex({
    deadline: input.deadline,
    prefer: result.corpora.filter((corpus) => corpus.outcome === "active"),
    resolveActor: resolveCorpusCompileActor,
  });
  return { ...result, autoSync, ...(retrievalIndex ? { retrievalIndex } : {}) };
}
