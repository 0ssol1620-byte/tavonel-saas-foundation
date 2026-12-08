import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { requireSession, memberScope, readQuestion, recordAnswer } = vi.hoisted(() => ({
  requireSession: vi.fn(), memberScope: vi.fn(), readQuestion: vi.fn(), recordAnswer: vi.fn(),
}));

vi.mock("@/lib/developer-auth", () => ({ requireFoundationSession: requireSession }));
vi.mock("@/lib/member-source-scope", () => ({ memberCollectionScopeRefusal: memberScope }));
vi.mock("@/lib/v36/ontology-question-store", () => ({ readOntologyQuestion: readQuestion, recordStoredAnswer: recordAnswer }));

import { POST } from "@/app/api/v1/ontology/questions/[id]/answers/route";

/* Answering: the attribution is the principal, defer carries a time and no words, unknown stays unknown. */

const WORKSPACE = "pilot-969dc192daa24119";
const USER = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
const QUESTION = "9b9b9b9b-9b9b-4b9b-8b9b-9b9b9b9b9b9b";

const question = {
  schemaVersion: "tavonel-ontology-question-v1" as const,
  collectionId: "collection-cccc", basisDigest: `sha256:${"a".repeat(64)}`,
  question: "Is a Supplier the same class as a Vendor?",
  askedBy: "person" as const, askedByRef: null, askedAt: "2026-12-08T09:00:00.000Z", evidenceIds: [], state: "open" as const,
};

const call = (body: unknown, id = QUESTION) => POST(new Request(`https://tavonel.test/api/v1/ontology/questions/${id}/answers`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
}), { params: Promise.resolve({ id }) });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-12-08T10:00:00.000Z"));
  process.env.TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED = "true";
  requireSession.mockResolvedValue({ ok: true, principal: {
    kind: "session", workspaceKey: WORKSPACE, userId: USER, scopes: [], authorizationRevision: 2, workspaceRole: "owner",
  } });
  memberScope.mockResolvedValue(null);
  readQuestion.mockResolvedValue({ ok: true, value: { id: QUESTION, workspaceKey: WORKSPACE, question, state: "open" } });
  recordAnswer.mockImplementation(async ({ answer }: { answer: Record<string, unknown> }) => ({
    ok: true, value: { id: "3c3c3c3c-3c3c-4c3c-8c3c-3c3c3c3c3c3c", answer, questionState: "answered" },
  }));
});

afterEach(() => {
  vi.useRealTimers();
  delete process.env.TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED;
  vi.clearAllMocks();
});

describe("answering an ontology question", () => {
  it("attributes the answer to the authenticated person and records it", async () => {
    const response = await call({ state: "answered", text: "They are the same class here." });
    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ ok: true, state: "answered", recorded_at: "2026-12-08T10:00:00.000Z" });
    expect(recordAnswer).toHaveBeenCalledWith(expect.objectContaining({
      workspaceKey: WORKSPACE, questionId: QUESTION,
      answer: expect.objectContaining({ state: "answered", attribution: expect.objectContaining({ personId: USER }) }),
    }));
  });

  it("refuses an answer that names its own attribution", async () => {
    for (const extra of [{ attribution: { personId: USER } }, { personId: USER }, { recordedAt: "2026-12-08T10:00:00.000Z" }]) {
      const response = await call({ state: "unknown", ...extra });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ ok: false, code: "ANSWER_INVALID" });
    }
    expect(recordAnswer).not.toHaveBeenCalled();
  });

  it("keeps unknown and rejected distinct and wordless, and requires a future time to defer", async () => {
    expect((await call({ state: "unknown" })).status).toBe(201);
    expect((await call({ state: "rejected" })).status).toBe(201);
    expect((await call({ state: "unknown", text: "maybe" })).status).toBe(400);
    expect((await call({ state: "deferred", deferUntil: "2026-12-08T09:00:00.000Z" })).status).toBe(400);
    expect((await call({ state: "deferred", deferUntil: "2026-12-09T09:00:00.000Z" })).status).toBe(201);
  });

  it("refuses a second answer to a question that is no longer open", async () => {
    readQuestion.mockResolvedValue({ ok: true, value: { id: QUESTION, workspaceKey: WORKSPACE, question: { ...question, state: "answered" }, state: "answered" } });
    const response = await call({ state: "answered", text: "Again." });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, code: "TRANSITION_INVALID" });
    expect(recordAnswer).not.toHaveBeenCalled();
  });

  it("answers 404 for a question id that is not one", async () => {
    expect((await call({ state: "unknown" }, "not-a-uuid")).status).toBe(404);
    expect(readQuestion).not.toHaveBeenCalled();
  });
});
