"use client";

import { useEffect, useRef, useState, type CSSProperties, type Ref } from "react";

/*
  W-E2E-11. The person's way to re-run a source's compile, or recover one whose compile failed, from its row on the Sources board.

  It asks the server what is open (GET .../reprocess) and renders nothing at all for a 404 (the route is off), for any other answer
  that is not a plan, and for a plan with no open act. An open act is a button; pressing it shows what would start and asks for the
  approval, and only "Approve and start" sends it. The server decides again; this never decides for it.
*/

export type ReprocessPlan = {
  documentId: string;
  state: string;
  lastRun: string;
  sources: number;
  actions: { reprocess: boolean; recover: boolean };
};
export type ReprocessAction = "reprocess" | "recover";
export type ReprocessStartedBody = { code: string; documentId: string; action: ReprocessAction; jobId: string; state: string; sources: number };

export type ControlState =
  | { phase: "hidden" }
  | { phase: "idle"; plan: ReprocessPlan }
  | { phase: "confirm"; plan: ReprocessPlan; action: ReprocessAction }
  | { phase: "busy"; plan: ReprocessPlan; action: ReprocessAction }
  | { phase: "done"; message: string }
  | { phase: "error"; plan: ReprocessPlan | null; message: string };

const SENTENCE: Record<string, string> = {
  SOURCE_REPROCESS_RUN_IN_FLIGHT: "The last run that includes this source is still going. Let it finish, answer it, or cancel it first.",
  SOURCE_REPROCESS_LEGAL_HOLD: "A legal hold covers this workspace, so sources are not re-run.",
  SOURCE_REPROCESS_HOLD_UNKNOWN: "The legal-hold state could not be read, so nothing was started. Try again shortly.",
  SOURCE_REPROCESS_DELETION_PENDING: "This source is being removed.",
  SOURCE_REPROCESS_NOT_FOUND: "This source is no longer available to you.",
  SOURCE_REPROCESS_SET_NOT_PERMITTED: "The last run also covers sources you may not read. Ask an owner or admin to re-run it.",
  SOURCE_REPROCESS_CORPUS_RUN: "This source was compiled as part of a larger set. Select the sources and use Compile.",
  SOURCE_REPROCESS_ACTION_NOT_FITTING: "That no longer fits this source. Reload to see what is open.",
  SOURCE_REPROCESS_NO_PRIOR_RUN: "No compile includes this source yet. Tick it and use Compile.",
  SOURCE_REPROCESS_REPLACE_REQUIRED: "This source cannot be read again here. Remove it and add the corrected file.",
  SOURCE_REPROCESS_NOT_READ_YET: "This source has not been read yet.",
  SOURCE_REPROCESS_UNAVAILABLE: "Something this depends on did not answer. Nothing was started; try again.",
  SOURCE_REPROCESS_SESSION_REQUIRED: "Sign in to do this.",
  COMPILE_JOB_WORKSPACE_LIMIT_REACHED: "This workspace is already running as many compiles as it may. Try again when one finishes.",
  CUSTOMER_DATA_NOT_ENABLED_FOR_WORKSPACE: "Source processing is not active for this workspace.",
  INTAKE_PRICE_STALE: "The price changed since this was approved. Reload and approve it again.",
  TRIAL_WORLD_LIMIT_REACHED: "The free evaluation has used its World.",
};
export const reprocessSentence = (code: string | undefined, status: number) =>
  (code && SENTENCE[code]) || (status === 401 || status === 403 ? "You are not signed in for this." : "That did not start. Nothing was changed; try again.");

const LABEL: Record<ReprocessAction, string> = { reprocess: "Re-process this source", recover: "Recover this source" };
const openAction = (plan: ReprocessPlan): ReprocessAction | null => (plan.actions.recover ? "recover" : plan.actions.reprocess ? "reprocess" : null);

const box: CSSProperties = { display: "flex", flexDirection: "column", gap: 8, marginTop: 8, maxWidth: "100%" };
const row: CSSProperties = { display: "flex", flexWrap: "wrap", gap: 8 };
const button: CSSProperties = { minHeight: 44, maxWidth: "100%", whiteSpace: "normal", overflowWrap: "anywhere" };
const text: CSSProperties = { margin: 0, overflowWrap: "anywhere" };
const region: CSSProperties = { maxWidth: "100%" };

type Phase = ControlState["phase"];
type FocusTarget = "trigger" | "approve" | "result";
/**
 * Where keyboard focus goes when the control changes step. The button a person pressed is replaced by the next step's markup, so without
 * this focus falls to the page: asking moves it to "Approve and start", cancelling back to the trigger, and starting, a refusal or a
 * failure to the result region (read on focus, and announced as it fills). Mounting the control moves nothing.
 */
export function focusTargetFor(prev: Phase, next: Phase): FocusTarget | null {
  if (next === "confirm") return "approve";
  if (next === "busy" || next === "done" || next === "error") return "result";
  return next === "idle" && prev === "confirm" ? "trigger" : null;
}
export function moveReprocessFocus(root: { querySelector: (selector: string) => { focus: () => void } | null } | null, prev: Phase, next: Phase): boolean {
  const target = focusTargetFor(prev, next);
  const element = target && root ? root.querySelector(`[data-reprocess-focus="${target}"]`) : null;
  element?.focus();
  return element !== null;
}

