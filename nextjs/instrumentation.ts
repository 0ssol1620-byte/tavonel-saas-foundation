import { captureRequestError, initSentry } from "@/lib/sentry-server";

// Node.js server runtime only; the edge runtime and the browser get no Sentry. Without SENTRY_DSN
// this does nothing (lib/sentry-server.ts).
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") await initSentry();
}

export const onRequestError = captureRequestError;
