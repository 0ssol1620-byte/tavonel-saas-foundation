import { afterEach, describe, expect, it, vi } from "vitest";

const sentry = vi.hoisted(() => ({ init: vi.fn(), captureRequestError: vi.fn() }));
vi.mock("@sentry/nextjs", () => sentry);

const { captureRequestError, initSentry, scrubSentryEvent, sentryDsn } = await import("./sentry-server");

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
});

describe("Sentry is off without SENTRY_DSN", () => {
  it("does not init for an unset, empty or blank DSN", async () => {
    for (const env of [{}, { SENTRY_DSN: "" }, { SENTRY_DSN: "   " }]) {
      expect(sentryDsn(env)).toBeNull();
      expect(await initSentry(env)).toBe(false);
    }
    expect(sentry.init).not.toHaveBeenCalled();
  });

  it("does not report a request error without SENTRY_DSN", async () => {
    vi.stubEnv("SENTRY_DSN", "");
    await captureRequestError(new Error("boom"), { path: "/x", method: "GET", headers: {} }, { routerKind: "App Router", routePath: "/x", routeType: "render" });
    expect(sentry.captureRequestError).not.toHaveBeenCalled();
  });

  it("inits once with the scrubber and every data collection switched off when a DSN is set", async () => {
    const dsn = "https://placeholder.invalid/0"; // test-only stand-in, not a real project
    expect(await initSentry({ SENTRY_DSN: dsn, VERCEL_ENV: "preview" })).toBe(true);
    expect(sentry.init).toHaveBeenCalledTimes(1);
    expect(sentry.init).toHaveBeenCalledWith(expect.objectContaining({
      dsn, environment: "preview", tracesSampleRate: 0, beforeSend: scrubSentryEvent,
      dataCollection: expect.objectContaining({ userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false, stackFrameVariables: false }),
    }));
  });
});

describe("scrubSentryEvent", () => {
  it("drops headers, cookies, body, query string, breadcrumbs and user", () => {
    const event = {
      type: undefined,
      message: "kept",
      request: {
        method: "POST",
        url: "https://tavonel.com/api/x?token=secret#frag",
        headers: { cookie: "sb=secret", authorization: "Bearer secret" },
        cookies: { sb: "secret" },
        query_string: "token=secret",
        data: { question: "secret" },
      },
      breadcrumbs: [{ message: "GET /a?token=secret" }],
      user: { email: "a@b.example", ip_address: "1.2.3.4" },
    };
    const scrubbed = scrubSentryEvent(event);
    expect(scrubbed.request).toEqual({ method: "POST", url: "https://tavonel.com/api/x" });
    expect(scrubbed.breadcrumbs).toBeUndefined();
    expect(scrubbed.user).toBeUndefined();
    expect(scrubbed.message).toBe("kept");
    expect(JSON.stringify(scrubbed)).not.toContain("secret");
  });

  it("keeps an event with no request, and drops an unparsable url", () => {
    expect(scrubSentryEvent({ type: undefined, message: "m" })).toEqual({ type: undefined, message: "m" });
    expect(scrubSentryEvent({ type: undefined, request: { url: "/relative?x=1", headers: { a: "b" } } }).request).toEqual({ method: undefined, url: undefined });
  });
});
