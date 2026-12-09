"use client";

import { PRESIGNED_PUT_WINDOW_SECONDS, PROCESSING_CEILING } from "../../shared/intakeCeiling";

/**
 * The upload, with the bytes visible.
 *
 * `fetch` cannot report upload progress. A request body stream would be the modern answer, but it
 * is gated behind HTTP/2 and `duplex: "half"` and is not available everywhere, so a PUT made with
 * `fetch` is a black box from the moment it starts until the moment it ends. For a source at the
 * 5 MiB processing ceiling on a hotel connection, that black box is the entire experience.
 *
 * `XMLHttpRequest` still reports it, so this is the one place the older API is the correct one.
 * What it gives back is not an estimate: `loaded` and `total` are bytes acknowledged by the
 * transport, and the destination is the quarantine bucket the browser is talking to directly. The
 * application server is not in this path and does not become part of it here.
 */

export type TransferProgress = {
  /** Bytes the transport has acknowledged. */
  loaded: number;
  /** Bytes in the file. */
  total: number;
};

export type TransferOutcome =
  | { ok: true; status: number; sourceSha256: string | null }
  | { ok: false; status: number; reason: "http" | "network" | "aborted" };

/**
 * The settled transfer, and how many attempts it took to settle.
 *
 * `attempts` is what lets the batch summary state what actually happened: a refusal settled on its
 * first attempt, a dropped transfer that was retried and failed again says two. The notice then
 * reports the fact instead of promising a policy.
 */
export type TransferResult = TransferOutcome & { attempts: number };

/**
 * The digest of what was sent, computed where the bytes already are.
 *
 * Fingerprinting the source by downloading it back through the application server would mean a
 * second full transfer, up to the shared 5 MiB processing ceiling, of the same admitted object the
 * browser has only just sent. The browser already holds these bytes, and `crypto.subtle` is a
 * platform feature, so the digest is taken here and the byte path disappears. No dependency, and
 * nothing to re-download.
 *
 * It is a *declared* digest and is treated as one: it says what the client believes it sent, the
 * CDR worker computes the same digest over what actually arrived, and confirming the two agree is
 * what makes it evidence. Null when the page is served without a secure context (`crypto.subtle`
 * is unavailable over plain HTTP), because an absent digest is honest and a fabricated one is not.
 */
export async function sourceDigest(file: Blob): Promise<string | null> {
  if (typeof crypto === "undefined" || !crypto.subtle) return null;
  try {
    const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
    const hex = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
    return `sha256:${hex}`;
  } catch {
    return null;
  }
}

/**
 * How long one PUT may take, first byte to response, before it is abandoned as a network failure.
 *
 * Intake admits a source of up to the processing ceiling (`PROCESSING_CEILING.maxSourceBytes` in
 * `shared/intakeCeiling.ts`, because the worker and the rasterizer both cap there); two minutes
 * carried 5 MiB at about 43 KiB/s, a conservative bound for a slow link. Without a bound, a
 * transfer that stalls outright never settles and the progress bar waits forever. This is a
 * ceiling, not a measured value. It scales with the ceiling (5 MiB: 120 s, 25 MiB: 600 s) so the
 * same 43 KiB/s link floor holds when the ceiling moves; the presigned URL's window
 * (`PRESIGNED_PUT_WINDOW_SECONDS`, 300 s at 5 MiB and 1,500 s at 25 MiB) is what two attempts at
 * that floor have to fit inside.
 */
export const UPLOAD_TIMEOUT_MS = 120 * 1000 * (PROCESSING_CEILING.maxSourceBytes / (5 * 1024 * 1024));

/**
 * How many attempts one source gets before its transfer is reported as failed.
 *
 * A failed PUT used to be the end of that file for the whole visit: the row said the network did
 * not complete the transfer, and the only way to try again was to find the same file in the file
 * picker a second time. Almost none of those failures is about the file. They are a laptop lid, a
 * train tunnel, a phone that moved from wi-fi to mobile data mid-transfer -- and the request that
 * would fix them is the identical request.
 *
 * Retrying is safe because of what a PUT to this key is: the presigned URL carries the object key,
 * the content-length and the content-type in its signature, so a retry of the same bytes writes the
 * same object rather than a second one, and there is no partial state to unwind between attempts.
 * (A retry after a lost response re-sends the object that was already stored, byte for byte.)
 *
 * Two, not more: see `PRESIGNED_PUT_WINDOW_MS`. A chain of attempts past that window would spend
 * its time learning that the URL has expired.
 */
export const UPLOAD_MAX_ATTEMPTS = 2;

/** The pause between attempts: long enough for a dropped link to come back, short enough not to look hung. */
export const UPLOAD_RETRY_DELAY_MS = 1500;

/**
 * How long a presigned PUT URL stays valid.
 *
 * `expiresInSeconds: PRESIGNED_PUT_WINDOW_SECONDS` in `app/api/uploads/capability/route.ts`, which
 * signs the URL a moment before this function receives it. Nothing here can read that number out of
 * the signature, so both sides read it from `shared/intakeCeiling.ts`; `upload-transfer.test.ts`
 * reads the route and fails when the two disagree.
 */
export const PRESIGNED_PUT_WINDOW_MS = PRESIGNED_PUT_WINDOW_SECONDS * 1000;

/** Below this much window left, a retry could only collect the URL's own expiry, so it is not started. */
export const UPLOAD_RETRY_MIN_WINDOW_MS = 10 * 1000;

/**
 * How long attempt number `attempt` (0-based) may take, or null when it must not start at all.
 *
 * The first attempt gets the full `UPLOAD_TIMEOUT_MS`. A retry gets the smaller of that and what is
 * left of the presigned URL's window, so a retry started against a nearly expired URL fails as a
 * timeout (a network failure) instead of as an unexplained 403 from the bucket.
 */
