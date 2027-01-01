import { PermanentReject, isRetryable } from "./errors";
import { evaluateHealth } from "./guards";
import { extractObjectKey, isQuarantineSourceKey } from "./keys";
import { CONSUMER_WALL_MS, JEV_CONTINUATION_KIND, dispatchJevShadowLeg, ocrFailureKind, ocrLog, parseJevContinuation } from "./ocr";
import { SegmentContinuation, asSourceRefusal, sanitizeObject, writeCdrRejectReceipt, type SanitizeResult } from "./sanitize";
import { prewarmServices } from "./prewarm";
import { dispatchComputeSettlement } from "./settlement";
import { COMPLETED_READ_SCHEMA, parseCompletedReadFacts } from "../../../shared/completedReadReceipt";
import { RETRY_AFTER_MAX_S, RetryableError } from "./errors";

export interface Env {
  FOUNDATION_QUARANTINE: R2Bucket;
  TAVONEL_CDR_URL: string;
  TAVONEL_CDR_HEALTH_URL: string;
  TAVONEL_CDR_PROVIDER: string;
  FOUNDATION_R2_BUCKET: string;
  TAVONEL_CDR_HMAC: string;
  FOUNDATION_CDR_IDENTITY_HMAC?: string;
  FOUNDATION_OCR_URL?: string;
  FOUNDATION_COMPLETED_READ_ENABLED?: string;
  FOUNDATION_COMPLETED_READ_BINDING?: string;
  TAVONEL_OCR_HMAC?: string;
  RUNPOD_API_KEY?: string;
  FOUNDATION_BILLING_SETTLEMENT_URL?: string;
  FOUNDATION_BILLING_SETTLEMENT_HMAC?: string;
  FOUNDATION_MANUAL_TRIGGER_TOKEN?: string;
  TAVONEL_INTAKE_CEILING_STAGE?: string;
  FOUNDATION_CDR_TEXT_LAYER_FIRST?: string;
  /** "1" and nothing else: warm the CDR and OCR services when a workspace's first source is queued (prewarm.ts). Unset: off. */
  TAVONEL_CDR_PREWARM?: string;
  /** "1" and nothing else: .md, .txt, .csv and .json go to `/v1/sanitize-text` (sanitize.ts). Unset: off. */
  TAVONEL_CDR_NATIVE_TEXT?: string;
  /** Segmented sources (sanitize.ts sourceSegmentPages). Unset: off. */
  FOUNDATION_SOURCE_SEGMENT_PAGES?: string;
  /** Producer bound to this consumer's own queue (wrangler.jsonc); a segmented source continues on it. */
  FOUNDATION_SEGMENT_CONTINUATION?: { send(body: unknown, options?: { contentType?: "json" }): Promise<unknown> };
}

function authorizeManualTrigger(request: Request, token: string | undefined): "ok" | "disabled" | "denied" {
  if (!token || token.length < 32) return "disabled";
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return "denied";
  const provided = new TextEncoder().encode(header.slice("Bearer ".length));
  const expected = new TextEncoder().encode(token);
  if (provided.length !== expected.length) return "denied";
  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) difference |= provided[index] ^ expected[index];
  return difference === 0 ? "ok" : "denied";
}

/**
 * Refuse durably, or do not refuse at all.
 *
 * The old order was: throw, release the billing reservation, acknowledge the message. Nothing was
 * written, so a refused document was indistinguishable from one still being prepared -- for the
 * customer, for support, and for anyone trying to count how often this happens.
 *
 * The order is now receipt first, settlement second, acknowledgement last, and any of the three
 * failing leaves the message on the queue. A refusal with no class produces no receipt (see
 * `writeCdrRejectReceipt`) and therefore no acknowledgement either: it retries and dead-letters
 * rather than being recorded under a guessed reason.
 */
