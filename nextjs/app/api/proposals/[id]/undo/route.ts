import { NextResponse } from "next/server";
import { getProposal, readJsonObject, requireProposalSession, undoProposal } from "@/lib/change-proposals";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
// = DECISION_MAX_DURATION_S (lib/agent-access.ts); a literal because Next reads it statically. A test pins the two equal.
export const maxDuration = 120;

/*
  Undo of an executed proposal (WO-D30-2, WO-AN-2), session only, looked up by id; a `collectionId` in the
  body is accepted and ignored. Every type has an undo (WO-AGENT-OAUTH-2): library_label issues the opposite
  library decision; compile_plan cancels the one compile job it enqueued; ontology_label_patch withdraws its
  corrected candidate by a reject decision (the candidate stays stored, Active was never changed). Each records
  `undone`. A second Undo is refused with 409 PROPOSAL_NOT_UNDOABLE. Where the effect can no longer be reversed
  (the compile settled, it was a corpus of several jobs, a later correction was built on the candidate) the answer
  is 409 PROPOSAL_UNDO_IRREVERSIBLE: nothing is recorded and the proposal stays `executed`. An Undo the library
  refuses as stale records nothing and leaves the proposal `executed`.
*/
const HEADERS = { "Cache-Control": "no-store" } as const;
const fail = (code: string, status: number) => NextResponse.json({ code }, { status, headers: HEADERS });

export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  const session = await requireProposalSession(request);
  if (!session.ok) return fail(session.code, session.status);
  const body = await readJsonObject(request);
  if (!body) return fail("PROPOSAL_REQUEST_INVALID", 400);
  const found = await getProposal(session.principal.workspaceKey, (await context.params).id);
  if (!found.ok) return fail(found.code, found.status);
  const undone = await undoProposal(request, session.principal, found.row);
  if (!undone.ok) return fail(undone.code, undone.status);
  return NextResponse.json({ code: "OK", proposal: undone.proposal }, { headers: HEADERS });
}
