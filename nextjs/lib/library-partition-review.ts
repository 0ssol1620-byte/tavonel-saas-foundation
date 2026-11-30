import { checkConnectorSourceAccessForViewer } from "./connector-source-access";
import { minhashSimilarity, MINHASH_PERMUTATIONS, sha256 } from "./library-methods";
import type { DocumentClassification } from "./library-partition";

/*
  W35-06: duplicate review and the principal's view of the classification output.

  What it does: groups exact duplicates (same bytes, SAME workspace), and suggests same-text, near-duplicate
  and revision relations from the existing text fingerprint. What it never does: delete, merge, link or
  apply anything. Every output carries `applied: false`; the only thing a person can change is the
  append-only decision log at the bottom (accept / reject / undo), and recording a decision here touches
  no document, no label and nothing the compile reads. This module exports no operation that removes or
  merges a source, on purpose (a test asserts the export list).

  Decisions are tenant-scoped too: every target id, every stored key and every read carries the workspace, a decision is
  filed only on a target in the principal's own view (recordDecision), and a decision made on content that has since
  changed reads as stale_*, never as a standing decision.

  Rights are per source. An exact group keeps every member's own rights record and aliases side by side;
  there is no group-level rights field, and identical bytes in two workspaces are two unrelated documents
  (the workspace is part of every grouping key). A principal's view (principalView) contains only documents
  that principal can read now: an unreadable member, duplicate, parent or classification is absent, not
  masked, and nothing derived from it (its score, its count, its rights id) is shown. The readable set comes
  from resolveReadable, which asks the ACL once per document of the principal's own workspace and treats an
  error or anything but `true` as unreadable.

  Thresholds are the shadow store's uncalibrated defaults (migration 20261107100000): 0.85 near, 0.50 revision.
*/

export const NEAR_DUPLICATE_THRESHOLD = 0.85;
export const REVISION_THRESHOLD = 0.5;

export type Rights = Readonly<{ rightsId: string; readers: readonly string[] }>;
export type ReviewDocument = Readonly<{
  /** The id every other structure uses for this source version (also the ACL id and the classification's documentKey). */
  documentId: string;
  workspaceKey: string;
  bytesSha256: string;
  textSha256?: string | null;
  minhash?: readonly number[] | null;
  aliases: readonly string[];
  rights: Rights;
  /** ISO date (YYYY-MM-DD) the document version takes effect; anything else is treated as unknown. */
  effectiveDate?: string | null;
}>;

export type ExactMember = Readonly<{ documentId: string; aliases: readonly string[]; rights: Rights }>;
export type ExactGroup = Readonly<{
  kind: "exact"; suggestionId: string; workspaceKey: string; bytesSha256: string;
  /** The content the suggestion was computed from; a decision on another digest is stale. */
  contentSha256: string;
  /** Every member with its own rights and aliases, sorted by document id. There is deliberately no merged rights field. */
  members: readonly ExactMember[];
  suggestedCanonicalId: string; applied: false;
}>;
export type PairSuggestion = Readonly<{
  kind: "same_text" | "near_duplicate"; suggestionId: string; contentSha256: string; workspaceKey: string; documentId: string; relatedDocumentId: string;
  score: number | null; applied: false;
}>;
export type RevisionSuggestion = Readonly<{
  kind: "revision"; suggestionId: string; contentSha256: string; workspaceKey: string; documentId: string; relatedDocumentId: string; score: number;
  effectiveDate: string | null; parentDocumentId: string | null; parentEffectiveDate: string | null;
  direction: "dated" | "undetermined"; reason: "effective_date_unknown" | "same_effective_date" | null; applied: false;
}>;
export type DuplicateReview = Readonly<{
  exactGroups: readonly ExactGroup[]; sameText: readonly PairSuggestion[]; nearDuplicates: readonly PairSuggestion[]; revisions: readonly RevisionSuggestion[];
}>;

/** One id for a thing a person decides on; for a pair it is the same whichever document is named first. */
export const decisionTargetId = (workspaceKey: string, kind: string, a: string, b = ""): string =>
  sha256(`${workspaceKey}\n${kind}\n${[a, b].sort().join("\n")}`);
export const labelTargetId = (workspaceKey: string, documentKey: string, label: string): string => sha256(`${workspaceKey}\nlabel\n${documentKey}\n${label}`);
const pairContent = (a: ReviewDocument, b: ReviewDocument) => sha256([a.bytesSha256, b.bytesSha256].sort().join("\n"));

