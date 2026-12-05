/*
  WO-CN-00B — the locale mechanism for the Connect consent sentences. A sentence is chosen by its dotted id; both locales
  carry the same ids (compile-time mirror in consent-ko.ts, run-time equality in consent-locale.test.ts), so a screen asks for
  an id and a locale and can never show a sentence that exists in only one of them.

  The site has no /ko routes (global-only presentation, 2026-11-09): a locale is a request choice (`?lang=ko`), not a path.
*/

import {
  BRIDGE_LOGIN_CONSENT,
  CONNECT_CONSENT_TEXT_VERSION,
  CONSENT_LEARN_MORE,
  CONTRIBUTION_CONSENT,
  QUOTE_CONSENT,
  ROUTE_CONSENT,
  SHARE_WITH_AGENT_CONSENT,
  connectConsentEntries,
  type ConsentLearnMore,
} from "./consent";
import {
  BRIDGE_LOGIN_CONSENT_KO,
  CONTRIBUTION_CONSENT_KO,
  QUOTE_CONSENT_KO,
  ROUTE_CONSENT_KO,
  SHARE_WITH_AGENT_CONSENT_KO,
} from "./consent-ko";

export const CONNECT_LOCALES = ["en", "ko"] as const;
export type ConnectLocale = (typeof CONNECT_LOCALES)[number];
export const DEFAULT_CONNECT_LOCALE: ConnectLocale = "en";

/** Anything but exactly "ko" is English; a request value is never trusted further than this. */
export function parseConnectLocale(value: unknown): ConnectLocale {
  const first = Array.isArray(value) ? value[0] : value;
  return first === "ko" ? "ko" : DEFAULT_CONNECT_LOCALE;
}

/**
 * Recorded on a ConsentRecord as the text the person was shown. English is unchanged (`connect-consent-v3`); the Korean
 * text is a different string with its own version, so a record never claims English wording for a Korean screen.
 */
export function consentTextVersionFor(locale: ConnectLocale): string {
  return locale === "ko" ? `${CONNECT_CONSENT_TEXT_VERSION}.ko-1` : CONNECT_CONSENT_TEXT_VERSION;
}

const KO_GROUPS = {
  BRIDGE_LOGIN_CONSENT: BRIDGE_LOGIN_CONSENT_KO,
  QUOTE_CONSENT: QUOTE_CONSENT_KO,
  ROUTE_CONSENT: ROUTE_CONSENT_KO,
  SHARE_WITH_AGENT_CONSENT: SHARE_WITH_AGENT_CONSENT_KO,
  CONTRIBUTION_CONSENT: CONTRIBUTION_CONSENT_KO,
} as const;
const EN_GROUPS = {
  BRIDGE_LOGIN_CONSENT,
  QUOTE_CONSENT,
  ROUTE_CONSENT,
  SHARE_WITH_AGENT_CONSENT,
  CONTRIBUTION_CONSENT,
} as const;

/** Every sentence of a locale with its dotted id, the device label filled with the same neutral name consent.ts uses. */
export function connectConsentEntriesFor(locale: ConnectLocale): readonly (readonly [string, string])[] {
  if (locale === "en") return connectConsentEntries();
  const out: (readonly [string, string])[] = [];
  const walk = (path: string, value: unknown): void => {
    if (typeof value === "string") out.push([path, value]);
    else if (typeof value === "function") out.push([path, (value as (label: string) => string)("Desk Laptop")]);
    else if (value && typeof value === "object") for (const [key, child] of Object.entries(value)) walk(`${path}.${key}`, child);
  };
  for (const [name, group] of Object.entries(KO_GROUPS)) walk(name, group);
  return out;
}

function lookup(groups: typeof EN_GROUPS | typeof KO_GROUPS, id: string): unknown {
  const [root, ...rest] = id.split(".");
  let node: unknown = (groups as Record<string, unknown>)[root ?? ""];
  for (const key of rest) {
    if (!node || typeof node !== "object") return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

/**
 * The sentence for an id in a locale. Throws for an id that names no fixed sentence, so a screen cannot ship a sentence that
 * is not in the reviewed table. `label` fills the one slot (the device name); it is shown in quotes and never trusted.
 */
export function consentSentence(locale: ConnectLocale, id: string, label?: string): string {
  const node = lookup(locale === "ko" ? KO_GROUPS : EN_GROUPS, id);
  if (typeof node === "function") return (node as (value: string) => string)(label ?? "");
  if (typeof node === "string") return node;
  throw new Error(`no consent sentence "${id}"`);
}

/** The "read more" link labels in Korean; the hrefs are the English constants (the pages are the same pages). */
const LEARN_MORE_LABEL_KO: Readonly<Record<ConsentLearnMore["href"], string>> = {
  "/subprocessors": "하위 처리자",
  "/privacy": "개인정보 처리방침",
  "/policy/TAVONEL_PROCESSING_ADDENDUM_2026-09-30.md": "처리 부속서",
};

export function consentLearnMore(locale: ConnectLocale, id: string): readonly ConsentLearnMore[] {
  const links = CONSENT_LEARN_MORE[id] ?? [];
  return locale === "ko" ? links.map((link) => ({ href: link.href, label: LEARN_MORE_LABEL_KO[link.href] })) : links;
}
