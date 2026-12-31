/*
  Hierarchical corpus reduce and sharded-World ingest planner (v2,
  docs/adr/ADR-incremental-multi-doc-world-compile.md). Pure: no I/O, no clock, no model call. Server only
  (node:crypto). No route or job runner calls it yet.

  A corpus too large for one World becomes many bounded leaf Worlds (shards) under a tree of index nodes:

    leaf shard (<= 12 documents, one World)  ->  level-1 node (<= 8 shards, one world_set)
      ->  level-2.. routing nodes (<= 8 children)  ->  root corpus manifest

  The nodes are an index for finding and fanning out to Worlds. They do NOT merge ontologies: entity
  resolution across shards is Core's corpus_reduce, which does not exist (ADR §0.3).

  The plan is state: keep it and feed it back to applyCorpusDelta. A document stays in the shard it was
  given and every shard keeps its slot for life, so one change rewrites one shard and its ancestors. The
  price is that shards are not re-packed as documents leave; planning again from scratch compacts them,
  and recompiles whatever moved.
*/
import { createHash } from "node:crypto";
import { COMPILE_MAX_DOCUMENTS } from "./compile-limits";
import { companyLabel } from "./corpus-batching";
import { COLLECTION_ID_PATTERN } from "./immutable-keys";
import { MAX_CROSS_WORLD_FANOUT } from "./v2-cross-world-verdict";
import type { WorldCatalogEntry } from "./v2-world-router";

/** Off unless the value is exactly `true`; unset, `false`, `1` and typos all keep today's behaviour. */
export function corpusReduceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.TAVONEL_CORPUS_REDUCE === "true";
}

export type ShardBudget = { maxDocuments: number; maxRegions: number; maxInputBytes: number };

/*
  One compile per shard. Regions: 12 documents of 200 regions is the densest set ADR-0011 §2.3 recorded
  inside the 96 MiB output budget. Bytes: GLOBAL_COLLECTION_MAX_BYTES, under Core's 4.5 MB request bound.
*/
export const CORPUS_SHARD_BUDGET: ShardBudget = {
  maxDocuments: COMPILE_MAX_DOCUMENTS,
  maxRegions: 2_400,
  maxInputBytes: 4 * 1024 * 1024,
};

/** Children per node. A level-1 node is a world_set, so it may not exceed one cross-World ask. */
export const CORPUS_REDUCE_FANOUT = MAX_CROSS_WORLD_FANOUT;

export type CorpusDocument = {
  documentId: string;
  /** The document version. A new value for the same documentId is an update. */
  documentSha256: string;
  regionCount: number;
  /** Buffer.byteLength(JSON.stringify(compileInput)), as global-collection-compile.ts measures it. */
  inputBytes: number;
  /** Grouping: a shard never mixes sources or issuers. Blank or missing means unknown. */
  sourceId?: string | null;
  issuer?: string | null;
  fiscalPeriod?: string | null;
  /** The compile part the document was submitted in. A shard never mixes parts, so it can reuse the part's job. */
  compilePart?: string;
};

export type PlannedDocument = Required<Omit<CorpusDocument, "compilePart">> & Pick<CorpusDocument, "compilePart">;

export type CorpusShard = {
  /** Identity of the slot: unchanged while its membership changes. */
  shardKey: string;
  /** Identity of this shard's content: the compile idempotency key. A retry derives the same one. */
  buildKey: string;
  slot: number;
  sourceId: string | null;
  issuer: string | null;
  compilePart?: string;
  documents: readonly PlannedDocument[];
  regionCount: number;
  inputBytes: number;
  /** A single document larger than the budget sits alone here; a runner must refuse it, not truncate. */
  overBudget: boolean;
};

export type CorpusNode = {
  nodeKey: string;
  level: number;
  index: number;
  /** Shard keys at level 1, node keys above. */
  childKeys: string[];
  shardCount: number;
  docCount: number;
  regionCount: number;
  /** Changes exactly when something below changes. */
  digest: string;
};