const validDate = (value: string | null | undefined): value is string => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
};
const byId = (a: { documentId: string }, b: { documentId: string }) => (a.documentId < b.documentId ? -1 : a.documentId > b.documentId ? 1 : 0);
const validMinhash = (value: readonly number[] | null | undefined): value is readonly number[] =>
  Array.isArray(value) && value.length === MINHASH_PERMUTATIONS;

/**
 * Suggestions for one corpus. Every relation is computed inside one workspace only. Output does not depend on input order
 * and the inputs are not modified.
 * ponytail: the pair scan is O(n^2) per workspace (a compile holds <= 128 documents); LSH banding on the minhash when a workspace-wide review is needed.
 */
export function reviewDuplicates(documents: readonly ReviewDocument[]): DuplicateReview {
  const exactGroups: ExactGroup[] = [];
  const sameText: PairSuggestion[] = [];
  const nearDuplicates: PairSuggestion[] = [];
  const revisions: RevisionSuggestion[] = [];
  const workspaces = new Map<string, ReviewDocument[]>();
  for (const document of documents) workspaces.set(document.workspaceKey, [...(workspaces.get(document.workspaceKey) ?? []), document]);
  for (const workspaceKey of [...workspaces.keys()].sort()) {
    const docs = workspaces.get(workspaceKey)!.slice().sort(byId);
    const digests = new Map<string, ReviewDocument[]>();
    for (const doc of docs) digests.set(doc.bytesSha256, [...(digests.get(doc.bytesSha256) ?? []), doc]);
    for (const bytesSha256 of [...digests.keys()].sort()) {
      const members = digests.get(bytesSha256)!;
      if (members.length < 2) continue;
      exactGroups.push({
        kind: "exact", suggestionId: decisionTargetId(workspaceKey, "exact", bytesSha256), contentSha256: bytesSha256, workspaceKey, bytesSha256,
        members: members.map((m) => ({ documentId: m.documentId, aliases: [...m.aliases], rights: structuredClone(m.rights) as Rights })),
        suggestedCanonicalId: members[0]!.documentId, applied: false,
      });
    }
    for (let i = 0; i < docs.length; i += 1) for (let j = i + 1; j < docs.length; j += 1) {
      const [a, b] = [docs[i]!, docs[j]!];
      if (a.bytesSha256 === b.bytesSha256) continue; // already an exact group
      const pair = { workspaceKey, documentId: a.documentId, relatedDocumentId: b.documentId, contentSha256: pairContent(a, b), applied: false as const };
      if (a.textSha256 && a.textSha256 === b.textSha256) {
        sameText.push({ ...pair, kind: "same_text", suggestionId: decisionTargetId(workspaceKey, "same_text", a.documentId, b.documentId), score: null });
        continue;
      }
      if (!validMinhash(a.minhash) || !validMinhash(b.minhash)) continue;
      const score = minhashSimilarity(a.minhash, b.minhash);
      if (score >= NEAR_DUPLICATE_THRESHOLD) {
        nearDuplicates.push({ ...pair, kind: "near_duplicate", suggestionId: decisionTargetId(workspaceKey, "near_duplicate", a.documentId, b.documentId), score });
      } else if (score >= REVISION_THRESHOLD) {
        const [da, db] = [validDate(a.effectiveDate) ? a.effectiveDate : null, validDate(b.effectiveDate) ? b.effectiveDate : null];
        const suggestionId = decisionTargetId(workspaceKey, "revision", a.documentId, b.documentId);
        const contentSha256 = pairContent(a, b);
        if (da && db && da !== db) {
          const [child, parent, childDate, parentDate] = da > db ? [a, b, da, db] : [b, a, db, da];
          revisions.push({ kind: "revision", suggestionId, contentSha256, workspaceKey, documentId: child.documentId, relatedDocumentId: parent.documentId, score,
            effectiveDate: childDate, parentDocumentId: parent.documentId, parentEffectiveDate: parentDate, direction: "dated", reason: null, applied: false });
        } else {
          revisions.push({ kind: "revision", suggestionId, contentSha256, workspaceKey, documentId: a.documentId, relatedDocumentId: b.documentId, score,
            effectiveDate: da, parentDocumentId: null, parentEffectiveDate: null, direction: "undetermined",
            reason: da && db ? "same_effective_date" : "effective_date_unknown", applied: false });
        }
      }
    }
  }
  return { exactGroups, sameText, nearDuplicates, revisions };
}

/* ------------------------------------------------------------------------------------------- */
/* ACL                                                                                         */
/* ------------------------------------------------------------------------------------------- */

