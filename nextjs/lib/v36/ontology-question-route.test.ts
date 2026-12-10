import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { requireSession, memberScope, insertQuestion, listQuestions } = vi.hoisted(() => ({
  requireSession: vi.fn(), memberScope: vi.fn(), insertQuestion: vi.fn(), listQuestions: vi.fn(),
}));

vi.mock("@/lib/developer-auth", () => ({ requireFoundationSession: requireSession }));
vi.mock("@/lib/member-source-scope", () => ({ memberCollectionScopeRefusal: memberScope }));
vi.mock("@/lib/v36/ontology-question-store", () => ({ insertOntologyQuestion: insertQuestion, listOntologyQuestions: listQuestions }));

import { GET, POST } from "@/app/api/v1/ontology/questions/route";

/* Recording a question: the asker is the session, the basis is required, and a body that names a person is refused.
   Reading them back: one collection, its sources in the person's scope, and the newest first. */

const WORKSPACE = "pilot-969dc192daa24119";
const USER = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
const DIGEST = `sha256:${"a".repeat(64)}`;
const QUESTION_ID = "9b9b9b9b-9b9b-4b9b-8b9b-9b9b9b9b9b9b";

const request = (body: unknown) => new Request("https://tavonel.test/api/v1/ontology/questions", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const list = (query = "") => GET(new Request(`https://tavonel.test/api/v1/ontology/questions${query}`));
const BODY = { collectionId: "collection-cccc", basisDigest: DIGEST, question: "Is a Supplier the same class as a Vendor?", evidenceIds: ["ev-1"] };

beforeEach(() => {
  process.env.TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED = "true";
  requireSession.mockResolvedValue({ ok: true, principal: {
    kind: "session", workspaceKey: WORKSPACE, userId: USER, scopes: [], authorizationRevision: 2, workspaceRole: "owner",
  } });
  memberScope.mockResolvedValue(null);
  insertQuestion.mockImplementation(async ({ question }: { question: Record<string, unknown> }) => ({
    ok: true, value: { id: QUESTION_ID, workspaceKey: WORKSPACE, question, state: "open" },
  }));
  listQuestions.mockResolvedValue({ ok: true, value: [{
    id: QUESTION_ID, workspaceKey: WORKSPACE, state: "open",
    question: { collectionId: "collection-cccc", basisDigest: DIGEST, question: "Is a Supplier the same class as a Vendor?",
      askedBy: "person", askedByRef: null, askedAt: "2026-12-08T09:03:00.000Z", evidenceIds: ["ev-1"] },
    answer: null,
  }] });
});

afterEach(() => {
  delete process.env.TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED;
  vi.clearAllMocks();
});

describe("recording an ontology question", () => {
  it("is 404 while its flag is off", async () => {
    delete process.env.TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED;
    expect((await POST(request(BODY))).status).toBe(404);
    expect(requireSession).not.toHaveBeenCalled();
  });

  it("records a person's question attributed to the session, not to the body", async () => {
    const response = await POST(request(BODY));
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ ok: true, state: "open", asked_by: "person" });
    expect(insertQuestion).toHaveBeenCalledWith(expect.objectContaining({ workspaceKey: WORKSPACE, question: expect.objectContaining({ askedBy: "person", askedByRef: null }) }));
  });

  it("refuses a body that names the asker, the grant or the time", async () => {
    for (const extra of [{ askedBy: "agent" }, { askedByRef: "grant-1" }, { askedAt: "2026-12-08T00:00:00.000Z" }, { personId: USER }]) {
      const response = await POST(request({ ...BODY, ...extra }));
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ ok: false, code: "QUESTION_INVALID" });
    }
    expect(insertQuestion).not.toHaveBeenCalled();
  });

  it("refuses a question with no basis, with no words or with too much evidence", async () => {
    expect((await POST(request({ ...BODY, basisDigest: undefined }))).status).toBe(400);
    expect((await POST(request({ ...BODY, question: "   " }))).status).toBe(400);
    expect((await POST(request({ ...BODY, evidenceIds: Array.from({ length: 21 }, (_, i) => `ev-${i}`) }))).status).toBe(400);
  });

  it("refuses a collection the person cannot read, before a question is stored", async () => {
    memberScope.mockResolvedValue({ code: "MEMBER_SOURCE_SCOPE_DENIED", status: 403 });
    expect((await POST(request(BODY))).status).toBe(403);
    expect(insertQuestion).not.toHaveBeenCalled();
  });
});

