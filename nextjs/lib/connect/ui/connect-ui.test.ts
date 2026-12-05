import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { UI_COPY, errorText } from "@/components/connect/copy";
import { ConnectSurface } from "@/components/connect/connect-surface";
import { DeviceApproval } from "@/components/connect/device-approval";
import { ErrorBox, Meter, ConsentText } from "@/components/connect/parts";
import { PlanView } from "@/components/connect/plan-view";
import { ThisComputerPanel } from "@/components/connect/this-computer-panel";
import { formatBytes, formatDate, formatNumber, formatUsdCents } from "@/components/connect/format";
import { connectConsentEntriesFor, consentSentence } from "@/lib/connect/consent-locale";
import { CONNECT_ERROR_CODES } from "@/lib/connect/error-codes";
import { createFixturePort } from "@/lib/connect/ui-fixture";

vi.mock("next/server", () => ({ connection: async () => undefined }));
vi.mock("@/components/v34/shell/v34-page", () => ({ default: ({ children }: { children: unknown }) => createElement("main", null, children as never) }));

const root = resolve(import.meta.dirname, "../../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const port = createFixturePort("ready");

describe("copy parity and fixed strings", () => {
  const keys = (value: unknown, prefix = ""): string[] =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.entries(value).flatMap(([k, v]) => keys(v, `${prefix}${k}.`))
      : [prefix];

  it("English and Korean have the same keys", () => {
    // `errors` is the Korean table for the failure codes; English reads the one table in error-codes.ts, so it is empty here by design.
    const { errors: _ko, ...ko } = UI_COPY.ko;
    const { errors: _en, ...en } = UI_COPY.en;
    expect(keys(ko)).toEqual(keys(en));
  });

  it("no fixed string carries a digit: every figure on a screen is filled from the quote or the grant", () => {
    const strings = (value: unknown): string[] =>
      typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
    for (const locale of ["en", "ko"] as const) {
      const { errors, ...fixed } = UI_COPY[locale];
      for (const text of [...strings(fixed), ...strings(errors)]) expect(text, text).not.toMatch(/[0-9]/);
    }
  });

  it("every failure code the sample port can return reads in Korean, not through the generic line", () => {
    for (const code of ["GRANT_REVOKED", "NOT_FOUND", "INPUT_INVALID", "PLAN_NOT_FOUND", "QUOTE_STALE", "PROPOSAL_PREVIEW_CHANGED", "CONSENT_ROUTE_MISSING", "NEEDS_ALLOWANCE", "DEVICE_CODE_USED", "DEVICE_CODE_EXPIRED", "DEVICE_LOGIN_DENIED", "GRANT_EXPIRED", "UNAVAILABLE", "RATE_LIMITED", "ENVELOPE_EXCEEDED", "NOT_APPROVED", "PLAN_APPROVAL_EXPIRED", "INTAKE_PRICE_STALE"] as const) {
      const ko = errorText("ko", code);
      expect(ko, code).not.toBe(UI_COPY.ko.genericError);
      expect(ko.message).toMatch(/[\uAC00-\uD7A3]/);
      expect(ko.next).toMatch(/[\uAC00-\uD7A3]/);
      expect(errorText("en", code).message.length).toBeGreaterThan(10);
    }
  });

  it("a code with no Korean line still shows a Korean sentence and the code under technical details", () => {
    const html = renderToStaticMarkup(createElement(ErrorBox, { code: "WORLD_NOT_ACTIVE", locale: "ko" }));
    expect(html).toContain(UI_COPY.ko.genericError.message);
    expect(html).toContain("WORLD_NOT_ACTIVE");
    expect(html).toContain('role="alert"');
    for (const code of CONNECT_ERROR_CODES) expect(errorText("en", code).next.length).toBeGreaterThan(0);
  });

  it("every consent id a screen asks for exists in both languages", () => {
    const ids = new Set<string>();
    for (const file of ["components/connect/plan-view.tsx", "components/connect/this-computer-panel.tsx", "components/connect/device-approval.tsx"]) {
      for (const match of read(file).matchAll(/"((?:BRIDGE_LOGIN_CONSENT|QUOTE_CONSENT|ROUTE_CONSENT|SHARE_WITH_AGENT_CONSENT|CONTRIBUTION_CONSENT)\.[A-Za-z_.]+)"/g)) ids.add(match[1]!);
    }
    expect(ids.size).toBeGreaterThan(20);
    for (const locale of ["en", "ko"] as const) {
      const known = new Set(connectConsentEntriesFor(locale).map(([id]) => id));
      for (const id of ids) expect(known.has(id), `${locale} ${id}`).toBe(true);
    }
  });

  it("no screen shows a contribution sentence: those belong to work orders that have not landed", () => {
    for (const file of ["components/connect/plan-view.tsx", "components/connect/this-computer-panel.tsx", "components/connect/device-approval.tsx", "components/connect/connect-surface.tsx"]) {
      expect(read(file), file).not.toContain("CONTRIBUTION_CONSENT");
    }
  });
});

describe("the screens before any data has arrived", () => {
  it("the page with no server behind it shows no consent sentence and a way back", () => {
    for (const locale of ["en", "ko"] as const) {
      const html = renderToStaticMarkup(createElement(ConnectSurface, { mode: "unavailable", scenario: "ready", locale, view: "device" }));
      expect(html).toContain(UI_COPY[locale].unavailable.title);
      expect(html).toContain('href="/connect/agent"');
      for (const [, sentence] of connectConsentEntriesFor(locale)) expect(html).not.toContain(sentence.slice(0, 30));
    }
  });

  it("the sample build says Sample before anything else and loads without data", () => {
    const html = renderToStaticMarkup(createElement(ConnectSurface, { mode: "fixture", scenario: "ready", locale: "en", view: "computer" }));
    expect(html).not.toContain("Sample data");
    // the port loads in an effect; until then there is only the loading line, so no sentence can flash
    expect(html).toContain('role="status"');
    const panel = renderToStaticMarkup(createElement(ThisComputerPanel, { port, locale: "ko" }));
    expect(panel).toContain(UI_COPY.ko.computer.title);
    expect(panel).toContain(UI_COPY.ko.computer.loading);
  });

  it("the sign-in page starts at the code field and shows none of the sign-in sentences until a code is checked", () => {
    const html = renderToStaticMarkup(createElement(DeviceApproval, { port, locale: "en", initialCode: "ABCD-EFGH" }));
    expect(html).toContain('value="ABCD-EFGH"');
    expect(html).not.toContain("is asking to connect");
    expect(html).not.toContain("Allow this computer");
    // the field is labelled, described and not auto-filled by the browser
    const id = /<input id="([^"]+)"/.exec(html)![1]!;
    expect(html).toContain(`for="${id}"`);
    expect(html).toContain('autoComplete="off"');
    expect(html).toContain(`aria-describedby="${id.replace("-code", "-help")}"`);
    const ko = renderToStaticMarkup(createElement(DeviceApproval, { port, locale: "ko" }));
    expect(ko).toContain(UI_COPY.ko.device.codeLabel);
  });

  it("a plan opens on a loading line, not on a button that could approve something", () => {
    const html = renderToStaticMarkup(createElement(PlanView, { port, planId: "sample-plan-1", computer: { grant: {} as never, bridge: { version: null, lastSeenAt: null }, roots: [], used: { files: 0, bytes: 0, credits: 0 } }, locale: "en" }));
    expect(html).toContain(UI_COPY.en.computer.loading);
    expect(html).not.toContain("Approve plan");
  });
});