async function settleRefusal(
  env: Env,
  objectKey: string,
  error: PermanentReject,
  fetcher: typeof fetch,
): Promise<"recorded" | "retry"> {
  const refusal = asSourceRefusal(error);
  if (!refusal) return "retry";
  const receipt = await writeCdrRejectReceipt(env, objectKey, refusal);
  if (!receipt) return "retry";
  try {
    await dispatchComputeSettlement(env, objectKey, "released", 0, "CDR_PERMANENT_REJECT", fetcher, undefined, undefined, {
      terminalReason: refusal.message,
      failureClass: refusal.failureClass,
    });
  } catch {
    return "retry";
  }
  return "recorded";
}

async function settleSanitized(env: Env, objectKey: string, result: SanitizeResult, fetcher: typeof fetch) {
  const pages = Number.isSafeInteger(result.ocr.observedPageCount) && result.ocr.observedPageCount! >= 1
    ? result.ocr.observedPageCount!
    : null;
  // A read is charged by its pages. One that finished without a count is held for operator
  // review at no charge instead of being settled on a guessed length.
  const uncounted = result.ocr.computeCredits !== 0 && result.ocr.status !== "failed" && pages === null;
  const outcome = result.ocr.computeCredits === 0
    ? "released"
    : result.ocr.status === "failed" || uncounted ? "operator_review" : "settled";
  // A native text source has no sanitized PDF or ocr.json, so there is no completed read to prove.
  const nativeText = result.immutableKey.endsWith("/sanitized.utf8");
  const completedReadRequired = env.FOUNDATION_COMPLETED_READ_ENABLED === "true" && outcome === "settled" && !nativeText;
  const completedRead = completedReadRequired
    ? parseCompletedReadFacts({
      schemaVersion: COMPLETED_READ_SCHEMA,
      workspaceKey: objectKey.split("/")[1], documentId: objectKey.split("/")[2],
      originalKey: objectKey, originalSha256: result.inputSha256,
      sanitizedKey: result.immutableKey, sanitizedSha256: result.outputSha256,
      ocrKey: result.ocr.key, ocrSha256: result.ocr.outputSha256,
      observedPageCount: result.ocr.observedPageCount,
      readerRevision: result.ocr.readerRevision, readerBindingSha256: result.ocr.readerBindingSha256,
    }) : null;
  if (completedReadRequired
    && (!completedRead || result.ocr.inputSha256 !== result.outputSha256)) {
    throw new RetryableError("completed read facts are incomplete or conflicting");
  }
  await dispatchComputeSettlement(
    env,
    objectKey,
    outcome,
    result.ocr.computeCredits,
    uncounted ? "PAGE_COUNT_UNKNOWN"
      : result.ocr.reasonCode ?? (outcome !== "settled" ? "GPU_NOT_DISPATCHED"
        : nativeText ? "NATIVE_TEXT_SANITIZED" : "OCR_COMPLETED"),
    fetcher,
    undefined,
    undefined,
    // The digest over the bytes this worker read. The application server never reads them, so
    // this is the only place a source digest can come from without re-downloading the object.
    // It is also the key of the unchanged-source rule: an uploader's own digest never is.
    {
      sourceSha256: result.inputSha256,
      ...(outcome === "released" ? {} : { meter: { pages } }),
      ...(completedRead ? { completedRead } : {}),
    },
  );
}

export function jsonResponse(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });
}