/** A shard with no entry is `pending`. */
/** `waiting_review`: the compile ended in review_required. No worker moves it; a person's review decisions do. */
export type ShardRunStatus = "enqueued" | "running" | "waiting_review" | "compiled" | "retryable_failed" | "dead_letter";

export type ShardRun = {
  status: ShardRunStatus;
  /** Compile jobs submitted for this content, each under its own key. */
  attempts: number;
  jobId?: string;
  collectionId?: string;
  errorCode?: string;
  /** Epoch ms. A `retryable_failed` shard is not submitted again before this. */
  nextAttemptAt?: number;
  checkedAt?: number;
  /** `waiting_review` only. A defect can never be cleared, so it is not asked about again. */
  reviewDefect?: boolean;
  reviewCheckedAt?: number;
};

/** Build progress, written by v2-corpus-reduce-runner.ts only. applyCorpusDelta carries it along. */
export type CorpusRunState = {
  /** By CorpusShard.buildKey, so changed content starts over. */
  shards: Record<string, ShardRun>;
  /** What the last activation published. */
  active?: { revision: string; worldSetIds: string[]; collectionIds: string[] };
  /** Present while any shard waits for review. `since` is when the first of the current wait was seen. */
  review?: { since: string; shardKeys: string[]; defectShardKeys: string[] };
};

export type CorpusPlan = {
  schemaVersion: 1;
  workspaceKey: string;
  corpusId: string;
  budget: ShardBudget;
  /** Never reused, so a new shard cannot inherit a removed shard's key. */
  nextSlot: number;
  /** Ordered by slot. */
  shards: readonly CorpusShard[];
  /** Ordered by level, then index. */
  nodes: readonly CorpusNode[];
  root: { nodeKey: string | null; shardCount: number; docCount: number; digest: string };
  run?: CorpusRunState;
};

export type CorpusDelta = { upsert?: readonly CorpusDocument[]; remove?: readonly string[] };

export type CorpusDeltaResult = {
  plan: CorpusPlan;
  addedShardKeys: string[];
  /** Existing shards whose content changed: recompile these. */
  changedShardKeys: string[];
  removedShardKeys: string[];
  /** Nodes to rebuild, including new ones. */
  changedNodeKeys: string[];
  removedNodeKeys: string[];
};

type Env = { env?: NodeJS.ProcessEnv };

const digestOf = (parts: unknown): string => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const groupKey = (entry: { sourceId: string | null; issuer: string | null; compilePart?: string }): string =>
  JSON.stringify([entry.sourceId, entry.issuer, entry.compilePart ?? null]);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

function requireEnabled(options: Env): void {
  if (!corpusReduceEnabled(options.env ?? process.env)) throw new Error("CORPUS_REDUCE_DISABLED");
}

/** Validated and in one field order, so equal documents serialise equally. */
function normalise(doc: CorpusDocument): PlannedDocument {
  if (
    typeof doc.documentId !== "string" || !doc.documentId
    || !/^[a-f0-9]{64}$/.test(doc.documentSha256)
    || !isCount(doc.regionCount) || !isCount(doc.inputBytes)
  ) throw new TypeError(`invalid_corpus_document: ${String(doc.documentId)}`);
  return {
    documentId: doc.documentId,
    documentSha256: doc.documentSha256,
    regionCount: doc.regionCount,
    inputBytes: doc.inputBytes,
    sourceId: companyLabel(doc.sourceId),
    issuer: companyLabel(doc.issuer),
    fiscalPeriod: companyLabel(doc.fiscalPeriod),
    // Absent stays absent: a plan without parts keeps the digests it had.
    ...(doc.compilePart === undefined ? {} : { compilePart: doc.compilePart }),
  };
}

