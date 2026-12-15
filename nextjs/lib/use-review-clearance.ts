"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { recordReasonsInChunks, type ClearanceView } from "./review-clearance";

/*
  The workspace page's read of a candidate's review clearances (GET/POST /api/collections/{id}/review-clearance).

  What it holds is a copy for drawing. The page passes it through `evaluateActivationGate` to decide what to
  show, and the promote route decides again, on its own reads, when the person presses Activate. A copy that is
  missing, stale or for another digest is `null` evidence there, which keeps a review_required candidate closed.
*/

export type ClearanceStatus = "idle" | "loading" | "ready" | "unavailable";
export type RecordResult = { ok: true } | { ok: false; code: string };
/** `failedBatch` / `totalBatches` are set only when the reasons went out in more than one request. */
export type BatchRecordResult = { ok: true; replayed: boolean } | { ok: false; code: string; failedBatch?: number; totalBatches?: number };

/** `enabled`: the candidate is held back for reasons a person can clear. Nothing is requested for any other candidate. */
type Subject = { collectionId: string; manifestDigest: string; enabled: boolean } | null;

export function useReviewClearance(subject: Subject, getToken: () => Promise<string | null | undefined>) {
  const [view, setView] = useState<ClearanceView | null>(null);
  const [status, setStatus] = useState<ClearanceStatus>("idle");
  const [busyReason, setBusyReason] = useState<string | null>(null);
  const [busyBatch, setBusyBatch] = useState<string | null>(null);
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

  /**
   * Record this person's decision for a whole reason group, in one note.
   * The server records one row per reason; a partial write still reloads
   * the view, so the screen shows what landed and what is still open.
   */
  const recordBatch = useCallback(async (
    groupKey: string,
    reasonKeys: string[],
    note: string,
    onProgress?: (recorded: number, total: number) => void,
  ): Promise<BatchRecordResult> => {
    setBusyBatch(groupKey);
    try {
      const token = await read.current();
      if (!token) return { ok: false, code: "AUTH_REQUIRED" };
      // More reasons than one request may carry go out one chunk after another, same note; the first failure stops it.
      const result = await recordReasonsInChunks({
        manifestDigest, reasonKeys, note, onProgress,
        post: async (body) => {
          const response = await fetch(`/api/collections/${collectionId}/review-clearance`, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
            body: JSON.stringify(body),
          });
          const json = await response.json().catch(() => null) as { code?: string } | null;
          return { ok: response.ok, status: response.status, code: json?.code };
        },
      });
      // A request that threw may or may not have landed; the reload shows what did (one request: as before, no reload).
      if (result.ok || result.code !== "REQUEST_FAILED" || result.totalBatches > 1) await load();
      if (result.ok) return { ok: true, replayed: result.replayed };
      return { ok: false, code: result.code, ...(result.totalBatches > 1 ? { failedBatch: result.failedBatch, totalBatches: result.totalBatches } : {}) };
    } catch {
      return { ok: false, code: "REQUEST_FAILED" };
    } finally {
      setBusyBatch(null);
    }
  }, [collectionId, manifestDigest, load]);

  return { view, status, busyReason, busyBatch, record, recordBatch, reload: load };
}
