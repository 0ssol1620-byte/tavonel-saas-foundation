"use client";

import { useEffect, useRef, useState, type CSSProperties, type Ref } from "react";
import { formatTimestamp } from "@/lib/format";

/*
  Deleting an uploaded source from its row on the Sources board, through /api/documents/[id]/lifecycle.

  Two requests, because the route asks for two: `dry_run` returns what would be deleted and whether
  anything blocks it, and `execute` echoes that plan's manifest digest. Nothing is deleted before the
  second one, which only the confirm button sends. The server decides who may delete and what is
  blocked; this shows its answer and never claims more than the answer says.
*/

export type DeletionPlan = {
  objects: unknown[];
  totalBytes: number;
  manifestSha256: string;
  deletion: { executable: boolean; blockedBy: string[] };
};

/** The route deletes uploads only, and an upload's id is a server-minted UUID. */
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isDeletableUploadId = (id: string) => UPLOAD_ID.test(id);

/** The route refuses a member. An unread role (null) still offers the button and lets the server decide. */
export const roleMayDelete = (role: string | null) => role !== "member";

const SENTENCE: Record<string, string> = {
  WORKSPACE_MANAGER_REQUIRED: "Only a workspace owner or administrator can delete sources. Nothing was deleted.",
  CUSTOMER_SOURCE_DELETE_SESSION_REQUIRED: "Sign in to delete a source. Nothing was deleted.",
  CUSTOMER_SOURCE_DELETE_FORBIDDEN: "Your role in this workspace cannot delete this source. Nothing was deleted.",
  SOURCE_LEGAL_HOLD_ACTIVE: "A legal hold covers this workspace, so sources cannot be deleted right now.",
  SOURCE_LEGAL_HOLD_STATE_UNKNOWN: "The legal-hold state could not be read, so nothing was deleted. Try again shortly.",
  CUSTOMER_SOURCE_CONNECTOR_BOUND: "This source came from a connected system, so it cannot be deleted here. Nothing was deleted.",
  CUSTOMER_SOURCE_NOT_AN_UPLOAD: "Only uploaded sources can be deleted here. Nothing was deleted.",
  CUSTOMER_SOURCE_NOT_FOUND: "This source is no longer in this workspace.",
  NOT_FOUND: "No stored files were found for this source in this workspace.",
  CUSTOMER_SOURCE_MANIFEST_CHANGED: "The stored files changed while you were deciding, so nothing was deleted. Check again and confirm.",
  SOURCE_INVENTORY_CHANGED_DURING_SCAN: "The stored files were still changing, so nothing was deleted. Wait a moment and try again.",
};

export function deleteSentence(code: string | undefined, status: number, confirming = false): string {
  const known = code ? SENTENCE[code] : undefined;
  if (known) return known;
  // After the confirm went out, a lost or failed answer does not prove nothing was recorded.
  const outcome = confirming && (status === 0 || status >= 500)
    ? "We could not confirm whether the deletion was recorded. Reload to check; trying again is safe."
    : "Nothing was deleted. Try again.";
  const lead = status === 401 ? "Your session has expired. Sign in again." : status === 403 ? "You do not have access to delete this source." : "Deleting did not work.";
  return `${lead} ${outcome}${code ? ` (Reference ${code}.)` : ""}`;
}

export type DeleteState =
  | { phase: "idle" }
  | { phase: "checking" }
  | { phase: "confirm"; plan: DeletionPlan }
  | { phase: "deleting"; plan: DeletionPlan }
  | { phase: "error"; message: string };

type Send = (path: string, body: Record<string, unknown>) => Promise<{ status: number; body: Record<string, unknown> }>;
const lifecyclePath = (documentId: string) => `/api/documents/${encodeURIComponent(documentId)}/lifecycle`;

/** `eligibleAt` of the recorded deletion, or null when the response did not name one. */
function eligibleAt(body: Record<string, unknown>): string | null {
  const value = (body.deletion as { eligibleAt?: unknown } | undefined)?.eligibleAt;
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

export function deletedSentence(name: string, purgeEligibleAt: string | null): string {
  return `Deletion recorded for ${name}. It is removed from your sources. ${purgeEligibleAt
    ? `Its stored files become eligible for physical removal on ${formatTimestamp(purgeEligibleAt)}.`
    : "Its stored files are removed later, not immediately."}`;
}

export type DeleteStep =
  | { kind: "state"; state: DeleteState }
  | { kind: "deleted"; eligibleAt: string | null };

/** The dry run: what would be deleted. A deletion already on record counts as deleted. */
export async function planDeletion(documentId: string, send: Send): Promise<DeleteStep> {
  const error = (message: string): DeleteStep => ({ kind: "state", state: { phase: "error", message } });
  try {
    const { status, body } = await send(lifecyclePath(documentId), { mode: "dry_run" });
    if (status === 200 && body.code === "CUSTOMER_SOURCE_DELETION_ALREADY_RECORDED") return { kind: "deleted", eligibleAt: eligibleAt(body) };
    const plan = body.plan as DeletionPlan | undefined;
    if (status !== 200 || !plan?.manifestSha256 || !Array.isArray(plan.objects)) return error(deleteSentence(body.code as string | undefined, status));
    if (!plan.deletion.executable) return error(deleteSentence(plan.deletion.blockedBy[0], 409));
    return { kind: "state", state: { phase: "confirm", plan } };
  } catch {
    return error(deleteSentence(undefined, 0));
  }
}

/** The confirmed deletion of exactly the plan that was shown. Only a scheduled or already recorded answer is a success. */
export async function executeDeletion(documentId: string, plan: DeletionPlan, send: Send): Promise<DeleteStep> {
  const error = (message: string): DeleteStep => ({ kind: "state", state: { phase: "error", message } });
  try {
    const { status, body } = await send(lifecyclePath(documentId), { mode: "execute", confirmManifestSha256: plan.manifestSha256 });
    if ((status === 202 && body.code === "CUSTOMER_SOURCE_DELETION_SCHEDULED")
      || (status === 200 && body.code === "CUSTOMER_SOURCE_DELETION_ALREADY_RECORDED")) return { kind: "deleted", eligibleAt: eligibleAt(body) };
    return error(deleteSentence(body.code as string | undefined, status, true));
  } catch {
    return error(deleteSentence(undefined, 0, true));
  }
}

const box: CSSProperties = { display: "flex", flexDirection: "column", gap: 8, marginTop: 8, maxWidth: "100%" };
const row: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 8 };
const button: CSSProperties = { minHeight: 44, maxWidth: "100%", whiteSpace: "normal", overflowWrap: "anywhere" };
const text: CSSProperties = { margin: 0, overflowWrap: "anywhere" };

