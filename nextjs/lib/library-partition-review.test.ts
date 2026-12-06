import { inspect } from "node:util";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as reviewModule from "./library-partition-review";
import {
  applyDecision, connectorAclCheck, decisionTargetId, decisionsFor, foldDecisions, labelTargetId, principalView, recordDecision, resolveReadable, reviewDuplicates,
  type Principal, type ReviewDecision, type ReviewDocument,
} from "./library-partition-review";
import { MINHASH_PERMUTATIONS, textFingerprint } from "./library-methods";
import type { DocumentClassification } from "./library-partition";

const { viewerAccess } = vi.hoisted(() => ({ viewerAccess: vi.fn() }));
vi.mock("./connector-source-access", () => ({ checkConnectorSourceAccessForViewer: viewerAccess }));

/*
  Duplicate review: exact groups keep every member's rights and aliases; near-duplicates and revisions are
  suggestions with nothing applied; a principal sees only what that principal can read. Synthetic rows.
*/

const T1 = "pilot-t1t1t1t1";
const T2 = "pilot-t2t2t2t2";
const BYTES = `sha256:${"a".repeat(64)}`;
const OTHER_BYTES = `sha256:${"b".repeat(64)}`;
const deepFreeze = <T,>(value: T): T => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as object)) deepFreeze(child);
  }
  return value;
};

/** minhash with exactly `equal` of 128 positions equal to the base signature. */
const base = Array.from({ length: MINHASH_PERMUTATIONS }, (_, i) => i + 1);
const sig = (equal: number) => base.map((v, i) => (i < equal ? v : v + 1000));
const make = (id: string, over: Partial<ReviewDocument> = {}): ReviewDocument => ({
  documentId: id, workspaceKey: T1, bytesSha256: `sha256:${id.padEnd(64, "0").slice(0, 64)}`, aliases: [`${id}.pdf`],
  rights: { rightsId: `rights-${id}`, readers: [`user-${id}`] }, ...over,
});

describe("exact duplicates retain every source's rights and aliases", () => {
  const a = make("doc-a", { bytesSha256: BYTES, aliases: ["contract.pdf", "Final.pdf"], rights: { rightsId: "r-a", readers: ["alice"] } });
  const b = make("doc-b", { bytesSha256: BYTES, aliases: ["copy of contract.pdf"], rights: { rightsId: "r-b", readers: ["bob", "carol"] } });
  const c = make("doc-c", { bytesSha256: OTHER_BYTES });

  it("one group per workspace and digest; each member keeps its own rights record and aliases, nothing is unioned", () => {
    const frozen = deepFreeze([a, b, c].map((d) => structuredClone(d)));
    const { exactGroups } = reviewDuplicates(frozen);
    expect(exactGroups).toHaveLength(1);
    const group = exactGroups[0]!;
    expect(group).toMatchObject({ kind: "exact", workspaceKey: T1, bytesSha256: BYTES, applied: false });
    expect(group.members).toEqual([
      { documentId: "doc-a", aliases: ["contract.pdf", "Final.pdf"], rights: { rightsId: "r-a", readers: ["alice"] } },
      { documentId: "doc-b", aliases: ["copy of contract.pdf"], rights: { rightsId: "r-b", readers: ["bob", "carol"] } },
    ]);
    expect(Object.keys(group)).not.toContain("rights"); // no group-level (merged) rights exist
    expect(group.suggestedCanonicalId).toBe("doc-a");
  });

  it("identical bytes under different tenants never form a group, and never relate", () => {
    const t2 = make("doc-x", { workspaceKey: T2, bytesSha256: BYTES, minhash: sig(128) });
    const t1 = make("doc-y", { workspaceKey: T1, bytesSha256: BYTES, minhash: sig(128) });
    const out = reviewDuplicates([t1, t2]);
    expect(out.exactGroups).toEqual([]);
    expect(out.nearDuplicates).toEqual([]);
    expect(out.revisions).toEqual([]);
    expect(out.sameText).toEqual([]);
  });

  it("the same text under different bytes is a same_text suggestion, not an exact group", () => {
    const x = make("doc-x", { textSha256: "sha256:t" }), y = make("doc-y", { textSha256: "sha256:t" });
    const out = reviewDuplicates([x, y]);
    expect(out.exactGroups).toEqual([]);
    expect(out.sameText).toMatchObject([{ kind: "same_text", documentId: "doc-x", relatedDocumentId: "doc-y", applied: false }]);
  });
});