export async function handleRequest(request: Request, env: Env, fetcher: typeof fetch = fetch): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/health") {
    // Federated health mints a credential from the shared issuance budget.
    // Authenticate the caller before allowing any such downstream work.
    if (env.FOUNDATION_CDR_IDENTITY_HMAC) {
      const authorization = authorizeManualTrigger(request, env.FOUNDATION_MANUAL_TRIGGER_TOKEN);
      if (authorization === "disabled") return jsonResponse(404, { error: "not found" });
      if (authorization === "denied") return jsonResponse(401, { error: "unauthorized" });
    }
    const result = await evaluateHealth(env, fetcher);
    return jsonResponse(result.httpStatus, result.body);
  }
  if (request.method === "POST" && url.pathname === "/v1/sanitize") {
    const authorization = authorizeManualTrigger(request, env.FOUNDATION_MANUAL_TRIGGER_TOKEN);
    if (authorization === "disabled") return jsonResponse(404, { error: "not found" });
    if (authorization === "denied") return jsonResponse(401, { error: "unauthorized" });
    let objectKey = "";
    try {
      const payload = (await request.json()) as { objectKey?: unknown };
      if (typeof payload?.objectKey !== "string" || payload.objectKey.length < 1) {
        return jsonResponse(400, { error: "objectKey is required" });
      }
      objectKey = payload.objectKey;
    } catch {
      return jsonResponse(400, { error: "JSON body with objectKey is required" });
    }
    let observed: SanitizeResult | null = null;
    try {
      const result = await sanitizeObject(env, objectKey, fetcher);
      observed = result;
      await settleSanitized(env, objectKey, result, fetcher);
      return jsonResponse(200, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : "sanitize failed";
      if (error instanceof PermanentReject) {
        const status = message.includes("5 MiB") ? 413 : 400;
        if (!isQuarantineSourceKey(objectKey)) return jsonResponse(status, { error: message });
        return await settleRefusal(env, objectKey, error, fetcher) === "recorded"
          ? jsonResponse(status, { error: message })
          : jsonResponse(503, { error: "refusal could not be recorded" });
      }
      return jsonResponse(503, {
        error: message,
        ...(observed ? {
          sourceKey: observed.sourceKey,
          immutableKey: observed.immutableKey,
          status: observed.status,
          cdrReceiptStatus: observed.cdrReceipt.status,
          ocrStatus: observed.ocr.status,
        } : {}),
      });
    }
  }
  return jsonResponse(404, { error: "not found" });
}

/**
 * How long a redelivered message waits before the OCR endpoint is asked again.
 *
 * The GPU endpoint scales to zero and its cold start outruns a single OCR request, so the first
 * upload after an idle period fails on infrastructure rather than on the document. `ocr.ts` calls
 * that class of failure `transport`; this is how long the message waits before the next attempt.
 *
 * The measured cold starts are 29.8 s and 40.3 s (docs/evidence/ocr/FOUNDATION_GPU_OCR_FULL_SEQUENCE_2026-08-29.md),
 * so the ladder starts short (15 s, 30 s) and only then settles at 60 s. It used to be a flat
 * 60 s then 120 s, which made a 30-40 s boot cost up to three minutes of waiting. Attempts 1 to 4
 * wait: nothing is written and nothing is settled, so a redelivery costs the customer nothing.
 * Attempt 5 is terminal -- 165 s of waiting, on top of the requests themselves, is no longer a
 * cold start -- and records the failure the ordinary way so an operator can see the document
 * instead of watching it dead-letter in silence. A transport failure still carries zero credits,
 * so that settlement releases the reservation rather than charging for a reader that never ran.
 * `max_retries` stays the outer bound.
 */
export const OCR_COLD_START_RETRY_DELAYS_S = [15, 30, 60, 60] as const;

export function coldStartRetryDelay(attempts: unknown): number | undefined {
  const attempt = Number.isInteger(attempts) && (attempts as number) > 0 ? (attempts as number) : 1;
  return OCR_COLD_START_RETRY_DELAYS_S[attempt - 1];
}

/**
 * A 429 is not a cold start: the provider is up and asking for room, for longer than 165 s. Its own ladder is
 * 30, 60, 120, 240 s and never waits less than the answer's `Retry-After` (capped at RETRY_AFTER_MAX_S). The four rungs
 * add up to 450 s on purpose: the compute hold lives 10 minutes (reserve_foundation_compute_v3), and a settlement after
 * it was swept is refused. A provider that names long waits can still outlast it. Attempt 5 records the failure.
 */
export const OCR_RATE_LIMIT_BASE_DELAY_S = 30;
export const OCR_RATE_LIMIT_MAX_DEFERRALS = 4;

