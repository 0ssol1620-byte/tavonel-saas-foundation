import { describe, expect, it } from "vitest";

import { CONNECT_CONSENT_TEXT_VERSION, CONSENT_LEARN_MORE, connectConsentEntries } from "./consent";
import { CONSENT_FACTS } from "./consent-facts";
import {
  CONNECT_LOCALES,
  connectConsentEntriesFor,
  consentLearnMore,
  consentSentence,
  consentTextVersionFor,
  parseConnectLocale,
} from "./consent-locale";

/*
  WO-CN-00B, tier A. The Korean sentences are a translation of the English table and nothing else: same ids, no extra
  sentence, the same proper nouns, addresses and quoted slot. The English source sits beside each Korean sentence in
  receipts/WO-CN-12A/NOTES.md (generated, not typed).
*/

const en = connectConsentEntriesFor("en");
const ko = connectConsentEntriesFor("ko");
const ids = (entries: readonly (readonly [string, string])[]) => entries.map(([id]) => id);

describe("consent locale: the sets are the same set", () => {
  it("English is unchanged and Korean has exactly the same ids in the same order", () => {
    expect(en).toEqual(connectConsentEntries());
    expect(ids(ko)).toEqual(ids(en));
    expect(new Set(ids(ko)).size).toBe(ids(ko).length);
    expect(ko.length).toBeGreaterThanOrEqual(55);
  });

  it("every id keeps the fact binding the English sentence has (no second table, no unbound Korean sentence)", () => {
    for (const [id] of ko) expect(CONSENT_FACTS[id], id).toBeDefined();
    expect(Object.keys(CONSENT_FACTS).filter((id) => !ids(ko).includes(id))).toEqual([]);
  });

  it("the read-more links have the same targets in both locales and a Korean label for each", () => {
    for (const id of Object.keys(CONSENT_LEARN_MORE)) {
      const english = consentLearnMore("en", id);
      const korean = consentLearnMore("ko", id);
      expect(korean.map((link) => link.href)).toEqual(english.map((link) => link.href));
      for (const link of korean) expect(link.label).toMatch(/[가-힣]/);
    }
    expect(consentLearnMore("ko", "BRIDGE_LOGIN_CONSENT.canDo")).toEqual([]);
  });
});

describe("consent locale: the translation adds nothing", () => {
  const byId = new Map(en);

  it("every Korean sentence is Korean and carries no digit (a figure is filled from the quote or the grant, never typed)", () => {
    for (const [id, sentence] of ko) {
      expect(sentence, id).toMatch(/[가-힣]/);
      expect(sentence, id).not.toMatch(/[0-9]/);
      expect(sentence, id).not.toMatch(/[０-９]/);
    }
  });

  it("the only Latin words are product, provider and address names the English sentence also has (no invented plan or vendor name)", () => {
    const latin = (text: string) => new Set(text.match(/[A-Za-z][A-Za-z.]*(?:\/[A-Za-z]+)?/g) ?? []);
    const allowed = new Set(["AI", "GPU", "OCR", "World", "TAVONEL", "Mistral", "Cloudflare", "Workers", "Google", "Cloud", "tavonel.com/subprocessors", "Desk", "Laptop"]);
    for (const [id, sentence] of ko) {
      const english = byId.get(id)!;
      for (const word of latin(sentence)) {
        expect(allowed.has(word), `${id}: ${word}`).toBe(true);
        expect(english.includes(word.replace(/\.$/, "")) || word === "World" || word === "AI", `${id}: ${word} is not in the English sentence`).toBe(true);
      }
    }
  });

  it("every provider and address the English sentence names is named in the Korean one", () => {
    for (const [id, english] of en) {
      const korean = consentSentence("ko", id, "Desk Laptop");
      for (const name of ["Mistral AI", "Cloudflare Workers AI", "Cloudflare", "Google Cloud", "tavonel.com/subprocessors", "TAVONEL"]) {
        if (english.includes(name)) expect(korean, `${id}: ${name}`).toContain(name);
      }
      // the sentence about the Seoul check keeps its place name; the region sentence keeps its claim that the region is not fixed
      if (english.includes("Seoul")) expect(korean).toContain("서울");
    }
  });

  it("the device label stays in quotes and is passed through untouched", () => {
    const label = "<img src=x onerror=alert(1)> 'x' \"y\"";
    expect(consentSentence("ko", "BRIDGE_LOGIN_CONSENT.device", label)).toContain(`“${label}”`);
    expect(consentSentence("en", "BRIDGE_LOGIN_CONSENT.device", label)).toContain(`“${label}”`);
  });

  it("a sentence that exists in neither table is refused, in both locales", () => {
    for (const locale of CONNECT_LOCALES) {
      expect(() => consentSentence(locale, "ROUTE_CONSENT.cloud.invented")).toThrow(/no consent sentence/);
      expect(() => consentSentence(locale, "NOT_A_GROUP.x")).toThrow(/no consent sentence/);
      expect(() => consentSentence(locale, "ROUTE_CONSENT")).toThrow(/no consent sentence/);
    }
  });

  it("the claims that must not soften keep their negations (absolute-silence and no-training lines are not weakened)", () => {
    expect(consentSentence("ko", "ROUTE_CONSENT.cloud.training")).toContain("않습니다");
    expect(consentSentence("ko", "ROUTE_CONSENT.cloud.region")).toContain("한국 밖");
    expect(consentSentence("ko", "ROUTE_CONSENT.approve.person")).toContain("어시스턴트는 승인할 수 없습니다");
    expect(consentSentence("ko", "QUOTE_CONSENT.noContent")).toContain("파일 내용이 전혀 포함되지 않습니다");
    expect(consentSentence("ko", "ROUTE_CONSENT.local_only.aiApp")).toContain("자체 제공업체에 보낼 수 있습니다");
    expect(consentSentence("ko", "SHARE_WITH_AGENT_CONSENT.names")).toContain("AI 제공업체는 그 이름을");
    expect(consentSentence("ko", "SHARE_WITH_AGENT_CONSENT.redacted_content")).toContain("AI 제공업체는 각 발췌문을");
  });
});

describe("consent locale: selection and version", () => {
  it("anything but exactly ko is English", () => {
    expect(parseConnectLocale("ko")).toBe("ko");
    expect(parseConnectLocale(["ko", "en"])).toBe("ko");
    for (const value of [undefined, "", "KO", "ko-KR", "en", "../ko", 1, null, ["en", "ko"]]) expect(parseConnectLocale(value)).toBe("en");
  });

  it("the Korean text has its own recorded version and the English version is not touched", () => {
    expect(consentTextVersionFor("en")).toBe(CONNECT_CONSENT_TEXT_VERSION);
    expect(consentTextVersionFor("en")).toBe("connect-consent-v6");
    expect(consentTextVersionFor("ko")).not.toBe(consentTextVersionFor("en"));
    expect(consentTextVersionFor("ko").startsWith("connect-consent-v6")).toBe(true);
  });
});
