import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { requireSession, memberScope, insertQuestion } = vi.hoisted(() => ({
  requireSession: vi.fn(), memberScope: vi.fn(), insertQuestion: vi.fn(),
}));

vi.mock("@/lib/developer-auth", () => ({ requireFoundationSession: requireSession }));
vi.mock("@/lib/member-source-scope", () => ({ memberCollectionScopeRefusal: memberScope }));
vi.mock("@/lib/v36/ontology-question-store", () => ({ insertOntologyQuestion: insertQuestion }));

import { POST } from "@/app/api/v1/ontology/questions/route";

/* Recording a question: the asker is the session, the basis is required, and a body that names a person is refused. */

const WORKSPACE = "pilot-969dc192daa24119";
const USER = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
const DIGEST = `sha256:${"a".repeat(64)}`;

const request = (body: unknown) => new Request("https://tavonel.test/api/v1/ontology/questions", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const BODY = { collectionId: "collection-cccc", basisDigest: DIGEST, question: "Is a Supplier the same class as a Vendor?", evidenceIds: ["ev-1"] };

beforeEach(() => {
  process.env.TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED = "true";
  requireSession.mockResolvedValue({ ok: true, principal: {
    kind: "session", workspaceKey: WORKSPACE, userId: USER, scopes: [], authorizationRevision: 2, workspaceRole: "owner",
  } });
  memberScope.mockResolvedValue(null);
  insertQuestion.mockImplementation(async ({ question }: { question: Record<string, unknown> }) => ({
    ok: true, value: { id: "9b9b9b9b-9b9b-4b9b-8b9b-9b9b9b9b9b9b", workspaceKey: WORKSPACE, question, state: "open" },
  }));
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