describe("pieces", () => {
  it("the bar carries its numbers in text and is hidden from assistive technology", () => {
    const html = renderToStaticMarkup(createElement(Meter, { label: "Files", text: "1 of 4", fraction: 0.25 }));
    expect(html).toContain("1 of 4");
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain("width:25%");
  });

  it("fixed sentences render as text, with the pages that say more beside the cloud ones", () => {
    const html = renderToStaticMarkup(createElement(ConsentText, { ids: ["ROUTE_CONSENT.cloud.stored", "QUOTE_CONSENT.advisory"], locale: "ko" }));
    expect(html).toContain(consentSentence("ko", "ROUTE_CONSENT.cloud.stored"));
    expect(html).toContain('href="/subprocessors"');
    expect(html).toContain("하위 처리자");
    expect(renderToStaticMarkup(createElement(ConsentText, { ids: ["QUOTE_CONSENT.advisory"], locale: "en" }))).not.toContain("<a ");
  });

  it("formats numbers, sizes and dates in the person's language and never throws on a bad date", () => {
    expect(formatNumber("en", 1234567)).toBe("1,234,567");
    expect(formatBytes("en", 2_500_000_000)).toBe("2.5 GB");
    expect(formatBytes("en", 999)).toBe("999 B");
    expect(formatBytes("ko", 12_300)).toBe("12.3 KB");
    expect(formatDate("en", "not a date")).toBe("");
    expect(formatUsdCents("en", 1250)).toBe("$12.50");
  });
});

