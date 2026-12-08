import { NextResponse } from "next/server";
import { requireFoundationSession } from "@/lib/developer-auth";
import { readBoundedJson } from "@/lib/enterprise-http";
import { memberCollectionScopeRefusal } from "@/lib/member-source-scope";
import { recordOntologyAnswer } from "@/lib/v36/ontology-question";
import { readOntologyQuestion, recordStoredAnswer } from "@/lib/v36/ontology-question-store";
import { ontologyRecordingEnabled } from "@/lib/v36/ontology-recording-flag";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  W36-11 — answering, deferring, or saying unknown/rejected to one ontology question.

  The attribution is the second contract answer: who answered is the authenticated principal, never the body.
  A body that names a person is refused, and the record carries the person id and the time this server
  recorded it. `unknown` and `rejected` stay distinct and take no text; `deferred` needs a time after now.
  A question that is no longer open takes no second answer — that is the state transition, not a validation
  message, and it is refused as TRANSITION_INVALID.

  Behind TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED (exactly "true"), as its parent route.
*/

const NO_STORE = { "Cache-Control": "no-store" } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CHOICES = ["answered", "deferred", "unknown", "rejected"] as const;

const refuse = (code: string, status: number) => NextResponse.json({ ok: false, code }, { status, headers: NO_STORE });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  if (!ontologyRecordingEnabled()) return new NextResponse(null, { status: 404, headers: NO_STORE });
  const auth = await requireFoundationSession(request, "observer");
  if (!auth.ok) return refuse(auth.code, auth.status);
  const { id } = await context.params;
  if (!UUID.test(id)) return refuse("ONTOLOGY_QUESTION_NOT_FOUND", 404);

  const parsed = await readBoundedJson(request, 8_192);
  if (!parsed.ok) return refuse(parsed.code, parsed.status);
  const body = parsed.value;
  // The attribution is server-derived: `attribution`, `personId` and `recordedAt` in a body are unknown keys.
  const keys = ["state", "text", "deferUntil", "supersedes"];
  if (!isRecord(body) || Object.keys(body).some((key) => !keys.includes(key))) return refuse("ANSWER_INVALID", 400);
  if (typeof body.state !== "string" || !(CHOICES as readonly string[]).includes(body.state)) return refuse("ANSWER_INVALID", 400);

  const current = await readOntologyQuestion(auth.principal.workspaceKey, id);
  if (!current.ok) {
    const status = current.code === "ONTOLOGY_QUESTION_NOT_FOUND" ? 404 : current.code === "ONTOLOGY_STORE_NOT_CONFIGURED" ? 503 : 500;
    return refuse(current.code, status);
  }
  const scopeRefusal = await memberCollectionScopeRefusal(auth.principal, current.value.question.collectionId);
  if (scopeRefusal) return refuse(scopeRefusal.code, scopeRefusal.status);

  const answer = recordOntologyAnswer(current.value.question, {
    state: body.state,
    text: body.text ?? null,
    deferUntil: body.deferUntil ?? null,
    supersedes: body.supersedes ?? null,
    attribution: { personId: auth.principal.userId, displayName: null, recordedAt: new Date().toISOString() },
  });
  if (!answer.ok) return refuse(answer.code, answer.code === "TRANSITION_INVALID" ? 409 : 400);

  const stored = await recordStoredAnswer({ workspaceKey: auth.principal.workspaceKey, questionId: id, answer: answer.answer });
  if (!stored.ok) {
    const status = stored.code === "ONTOLOGY_QUESTION_NOT_OPEN" ? 409
      : stored.code === "ONTOLOGY_STORE_NOT_CONFIGURED" ? 503 : 500;
    return refuse(stored.code, status);
  }
  return NextResponse.json({
    ok: true,
    id: stored.value.id,
    question_id: id,
    state: stored.value.answer.state,
    recorded_at: stored.value.answer.attribution.recordedAt,
    defer_until: stored.value.answer.deferUntil,
  }, { status: 201, headers: NO_STORE });
}
