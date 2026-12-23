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