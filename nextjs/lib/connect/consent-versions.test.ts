import { describe, expect, it } from "vitest";
import { parseConsents } from "../ingest-plans";
import { parseEnvelope, type EnvelopeInput } from "../source-grants";
import { CONNECT_CONSENT_TEXT_VERSION } from "./consent";
import { ACCEPTED_CONSENT_TEXT_VERSIONS, CONSENT_TEXT_LOCALE_SUFFIXES, isAcceptedConsentTextVersion } from "./consent-versions";

/*
  WO-CN-05 review r2 (S1): the current text version and the same version with one exact locale suffix are accepted, by the grant, by the plan consents
  and by the quote check; everything else is refused. Every string is built from the imported constant, never typed.
*/

const V = CONNECT_CONSENT_TEXT_VERSION;
const NOW = new Date("2026-12-06T12:00:00.000Z");
const envelope = (consentTextVersion: unknown): EnvelopeInput => ({
  actions: ["list_metadata", "upload_for_processing"], roots: ["root_1"], excludeProfiles: [], maxFiles: 10, maxTotalBytes: 1000, maxCredits: 10, maxCreditsPerPlan: 10,
  validUntil: "2026-12-20T12:00:00.000Z", routePolicy: "cloud_allowed", shareWithAgent: "aggregates", autoApprovePlans: false, consentTextVersion,
});

describe("the accepted consent text versions", () => {
  it("are the constant and the constant with each listed suffix, in one list", () => {
    expect(ACCEPTED_CONSENT_TEXT_VERSIONS).toEqual([V, ...CONSENT_TEXT_LOCALE_SUFFIXES.map((s) => `${V}${s}`)]);
    expect(CONSENT_TEXT_LOCALE_SUFFIXES).toContain(".ko-1");
    expect(isAcceptedConsentTextVersion(V)).toBe(true);
    expect(isAcceptedConsentTextVersion(`${V}.ko-1`)).toBe(true);
  });

  it("refuse an unknown suffix, an empty one, another case, another release, a suffix on another release and anything that is not a string", () => {
    const base = V.replace(/\d+$/, "");
    const release = Number(V.slice(base.length));
    const refused: unknown[] = [
      `${V}.xx-1`, `${V}.`, `${V}.ko`, `${V}.ko-2`, `${V}.ko-10`, `${V}.ko-1.1`, `${V}.ko-1x`, `${V}ko-1`, `${V}-ko-1`, `${V} `, ` ${V}`, `${V}.KO-1`, `${V}.Ko-1`,
      V.toUpperCase(), `${base}${release - 1}`, `${base}${release - 1}.ko-1`, `${base}${release + 1}`, `${base}${release}.9-9`, `${base}${release}9`, "", "v4", undefined, null, 4, {},
    ];
    for (const value of refused) expect(isAcceptedConsentTextVersion(value), String(value)).toBe(false);
  });

  it("the grant keeps the version the person saw, in every record it writes", () => {
    for (const version of ACCEPTED_CONSENT_TEXT_VERSIONS) {
      const parsed = parseEnvelope({ ...envelope(version), shareWithAgent: "names", shareConsent: true }, false, NOW);
      expect(parsed, version).not.toBeNull();
      expect(parsed!.consent.textVersion).toBe(version);
      expect((parsed!.consent.records as Array<{ textVersion: string }>).map((r) => r.textVersion)).toEqual([version, version]);
    }
    expect(parseEnvelope(envelope(`${V}.xx-1`), false, NOW)).toBeNull();
    expect(parseEnvelope(envelope(V.toUpperCase()), false, NOW)).toBeNull();
  });

  it("the plan consents accept the listed versions and no other", () => {
    for (const version of ACCEPTED_CONSENT_TEXT_VERSIONS) {
      expect(parseConsents({ textVersion: version, cloud_native: true, cloud_ocr: false, local_only_items: false }), version).not.toBeNull();
    }
    for (const version of [`${V}.xx-1`, `${V}.`, "", `${V}.KO-1`]) {
      expect(parseConsents({ textVersion: version, cloud_native: true, cloud_ocr: false, local_only_items: false }), version).toBeNull();
    }
  });
});
