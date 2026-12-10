"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ClearanceView } from "./review-clearance";

/*
  The workspace page's read of a candidate's review clearances (GET/POST /api/collections/{id}/review-clearance).

  What it holds is a copy for drawing. The page passes it through `evaluateActivationGate` to decide what to
  show, and the promote route decides again, on its own reads, when the person presses Activate. A copy that is
  missing, stale or for another digest is `null` evidence there, which keeps a review_required candidate closed.
*/

export type ClearanceStatus = "idle" | "loading" | "ready" | "unavailable";
export type RecordResult = { ok: true } | { ok: false; code: string };

/** `enabled`: the candidate is held back for reasons a person can clear. Nothing is requested for any other candidate. */
type Subject = { collectionId: string; manifestDigest: string; enabled: boolean } | null;

export function useReviewClearance(subject: Subject, getToken: () => Promise<string | null | undefined>) {
  const [view, setView] = useState<ClearanceView | null>(null);
  const [status, setStatus] = useState<ClearanceStatus>("idle");
  const [busyReason, setBusyReason] = useState<string | null>(null);
  const latest = useRef<string>("");
  const collectionId = subject?.collectionId ?? "";
  const manifestDigest = subject?.manifestDigest ?? "";
  const wanted = subject?.enabled === true;
  const read = useRef(getToken);
  read.current = getToken;

  const load = useCallback(async () => {
    const key = `${collectionId}@${manifestDigest}`;
    latest.current = key;
    try {
      const token = await read.current();
      if (!token) { if (latest.current === key) setStatus("unavailable"); return; }
      const response = await fetch(`/api/collections/${collectionId}/review-clearance?manifestDigest=${encodeURIComponent(manifestDigest)}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      const json = await response.json().catch(() => null) as (ClearanceView & { code?: string }) | null;
      if (latest.current !== key) return;
      if (!response.ok || !json || json.manifestDigest !== manifestDigest || !Array.isArray(json.reasons)) {
        setView(null); setStatus("unavailable"); return;
      }
      setView({ manifestDigest: json.manifestDigest, securityBlocked: json.securityBlocked === true, reasons: json.reasons });
      setStatus("ready");
    } catch {
      if (latest.current === key) { setView(null); setStatus("unavailable"); }
    }
  }, [collectionId, manifestDigest]);

  useEffect(() => {
    setView(null);
    if (!wanted || !collectionId || !manifestDigest) { latest.current = ""; setStatus("idle"); return; }
    setStatus("loading");
    void load();
  }, [wanted, collectionId, manifestDigest, load]);

  /** Record this person's decision for one reason. The server answers with the state after it; the page redraws from that. */
  const record = useCallback(async (reasonKey: string, note: string): Promise<RecordResult> => {
    setBusyReason(reasonKey);
    try {
      const token = await read.current();
      if (!token) return { ok: false, code: "AUTH_REQUIRED" };
      const response = await fetch(`/api/collections/${collectionId}/review-clearance`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ manifestDigest, reasonKey, note }),
      });
      const json = await response.json().catch(() => null) as (ClearanceView & { code?: string }) | null;
      if (!response.ok) return { ok: false, code: json?.code ?? `HTTP_${response.status}` };
      await load();
      return { ok: true };
    } catch {
      return { ok: false, code: "REQUEST_FAILED" };
    } finally {
      setBusyReason(null);
    }
  }, [collectionId, manifestDigest, load]);

  return { view, status, busyReason, record, reload: load };
}
