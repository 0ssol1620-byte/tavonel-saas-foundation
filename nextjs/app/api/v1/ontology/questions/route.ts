import { NextResponse } from "next/server";
import { requireFoundationSession } from "@/lib/developer-auth";
import { readBoundedJson } from "@/lib/enterprise-http";
import { memberCollectionScopeRefusal } from "@/lib/member-source-scope";
import { createOntologyQuestion } from "@/lib/v36/ontology-question";
import { insertOntologyQuestion } from "@/lib/v36/ontology-question-store";
import { ontologyRecordingEnabled } from "@/lib/v36/ontology-recording-flag";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/*
  W36-11 — recording an ontology question, as a signed-in person's POST.

  Who may ask is the contract's first answer (lib/v36/ontology-question.ts): a person asks in their own
  session, so `askedBy` and `askedByRef` are derived here and a body that names either is refused rather than
  ignored. `askedAt` is this server's clock. The basis digest is required: a question with no basis is not a
  question about anything.

  Behind TAVONEL_ONTOLOGY_QUESTION_RECORDING_ENABLED (exactly "true"); off, the route is 404 and the card in
  the app stays as inert as it was. The tables come from
  supabase/migrations/20261209010000_v36_workflow_plans_and_ontology.sql, which the rehearsal applies and the
  hosted project has not been given yet: without them this answers 503 and records nothing.
*/

const NO_STORE = { "Cache-Control": "no-store" } as const;

const COLLECTION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SHA256 = /^sha256:[a-f0-9]{64}$/;
const OBJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_QUESTION = 500;
const MAX_EVIDENCE = 20;

const refuse = (code: string, status: number) => NextResponse.json({ ok: false, code }, { status, headers: NO_STORE });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export async function POST(request: Request) {
  if (!ontologyRecordingEnabled()) return new NextResponse(null, { status: 404, headers: NO_STORE });
  const auth = await requireFoundationSession(request, "observer");
  if (!auth.ok) return refuse(auth.code, auth.status);
  const parsed = await readBoundedJson(request, 16_384);
  if (!parsed.ok) return refuse(parsed.code, parsed.status);
  const body = parsed.value;
  if (!isRecord(body)) return refuse("QUESTION_INVALID", 400);
  const keys = ["collectionId", "basisDigest", "question", "evidenceIds"];
  if (Object.keys(body).some((key) => !keys.includes(key))) return refuse("QUESTION_INVALID", 400);
  const collectionId = body.collectionId;
  const basisDigest = body.basisDigest;
  const text = body.question;
  if (typeof collectionId !== "string" || !COLLECTION.test(collectionId)) return refuse("QUESTION_INVALID", 400);
  if (typeof basisDigest !== "string" || !SHA256.test(basisDigest)) return refuse("BASIS_INVALID", 400);
  if (typeof text !== "string" || text.trim().length < 1 || text.length > MAX_QUESTION || CONTROL.test(text)) return refuse("QUESTION_INVALID", 400);
  const evidenceIds = body.evidenceIds ?? [];
  if (!Array.isArray(evidenceIds) || evidenceIds.length > MAX_EVIDENCE) return refuse("EVIDENCE_LIMIT", 400);
  if (!evidenceIds.every((id) => typeof id === "string" && OBJECT_ID.test(id))) return refuse("EVIDENCE_LIMIT", 400);

  const scopeRefusal = await memberCollectionScopeRefusal(auth.principal, collectionId);
  if (scopeRefusal) return refuse(scopeRefusal.code, scopeRefusal.status);

  const built = createOntologyQuestion({
    collectionId,
    basisDigest,
    question: text,
    askedBy: "person",
    askedByRef: null,
    askedAt: new Date().toISOString(),
    evidenceIds: evidenceIds as string[],
  });
  if (!built.ok) return refuse(built.code, 400);

  const stored = await insertOntologyQuestion({ workspaceKey: auth.principal.workspaceKey, question: built.question });
  if (!stored.ok) {
    return refuse(stored.code, stored.code === "ONTOLOGY_STORE_NOT_CONFIGURED" ? 503 : 500);
  }
  return NextResponse.json({
    ok: true,
    id: stored.value.id,
    state: stored.value.state,
    asked_by: stored.value.question.askedBy,
    asked_at: stored.value.question.askedAt,
  }, { status: 201, headers: NO_STORE });
}
