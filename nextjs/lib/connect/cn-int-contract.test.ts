import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseConsents } from "../ingest-plans";
import { parseEnvelope, type EnvelopeInput } from "../source-grants";
import { buildDeviceApproveDecision } from "./approval";
import { CONNECT_LOCALES, consentTextVersionFor } from "./consent-locale";
import { ACCEPTED_CONSENT_TEXT_VERSIONS } from "./consent-versions";
import { SHARE_WITH_AGENT_LEVELS } from "./contracts";
import { FIXTURE_DEVICE_CODES, createFixturePort } from "./ui-fixture";

/*
  CN-INT S1 and S2 (reviews CN-12A r2 and CN-05/06 r3): what the screen produces must be what the server accepts, in both languages.
  The screen's own text-version table (consentTextVersionFor) is the one list; the server does not keep a second copy that can drift.
*/

const NOW = new Date("2026-12-06T12:00:00.000Z");
const ENVELOPE = { maxFiles: 10, maxTotalBytes: 1000, maxCredits: 10, maxCreditsPerPlan: 10, validUntil: "2026-12-20T12:00:00.000Z" };
const server = (d: { shareWithAgent: string; routePolicy: string; textVersion: string; shareConsent?: boolean }): EnvelopeInput => ({
  actions: ["list_metadata", "upload_for_processing"], roots: ["root_1"], excludeProfiles: [], maxFiles: 10, maxTotalBytes: 1000, maxCredits: 10, maxCreditsPerPlan: 10,
  validUntil: "2026-12-20T12:00:00.000Z", routePolicy: d.routePolicy, shareWithAgent: d.shareWithAgent, autoApprovePlans: false,
  consentTextVersion: d.textVersion, ...(d.shareConsent === undefined ? {} : { shareConsent: d.shareConsent }),
});

describe("S1: one list of consent text versions", () => {
  it("the server accepts exactly what the screen can send, one entry per language", () => {
    expect([...ACCEPTED_CONSENT_TEXT_VERSIONS]).toEqual(CONNECT_LOCALES.map(consentTextVersionFor));
  });

  it("the server module keeps no locale suffix of its own", () => {
    const source = readFileSync(new URL("./consent-versions.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(source).toContain('from "./consent-locale"');
    expect(source).not.toMatch(/\.ko-\d/);
  });

  it("every version a screen records is accepted by the grant and by the plan consents", () => {
    for (const locale of CONNECT_LOCALES) {
      const textVersion = consentTextVersionFor(locale);
      expect(parseEnvelope(server({ shareWithAgent: "aggregates", routePolicy: "cloud_allowed", textVersion }), false, NOW), locale).not.toBeNull();
      expect(parseConsents({ textVersion, cloud_native: true, cloud_ocr: false, local_only_items: false }), locale).not.toBeNull();
    }
  });
});

describe("S2: the person's separate yes to a wider sharing level travels with the decision", () => {
  const input = { envelope: ENVELOPE, routePolicy: "cloud_allowed" as const };

  it("is true exactly when the chosen level is more than counts, never constant", () => {
    for (const locale of CONNECT_LOCALES) {
      for (const share of SHARE_WITH_AGENT_LEVELS) {
        const d = buildDeviceApproveDecision({ ...input, share, locale });
        expect(d.shareWithAgent).toBe(share);
        expect(d.shareConsent, `${locale} ${share}`).toBe(share !== "aggregates");
        expect(d.textVersion).toBe(consentTextVersionFor(locale));
        // what the server does with it
        expect(parseEnvelope(server(d), false, NOW), `${locale} ${share}`).not.toBeNull();
      }
    }
  });

  it("the server refuses the same decision without the field, so a dropped field fails closed", () => {
    for (const share of SHARE_WITH_AGENT_LEVELS.filter((l) => l !== "aggregates")) {
      const d = buildDeviceApproveDecision({ ...input, share, locale: "ko" });
      expect(parseEnvelope(server({ ...d, shareConsent: undefined }), false, NOW), share).toBeNull();
      expect(parseEnvelope(server({ ...d, shareConsent: false }), false, NOW), share).toBeNull();
    }
  });

  it("the sample port refuses a wider level whose yes is missing (it mirrors the server)", async () => {
    const port = createFixturePort();
    const d = buildDeviceApproveDecision({ ...input, share: "names", locale: "en" });
    expect(await port.decideDevice(FIXTURE_DEVICE_CODES.ok, { ...d, shareConsent: false })).toEqual({ ok: false, code: "INPUT_INVALID" });
    expect((await port.decideDevice(FIXTURE_DEVICE_CODES.ok, d)).ok).toBe(true);
  });
});