/** By document id. An identical repeat is one document; two versions of one id is a caller error. */
function uniqueDocuments(documents: readonly CorpusDocument[]): Map<string, PlannedDocument> {
  const byId = new Map<string, PlannedDocument>();
  for (const raw of documents) {
    const doc = normalise(raw);
    const seen = byId.get(doc.documentId);
    if (seen && JSON.stringify(seen) !== JSON.stringify(doc)) {
      throw new TypeError(`conflicting_corpus_document: ${doc.documentId}`);
    }
    byId.set(doc.documentId, doc);
  }
  return byId;
}

export type CorpusManifest = {
  /** Live documents, ordered by id. */
  documents: PlannedDocument[];
  /** Left out because they are tombstoned: pass these to applyCorpusDelta as `remove`. */
  tombstonedDocumentIds: string[];
  /** Same live documents in any order, same digest. */
  digest: string;
};

/**
 * The corpus manifest from document metadata. `tombstonedIds` is required, so a caller whose tombstone read failed
 * cannot skip the filter by omission. An id in it drops a document whose documentId or sourceId it names (any case):
 * the deletion sweep (20261230020000) matches source_deletion_tombstones.source_id and its document ids alike.
 * A live document with incomplete metadata throws; it is never silently left out.
 */
export function buildCorpusManifest(
  input: { documents: readonly CorpusDocument[]; tombstonedIds: ReadonlySet<string> },
  options: Env = {},
): CorpusManifest {
  requireEnabled(options);
  if (!(input.tombstonedIds instanceof Set)) throw new TypeError("invalid_corpus_tombstones");
  const dead = new Set([...input.tombstonedIds].map((id) => id.trim().toLowerCase()));
  const isDead = (id: unknown): boolean => typeof id === "string" && dead.has(id.trim().toLowerCase());
  // Collected by documentId, so one tombstoned entry also drops another entry of the same document.
  const tombstoned = new Set(input.documents
    .filter((doc) => isDead(doc.documentId) || isDead(doc.sourceId))
    .map((doc) => doc.documentId));
  const live = input.documents.filter((doc) => !tombstoned.has(doc.documentId));
  const documents = [...uniqueDocuments(live).values()].sort((a, b) => compare(a.documentId, b.documentId));
  return { documents, tombstonedDocumentIds: [...tombstoned].sort(compare), digest: digestOf(documents) };
}

type Draft = { slot: number; sourceId: string | null; issuer: string | null; compilePart?: string; documents: PlannedDocument[]; regions: number; bytes: number };

const fits = (budget: ShardBudget, documents: number, regions: number, bytes: number): boolean =>
  documents <= budget.maxDocuments && regions <= budget.maxRegions && bytes <= budget.maxInputBytes;

function sealShard(plan: Pick<CorpusPlan, "workspaceKey" | "corpusId" | "budget">, draft: Draft): CorpusShard {
  const documents = [...draft.documents].sort((a, b) => compare(a.documentId, b.documentId));
  const shardKey = `shard-${digestOf([plan.workspaceKey, plan.corpusId, draft.sourceId, draft.issuer, draft.slot])}`;
  return {
    shardKey,
    buildKey: `build-${digestOf([shardKey, documents])}`,
    slot: draft.slot,
    sourceId: draft.sourceId,
    issuer: draft.issuer,
    ...(draft.compilePart === undefined ? {} : { compilePart: draft.compilePart }),
    documents,
    regionCount: draft.regions,
    inputBytes: draft.bytes,
    overBudget: !fits(plan.budget, documents.length, draft.regions, draft.bytes),
  };
}