export type Principal = Readonly<{ userId: string; workspaceKey: string }>;
export type AclCheck = (workspaceKey: string, documentId: string, userId: string) => Promise<boolean>;

/** The production source ACL (connector ACL, member scope, paused and deleted sources), one document per call. */
export const connectorAclCheck: AclCheck = async (workspaceKey, documentId, userId) => {
  try {
    return (await checkConnectorSourceAccessForViewer(workspaceKey, [documentId], userId)).ok === true;
  } catch {
    return false;
  }
};

/**
 * The ids of `documents` this principal may read. Only documents of the principal's own workspace are even asked
 * about; a check that throws, or answers anything but `true`, means unreadable (fail closed).
 */
export async function resolveReadable(principal: Principal, documents: readonly ReviewDocument[], check: AclCheck = connectorAclCheck): Promise<Set<string>> {
  const own = documents.filter((doc) => doc.workspaceKey === principal.workspaceKey);
  const answers = await Promise.all(own.map(async (doc) => {
    try {
      return (await check(doc.workspaceKey, doc.documentId, principal.userId)) === true;
    } catch {
      return false;
    }
  }));
  return new Set(own.filter((_, at) => answers[at]).map((doc) => doc.documentId));
}

export type ViewMember = Readonly<{ documentId: string; aliases: readonly string[]; rightsId: string }>;
export type ViewExactGroup = Readonly<{ kind: "exact"; suggestionId: string; contentSha256: string; workspaceKey: string; bytesSha256: string;
  members: readonly ViewMember[]; suggestedCanonicalId: string; applied: false }>;
export type PrincipalView = Readonly<{
  exactGroups: readonly ViewExactGroup[]; sameText: readonly PairSuggestion[]; nearDuplicates: readonly PairSuggestion[];
  revisions: readonly RevisionSuggestion[]; classifications: readonly (DocumentClassification & { workspaceKey: string })[];
}>;

/**
 * What `principal` may see of the review and the classifications. Two independent conditions per item: it belongs to the
 * principal's workspace, and every document it names is in `readable`. An exact group needs two readable members to exist
 * at all (one would reveal nothing but that others may exist); its canonical suggestion is chosen among readable members;
 * members show their own rights id only, never the readers.
 */
export function principalView(principal: Principal, review: DuplicateReview,
  classifications: readonly (DocumentClassification & { workspaceKey: string })[], readable: ReadonlySet<string>): PrincipalView {
  const mine = (workspaceKey: string) => workspaceKey === principal.workspaceKey;
  const both = (item: { workspaceKey: string; documentId: string; relatedDocumentId: string }) =>
    mine(item.workspaceKey) && readable.has(item.documentId) && readable.has(item.relatedDocumentId);
  const exactGroups: ViewExactGroup[] = [];
  for (const group of review.exactGroups) {
    if (!mine(group.workspaceKey)) continue;
    const members = group.members.filter((m) => readable.has(m.documentId));
    if (members.length < 2) continue;
    exactGroups.push({ kind: "exact", suggestionId: group.suggestionId, contentSha256: group.contentSha256, workspaceKey: group.workspaceKey, bytesSha256: group.bytesSha256,
      members: members.map((m) => ({ documentId: m.documentId, aliases: [...m.aliases], rightsId: m.rights.rightsId })),
      suggestedCanonicalId: members[0]!.documentId, applied: false });
  }
  return {
    exactGroups,
    sameText: review.sameText.filter(both),
    nearDuplicates: review.nearDuplicates.filter(both),
    revisions: review.revisions.filter(both),
    classifications: classifications.filter((c) => mine(c.workspaceKey) && readable.has(c.documentKey)),
  };
}

/* ------------------------------------------------------------------------------------------- */
/* Corrections, undo, resume: an append-only decision log, scoped by tenant.                   */
/* ------------------------------------------------------------------------------------------- */

export type ReviewDecision = Readonly<{
  idempotencyKey: string;
  workspaceKey: string;
  targetId: string;
  /** The content digest the person decided on (the suggestion's or classification's, as shown in their view). */
  contentSha256: string;
  action: "accept" | "reject" | "undo";
  by: string;
}>;
type Entry = Readonly<{ action: "accept" | "reject"; by: string; idempotencyKey: string; contentSha256: string }>;
export type DecisionStatus = "accepted" | "rejected" | "stale_accepted" | "stale_rejected";
/** A tenant-scoped checkpoint of one principal's view: other authors are reduced to "other", other tenants are absent. */
export type ScopedDecisionState = Readonly<{
  workspaceKey: string;
  viewerUserId: string;
  stacks: Readonly<Record<string, readonly Readonly<{ action: "accept" | "reject"; author: "me" | "other"; idempotencyKey: string; contentSha256: string }>[]>>;
  seen: readonly string[];
  staleUndos: readonly string[];
}>;