describe("listing the questions one collection holds", () => {
  it("is 404 while its flag is off, and refuses a request with no collection before it reads a store", async () => {
    delete process.env.TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED;
    expect((await list("?collectionId=collection-cccc")).status).toBe(404);
    expect(requireSession).not.toHaveBeenCalled();
    process.env.TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED = "true";
    // The session is checked before the query is read, as on the POST beside it, so a signed-out caller is told
    // to sign in rather than told its collection is missing; nothing is read from the store either way.
    expect((await list()).status).toBe(400);
    expect(requireSession).toHaveBeenCalledTimes(1);
    expect(listQuestions).not.toHaveBeenCalled();
  });

  it("answers the questions of the collection, attributed and with no workspace id", async () => {
    const response = await list("?collectionId=collection-cccc&state=open");
    expect(response.status).toBe(200);
    const body = await response.json() as { ok: boolean; questions: Array<Record<string, unknown>> };
    expect(body.ok).toBe(true);
    expect(body.questions).toEqual([{
      id: QUESTION_ID, collection_id: "collection-cccc", basis_digest: DIGEST,
      question: "Is a Supplier the same class as a Vendor?", asked_by: "person",
      asked_at: "2026-12-08T09:03:00.000Z", evidence_ids: ["ev-1"], state: "open", answer: null,
    }]);
    expect(listQuestions).toHaveBeenCalledWith(expect.objectContaining({
      workspaceKey: WORKSPACE, collectionId: "collection-cccc", state: "open",
    }));
    expect(JSON.stringify(body)).not.toContain(WORKSPACE);
  });

  it("carries the recorded answer of an answered question, with the person's own words", async () => {
    listQuestions.mockResolvedValue({ ok: true, value: [{
      id: QUESTION_ID, workspaceKey: WORKSPACE, state: "answered",
      question: { collectionId: "collection-cccc", basisDigest: DIGEST, question: "Who owns this?",
        askedBy: "agent", askedByRef: "grant-1", askedAt: "2026-12-08T09:03:00.000Z", evidenceIds: [] },
      answer: { schemaVersion: "tavonel-ontology-question-v1", state: "answered", text: "The supplier-management team.",
        attribution: { personId: USER, displayName: "Kim", recordedAt: "2026-12-08T10:00:00.000Z" }, deferUntil: null, supersedes: null },
    }] });
    const body = await (await list("?collectionId=collection-cccc")).json() as { questions: Array<Record<string, unknown>> };
    expect(body.questions[0]!.answer).toEqual({
      state: "answered", text: "The supplier-management team.", recorded_at: "2026-12-08T10:00:00.000Z",
      display_name: "Kim", defer_until: null, supersedes: null,
    });
    expect(JSON.stringify(body)).not.toContain(USER);
  });

  it("narrows by basis and by a bounded limit, and refuses a state outside the contract's closed set", async () => {
    expect((await list(`?collectionId=collection-cccc&basisDigest=${encodeURIComponent(DIGEST)}&limit=5`)).status).toBe(200);
    expect(listQuestions).toHaveBeenLastCalledWith(expect.objectContaining({ basisDigest: DIGEST, limit: 5 }));

    expect((await list("?collectionId=collection-cccc&state=archived")).status).toBe(400);
    expect((await list(`?collectionId=collection-cccc&basisDigest=${encodeURIComponent("sha256:short")}`)).status).toBe(400);
    expect((await list("?collectionId=collection-cccc&limit=0")).status).toBe(400);
    expect((await list("?collectionId=collection-cccc&limit=1000")).status).toBe(400);
    expect(listQuestions).toHaveBeenCalledTimes(1);
  });

  it("refuses a collection outside the person's scope, and a store that cannot be read is 503", async () => {
    memberScope.mockResolvedValue({ code: "MEMBER_SOURCE_SCOPE_DENIED", status: 403 });
    expect((await list("?collectionId=collection-cccc")).status).toBe(403);
    expect(listQuestions).not.toHaveBeenCalled();

    memberScope.mockResolvedValue(null);
    listQuestions.mockResolvedValue({ ok: false, code: "ONTOLOGY_STORE_NOT_CONFIGURED" });
    expect((await list("?collectionId=collection-cccc")).status).toBe(503);
  });
});