const size = (bytes: number) => bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1000))} KB`;

/** The markup for one state: no fetching, so each phase can be rendered and read on its own. */
export function SourceDeleteView({ name, state, onAsk, onConfirm, onCancel, rootRef }: {
  name: string;
  state: DeleteState;
  onAsk: () => void;
  onConfirm: () => void;
  onCancel: () => void;
  rootRef?: Ref<HTMLDivElement>;
}) {
  const confirming = state.phase === "confirm" || state.phase === "deleting";
  const message = state.phase === "checking" ? "Checking what would be deleted. Nothing is deleted yet."
    : state.phase === "deleting" ? "Deleting."
    : state.phase === "confirm" ? `Delete ${name}? This cannot be undone. ${state.plan.objects.length} stored file${state.plan.objects.length === 1 ? "" : "s"} (${size(state.plan.totalBytes)}) will be removed later, not immediately. Compiled Worlds that include this source stop being served, including to connected AI tools.`
    : null;
  return (
    <div ref={rootRef} style={box} data-source-delete={state.phase}>
      <div role="status" aria-live="polite" aria-atomic="true" tabIndex={-1} data-delete-focus="result">
        {message ? <p className="fine" style={text}>{message}</p> : null}
      </div>
      {state.phase === "error" ? <p className="fine" role="alert" style={text}>{state.message}</p> : null}
      {confirming ? (
        <div style={row}>
          {/* Cancel comes first and takes focus: a second Enter on the trigger must not delete. */}
          <button type="button" style={button} data-delete-focus="cancel" disabled={state.phase === "deleting"} onClick={onCancel}>Cancel</button>
          <button type="button" style={button} disabled={state.phase === "deleting"} onClick={onConfirm}>{state.phase === "deleting" ? "Deleting..." : "Delete permanently"}</button>
        </div>
      ) : (
        <div style={row}>
          <button type="button" style={button} data-delete-focus="trigger" disabled={state.phase === "checking"} onClick={onAsk} aria-label={`Delete ${name}`}>
            {state.phase === "checking" ? "Checking..." : "Delete"}
          </button>
        </div>
      )}
    </div>
  );
}

/** One open row's control. It sends nothing until Delete is pressed. */
export default function SourceDeleteControl({ documentId, name, token, onDeleted }: {
  documentId: string;
  name: string;
  token: () => Promise<string | null>;
  onDeleted: (documentId: string, message: string) => void;
}) {
  const [state, setState] = useState<DeleteState>({ phase: "idle" });
  // One request in flight at a time, whatever the button state: a second press is the same press.
  const sending = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const shown = useRef<DeleteState["phase"]>("idle");
  useEffect(() => {
    // The pressed button is replaced by the next step's markup, so keyboard focus is moved with it.
    const target = state.phase === "confirm" ? "cancel" : state.phase === "deleting" ? "result"
      : state.phase === "error" || (state.phase === "idle" && shown.current === "confirm") ? "trigger" : null;
    shown.current = state.phase;
    if (target) rootRef.current?.querySelector<HTMLElement>(`[data-delete-focus="${target}"]`)?.focus();
  }, [state.phase]);

  const send: Send = async (path, body) => {
    const bearer = await token();
    if (!bearer) return { status: 401, body: {} };
    const response = await fetch(path, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, unknown> };
  };

  const run = async (busy: DeleteState, step: () => Promise<DeleteStep>) => {
    if (sending.current) return;
    sending.current = true;
    setState(busy);
    const result = await step();
    sending.current = false;
    if (result.kind === "deleted") onDeleted(documentId, deletedSentence(name, result.eligibleAt));
    else setState(result.state);
  };

  return (
    <SourceDeleteView
      rootRef={rootRef}
      name={name}
      state={state}
      onAsk={() => void run({ phase: "checking" }, () => planDeletion(documentId, send))}
      onConfirm={() => { if (state.phase === "confirm") { const { plan } = state; void run({ phase: "deleting", plan }, () => executeDeletion(documentId, plan, send)); } }}
      onCancel={() => setState({ phase: "idle" })}
    />
  );
}
