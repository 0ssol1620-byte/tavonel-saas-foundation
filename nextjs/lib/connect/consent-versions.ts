import { CONNECT_CONSENT_TEXT_VERSION } from "./consent";

/*
  WO-CN-05 review r2 (S1) — the consent text versions the server accepts: the current constant and the same version with one locale suffix.

  A screen in another language shows another text, so its record carries a version of its own and never claims English wording
  (branch codex/v34-cn-12a, lib/connect/consent-locale.ts, consentTextVersionFor: the Korean text is `${CONNECT_CONSENT_TEXT_VERSION}.ko-1`).
  That module is not on this branch yet; this is the ONE list the server checks against until it is, and CN-INT replaces it with an import of
  that module's locale table. Nothing else is accepted: not another release, not an empty or unknown suffix, not another case, not a suffix
  on another release.
*/
export const CONSENT_TEXT_LOCALE_SUFFIXES = [".ko-1"] as const;

export const ACCEPTED_CONSENT_TEXT_VERSIONS: readonly string[] = [
  CONNECT_CONSENT_TEXT_VERSION,
  ...CONSENT_TEXT_LOCALE_SUFFIXES.map((suffix) => `${CONNECT_CONSENT_TEXT_VERSION}${suffix}`),
];

export const isAcceptedConsentTextVersion = (value: unknown): value is string => typeof value === "string" && ACCEPTED_CONSENT_TEXT_VERSIONS.includes(value);
