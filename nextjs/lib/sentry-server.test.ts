import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const sentry = vi.hoisted(() => ({ init: vi.fn(), captureRequestError: vi.fn() }));
vi.mock("@sentry/nextjs", () => sentry);

const { captureRequestError, initSentry, scrubSentryEvent, sentryDsn } = await import("./sentry-server");
const { default: GlobalError } = await import("../app/global-error");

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

/*
  app/global-error.tsx replaces the root layout, so it carries its palette inline and loads no sheet. It is a deep page by
  the same token the 404 and the error boundary use: the ground and the control edge are read from tokens.module.css here,
  and every pair is measured with the WCAG 2.x formula on the markup the component renders.
*/
describe("global-error draws on the deep ground", () => {
  const tokens = readFileSync(new URL("../components/v34/tokens.module.css", import.meta.url), "utf8");
  const token = (name: string) => new RegExp(`--v34-d-${name}:\\s*(#[0-9a-fA-F]{6});`).exec(tokens)?.[1].toLowerCase() ?? "";
  const channel = (hex: string, at: number) => { const c = parseInt(hex.slice(at, at + 2), 16) / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const luminance = (hex: string) => 0.2126 * channel(hex, 1) + 0.7152 * channel(hex, 3) + 0.0722 * channel(hex, 5);
  const contrast = (a: string, b: string) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
  const render = (digest?: string) => renderToStaticMarkup(React.createElement(GlobalError, { error: Object.assign(new Error("x"), { digest }), reset() {} }));
  // Each colour is read from its own element's inline style; an absent element fails by name instead of passing on another's colour.
  const declared = (markup: string, name: string, tag: string, prop: string, startsWith = "") => {
    const attrs = new RegExp(`<${tag}\\b([^>]*)>${startsWith}`).exec(markup)?.[1];
    if (attrs === undefined) throw new Error(`global-error: element "${name}" (<${tag}>) is absent from the rendered markup`);
    const value = new RegExp(`style="(?:[^"]*;)?${prop}:([^;"]*)`).exec(attrs)?.[1];
    if (value === undefined) throw new Error(`global-error: element "${name}" (<${tag}>) declares no ${prop}`);
    return value.trim().toLowerCase();
  };
  const hexIn = (name: string, value: string) => {
    const hex = /#[0-9a-f]{6}/.exec(value)?.[0];
    if (!hex) throw new Error(`global-error: element "${name}" has no #rrggbb in "${value}"`);
    return hex;
  };

  it("paints the --v34-d-ground and keeps every text colour at 4.5:1 on it", () => {
    const markup = render("d1");
    const ground = hexIn("page background (body)", declared(markup, "page background (body)", "body", "background"));
    expect(ground).toBe(token("ground"));
    const text: Array<[string, string, string?]> = [
      ["page text (body; the body paragraph inherits it)", "body"],
      ["heading (h1)", "h1"],
      ["TAVONEL mark (p)", "p", "TAVONEL"],
      ["Reload button (button)", "button"],
      ["Reference line (p)", "p", "Reference"],
    ];
    for (const [name, tag, startsWith] of text) {
      const color = hexIn(name, declared(markup, name, tag, "color", startsWith));
      expect(contrast(color, ground), `${name}: ${color} on ${ground}`).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("gives the Reload outline the deep control edge, 3:1 on the ground", () => {
    const markup = render();
    const edge = hexIn("Reload button (button)", declared(markup, "Reload button (button)", "button", "border"));
    expect(edge).toBe(token("control-border"));
    // WCAG 1.4.11 does not strictly require a border on a labelled button; 3:1 for control boundaries on the deep ground is a quality target, not a compliance requirement.
    expect(contrast(edge, token("ground")), `Reload outline ${edge} on ${token("ground")}`).toBeGreaterThanOrEqual(3);
  });

  it("declares a dark colour scheme and one main landmark that holds the heading and the button", () => {
    const markup = render();
    expect(markup).toMatch(/<html\b[^>]*style="[^"]*color-scheme:dark/);
    expect(markup.match(/<main\b/g)).toHaveLength(1);
    expect(/<main\b[^>]*>([\s\S]*)<\/main>/.exec(markup)?.[1]).toMatch(/<h1\b[\s\S]*<button\b/);
  });
});