export function rateLimitRetryDelay(attempts: unknown, retryAfterSeconds = 0): number | undefined {
  const attempt = Number.isInteger(attempts) && (attempts as number) > 0 ? (attempts as number) : 1;
  if (attempt > OCR_RATE_LIMIT_MAX_DEFERRALS) return undefined;
  const backoff = OCR_RATE_LIMIT_BASE_DELAY_S * 2 ** (attempt - 1);
  return Math.max(backoff, Math.min(retryAfterSeconds, RETRY_AFTER_MAX_S));
}

export const RETRY_BACKOFF_BASE_S = 30;
export const RETRY_BACKOFF_MAX_S = 600;

/**
 * Redeliver with bounded exponential backoff: at once the first time, then 30 s doubling to 10 min.
 * Without a delay, `max_retries` is spent within seconds of an outage and the source dead-letters.
 * `floorSeconds` is a failure's own minimum wait and applies to the first delivery too.
 */
export function retryBackoffDelay(attempts: unknown, floorSeconds = 0): number | undefined {
  const attempt = Number.isInteger(attempts) && (attempts as number) > 0 ? (attempts as number) : 1;
  const backoff = attempt < 2 ? 0 : RETRY_BACKOFF_BASE_S * 2 ** (attempt - 2);
  const delay = Math.min(RETRY_BACKOFF_MAX_S, Math.max(backoff, floorSeconds));
  return delay > 0 ? delay : undefined;
}

function retryWithBackoff(message: { attempts?: number; retry(options?: { delaySeconds?: number }): void }, floorSeconds?: number): void {
  const delaySeconds = retryBackoffDelay(message.attempts, floorSeconds);
  if (delaySeconds === undefined) message.retry();
  else message.retry({ delaySeconds });
}