/** Every key and every read carries the workspace: the same target id or idempotency key in two tenants are two records. */
const scoped = (workspaceKey: string, id: string) => JSON.stringify([workspaceKey, id]);
const unscoped = (workspaceKey: string, key: string) => {
  const [ws, id] = JSON.parse(key) as [string, string];
  return ws === workspaceKey ? id : null;
};
/** Stands in for an author who is not the viewer once a checkpoint has been made. */
const OTHER_AUTHOR = "\u0000other";

type Draft = { stacks: Map<string, Entry[]>; seen: Set<string>; stale: string[] };
/** The only place the data lives: not a property of the state, so JSON, enumeration and inspection cannot reach it. */
const internals = new WeakMap<DecisionState, Draft>();
const draftOf = (state: DecisionState): Draft => internals.get(state) ?? { stacks: new Map(), seen: new Set(), stale: [] };
const cloneDraft = (d: Draft): Draft => ({ stacks: new Map([...d.stacks].map(([k, v]) => [k, v.map((e) => ({ ...e }))])), seen: new Set(d.seen), stale: [...d.stale] });

/**
 * Per (workspace, target) a stack of standing decisions: accept/reject push, undo withdraws the newest. A later decision is a
 * correction of an earlier one; undo restores what stood before it. A decision never changes a document: it records a person's
 * answer for whatever applies it later, and with no decision a suggestion is simply pending.
 *
 * There is no raw dump. JSON.stringify(state) says nothing; the only serializer is serializeFor(principal), which needs a
 * principal, returns that principal's workspace only, and reduces every other author to "other". The append-only decision log
 * (the ReviewDecision list) is what a server persists; this class is derived from it.
 */
export class DecisionState {
  constructor(draft: Draft) { internals.set(this, draft); }
  /** With `currentSha256` (what the viewer sees now) a decision made on other content reads as stale_*, never as a standing decision. */
  get(workspaceKey: string, targetId: string, currentSha256?: string): DecisionStatus | undefined {
    const top = draftOf(this).stacks.get(scoped(workspaceKey, targetId))?.at(-1);
    if (!top) return undefined;
    const base = top.action === "accept" ? "accepted" : "rejected";
    return currentSha256 !== undefined && top.contentSha256 !== currentSha256 ? (`stale_${base}` as DecisionStatus) : base;
  }
  keys(workspaceKey: string): string[] {
    return [...draftOf(this).stacks.keys()].map((key) => unscoped(workspaceKey, key)).filter((id): id is string => id !== null);
  }
  history(workspaceKey: string, targetId: string, viewerUserId: string): { action: "accept" | "reject"; mine: boolean; contentSha256: string }[] {
    return (draftOf(this).stacks.get(scoped(workspaceKey, targetId)) ?? []).map((e) => ({ action: e.action, mine: e.by === viewerUserId, contentSha256: e.contentSha256 }));
  }
  staleUndos(workspaceKey: string): string[] {
    return draftOf(this).stale.map((key) => unscoped(workspaceKey, key)).filter((id): id is string => id !== null);
  }
  serializeFor(principal: Principal): ScopedDecisionState {
    if (!principal || !nonEmptyString(principal.userId) || !nonEmptyString(principal.workspaceKey)) throw new TypeError("serializeFor needs a principal with a user and a workspace");
    const draft = draftOf(this);
    const stacks: Record<string, ScopedDecisionState["stacks"][string]> = {};
    for (const [key, entries] of draft.stacks) {
      const id = unscoped(principal.workspaceKey, key);
      if (id !== null) stacks[id] = entries.map((e) => ({ action: e.action, author: e.by === principal.userId ? "me" as const : "other" as const, idempotencyKey: e.idempotencyKey, contentSha256: e.contentSha256 }));
    }
    return { workspaceKey: principal.workspaceKey, viewerUserId: principal.userId, stacks,
      seen: [...draft.seen].map((key) => unscoped(principal.workspaceKey, key)).filter((id): id is string => id !== null),
      staleUndos: this.staleUndos(principal.workspaceKey) };
  }
  toJSON(): { redacted: string } { return { redacted: "use serializeFor(principal)" }; }
}
const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.length > 0;