/** The index tree is a function of the shards' slots alone: slot s sits under node floor(s / 8^level). */
function reduceTree(corpusId: string, shards: readonly CorpusShard[]): Pick<CorpusPlan, "nodes" | "root"> {
  const nodes: CorpusNode[] = [];
  type Child = { at: number; key: string; digest: string; shards: number; docs: number; regions: number };
  let children: Child[] = shards.map((shard) => ({
    at: shard.slot, key: shard.shardKey, digest: shard.buildKey, shards: 1, docs: shard.documents.length, regions: shard.regionCount,
  }));
  for (let level = 1; children.length > 0; level += 1) {
    const grouped = new Map<number, Child[]>();
    for (const child of children) {
      const index = Math.floor(child.at / CORPUS_REDUCE_FANOUT);
      const list = grouped.get(index);
      if (list) list.push(child);
      else grouped.set(index, [child]);
    }
    children = [...grouped].map(([index, list]) => {
      const node: CorpusNode = {
        nodeKey: `node-${digestOf([corpusId, level, index])}`,
        level,
        index,
        childKeys: list.map((child) => child.key),
        shardCount: list.reduce((sum, child) => sum + child.shards, 0),
        docCount: list.reduce((sum, child) => sum + child.docs, 0),
        regionCount: list.reduce((sum, child) => sum + child.regions, 0),
        digest: digestOf(list.map((child) => [child.key, child.digest])),
      };
      nodes.push(node);
      return { at: index, key: node.nodeKey, digest: node.digest, shards: node.shardCount, docs: node.docCount, regions: node.regionCount };
    });
    if (children.length === 1 && children[0].at === 0) break;
  }
  const top = children[0];
  return {
    nodes,
    root: {
      nodeKey: top?.key ?? null,
      shardCount: top?.shards ?? 0,
      docCount: top?.docs ?? 0,
      digest: top?.digest ?? digestOf([]),
    },
  };
}

/**
 * Applies removals, then upserts, to a stored plan. Repeating a delta changes nothing. A new or moved
 * document goes to the lowest-slot shard of its group with room, else to a new slot; an update stays in
 * its shard while it still fits there.
 */
