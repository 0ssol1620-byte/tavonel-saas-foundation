/*
  Server-side error reporting, off unless SENTRY_DSN is set.

  - No DSN, no import: `@sentry/nextjs` is loaded lazily, so an unconfigured deployment (today's)
    pays nothing and sends nothing. There is no client SDK init anywhere, so the browser bundle
    is unchanged.
  - The DSN is read from the environment only. It is never written in the repository.
  - `scrubSentryEvent` runs in beforeSend: request headers, cookies, body and query string are
    removed (dataCollection already switches them off; this is the second lock), and so are breadcrumbs (they carry URLs and console output). What is left is the
    error, its stack and the route.
  - Activation needs a real DSN from a Sentry project (owner decision).
*/
import type { ErrorEvent } from "@sentry/nextjs";

type Environment = Readonly<Record<string, string | undefined>>;

export const sentryDsn = (env: Environment = process.env): string | null => env.SENTRY_DSN?.trim() || null;

export function scrubSentryEvent<T extends ErrorEvent>(event: T): T {
  if (event.request) {
    const { method } = event.request;
    let url: string | undefined;
    try {
      const parsed = new URL(event.request.url ?? "");
      url = `${parsed.origin}${parsed.pathname}`;
    } catch {
      url = undefined;
    }
    event.request = { method, url };
  }
  delete event.breadcrumbs;
  delete event.user;
  return event;
}

/** Initialises Sentry for the Node.js server runtime. Returns false, doing nothing, without SENTRY_DSN. */
export async function initSentry(env: Environment = process.env): Promise<boolean> {
  const dsn = sentryDsn(env);
  if (!dsn) return false;
  const Sentry = await import("@sentry/nextjs");
  Sentry.init({
    dsn,
    environment: env.VERCEL_ENV ?? env.NODE_ENV,
    // SDK 11 collects headers, cookies, query params, bodies and local variables by default; collect none.
    dataCollection: {
      userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false,
      databaseQueryData: false, queues: false, stackFrameVariables: false,
    },
    tracesSampleRate: 0,
    beforeSend: scrubSentryEvent,
  });
  return true;
}

/** `onRequestError` for instrumentation.ts: reports a server render or route failure, if enabled. */
export async function captureRequestError(
  ...args: Parameters<typeof import("@sentry/nextjs").captureRequestError>
): Promise<void> {
  if (!sentryDsn()) return;
  const Sentry = await import("@sentry/nextjs");
  Sentry.captureRequestError(...args);
}