describe("near duplicates and revisions are suggestions", () => {
  it("thresholds match the shadow store: 109/128 (.852) near, 108/128 (.844) revision, 64/128 (.5) revision, 63/128 none", () => {
    const at = (equal: number) => reviewDuplicates([make("p", { minhash: sig(128) }), make("q", { minhash: sig(equal) })]);
    expect(at(109).nearDuplicates).toMatchObject([{ kind: "near_duplicate", score: 109 / 128, applied: false }]);
    expect(at(109).revisions).toEqual([]);
    expect(at(108).nearDuplicates).toEqual([]);
    expect(at(108).revisions).toHaveLength(1);
    expect(at(64).revisions).toHaveLength(1);
    expect(at(63).revisions).toEqual([]);
    expect(at(63).nearDuplicates).toEqual([]);
  });

  it("a lightly edited real text lands as near, an unrelated one as nothing (uses the production fingerprint)", () => {
    const text = Array.from({ length: 400 }, (_, i) => `clause ${i} sets the obligations of the supplier`).join(". ");
    const edited = text.replace("clause 7 ", "clause seven ");
    const other = Array.from({ length: 400 }, (_, i) => `invoice line ${i} totals the amount due`).join(". ");
    const fp = (t: string) => textFingerprint(t)!;
    const doc = (id: string, t: string) => make(id, { minhash: [...fp(t).minhash], textSha256: fp(t).textSha256 });
    const out = reviewDuplicates([doc("p", text), doc("q", edited), doc("r", other)]);
    expect(out.nearDuplicates.map((s) => [s.documentId, s.relatedDocumentId])).toEqual([["p", "q"]]);
  });

  it("a revision relates the later effective date to its earlier parent", () => {
    const old = make("v1", { minhash: sig(128), effectiveDate: "2024-01-01" });
    const next = make("v2", { minhash: sig(100), effectiveDate: "2025-03-01" });
    for (const order of [[old, next], [next, old]]) {
      expect(reviewDuplicates(order).revisions).toMatchObject([{ kind: "revision", documentId: "v2", parentDocumentId: "v1",
        parentEffectiveDate: "2024-01-01", effectiveDate: "2025-03-01", direction: "dated", applied: false }]);
    }
  });

  it("an unknown, invalid or equal effective date leaves the direction undetermined with a reason, never a guess", () => {
    const rev = (da: string | null | undefined, db: string | null | undefined) =>
      reviewDuplicates([make("p", { minhash: sig(128), effectiveDate: da }), make("q", { minhash: sig(90), effectiveDate: db })]).revisions[0]!;
    expect(rev(undefined, "2025-01-01")).toMatchObject({ direction: "undetermined", parentDocumentId: null, reason: "effective_date_unknown" });
    expect(rev("2025-13-45", "2025-01-01")).toMatchObject({ direction: "undetermined", reason: "effective_date_unknown" });
    expect(rev("2025-02-30", "2025-01-01")).toMatchObject({ direction: "undetermined", reason: "effective_date_unknown" });
    expect(rev("2025-01-01", "2025-01-01")).toMatchObject({ direction: "undetermined", reason: "same_effective_date" });
  });

  it("never applies anything: every suggestion says applied:false, inputs are untouched, and the module offers no delete or merge", () => {
    const docs = deepFreeze([make("p", { minhash: sig(128), bytesSha256: BYTES }), make("q", { minhash: sig(120), bytesSha256: OTHER_BYTES }),
      make("r", { bytesSha256: BYTES })]);
    const before = JSON.stringify(docs);
    const out = reviewDuplicates(docs);
    for (const item of [...out.exactGroups, ...out.nearDuplicates, ...out.revisions, ...out.sameText]) expect(item.applied).toBe(false);
    expect(JSON.stringify(docs)).toBe(before);
    expect(Object.keys(reviewModule).filter((name) => /delete|remove|merge|purge|apply(?!Decision)|unlink/i.test(name))).toEqual([]);
  });

  it("suggestion ids are stable and independent of input order", () => {
    const docs = [make("p", { minhash: sig(128) }), make("q", { minhash: sig(120) }), make("r", { minhash: sig(128), bytesSha256: BYTES }),
      make("s", { bytesSha256: BYTES })];
    const one = reviewDuplicates(docs);
    const two = reviewDuplicates([...docs].reverse());
    expect(two).toEqual(one);
    const ids = [...one.exactGroups, ...one.nearDuplicates, ...one.revisions].map((s) => s.suggestionId);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("a principal sees only what that principal can read", () => {
  const alice: Principal = { userId: "alice", workspaceKey: T1 };
  const docs = [
    make("doc-a", { bytesSha256: BYTES, aliases: ["a-name.pdf"], rights: { rightsId: "r-a", readers: ["alice"] }, minhash: sig(128) }),
    make("doc-b", { bytesSha256: BYTES, aliases: ["SECRET-b-name.pdf"], rights: { rightsId: "r-b-secret", readers: ["bob"] }, minhash: sig(128) }),
    make("doc-c", { aliases: ["c-name.pdf"], rights: { rightsId: "r-c", readers: ["alice", "bob"] }, minhash: sig(120) }),
    make("doc-d", { aliases: ["SECRET-d-name.pdf"], rights: { rightsId: "r-d-secret", readers: ["bob"] }, minhash: sig(118) }),
  ];
  const classifications = (keys: string[], workspaceKey = T1): (DocumentClassification & { workspaceKey: string })[] => keys.map((documentKey) => ({
    workspaceKey, documentKey, textSha256: `sha256:${documentKey}`, status: "accepted", reason: null, candidates: [{ label: "contract", hits: 3, share: 1 }],
    acceptedLabels: ["contract"], partial: false, heldPartitionIds: [], pendingPartitionIds: [], partitions: 1, chars: 10, applied: false }));
  const readableFor = async (principal: Principal) => resolveReadable(principal, docs, async (_ws, documentId, userId) =>
    docs.find((d) => d.documentId === documentId)!.rights.readers.includes(userId));

  it("an unreadable duplicate is not named, counted or scored: the exact group with one readable member disappears", async () => {
    const review = reviewDuplicates(docs);
    expect(review.exactGroups).toHaveLength(1); // internally it exists
    const view = principalView(alice, review, classifications(["doc-a", "doc-b", "doc-c", "doc-d"]), await readableFor(alice));
    const text = JSON.stringify(view);
    for (const secret of ["doc-b", "doc-d", "SECRET", "r-b-secret", "r-d-secret"]) expect(text).not.toContain(secret);
    expect(view.exactGroups).toEqual([]);
    expect(view.classifications.map((c) => c.documentKey)).toEqual(["doc-a", "doc-c"]);
    // doc-a/doc-c near pair stays (both readable); doc-c/doc-d is dropped with its score
    expect([...view.nearDuplicates, ...view.revisions].map((s) => [s.documentId, s.relatedDocumentId])).toEqual([["doc-a", "doc-c"]]);
  });

  it("the group is shown, member by member with their own rights, to a principal who can read both", async () => {
    const both: Principal = { userId: "bob", workspaceKey: T1 };
    const view = principalView(both, reviewDuplicates(docs), classifications(["doc-a", "doc-b"]), await readableFor(both));
    // bob cannot read doc-a (readers: alice): no group for bob. A reader of both sees it, member by member.
    const shared = docs.map((d) => ({ ...d, rights: { ...d.rights, readers: [...d.rights.readers, "dana"] } }));
    const dana: Principal = { userId: "dana", workspaceKey: T1 };
    const readable = await resolveReadable(dana, shared, async () => true);
    const full = principalView(dana, reviewDuplicates(shared), [], readable);
    expect(view.exactGroups).toEqual([]);
    expect(full.exactGroups).toHaveLength(1);
    expect(full.exactGroups[0]!.members.map((m) => [m.documentId, m.rightsId])).toEqual([["doc-a", "r-a"], ["doc-b", "r-b-secret"]]);
    expect(JSON.stringify(full)).not.toContain("readers"); // other people's identities are not in the view
  });

  it("the suggested canonical document is chosen among readable members only", () => {
    const three = ["doc-a", "doc-b", "doc-z"].map((id) => make(id, { bytesSha256: BYTES }));
    const view = principalView({ userId: "u", workspaceKey: T1 }, reviewDuplicates(three), [], new Set(["doc-b", "doc-z"]));
    expect(view.exactGroups[0]!.members.map((m) => m.documentId)).toEqual(["doc-b", "doc-z"]);
    expect(view.exactGroups[0]!.suggestedCanonicalId).toBe("doc-b");
  });

  it("cross-tenant: a caller that wrongly marks another tenant's document readable still gets nothing from it", () => {
    const t2a = make("t2-a", { workspaceKey: T2, bytesSha256: BYTES }), t2b = make("t2-b", { workspaceKey: T2, bytesSha256: BYTES });
    const review = reviewDuplicates([t2a, t2b]);
    expect(review.exactGroups).toHaveLength(1);
    const view = principalView(alice, review, classifications(["t2-a"], T2), new Set(["t2-a", "t2-b"]));
    expect(view).toEqual({ exactGroups: [], sameText: [], nearDuplicates: [], revisions: [], classifications: [] });
  });

  it("identical bytes do not imply identical rights: a same-named reader in another tenant reads nothing here", async () => {
    const inT1 = make("doc-1", { bytesSha256: BYTES, rights: { rightsId: "r1", readers: ["shared-user-id"] } });
    const inT2 = make("doc-2", { workspaceKey: T2, bytesSha256: BYTES, rights: { rightsId: "r2", readers: ["shared-user-id"] } });
    const calls: string[] = [];
    const t2Reader: Principal = { userId: "shared-user-id", workspaceKey: T2 };
    const readable = await resolveReadable(t2Reader, [inT1, inT2], async (ws, id) => { calls.push(`${ws}/${id}`); return true; });
    expect([...readable]).toEqual(["doc-2"]);
    expect(calls).toEqual([`${T2}/doc-2`]); // the T1 document is never even asked about
  });

  it("resolveReadable fails closed: a throwing or non-true ACL check means unreadable", async () => {
    const out = await resolveReadable(alice, docs, async (_ws, id) => {
      if (id === "doc-a") throw new Error("acl down");
      return (id === "doc-b" ? "yes" : id === "doc-c") as never;
    });
    expect([...out]).toEqual(["doc-c"]);
  });

  it("the connector adapter asks the production checker per document and treats anything but ok:true as unreadable", async () => {
    viewerAccess.mockImplementation(async (_ws: string, ids: string[]) => (ids[0] === "doc-a" ? { ok: true } : { ok: false, code: "DENIED" }));
    expect(await connectorAclCheck(T1, "doc-a", "alice")).toBe(true);
    expect(await connectorAclCheck(T1, "doc-b", "alice")).toBe(false);
    viewerAccess.mockImplementation(async () => { throw new Error("down"); });
    expect(await connectorAclCheck(T1, "doc-a", "alice")).toBe(false);
    expect(viewerAccess).toHaveBeenCalledWith(T1, ["doc-a"], "alice");
  });
});

describe("corrections, undo and resume (append-only, nothing applied, tenant-scoped)", () => {
  const V1 = `sha256:${"1".repeat(64)}`;
  const V2 = `sha256:${"2".repeat(64)}`;
  const target = decisionTargetId(T1, "near_duplicate", "doc-a", "doc-c");
  const d = (seq: number, action: ReviewDecision["action"], over: Partial<ReviewDecision> = {}): ReviewDecision =>
    ({ idempotencyKey: `k-${seq}`, workspaceKey: T1, targetId: target, contentSha256: V1, action, by: "alice", ...over });
  type State = ReturnType<typeof foldDecisions>;
  const recorded = (r: ReturnType<typeof recordDecision>) => (r as { ok: true; state: State }).state;
  const refusal = (r: ReturnType<typeof recordDecision>) => (r as { ok: false; reason: string }).reason;

  beforeEach(() => viewerAccess.mockReset());

  it("with no decision every suggestion is pending: nothing is accepted by itself", () => {
    expect(foldDecisions([]).get(T1, target)).toBeUndefined();
    expect(foldDecisions([]).keys(T1)).toEqual([]);
  });

  it("accept, then reject (a correction) -> rejected; undo withdraws the newest decision and restores the one before", () => {
    const log = [d(1, "accept"), d(2, "reject")];
    expect(foldDecisions(log).get(T1, target)).toBe("rejected");
    expect(foldDecisions([...log, d(3, "undo")]).get(T1, target)).toBe("accepted");
    expect(foldDecisions([...log, d(3, "undo"), d(4, "undo")]).get(T1, target)).toBeUndefined(); // back to pending
  });

  it("an undo with nothing to withdraw is recorded as stale and changes nothing", () => {
    const state = applyDecision(foldDecisions([]), d(1, "undo"));
    expect(state.get(T1, target)).toBeUndefined();
    expect(state.staleUndos(T1)).toEqual(["k-1"]);
  });

  it("replaying a decision with the same idempotency key (a resumed batch) changes nothing", () => {
    const log = [d(1, "accept"), d(1, "accept"), d(2, "reject"), d(2, "reject")];
    expect(foldDecisions(log).get(T1, target)).toBe("rejected");
    expect(foldDecisions([...log, d(2, "reject")]).history(T1, target, "alice")).toHaveLength(2);
  });

  it("resume: a tenant-scoped checkpoint plus the rest of that tenant's log equals the whole, at every cut, for each tenant", () => {
    const other = decisionTargetId(T1, "revision", "doc-a", "doc-b");
    const log = [d(1, "accept"), d(2, "reject", { targetId: other }), d(3, "undo"), d(4, "accept", { targetId: other }), d(5, "reject"),
      d(6, "undo", { targetId: other }), d(7, "undo"), d(8, "accept", { workspaceKey: T2, by: "bob" }), d(9, "reject", { workspaceKey: T2, by: "bob" })];
    for (const principal of [{ userId: "alice", workspaceKey: T1 }, { userId: "bob", workspaceKey: T2 }] as Principal[]) {
      const mine = log.filter((x) => x.workspaceKey === principal.workspaceKey);
      const whole = foldDecisions(mine);
      for (let cut = 0; cut <= mine.length; cut += 1) {
        const checkpoint = JSON.parse(JSON.stringify(foldDecisions(mine.slice(0, cut)).serializeFor(principal)));
        let state = foldDecisions([], checkpoint);
        for (const decision of mine.slice(cut)) state = applyDecision(state, decision);
        expect(state.serializeFor(principal)).toEqual(whole.serializeFor(principal));
        expect(state.get(principal.workspaceKey, target)).toBe(whole.get(principal.workspaceKey, target));
      }
    }
  });

  it("a DecisionState has no raw dump: JSON, enumeration and inspection reveal no tenant, author, target or key", () => {
    const state = foldDecisions([d(1, "accept", { by: "alice@tenant1" }), d(2, "reject", { workspaceKey: T2, by: "bob@tenant2", targetId: "t-2" }),
      d(3, "undo", { workspaceKey: T2, targetId: "nothing-here" })]);
    const dumps = [JSON.stringify(state), JSON.stringify({ wrapped: state }), JSON.stringify(Object.entries(state)), JSON.stringify(Object.getOwnPropertyNames(state)),
      String(state), inspect(state, { depth: 6, showHidden: true })];
    for (const dump of dumps) {
      for (const secret of ["alice@tenant1", "bob@tenant2", T1, T2, target, "t-2", "k-1", "k-2", "nothing-here"]) expect(dump).not.toContain(secret);
    }
    expect((state as unknown as { toPersisted?: unknown }).toPersisted).toBeUndefined();
    expect((state as unknown as { toJSON(): unknown }).toJSON()).toEqual({ redacted: "use serializeFor(principal)" });
  });

  it("serializeFor needs a principal and gives that tenant's entries only, with authors reduced to me/other", () => {
    const state = foldDecisions([d(1, "accept", { by: "alice@tenant1" }), d(2, "reject", { by: "carol@tenant1", targetId: "t-b" }),
      d(3, "reject", { workspaceKey: T2, by: "bob@tenant2", targetId: "t-2" }), d(4, "undo", { workspaceKey: T2, targetId: "gone" })]);
    const alice = state.serializeFor({ userId: "alice@tenant1", workspaceKey: T1 });
    const text = JSON.stringify(alice);
    for (const secret of ["bob@tenant2", T2, "t-2", "gone", "carol@tenant1"]) expect(text).not.toContain(secret);
    expect(alice.workspaceKey).toBe(T1);
    expect(Object.values(alice.stacks).flat().map((e) => e.author).sort()).toEqual(["me", "other"]);
    expect(Object.keys(alice.stacks).sort()).toEqual([target, "t-b"].sort());
    expect(alice.staleUndos).toEqual([]);
    const bob = state.serializeFor({ userId: "bob@tenant2", workspaceKey: T2 });
    expect(JSON.stringify(bob)).not.toContain("alice@tenant1");
    expect(bob.staleUndos).toEqual(["k-4"]);
    expect(() => (state.serializeFor as unknown as () => unknown)()).toThrow();
    expect(() => state.serializeFor({ userId: "", workspaceKey: T1 })).toThrow();
    expect(() => state.serializeFor({ userId: "x", workspaceKey: "" })).toThrow();
    // a checkpoint is only restorable as the workspace it was made for; entries by others stay "other"
    const restored = foldDecisions([], alice);
    expect(restored.history(T1, target, "alice@tenant1")).toEqual([{ action: "accept", mine: true, contentSha256: V1 }]);
    expect(restored.history(T1, "t-b", "alice@tenant1")).toEqual([{ action: "reject", mine: false, contentSha256: V1 }]);
    expect(restored.keys(T2)).toEqual([]);
  });

  it("decisions are the only mutation and they never touch a document: applying one leaves the review output unchanged", () => {
    const docs = deepFreeze([make("doc-a", { minhash: sig(128) }), make("doc-c", { minhash: sig(120) })]);
    const before = JSON.stringify(reviewDuplicates(docs));
    foldDecisions([d(1, "accept")]);
    expect(JSON.stringify(reviewDuplicates(docs))).toBe(before);
  });

  it("a label proposal is corrected through the same log, target = workspace + document + label", () => {
    const label = labelTargetId(T1, "doc-a", "invoice");
    expect(label).not.toBe(labelTargetId(T1, "doc-a", "contract"));
    expect(label).not.toBe(labelTargetId(T1, "doc-b", "invoice"));
    expect(label).not.toBe(labelTargetId(T2, "doc-a", "invoice"));
    expect(foldDecisions([d(1, "reject", { targetId: label })]).get(T1, label)).toBe("rejected");
  });

  it("a near-duplicate target id is the same whichever document is named first, and differs by kind and by workspace", () => {
    expect(decisionTargetId(T1, "near_duplicate", "doc-c", "doc-a")).toBe(target);
    expect(decisionTargetId(T1, "revision", "doc-a", "doc-c")).not.toBe(target);
    expect(decisionTargetId(T2, "near_duplicate", "doc-a", "doc-c")).not.toBe(target);
  });

  it("every suggestion kind carries a workspace-scoped id: the same document ids in two tenants never share one", () => {
    const set = (ws: string) => [make("doc-a", { workspaceKey: ws, bytesSha256: BYTES, minhash: sig(128), textSha256: "sha256:t" }),
      make("doc-b", { workspaceKey: ws, bytesSha256: BYTES }), make("doc-c", { workspaceKey: ws, minhash: sig(120), effectiveDate: "2024-01-01" }),
      make("doc-d", { workspaceKey: ws, textSha256: "sha256:t" }), make("doc-e", { workspaceKey: ws, minhash: sig(100), effectiveDate: "2025-01-01" })];
    const one = reviewDuplicates(set(T1));
    const two = reviewDuplicates(set(T2));
    const ids = (r: typeof one) => [...r.exactGroups, ...r.sameText, ...r.nearDuplicates, ...r.revisions].map((s) => s.suggestionId);
    expect(ids(one).length).toBeGreaterThanOrEqual(4);
    expect(ids(one).filter((id) => ids(two).includes(id))).toEqual([]);
    const both = reviewDuplicates([...set(T1), ...set(T2)]);
    expect(new Set(ids(both)).size).toBe(ids(both).length);
  });

  it("every suggestion carries the content digest it was computed from", () => {
    const out = reviewDuplicates([make("doc-a", { bytesSha256: BYTES, minhash: sig(128) }), make("doc-b", { bytesSha256: BYTES }),
      make("doc-c", { minhash: sig(120) })]);
    expect(out.exactGroups[0]!.contentSha256).toBe(BYTES);
    expect(out.nearDuplicates[0]!.contentSha256).toMatch(/^sha256:[0-9a-f]{64}$/);
    const changed = reviewDuplicates([make("doc-a", { bytesSha256: OTHER_BYTES, minhash: sig(128) }), make("doc-c", { minhash: sig(120) })]);
    expect(changed.nearDuplicates[0]!.contentSha256).not.toBe(out.nearDuplicates[0]!.contentSha256);
    expect(changed.nearDuplicates[0]!.suggestionId).toBe(out.nearDuplicates[0]!.suggestionId); // same pair, new content: same target
  });

  it("two tenants with the same document ids do not see each other decisions, their authors, or their idempotency keys", () => {
    const sameTarget = (ws: string) => decisionTargetId(ws, "near_duplicate", "doc-a", "doc-c");
    const log = [d(1, "accept", { workspaceKey: T1, targetId: sameTarget(T1), by: "alice@tenant1" }),
      d(1, "reject", { workspaceKey: T2, targetId: sameTarget(T2), by: "bob@tenant2" })]; // same idempotency key in both tenants
    const state = foldDecisions(log);
    expect(state.get(T1, sameTarget(T1))).toBe("accepted");
    expect(state.get(T2, sameTarget(T2))).toBe("rejected");
    expect(state.get(T2, sameTarget(T1))).toBeUndefined(); // a decision under tenant 2 on a tenant 1 target id is another record
    expect(foldDecisions([d(1, "accept", { by: "alice@tenant1" })]).get(T2, target)).toBeUndefined();
    const history = state.history(T2, sameTarget(T2), "carol@tenant2");
    expect(JSON.stringify(history)).not.toContain("tenant1");
    expect(JSON.stringify(history)).not.toContain("bob@tenant2");
    expect(history).toEqual([{ action: "reject", mine: false, contentSha256: V1 }]);
    expect(state.history(T2, sameTarget(T1), "alice@tenant1")).toEqual([]);
    expect(state.keys(T1)).toEqual([sameTarget(T1)]);
    expect(state.keys(T2)).toEqual([sameTarget(T2)]);
    const stale = applyDecision(state, d(9, "undo", { workspaceKey: T2, targetId: "t-nothing" }));
    expect(stale.staleUndos(T2)).toEqual(["k-9"]);
    expect(stale.staleUndos(T1)).toEqual([]);
  });

  describe("recording and reading go through the principal's own view", () => {
    const alice: Principal = { userId: "alice", workspaceKey: T1 };
    const mk = (ws: string) => [
      make("doc-a", { workspaceKey: ws, bytesSha256: BYTES, minhash: sig(128), rights: { rightsId: `r-a-${ws}`, readers: ["alice", "zed"] } }),
      make("doc-b", { workspaceKey: ws, bytesSha256: BYTES, rights: { rightsId: `r-b-${ws}`, readers: ["zed"] } }),
      make("doc-c", { workspaceKey: ws, minhash: sig(120), rights: { rightsId: `r-c-${ws}`, readers: ["alice", "zed"] } }),
    ];
    const classOf = (ws: string, textSha256: string): DocumentClassification & { workspaceKey: string } => ({ workspaceKey: ws, documentKey: "doc-a", textSha256, status: "accepted",
      reason: null, candidates: [{ label: "contract", hits: 3, share: 1 }], acceptedLabels: ["contract"], partial: false, heldPartitionIds: [],
      pendingPartitionIds: [], partitions: 1, chars: 1, applied: false });
    const viewOf = async (principal: Principal, textSha256 = V1) => {
      const docs = [...mk(T1), ...mk(T2)];
      const readable = await resolveReadable(principal, docs, async (_ws, id, user) => docs.find((x) => x.documentId === id)!.rights.readers.includes(user));
      return principalView(principal, reviewDuplicates(docs), [classOf(T1, textSha256), classOf(T2, textSha256)], readable);
    };

    it("a decision is accepted only for a target in the principal's view, in the principal's workspace, by the principal", async () => {
      const view = await viewOf(alice);
      const near = view.nearDuplicates[0]!;
      expect(recordDecision(foldDecisions([]), alice, view, d(1, "accept", { targetId: near.suggestionId, contentSha256: near.contentSha256 })).ok).toBe(true);
      const bad = (decision: ReviewDecision, p: Principal = alice) => refusal(recordDecision(foldDecisions([]), p, view, decision));
      expect(bad(d(2, "accept", { targetId: near.suggestionId, workspaceKey: T2 }))).toBe("workspace_mismatch");
      expect(bad(d(2, "accept", { targetId: near.suggestionId, by: "mallory" }))).toBe("principal_mismatch");
      expect(bad(d(2, "accept", { targetId: "not-a-visible-target" }))).toBe("target_not_visible");
      const zed2: Principal = { userId: "zed", workspaceKey: T2 };
      expect(bad(d(2, "accept", { targetId: near.suggestionId, workspaceKey: T2, by: "zed" }), zed2)).toBe("target_not_visible");
    });

    it("a principal who cannot read a member cannot decide on, or read decisions of, the group that member belongs to", async () => {
      const zed: Principal = { userId: "zed", workspaceKey: T1 };
      const zedView = await viewOf(zed);
      const group = zedView.exactGroups[0]!; // zed reads both members
      const aliceView = await viewOf(alice);
      expect(aliceView.exactGroups).toEqual([]); // alice cannot read doc-b
      const done = recordDecision(foldDecisions([]), zed, zedView, d(1, "accept", { targetId: group.suggestionId, contentSha256: group.contentSha256, by: "zed" }));
      expect(done.ok).toBe(true);
      const state = recorded(done);
      expect(decisionsFor(zed, zedView, state)[group.suggestionId]).toBe("accepted");
      expect(decisionsFor(alice, aliceView, state)[group.suggestionId]).toBeUndefined();
      expect(JSON.stringify(decisionsFor(alice, aliceView, state))).not.toContain(group.suggestionId);
      expect(refusal(recordDecision(state, alice, aliceView, d(2, "reject", { targetId: group.suggestionId, by: "alice" })))).toBe("target_not_visible");
    });

    it("a tenant never reads another tenant's decision on identical document ids", async () => {
      const view1 = await viewOf(alice);
      const near1 = view1.nearDuplicates[0]!;
      const zed2: Principal = { userId: "zed", workspaceKey: T2 };
      const view2 = await viewOf(zed2);
      const near2 = view2.nearDuplicates[0]!;
      expect(near1.suggestionId).not.toBe(near2.suggestionId);
      const state = recorded(recordDecision(foldDecisions([]), alice, view1, d(1, "accept", { targetId: near1.suggestionId, contentSha256: near1.contentSha256 })));
      expect(decisionsFor(alice, view1, state)[near1.suggestionId]).toBe("accepted");
      expect(decisionsFor(zed2, view2, state)[near2.suggestionId]).toBeUndefined();
      expect(state.history(T2, near2.suggestionId, "zed")).toEqual([]);
    });

    it("a view that wrongly carries another tenant's classification still does not make its labels decidable or readable", async () => {
      const view = await viewOf(alice);
      const foreign = classOf(T2, V1);
      const hostile = { ...view, classifications: [...view.classifications, foreign] };
      const foreignLabel = labelTargetId(T2, "doc-a", "contract");
      expect(refusal(recordDecision(foldDecisions([]), alice, hostile, d(1, "accept", { workspaceKey: T1, targetId: foreignLabel, contentSha256: V1 })))).toBe("target_not_visible");
      const state = foldDecisions([d(2, "accept", { workspaceKey: T2, targetId: foreignLabel, by: "zed" })]);
      expect(decisionsFor(alice, hostile, state)[foreignLabel]).toBeUndefined();
    });

    it("a decision made on one content digest is flagged stale when the content changes, and never silently reused", async () => {
      const view1 = await viewOf(alice, V1);
      const label = labelTargetId(T1, "doc-a", "contract");
      const state = recorded(recordDecision(foldDecisions([]), alice, view1, d(1, "accept", { targetId: label, contentSha256: V1 })));
      expect(decisionsFor(alice, view1, state)[label]).toBe("accepted");
      const view2 = await viewOf(alice, V2); // the text of doc-a changed: new classification digest
      expect(decisionsFor(alice, view2, state)[label]).toBe("stale_accepted");
      expect(state.get(T1, label, V2)).toBe("stale_accepted");
      expect(state.get(T1, label, V1)).toBe("accepted");
      const again = recorded(recordDecision(state, alice, view2, d(2, "reject", { targetId: label, contentSha256: V2 })));
      expect(decisionsFor(alice, view2, again)[label]).toBe("rejected");
      expect(refusal(recordDecision(state, alice, view2, d(3, "accept", { targetId: label, contentSha256: V1 })))).toBe("stale_content");
    });
  });
});