export async function handleQueue(
  batch: MessageBatch<unknown>, env: Env, fetcher: typeof fetch = fetch,
  waitUntil?: (work: Promise<unknown>) => void,
  clock: () => number = Date.now,
): Promise<void> {
  const invocationStartedAt = clock();
  for (const message of batch.messages) {
    try {
      /*
        Jev chunk continuation (ocr.ts JevContinuation): a chunked leg that ran out of wall sent the rest of its chunks here. Handled
        BEFORE the silent ACK of non-source bodies below, and awaited (not waitUntil): the message is ACKed only after the leg's work is
        done and its receipts committed. A redelivery after a crash finds the chunk already prepared (the control plane answers REPLAY),
        which ends the leg without a second bill. A malformed continuation is dropped with a log line, never retried.
      */
      const continuation = parseJevContinuation(message.body);
      if (continuation || (message.body && typeof message.body === "object" && (message.body as { kind?: unknown }).kind === JEV_CONTINUATION_KIND)) {
        if (!continuation) {
          ocrLog({ log: "jev_shadow_continuation", outcome: "incomplete", reason: "continuation_message_invalid" });
        } else {
          try {
            const remainingWallMs = CONSUMER_WALL_MS - (clock() - invocationStartedAt);
            await dispatchJevShadowLeg(env, continuation.immutableKey, remainingWallMs, fetcher, undefined, undefined, undefined, undefined, continuation);
          } catch {
            ocrLog({ log: "jev_shadow_continuation", outcome: "incomplete", reason: "continuation_exception", fromChunk: continuation.fromChunk, hop: continuation.hop });
          }
        }
        message.ack();
        continue;
      }
      const objectKey = extractObjectKey(message.body);
      if (!objectKey || !isQuarantineSourceKey(objectKey)) {
        message.ack();
        continue;
      }
      // First delivery only, and never awaited: the warm-up runs beside this source's own CDR call.
      if (message.attempts === 1 || message.attempts === undefined) {
        const warm = prewarmServices(env, objectKey, fetcher);
        if (waitUntil) waitUntil(warm);
      }
      const retryDelaySeconds = coldStartRetryDelay(message.attempts);
      const result = await sanitizeObject(env, objectKey, fetcher, undefined, undefined, {
        onTransportFailure: retryDelaySeconds === undefined ? "record" : "defer",
        deferRateLimited: rateLimitRetryDelay(message.attempts) !== undefined,
      });
      const delaySeconds = result.ocr.rateLimited
        ? rateLimitRetryDelay(message.attempts, result.ocr.retryAfterSeconds) : retryDelaySeconds;
      if (delaySeconds !== undefined && result.ocr.status === "failed"
        && ocrFailureKind(result.ocr.reasonCode) === "transport") {
        // Nothing written and nothing settled: the reservation stays open for the next attempt,
        // which is what keeps a credit from being charged for a boot that produced no OCR.
        message.retry({ delaySeconds });
        continue;
      }
      // Captured before settlement and ACK: a fresh champion write only (a redelivery that finds
      // "exists" never spends again). The leg gets this key, a string; the PDF is not held across
      // settlement (25 MiB) but re-read from its immutable, content-addressed object after the ACK.
      // The Jev leg reads PDF pages; a native text artifact has none.
      const shadowKey = result.ocr.status === "written" && result.immutableKey.endsWith("/sanitized.pdf")
        ? result.immutableKey : null;
      await settleSanitized(env, objectKey, result, fetcher);
      message.ack();
      /*
        Jev shadow leg (ocr.ts dispatchJevShadowLeg): only after the customer's settlement and the
        ACK, never awaited here, never able to change the outcome above. remainingWallMs is the
        consumer wall (CONSUMER_WALL_MS, assumed) minus the time since this invocation began, i.e.
        the SAME wall the champion ran in; no fresh wall is granted. Refusals, retries,
        continuations and the manual POST /v1/sanitize path never reach it.
      */
      if (waitUntil && shadowKey) {
        // Its own try: the ACK above is final, so nothing here may reach the catch below, which would retry or ACK again.
        try {
          const remainingWallMs = CONSUMER_WALL_MS - (clock() - invocationStartedAt);
          waitUntil(dispatchJevShadowLeg(env, shadowKey, remainingWallMs, fetcher).catch(() => undefined));
        } catch {
          // A leg that cannot be registered is a shadow-only measurement loss, never a customer-path failure.
          // One line so the loss is visible and not mistaken for "never attempted". Its own try: a throwing logger must not reach the catch below.
          try {
            ocrLog({ log: "jev_shadow_leg", outcome: "registration_failed" });
          } catch {
            // Nothing left to report to; the ACK stands.
          }
        }
      }
    } catch (error) {
      if (error instanceof SegmentContinuation && env.FOUNDATION_SEGMENT_CONTINUATION) {
        /*
          One range was read and more remain. The source continues as a new message, which starts
          at attempt 1: the cold-start grace and max_retries then count the deliveries of one
          range, not of the whole source (ADR-0006; REVIEW-PR231-R1 E2). The range is durable
          before this send and every range is create-once, so a duplicate continuation only lists.
        */
        try {
          await env.FOUNDATION_SEGMENT_CONTINUATION.send(message.body, { contentType: "json" });
          message.ack();
        } catch {
          retryWithBackoff(message);
        }
        continue;
      }
      if (error instanceof PermanentReject) {
        const objectKey = extractObjectKey(message.body);
        if (!objectKey || !isQuarantineSourceKey(objectKey)) {
          // Not a customer source object at all; there is nothing to refuse and nobody to tell.
          message.ack();
          continue;
        }
        if (await settleRefusal(env, objectKey, error, fetcher) === "recorded") message.ack();
        else retryWithBackoff(message);
        continue;
      }
      if (isRetryable(error)) {
        retryWithBackoff(message, error instanceof RetryableError ? error.delaySeconds : undefined);
      } else {
        message.ack();
      }
    }
  }
}

// Imported here, below the lines plain-language.ts cites.
import { DEAD_LETTER_QUEUE, handleDeadLetterQueue } from "./dead-letter";

export default {
  fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env, fetch);
  },
  queue(batch: MessageBatch<unknown>, env: Env, ctx?: { waitUntil(work: Promise<unknown>): void }): Promise<void> {
    if (batch.queue === DEAD_LETTER_QUEUE) return handleDeadLetterQueue(batch, env, fetch);
    return handleQueue(batch, env, fetch, ctx ? work => ctx.waitUntil(work) : undefined);
  },
};