function step(draft: Draft, decision: ReviewDecision) {
  const keyOf = scoped(decision.workspaceKey, decision.idempotencyKey);
  if (draft.seen.has(keyOf)) return; // a replayed decision (a resumed run) changes nothing
  draft.seen.add(keyOf);
  const target = scoped(decision.workspaceKey, decision.targetId);
  const stack = draft.stacks.get(target);
  if (decision.action === "undo") {
    if (!stack || stack.length === 0) draft.stale.push(keyOf);
    else if (stack.length === 1) draft.stacks.delete(target);
    else stack.pop();
    return;
  }
  if (decision.action !== "accept" && decision.action !== "reject") return;
  const entry: Entry = { action: decision.action, by: decision.by, idempotencyKey: decision.idempotencyKey, contentSha256: decision.contentSha256 };
  if (stack) stack.push(entry);
  else draft.stacks.set(target, [entry]);
}

function restore(from: ScopedDecisionState): Draft {
  const ws = from.workspaceKey;
  return {
    stacks: new Map(Object.entries(from.stacks).map(([id, entries]) => [scoped(ws, id),
      entries.map((e): Entry => ({ action: e.action, by: e.author === "me" ? from.viewerUserId : OTHER_AUTHOR, idempotencyKey: e.idempotencyKey, contentSha256: e.contentSha256 }))])),
    seen: new Set(from.seen.map((key) => scoped(ws, key))), stale: from.staleUndos.map((key) => scoped(ws, key)),
  };
}

/** Folds a log into a state, optionally continuing from a tenant-scoped checkpoint (that tenant's records only). */
export const foldDecisions = (log: readonly ReviewDecision[], from: ScopedDecisionState | null = null): DecisionState => {
  const draft = from ? restore(from) : { stacks: new Map<string, Entry[]>(), seen: new Set<string>(), stale: [] as string[] };
  for (const decision of log) step(draft, decision);
  return new DecisionState(draft);
};
export const applyDecision = (state: DecisionState, decision: ReviewDecision): DecisionState => {
  const draft = cloneDraft(draftOf(state));
  step(draft, decision);
  return new DecisionState(draft);
};

/** The targets a principal may decide on or read, with the content digest each currently has: exactly what is in their view. */
function visibleTargets(principal: Principal, view: PrincipalView): Map<string, string> {
  const targets = new Map<string, string>();
  for (const item of [...view.exactGroups, ...view.sameText, ...view.nearDuplicates, ...view.revisions]) {
    if (item.workspaceKey === principal.workspaceKey) targets.set(item.suggestionId, item.contentSha256);
  }
  for (const c of view.classifications) {
    if (c.workspaceKey !== principal.workspaceKey) continue;
    for (const candidate of c.candidates) targets.set(labelTargetId(c.workspaceKey, c.documentKey, candidate.label), c.textSha256);
  }
  return targets;
}

export type RecordResult = Readonly<{ ok: true; state: DecisionState }> | Readonly<{ ok: false; reason: "workspace_mismatch" | "principal_mismatch" | "target_not_visible" | "stale_content" }>;

/**
 * Files a decision only when it is the principal's own, in the principal's workspace, on a target that is in the principal's
 * view (so a document they cannot read, in their tenant or another, cannot be decided on), and on the content they are looking
 * at (a decision on content that has since changed is refused as stale; an undo only needs the target to be visible).
 */
export function recordDecision(state: DecisionState, principal: Principal, view: PrincipalView, decision: ReviewDecision): RecordResult {
  if (decision.workspaceKey !== principal.workspaceKey) return { ok: false, reason: "workspace_mismatch" };
  if (decision.by !== principal.userId) return { ok: false, reason: "principal_mismatch" };
  const current = visibleTargets(principal, view).get(decision.targetId);
  if (current === undefined) return { ok: false, reason: "target_not_visible" };
  if (decision.action !== "undo" && decision.contentSha256 !== current) return { ok: false, reason: "stale_content" };
  return { ok: true, state: applyDecision(state, decision) };
}

/** The decisions standing on what this principal can see, read against the content they see now (stale_* when it changed). */
export function decisionsFor(principal: Principal, view: PrincipalView, state: DecisionState): Record<string, DecisionStatus> {
  const out: Record<string, DecisionStatus> = {};
  for (const [targetId, contentSha256] of visibleTargets(principal, view)) {
    const status = state.get(principal.workspaceKey, targetId, contentSha256);
    if (status !== undefined) out[targetId] = status;
  }
  return out;
}