export function applyCorpusDelta(previous: CorpusPlan, delta: CorpusDelta, options: Env = {}): CorpusDeltaResult {
  requireEnabled(options);
  const upserts = uniqueDocuments(delta.upsert ?? []);
  const removals = new Set(delta.remove ?? []);
  for (const id of removals) {
    if (upserts.has(id)) throw new TypeError(`conflicting_corpus_delta: ${id}`);
  }
  const { budget } = previous;

  const home = new Map<string, number>();
  for (const shard of previous.shards) for (const doc of shard.documents) home.set(doc.documentId, shard.slot);

  const drafts = new Map<number, Draft>();
  const bySlot = new Map(previous.shards.map((shard) => [shard.slot, shard]));
  const edit = (slot: number): Draft => {
    let draft = drafts.get(slot);
    if (!draft) {
      const shard = bySlot.get(slot)!;
      draft = { slot, sourceId: shard.sourceId, issuer: shard.issuer, compilePart: shard.compilePart, documents: [...shard.documents], regions: shard.regionCount, bytes: shard.inputBytes };
      drafts.set(slot, draft);
    }
    return draft;
  };
  const take = (draft: Draft, id: string): PlannedDocument => {
    const [doc] = draft.documents.splice(draft.documents.findIndex((item) => item.documentId === id), 1);
    draft.regions -= doc.regionCount;
    draft.bytes -= doc.inputBytes;
    return doc;
  };
  const put = (draft: Draft, doc: PlannedDocument): void => {
    draft.documents.push(doc);
    draft.regions += doc.regionCount;
    draft.bytes += doc.inputBytes;
  };

  for (const id of removals) {
    const slot = home.get(id);
    if (slot !== undefined) take(edit(slot), id);
  }

  const moving: PlannedDocument[] = [];
  for (const doc of upserts.values()) {
    const slot = home.get(doc.documentId);
    if (slot === undefined) {
      moving.push(doc);
      continue;
    }
    const current = drafts.get(slot) ?? bySlot.get(slot)!;
    const old = current.documents.find((item) => item.documentId === doc.documentId)!;
    if (JSON.stringify(old) === JSON.stringify(doc)) continue;
    const draft = edit(slot);
    take(draft, doc.documentId);
    const stays = groupKey(doc) === groupKey(draft) && (draft.documents.length === 0
      || fits(budget, draft.documents.length + 1, draft.regions + doc.regionCount, draft.bytes + doc.inputBytes));
    if (stays) put(draft, doc);
    else moving.push(doc);
  }

  // Shards of each group that can still take a document, lowest slot first.
  const open = new Map<string, number[]>();
  const slots = [...bySlot.keys()].sort((a, b) => a - b);
  for (const slot of slots) {
    const shard = drafts.get(slot) ?? bySlot.get(slot)!;
    if (shard.documents.length === 0 || shard.documents.length >= budget.maxDocuments) continue;
    const key = groupKey(shard);
    const list = open.get(key);
    if (list) list.push(slot);
    else open.set(key, [slot]);
  }

  let nextSlot = previous.nextSlot;
  const ordered = moving
    .map((doc) => ({ doc, key: groupKey(doc) }))
    .sort((a, b) => compare(a.key, b.key) || compare(a.doc.documentId, b.doc.documentId));
  for (const { doc, key } of ordered) {
    let list = open.get(key);
    if (!list) open.set(key, (list = []));
    const at = list.findIndex((slot) => {
      const shard = drafts.get(slot);
      const stored = shard ? undefined : bySlot.get(slot)!;
      return fits(
        budget,
        (shard ?? stored!).documents.length + 1,
        (shard ? shard.regions : stored!.regionCount) + doc.regionCount,
        (shard ? shard.bytes : stored!.inputBytes) + doc.inputBytes,
      );
    });
    let draft: Draft;
    if (at >= 0) draft = edit(list[at]);
    else {
      draft = { slot: nextSlot, sourceId: doc.sourceId, issuer: doc.issuer, compilePart: doc.compilePart, documents: [], regions: 0, bytes: 0 };
      drafts.set(nextSlot, draft);
      list.push(nextSlot);
      nextSlot += 1;
    }
    put(draft, doc);
    if (draft.documents.length >= budget.maxDocuments) list.splice(list.indexOf(draft.slot), 1);
  }

  const addedShardKeys: string[] = [];
  const changedShardKeys: string[] = [];
  const removedShardKeys: string[] = [];
  const shardBySlot = new Map(bySlot);
  for (const draft of [...drafts.values()].sort((a, b) => a.slot - b.slot)) {
    const before = bySlot.get(draft.slot);
    if (draft.documents.length === 0) {
      shardBySlot.delete(draft.slot);
      if (before) removedShardKeys.push(before.shardKey);
      continue;
    }
    const after = sealShard(previous, draft);
    if (before?.buildKey === after.buildKey) continue;
    shardBySlot.set(draft.slot, after);
    (before ? changedShardKeys : addedShardKeys).push(after.shardKey);
  }
  // Slots only grow, so insertion order is already slot order.
  const shards = [...shardBySlot.values()];
  const tree = reduceTree(previous.corpusId, shards);
  const oldNodes = new Map(previous.nodes.map((node) => [node.nodeKey, node.digest]));
  const newNodes = new Set(tree.nodes.map((node) => node.nodeKey));

  return {
    plan: { ...previous, nextSlot, shards, ...tree },
    addedShardKeys,
    changedShardKeys,
    removedShardKeys,
    changedNodeKeys: tree.nodes.filter((node) => oldNodes.get(node.nodeKey) !== node.digest).map((node) => node.nodeKey),
    removedNodeKeys: [...oldNodes.keys()].filter((key) => !newNodes.has(key)),
  };
}

/** A plan from scratch. The same documents in any order give the same plan. */
export function planCorpusReduce(
  input: { workspaceKey: string; corpusId: string; documents: readonly CorpusDocument[] },
  options: Env & { budget?: ShardBudget } = {},
): CorpusPlan {
  const { workspaceKey, corpusId, documents } = input;
  const budget = { ...(options.budget ?? CORPUS_SHARD_BUDGET) };
  if (!/^pilot-[A-Za-z0-9]{1,16}$/.test(workspaceKey) || !corpusId) throw new TypeError("invalid_corpus_identity");
  if (!Object.values(budget).every((value) => isCount(value) && value > 0)) throw new TypeError("invalid_shard_budget");
  const empty: CorpusPlan = {
    schemaVersion: 1, workspaceKey, corpusId, budget, nextSlot: 0, shards: [], ...reduceTree(corpusId, []),
  };
  return applyCorpusDelta(empty, { upsert: documents }, options).plan;
}