/** The markup for one state: no fetching, so each phase can be rendered and read on its own. */
export function SourceReprocessView({ state, onAsk, onApprove, onCancel, rootRef }: {
  state: ControlState;
  onAsk: (action: ReprocessAction) => void;
  onApprove: () => void;
  onCancel: () => void;
  rootRef?: Ref<HTMLDivElement>;
}) {
  if (state.phase === "hidden") return null;
  const plan = state.phase === "done" ? null : state.plan;
  const action = !plan ? null : state.phase === "idle" || state.phase === "error" ? openAction(plan) : (state as { action: ReprocessAction }).action;
  const confirming = state.phase === "confirm" || state.phase === "busy";
  if (state.phase === "idle" && !action) return null;
  // One polite status region, mounted from the first step and only ever filled afterwards (a live region inserted already holding its text is
  // often not announced). It takes focus on a result, hence tabIndex -1: focusable by script, not a tab stop.
  const message = state.phase === "done" || state.phase === "error" ? state.message
    : state.phase === "busy" ? "Starting the compile."
    : confirming && plan && action ? `${action === "recover" ? "This starts the compile again" : "This starts a new compile"} of ${plan.sources} source${plan.sources === 1 ? "" : "s"}: the ones in the last run that included this one. Nothing starts until you approve.`
    : null;
  return (
    <div ref={rootRef} style={box} data-source-reprocess={state.phase}>
      <div role="status" aria-live="polite" aria-atomic="true" tabIndex={-1} data-reprocess-focus="result" style={region}>
        {message ? <p className="fine" style={text}>{message}</p> : null}
      </div>
      {confirming ? (
        <div style={row}>
          <button type="button" style={button} data-reprocess-focus="approve" disabled={state.phase === "busy"} onClick={onApprove}>{state.phase === "busy" ? "Starting..." : "Approve and start"}</button>
          <button type="button" style={button} disabled={state.phase === "busy"} onClick={onCancel}>Cancel</button>
        </div>
      ) : action ? (
        <div style={row}><button type="button" style={button} data-reprocess-focus="trigger" onClick={() => onAsk(action)}>{LABEL[action]}</button></div>
      ) : null}
    </div>
  );
}

/** One row's control. Mount it only for the row that is open: it asks the server on mount. */
export default function SourceReprocessControl({ documentId, token, onStarted }: {
  documentId: string;
  token: () => Promise<string | null>;
  onStarted: (started: ReprocessStartedBody) => void;
}) {
  const [state, setState] = useState<ControlState>({ phase: "hidden" });
  // One approval in flight at a time, whatever the button state: a second press while the first is travelling is the same press.
  const sending = useRef(false);
  // The page's token reader is a new function each render; the effect must run once per source, not once per render.
  const tokenRef = useRef(token);
  tokenRef.current = token;
  // Keyboard focus follows the step (see focusTargetFor): the control's own buttons are replaced as it moves.
  const rootRef = useRef<HTMLDivElement>(null);
  const shown = useRef<Phase>("hidden");
  useEffect(() => {
    moveReprocessFocus(rootRef.current, shown.current, state.phase);
    shown.current = state.phase;
  }, [state.phase]);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      const bearer = await tokenRef.current();
      if (!bearer || controller.signal.aborted) return;
      try {
        const response = await fetch(`/api/documents/${encodeURIComponent(documentId)}/reprocess`, { headers: { authorization: `Bearer ${bearer}` }, cache: "no-store", signal: controller.signal });
        const body = response.ok ? await response.json() as { code?: string; plan?: ReprocessPlan } : null;
        if (controller.signal.aborted) return;
        // 404 is the route being off; anything that is not a plan with an open act shows nothing.
        setState(body?.code === "OK" && body.plan && openAction(body.plan) ? { phase: "idle", plan: body.plan } : { phase: "hidden" });
      } catch { /* a read that failed shows nothing; the board is unchanged */ }
    })();
    return () => controller.abort();
  }, [documentId]);

  const approve = async () => {
    if (state.phase !== "confirm" || sending.current) return;
    const { plan, action } = state;
    sending.current = true;
    setState({ phase: "busy", plan, action });
    try {
      const bearer = await tokenRef.current();
      if (!bearer) { setState({ phase: "error", plan, message: reprocessSentence(undefined, 401) }); return; }
      const response = await fetch(`/api/documents/${encodeURIComponent(documentId)}/reprocess`, {
        method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${bearer}` }, body: JSON.stringify({ action, approve: true }),
      });
      const body = await response.json().catch(() => ({})) as Partial<ReprocessStartedBody>;
      if (response.ok && body.jobId) {
        setState({ phase: "done", message: "Started. Follow it at the top of this page." });
        onStarted(body as ReprocessStartedBody);
        return;
      }
      setState({ phase: "error", plan, message: reprocessSentence(body.code, response.status) });
    } catch {
      setState({ phase: "error", plan, message: reprocessSentence(undefined, 0) });
    } finally {
      sending.current = false;
    }
  };

  return (
    <SourceReprocessView
      rootRef={rootRef}
      state={state}
      onAsk={(action) => setState((current) => ("plan" in current && current.plan ? { phase: "confirm", plan: current.plan, action } : current))}
      onApprove={() => void approve()}
      onCancel={() => setState((current) => ("plan" in current && current.plan ? { phase: "idle", plan: current.plan } : current))}
    />
  );
}