describe("what moves, and what can be reached", () => {
  const css = (read("components/connect/connect.module.css") + read("components/connect-agent/agent-page.module.css")).replace(/\/\*[\s\S]*?\*\//g, "");

  it("nothing animates, so reduced motion has nothing to change", () => {
    expect(css).not.toMatch(/\b(?:animation|transition|@keyframes|scroll-behavior)\b/);
  });

  it("no text under 12 px and every control is at least 44 px", () => {
    for (const match of css.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)) expect(Number(match[1]), match[0]).toBeGreaterThanOrEqual(12);
    for (const rule of ["copyButton", "button", "buttonQuiet", "buttonDanger", "openLink", "summary", "input"]) {
      expect(css, rule).toMatch(new RegExp(`\\.${rule}[^{]*\\{[^}]*min-height:\\s*44px`));
    }
  });

  it("every interactive thing has a visible focus ring", () => {
    expect(css.match(/:focus-visible/g)?.length).toBeGreaterThanOrEqual(2);
    expect(css).toMatch(/\.button:focus-visible[\s\S]*outline: 3px solid/);
    expect(css).toMatch(/\.copyButton:focus-visible/);
  });

  it("no horizontal scroll from the connect screens: long text wraps and grids shrink", () => {
    expect(css).toMatch(/overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/min-width:\s*0/);
    expect(css).not.toMatch(/white-space:\s*nowrap/);
    expect(css).not.toMatch(/(?:^|[;{\s])width:\s*\d{3,}px/);
  });
});

/*
  The two pages, called as Next calls them (the request scope and the shell are stubbed; the flag, the 404, the metadata and
  the heading are the real code). The reviewer's note N8: the flag-off proof used to be a source-text match.
*/
describe("the device page, behaviourally", { timeout: 60_000 }, () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const search = (value: Record<string, string> = {}) => Promise.resolve(value);

  it("answers 404 and a not-found, noindex title when its flag is not exactly true, whatever else is set", async () => {
    const { default: Page, generateMetadata } = await import("@/app/connect/device/page");
    for (const value of [undefined, "", "1", "TRUE", "yes", "false"]) {
      vi.stubEnv("TAVONEL_CONNECT_DEVICE_PAGE_ENABLED", value as string);
      await expect(Page({ searchParams: search() })).rejects.toMatchObject({ digest: expect.stringContaining("404") });
      const meta = await generateMetadata({ searchParams: search() });
      expect(String(meta.title)).toMatch(/^Not found/);
      expect(meta.robots).toMatchObject({ index: false });
    }
  });

  it("answers 404 for the agent page too when its flag is off", async () => {
    const { default: Page } = await import("@/app/connect/agent/page");
    vi.stubEnv("TAVONEL_CONNECT_AGENT_PAGE_ENABLED", "false");
    await expect(Page({ searchParams: search() })).rejects.toMatchObject({ digest: expect.stringContaining("404") });
  });

  it("has exactly one h1, the page title, in both languages and with or without the sample adapter", async () => {
    const { default: Page } = await import("@/app/connect/device/page");
    vi.stubEnv("TAVONEL_CONNECT_DEVICE_PAGE_ENABLED", "true");
    for (const fixture of [undefined, "true"]) {
      vi.stubEnv("TAVONEL_CONNECT_UI_FIXTURE", fixture as string);
      for (const locale of ["en", "ko"] as const) {
        const html = renderToStaticMarkup(await Page({ searchParams: search(locale === "ko" ? { lang: "ko" } : {}) }));
        expect((html.match(/<h1[ >]/g) ?? []).length, `${locale} fixture=${fixture}`).toBe(1);
        expect(html).toContain(`<h1`);
        expect(html).toContain(UI_COPY[locale].device.title);
        expect(html).toContain(`lang="${locale}"`);
      }
    }
  });

  it("without the sample adapter the page shows its title and the not-open notice and no sign-in sentence", async () => {
    const { default: Page } = await import("@/app/connect/device/page");
    vi.stubEnv("TAVONEL_CONNECT_DEVICE_PAGE_ENABLED", "true");
    const html = renderToStaticMarkup(await Page({ searchParams: search() }));
    expect(html).toContain(UI_COPY.en.unavailable.title);
    expect(html).not.toContain(UI_COPY.en.device.lead);
    for (const [id] of connectConsentEntriesFor("en")) expect(html, id).not.toContain(consentSentence("en", id, "x").slice(0, 40));
  });
});

describe("no route policy is pre-selected on the sign-in screen", () => {
  it("starts neither policy chosen, with Allow off and the reason said where the person reads it", () => {
    const src = read("components/connect/device-approval.tsx");
    expect(src).toContain("useState<RoutePolicy | null>(null)");
    expect(src).not.toContain("DEFAULT_ROUTE_POLICY");
    expect(src).toContain("blockedReason={policy === null ? copy.policyFirst : undefined}");
    const editor = read("components/connect/envelope-editor.tsx");
    expect(editor).toContain("disabled={busy || Boolean(blockedReason)}");
    expect(editor).toContain("aria-describedby={blockedReason ? ");
    expect(UI_COPY.en.device.policyFirst.length).toBeGreaterThan(10);
    expect(UI_COPY.ko.device.policyFirst.length).toBeGreaterThan(10);
  });

  it("the cloud storage, region and retention sentences are on the page beside the tick box, not in a closed disclosure", () => {
    const src = read("components/connect/plan-view.tsx");
    expect(src).not.toContain("<details");
    expect(src).toContain("<ConsentText ids={CLOUD_SENTENCES}");
  });
});
