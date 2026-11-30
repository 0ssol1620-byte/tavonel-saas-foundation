import { beforeEach, describe, expect, it, vi } from "vitest";
import * as reviewModule from "./library-partition-review";
import {
  applyDecision, connectorAclCheck, decisionTargetId, foldDecisions, labelTargetId, principalView, resolveReadable, reviewDuplicates,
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

describe("corrections, undo and resume (append-only, nothing applied)", () => {
  const target = decisionTargetId("near_duplicate", "doc-a", "doc-c");
  const d = (seq: number, action: ReviewDecision["action"], t = target, by = "alice"): ReviewDecision =>
    ({ idempotencyKey: `k-${seq}`, targetId: t, action, by });

  beforeEach(() => viewerAccess.mockReset());

  it("with no decision every suggestion is pending: nothing is accepted by itself", () => {
    expect(foldDecisions([]).get(target)).toBeUndefined();
    expect([...foldDecisions([]).keys()]).toEqual([]);
  });

  it("accept, then reject (a correction) -> rejected; undo withdraws the newest decision and restores the one before", () => {
    const log = [d(1, "accept"), d(2, "reject")];
    expect(foldDecisions(log).get(target)).toBe("rejected");
    expect(foldDecisions([...log, d(3, "undo")]).get(target)).toBe("accepted");
    expect(foldDecisions([...log, d(3, "undo"), d(4, "undo")]).get(target)).toBeUndefined(); // back to pending
  });

  it("an undo with nothing to withdraw is recorded as stale and changes nothing", () => {
    const state = applyDecision(foldDecisions([]), d(1, "undo"));
    expect(state.get(target)).toBeUndefined();
    expect(state.staleUndos).toEqual(["k-1"]);
  });

  it("replaying a decision with the same idempotency key (a resumed batch) changes nothing", () => {
    const log = [d(1, "accept"), d(1, "accept"), d(2, "reject"), d(2, "reject")];
    expect(foldDecisions(log).get(target)).toBe("rejected");
    expect(foldDecisions([...log, d(2, "reject")]).history(target)).toHaveLength(2);
  });

  it("resume: folding a persisted prefix and then continuing equals folding the whole log, at every cut", () => {
    const other = decisionTargetId("revision", "doc-a", "doc-b");
    const log = [d(1, "accept"), d(2, "reject", other), d(3, "undo"), d(4, "accept", other), d(5, "reject"), d(6, "undo", other), d(7, "undo")];
    const whole = foldDecisions(log);
    for (let cut = 0; cut <= log.length; cut += 1) {
      const persisted = JSON.parse(JSON.stringify(foldDecisions(log.slice(0, cut)).toJSON()));
      let state = foldDecisions([], persisted);
      for (const decision of log.slice(cut)) state = applyDecision(state, decision);
      expect(state.toJSON()).toEqual(whole.toJSON());
    }
  });

  it("decisions are the only mutation and they never touch a document: applying one leaves the review output unchanged", () => {
    const docs = deepFreeze([make("doc-a", { minhash: sig(128) }), make("doc-c", { minhash: sig(120) })]);
    const before = JSON.stringify(reviewDuplicates(docs));
    foldDecisions([d(1, "accept")]);
    expect(JSON.stringify(reviewDuplicates(docs))).toBe(before);
  });

  it("a label proposal is corrected through the same log, target = document + label", () => {
    const label = labelTargetId("doc-a", "invoice");
    expect(label).not.toBe(labelTargetId("doc-a", "contract"));
    expect(label).not.toBe(labelTargetId("doc-b", "invoice"));
    expect(foldDecisions([d(1, "reject", label)]).get(label)).toBe("rejected");
  });

  it("a near-duplicate target id is the same whichever document is named first", () => {
    expect(decisionTargetId("near_duplicate", "doc-c", "doc-a")).toBe(target);
    expect(decisionTargetId("revision", "doc-a", "doc-c")).not.toBe(target);
  });
});