export function attemptTimeoutMs(attempt: number, elapsedMs: number): number | null {
  if (!Number.isSafeInteger(attempt) || attempt < 0) return null;
  if (attempt === 0) return UPLOAD_TIMEOUT_MS;
  if (attempt >= UPLOAD_MAX_ATTEMPTS) return null;
  const windowLeft = PRESIGNED_PUT_WINDOW_MS - elapsedMs;
  if (!Number.isFinite(windowLeft) || windowLeft <= UPLOAD_RETRY_MIN_WINDOW_MS) return null;
  return Math.min(UPLOAD_TIMEOUT_MS, windowLeft);
}

export type TransferHandle = {
  /** Resolves once the transfer settles, in every outcome. It never rejects. */
  done: Promise<TransferResult>;
  abort: () => void;
};

/**
 * PUTs a file to a presigned URL and reports byte progress while it goes.
 *
 * The presigned URL carries its own authorization, so no credential is attached here. The
 * content type must be the one the capability was signed for; sending a different one produces a
 * signature mismatch at the bucket rather than a silent re-type.
 *
 * A transient failure -- `XMLHttpRequest`'s error or its timeout, never an HTTP status -- is tried
 * once more with the same URL and the same bytes. A refusal is not: a 4xx from the bucket is an
 * answer about this request (an expired signature, a content-length the signature does not match),
 * and repeating it produces the same answer. A cancel is not: the person asked for that.
 */
export function putWithProgress(
  url: string,
  file: Blob,
  contentType: string,
  onProgress?: (progress: TransferProgress) => void,
): TransferHandle {
  // Started before the first PUT and awaited only on success: hashing 5 MiB costs a few
  // milliseconds, and doing it in parallel keeps it off the transfer's critical path entirely.
  // Computed once, so a second attempt confirms the digest of the bytes it re-sends.
  const digest = sourceDigest(file);
  const startedAt = Date.now();
  let request: XMLHttpRequest | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let cancelled = false;
  let attempts = 0;
  let finished = false;
  /** Set by the promise's own scope below, so `abort` can end a transfer that has no request in flight. */
  let settleFromOutside: (result: TransferOutcome) => void = () => undefined;

  const done = new Promise<TransferResult>((resolve) => {
    let settled = false;
    const clearRetry = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };
    const settle = (result: TransferOutcome) => {
      if (settled) return;
      settled = true;
      finished = true;
      clearRetry();
      resolve({ ...result, attempts } as TransferResult);
    };
    settleFromOutside = settle;

    function afterTransientFailure() {
      if (settled) return;
      // The next attempt's budget decides whether there is a next attempt: when the presigned
      // URL's window cannot hold one, this is where the transfer ends, as the failure it was.
      if (cancelled || attemptTimeoutMs(attempts, Date.now() - startedAt) === null) {
        settle({ ok: false, status: 0, reason: "network" });
        return;
      }
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (settled || cancelled) return;
        send();
      }, UPLOAD_RETRY_DELAY_MS);
    }

    function send() {
      const attempt = attempts;
      const timeout = attemptTimeoutMs(attempt, Date.now() - startedAt);
      attempts += 1;
      if (timeout === null) {
        settle({ ok: false, status: 0, reason: "network" });
        return;
      }
      const xhr = new XMLHttpRequest();
      request = xhr;
      // A retry starts again from zero bytes acknowledged; leaving the bar at the previous
      // attempt's figure would show a transfer that is not running.
      if (attempt > 0) onProgress?.({ loaded: 0, total: file.size });
      xhr.upload.addEventListener("progress", (event) => {
        if (!onProgress) return;
        // `lengthComputable` is false on some proxies. Falling back to the file's own size is
        // honest here -- it is the number of bytes we handed to the transport, not a guess.
        const total = event.lengthComputable && event.total > 0 ? event.total : file.size;
        onProgress({ loaded: Math.min(event.loaded, total), total });
      });
      // A completed upload does not always emit a final progress event at 100%.
      xhr.upload.addEventListener("load", () => onProgress?.({ loaded: file.size, total: file.size }));

      xhr.addEventListener("load", () => {
        if (settled) return;
        if (xhr.status < 200 || xhr.status >= 300) {
          // A status is an answer. It is not retried, whatever it says.
          settle({ ok: false, status: xhr.status, reason: "http" });
          return;
        }
        void digest.then((sourceSha256) => settle({ ok: true, status: xhr.status, sourceSha256 }));
      });
      // Only the attempt that is in flight may settle or retry: a late event from a request an
      // earlier attempt left behind must not end the transfer that replaced it.
      xhr.addEventListener("error", () => { if (xhr === request) afterTransientFailure(); });
      xhr.addEventListener("timeout", () => { if (xhr === request) afterTransientFailure(); });
      xhr.addEventListener("abort", () => { if (xhr === request) settle({ ok: false, status: 0, reason: "aborted" }); });

      xhr.open("PUT", url, true);
      // A stalled attempt ends through the "timeout" listener above, as a network failure, rather
      // than never -- and as a network failure it is retried, once, like any other dropped transfer.
      xhr.timeout = timeout;
      xhr.setRequestHeader("content-type", contentType);
      xhr.send(file);
    }

    send();
  });

  const abort = () => {
    cancelled = true;
    if (finished) return;
    // Nothing is in flight: the failure is already known, and no further attempt may start.
    if (retryTimer !== null) {
      settleFromOutside({ ok: false, status: 0, reason: "aborted" });
      return;
    }
    request?.abort();
  };

  return { done, abort };
}
