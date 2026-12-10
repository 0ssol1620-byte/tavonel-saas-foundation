import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { readConfig, adminRequest } = vi.hoisted(() => ({ readConfig: vi.fn(), adminRequest: vi.fn() }));

vi.mock("@/lib/supabase-admin", () => ({ readSupabaseAdminConfig: readConfig, supabaseAdminRequest: adminRequest }));

import { listOntologyQuestions, readOntologyAnswers } from "@/lib/v36/ontology-question-store";

/* The list carries each question's recorded answer; an answer that cannot be read fails the list instead of reading as "no answer". */

const WORKSPACE = "pilot-969dc192daa24119";
const USER = "7a7a7a7a-7a7a-4a7a-8a7a-7a7a7a7a7a7a";
const Q1 = "9b9b9b9b-9b9b-4b9b-8b9b-9b9b9b9b9b9b";
const Q2 = "8c8c8c8c-8c8c-4c8c-8c8c-8c8c8c8c8c8c";
const DIGEST = `sha256:${"a".repeat(64)}`;

const questionRow = (id: string, state: string) => ({
  id, workspace_key: WORKSPACE, collection_id: "collection-cccc", basis_digest: DIGEST, question: "Who owns this?",
  asked_by: "person", asked_by_ref: null, asked_at: "2026-12-08T09:03:00.000Z", evidence_ids: [], state,
});
const answerRow = (overrides: Record<string, unknown> = {}) => ({
  id: "11111111-1111-4111-8111-111111111111", question_id: Q1, state: "answered", text: "The supplier-management team.",
  person_id: USER, display_name: "Kim", recorded_at: "2026-12-08T10:00:00+00:00", defer_until: null, supersedes: null, ...overrides,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** The table the request names decides the reply, so the order of the two reads does not matter. */
const serve = (answers: () => Response) => adminRequest.mockImplementation(async (_config: unknown, path: string) =>
  path.startsWith("/rest/v1/v36_ontology_answers") ? answers() : json([questionRow(Q1, "answered"), questionRow(Q2, "open")]));

beforeEach(() => { readConfig.mockReturnValue({ url: "https://db.test", serviceRoleKey: "k" }); });
afterEach(() => { vi.clearAllMocks(); });

describe("listOntologyQuestions", () => {
  it("returns the answer text of an answered question, and null for one nobody answered", async () => {
    serve(() => json([answerRow()]));
    const listed = await listOntologyQuestions({ workspaceKey: WORKSPACE, collectionId: "collection-cccc" });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value.map((q) => q.answer)).toEqual([
      expect.objectContaining({ state: "answered", text: "The supplier-management team.", attribution: { personId: USER, displayName: "Kim", recordedAt: "2026-12-08T10:00:00+00:00" } }),
      null,
    ]);
    const asked = String(adminRequest.mock.calls.find(([, path]) => String(path).includes("v36_ontology_answers"))?.[1]);
    expect(decodeURIComponent(asked)).toContain(`question_id=in.(${Q1},${Q2})`);
    expect(decodeURIComponent(asked)).toContain(`workspace_key=eq.${WORKSPACE}`);
  });

  it("fails the whole list when the answers cannot be read, never answer: null", async () => {
    serve(() => json({ message: "boom" }, 500));
    expect(await listOntologyQuestions({ workspaceKey: WORKSPACE, collectionId: "collection-cccc" })).toEqual({ ok: false, code: "ONTOLOGY_STORE_READ_FAILED" });
    adminRequest.mockImplementation(async (_config: unknown, path: string) => {
      if (path.startsWith("/rest/v1/v36_ontology_answers")) throw new Error("network");
      return json([questionRow(Q1, "answered")]);
    });
    expect(await listOntologyQuestions({ workspaceKey: WORKSPACE, collectionId: "collection-cccc" })).toEqual({ ok: false, code: "ONTOLOGY_STORE_READ_FAILED" });
  });

  it("fails the list on an answer row the contract would not record", async () => {
    serve(() => json([answerRow({ text: null })]));
    expect(await listOntologyQuestions({ workspaceKey: WORKSPACE, collectionId: "collection-cccc" })).toEqual({ ok: false, code: "ONTOLOGY_STORE_READ_FAILED" });
  });
});

describe("readOntologyAnswers", () => {
  it("reads nothing for no questions", async () => {
    expect(await readOntologyAnswers(WORKSPACE, [])).toEqual({ ok: true, value: new Map() });
    expect(adminRequest).not.toHaveBeenCalled();
  });

  it("stands a deferred answer up with its defer date", async () => {
    adminRequest.mockResolvedValue(json([answerRow({ state: "deferred", text: null, defer_until: "2026-12-20T00:00:00+00:00" })]));
    const read = await readOntologyAnswers(WORKSPACE, [Q1]);
    expect(read.ok && read.value.get(Q1)).toMatchObject({ state: "deferred", text: null, deferUntil: "2026-12-20T00:00:00+00:00" });
  });
});
