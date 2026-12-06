import { CONNECT_LOCALES, consentTextVersionFor } from "./consent-locale";

/*
  The consent text versions the server accepts: exactly the ones a screen can record, one per language, taken from the screen's own table
  (consent-locale.ts, consentTextVersionFor). A screen in another language shows another text, so its record carries a version of its own
  and never claims English wording. The server keeps no second list that can drift from the screen (CN-INT S1: the earlier stand-alone
  suffix table is gone). Nothing else is accepted: not another release, not an empty or unknown suffix, not another case.
*/
export const ACCEPTED_CONSENT_TEXT_VERSIONS: readonly string[] = CONNECT_LOCALES.map(consentTextVersionFor);

export const isAcceptedConsentTextVersion = (value: unknown): value is string => typeof value === "string" && ACCEPTED_CONSENT_TEXT_VERSIONS.includes(value);
