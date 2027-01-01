/** The longest wait a provider's `Retry-After` can ask of this worker. */
export const RETRY_AFTER_MAX_S = 300;

/** `Retry-After` as whole seconds from now (delta-seconds or HTTP-date), capped; undefined when it names no wait. */
export function parseRetryAfterSeconds(value: string | null, nowMs: number): number | undefined {
  const text = value?.trim() ?? "";
  // An HTTP-date starts with its weekday. Without that test `Date.parse` reads "-5" or "1.5" as a date.
  const seconds = /^\d+$/.test(text) ? Number(text)
    : /^[A-Za-z]{3}/.test(text) ? Math.ceil((Date.parse(text) - nowMs) / 1000)
    : Number.NaN;
  return seconds > 0 ? Math.min(seconds, RETRY_AFTER_MAX_S) : undefined;
}

export class PermanentReject extends Error {
  readonly retryable = false as const;

  constructor(message: string) {
    super(message);
    this.name = "PermanentReject";
  }
}

export class RetryableError extends Error {
  readonly retryable = true as const;

  /** `delaySeconds`: the least the queue should wait before redelivering, when the failure says so. */
  constructor(message: string, readonly delaySeconds?: number) {
    super(message);
    this.name = "RetryableError";
  }
}

/**
 * The 4xx answers that are about the document itself: too large, wrong media type, unprocessable.
 * Every other 4xx (bad request, route missing, timeout, conflict, auth, throttle) is about the
 * request or the provider, and must not refuse a customer's source.
 */
export function isDocumentRejectStatus(status: number): boolean {
  return status === 413 || status === 415 || status === 422;
}

export function isRetryable(error: unknown): boolean {
  if (error instanceof PermanentReject) {
    return false;
  }
  if (error instanceof RetryableError) {
    return true;
  }
  return true;
}