export type CorpusWorldSet = {
  /** Derived from the node, so writing it again addresses the same set. */
  worldSetId: string;
  nodeKey: string;
  name: string;
  collectionIds: string[];
};

export type CorpusProjection = {
  catalog: Omit<WorldCatalogEntry, "workspaceKey">[];
  worldSets: CorpusWorldSet[];
  /** Shards with no compiled World for their current content. Not empty means the corpus is not whole. */
  unboundShardKeys: string[];
};

/** The world_set a level-1 node is written as (world_sets is keyed by workspace and this id). */
export function corpusWorldSetId(nodeKey: string): string {
  const hex = digestOf(["world-set", nodeKey]);
  const variant = ((parseInt(hex[16], 16) & 3) | 8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20)}`;
}

/**
 * The plan as world_catalog rows and world_sets. `collectionByBuildKey` holds the Worlds compiled so far;
 * keying by buildKey means a World built from a shard's older content is never listed as the shard.
 */
export function projectCorpusWorlds(
  plan: CorpusPlan,
  collectionByBuildKey: ReadonlyMap<string, string>,
  updatedAt: string,
  options: Env = {},
): CorpusProjection {
  requireEnabled(options);
  const catalog: CorpusProjection["catalog"] = [];
  const unboundShardKeys: string[] = [];
  const bound = new Map<string, string>();
  for (const shard of plan.shards) {
    const collectionId = collectionByBuildKey.get(shard.buildKey);
    if (!collectionId) {
      unboundShardKeys.push(shard.shardKey);
      continue;
    }
    if (!COLLECTION_ID_PATTERN.test(collectionId)) throw new TypeError("invalid_corpus_collection_id");
    bound.set(shard.shardKey, collectionId);
    const periods = [...new Set(shard.documents.flatMap((doc) => (doc.fiscalPeriod ? [doc.fiscalPeriod] : [])))].sort();
    catalog.push({
      collectionId,
      title: `${shard.issuer ?? shard.sourceId ?? "Documents"} (part ${shard.slot + 1})`.slice(0, 300),
      issuerSummary: (shard.issuer ?? "").slice(0, 1000),
      periodSummary: periods.join(", ").slice(0, 500),
      docCount: shard.documents.length,
      updatedAt,
    });
  }
  const worldSets = plan.nodes
    .filter((node) => node.level === 1)
    .map((node) => ({
      worldSetId: corpusWorldSetId(node.nodeKey),
      nodeKey: node.nodeKey,
      name: `${plan.corpusId.slice(0, 150)} group ${node.index + 1}`,
      collectionIds: node.childKeys.flatMap((key) => bound.get(key) ?? []),
    }));
  return { catalog, worldSets, unboundShardKeys };
}

/**
 * World sets of level-1 nodes that `previous` had and `next` does not: the ones projection cleanup deletes.
 * Both plans must be the same corpus of the same workspace. An invalidated (emptied) stored plan has no nodes to
 * diff, so sets written from it have to be found another way.
 */
export function removedCorpusWorldSetIds(previous: CorpusPlan, next: CorpusPlan, options: Env = {}): string[] {
  requireEnabled(options);
  if (previous.workspaceKey !== next.workspaceKey || previous.corpusId !== next.corpusId) {
    throw new TypeError("corpus_plan_mismatch");
  }
  const kept = new Set(next.nodes.filter((node) => node.level === 1).map((node) => node.nodeKey));
  return previous.nodes
    .filter((node) => node.level === 1 && !kept.has(node.nodeKey))
    .map((node) => corpusWorldSetId(node.nodeKey));
}
