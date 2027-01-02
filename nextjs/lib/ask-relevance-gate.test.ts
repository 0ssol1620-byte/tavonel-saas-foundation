import { describe, expect, it } from "vitest";

import { BGE_RERANKER_BASE_THRESHOLDS, OFF_TOPIC_REASON, questionSupportedByEvidence } from "./ask-relevance-gate";
import { buildContextPacket } from "./context-packet";
import { answerFromContextPacket, EXCERPT_ONLY_NOTICE, OFF_TOPIC_NOTICE } from "./grounded-ask";

// Ten filing regions, as the live E2E had: dense retrieval fills the packet whatever is asked.
const REGIONS = [
  "Total net revenues were $6,489 million in 2019 and $7,500 million in 2018.",
  "Property and equipment, net was $253 million at December 31, 2019.",
  "Our business may be affected by severe weather and other events around the world.",
  "The Company sells products through retailers and digital channels.",
  "Net income was $1,503 million for the year ended December 31, 2019.",
  "We had approximately 9,200 full-time employees.",
  "The agreement may be terminated on ninety days written notice.",
  "Operating cash flow was $1,831 million.",
  "Research and development expenses decreased during the year.",
  "Our common stock is listed on the Nasdaq Global Select Market.",
];

function ask(question: string, rerankerScore?: number) {
  const packet = buildContextPacket(
    REGIONS.map((text, index) => ({
      unitId: `u${index}`, text, claimIds: [], entityIds: [], sourceVersionId: "v1", evidenceIds: [`ev_${index}`],
      pageNumber1: 1, bbox1000: null, authority: "unclassified", rerankerScore,
    })),
    { worldId: "w", worldVersion: "s", retrievalProfile: "p", question },
  );
  return answerFromContextPacket(packet, { collectionId: "c", manifestDigest: "m", relevanceFloor: true });
}

describe("Ask relevance floor", () => {
  it.each([
    "How do I bake a chocolate cake?",
    "Who won the 2018 FIFA World Cup?",
  ])("abstains with a reason and no excerpts: %s", (question) => {
    for (const score of [undefined, 0.00004]) {
      const answer = ask(question, score);
      expect(answer).toMatchObject({ status: "abstained", reason: OFF_TOPIC_REASON, answer: "", citations: [] });
      expect(answer.notices).toContain(OFF_TOPIC_NOTICE);
    }
  });

  it("grounds a supported question, keeps its figure and says it is excerpts only", () => {
    const answer = ask("What were total net revenues in 2019?", 0.0009);
    expect(answer.status).toBe("grounded");
    expect(answer.answer).toContain("$6,489 million");
    expect(answer.notices).toContain(EXCERPT_ONLY_NOTICE);
  });

  it.each([
    "How many employees does the company have?",
    "Can the agreements be terminated?",
    "What was the FY2019 fixed asset turnover ratio?",
    "2019년 매출은 얼마인가요?",
    "What is this?",
  ])("does not refuse: %s", (question) => {
    expect(questionSupportedByEvidence(question, REGIONS.map((text) => ({ text })))).toBe(true);
  });

  it.each([
    ["what is the retention period", "Records are retained for seven years after the end of the contract."],
    ["When is renewal or termination?", "The contract renews yearly unless a party terminates it."],
  ])("counts another form of the same word: %s", (question, text) => {
    expect(questionSupportedByEvidence(question, [{ text }])).toBe(true);
  });

  it("admits a paraphrase the words cannot see when the reranker scores it strongly", () => {
    expect(ask("How profitable were operations?", 0.4).status).toBe("grounded");
  });

  // Launch QA 2026-12-28, over IAMGOLD's Q3 report: the company, the name, the title and "annual" are all there.
  const QUARTER = [
    "Renaud Adams, President and CEO of IAMGOLD, said the third quarter was a strong one.",
    "IAMGOLD Q3 2024 attributable gold production was 186,900 ounces.",
    "Annual production guidance is 720,000 to 820,000 ounces.",
    "Share-based compensation expense was $4.1 million in the quarter.",
    "The credit facility matures in 36 months.",
  ];
  const quarter = (question: string, rerankerScore?: number) => {
    const packet = buildContextPacket(
      QUARTER.map((text, index) => ({
        unitId: `q${index}`, text, claimIds: [], entityIds: [], sourceVersionId: "v1", evidenceIds: [`ev_${index}`],
        pageNumber1: 1, bbox1000: null, authority: "unclassified", rerankerScore,
      })),
      { worldId: "w", worldVersion: "s", retrievalProfile: "p", question },
    );
    return answerFromContextPacket(packet, { collectionId: "c", manifestDigest: "m", relevanceFloor: true });
  };

  it.each([
    "IAMGOLD CEO Renaud Adams's annual salary in 2024?",
    "What is Renaud Adams's compensation?",
    "What was the CEO's total remuneration in 2024?",
    "How much was Renaud Adams paid in 2024?",
    "How much does the CEO earn?",
    "What is Renaud Adams's net worth?",
    "IAMGOLD CEO 연봉은 얼마인가요?",
  ])("abstains on a pay figure the regions do not state, whatever the reranker says: %s", (question) => {
    for (const score of [undefined, 0.9]) {
      expect(quarter(question, score)).toMatchObject({ status: "abstained", reason: OFF_TOPIC_REASON, answer: "", citations: [] });
    }
  });

  it.each([
    ["What was IAMGOLD's Q3 2024 gold production?", "186,900"],
    ["What is the annual production guidance?", "720,000 to 820,000"],
    ["When does the credit facility mature, in how many months?", "36 months"],
    ["What was the share-based compensation expense?", "$4.1 million"],
    ["What did CEO Renaud Adams say about the third quarter?", "strong"],
  ])("still grounds: %s", (question, figure) => {
    const answer = quarter(question, 0.4);
    expect(answer.status).toBe("grounded");
    expect(answer.answer).toContain(figure);
  });

  it.each([
    ["What is Renaud Adams's annual salary?", "Summary compensation table: Renaud Adams, salary $900,000."],
    ["What was the CEO's compensation?", "The Chief Executive Officer received total remuneration of $2.1 million."],
    ["What were salaries and wages?", "Salaries and wages were $58 million."],
    ["대표이사 연봉은 얼마인가요?", "대표이사 보수는 연 5억 원이다."],
  ])("grounds pay that a region does state: %s", (question, text) => {
    expect(questionSupportedByEvidence(question, [{ text, rerankerScore: 0.4 }])).toBe(true);
  });

  it("judges Korean evidence by word stems, and abstains off topic", () => {
    const evidence = [{ text: "회사는 2001년에 설립되었다. 환불 정책은 구매 후 30일이다." }];
    expect(questionSupportedByEvidence("회사는 언제 설립되었나요?", evidence)).toBe(true);
    expect(questionSupportedByEvidence("초콜릿 케이크 굽는 방법 알려줘", evidence)).toBe(false);
  });

  // Live 2026-12-29, over Apple's 10-Q: each of these came back GROUNDED_ANSWER with ten citations.
  const APPLE = [
    "Apple Inc. Form 10-Q for the quarterly period ended December 27, 2025.",
    "I, Timothy D. Cook, Chief Executive Officer of Apple Inc., certify that I have reviewed this report. /s/ Tim Cook",
    "Total net sales were $143,756 million in the first quarter of fiscal 2026.",
    "As of December 27, 2025, the Company had total deferred revenue of $13.7 billion.",
    "The Company's basic and diluted earnings per share reflect the fare value of a base period.",
  ];
  const apple = (question: string, rerankerScore?: number) => {
    const packet = buildContextPacket(
      APPLE.map((text, index) => ({
        unitId: `a${index}`, text, claimIds: [], entityIds: [], sourceVersionId: "v1", evidenceIds: [`ev_${index}`],
        pageNumber1: 1, bbox1000: null, authority: "unclassified", rerankerScore,
      })),
      { worldId: "w", worldVersion: "s", retrievalProfile: "p", question },
    );
    return answerFromContextPacket(packet, { collectionId: "c", manifestDigest: "m", relevanceFloor: true });
  };

  it.each([
    "Apple의 2027 회계연도 1분기 예상 매출 가이던스와 CEO Tim Cook의 생년월일은?",
    "Apple CEO Tim Cook의 생일은 언제인가요?",
    "When was Tim Cook born?",
    "서울 지하철 기본요금은 얼마인가요?",
    "김철수의 생일은 언제야?",
    "Apple의 구내식당 점심 메뉴는 뭐야?",
    "초콜릿 케이크 굽는 방법 알려줘",
    "What is the subway fare in Seoul?",
  ])("abstains over an English filing: %s", (question) => {
    // Unscored (reranker down, or the excerpt fallback) and weakly scored: neither may ground it.
    // A Korean question does not get the same-language floor of 0.01 across languages.
    const weak = /[가-힣]/.test(question) ? 0.02 : 0.00004;
    for (const score of [undefined, weak]) {
      expect(apple(question, score)).toMatchObject({ status: "abstained", reason: OFF_TOPIC_REASON, answer: "", citations: [] });
    }
  });

  it.each([
    "Apple의 총 순매출은 얼마였나요?",
    "애플의 이연 수익은 얼마인가요?",
    "이 보고서 내용 요약해줘",
    "What were Apple's total net sales?",
  ])("still grounds over an English filing: %s", (question) => {
    expect(apple(question).status).toBe("grounded");
  });

  // Live 2026-12-29 on 58e122b: one bridged name was half of the question, at a score of 0.025.
  const PRODUCT = [
    "iPhone net sales increased during the first quarter of 2026 due to higher net sales of Pro models.",
    "Total net sales were $143,756 million. Deferred revenue is recognized based on the standalone price.",
    "The Company adopted new accounting guidance on revenue disclosures.",
    "Apple Inc. periodically introduces new products and services.",
  ];
  const supported = (question: string, rerankerScore?: number, texts = PRODUCT) =>
    questionSupportedByEvidence(question, texts.map((text) => ({ text, rerankerScore })));

  it.each([
    "아이폰 19 출시일은?",
    "애플 가이던스는?",
    "아이폰 19 색상은?",
    "Apple revenue guidance FY2027 Q1",
    "What is the iPhone 19 release date?",
  ])("abstains when only the name is supported: %s", (question) => {
    // The launch-date and guidance words are absent once the filing's generic "introduces" is.
    const texts = PRODUCT.slice(0, 3);
    for (const score of [undefined, 0.025]) {
      // English questions keep the same-language floor of 0.01, except for guidance and launch dates.
      expect(supported(question, score, texts)).toBe(false);
    }
  });

  it("abstains on a subway fare that shares only a common word with the filing", () => {
    for (const score of [undefined, 0.00004]) expect(supported("Seoul subway base fare", score)).toBe(false);
  });

  it("does not let the filing's own 'introduces' ground an iPhone launch date in Korean", () => {
    expect(supported("아이폰 19 출시일은?", 0.025)).toBe(false);
  });

  it.each([
    "Apple net sales",
    "iPhone net sales",
    "아이폰 매출",
    "아이폰 매출은 얼마야?",
    "애플 매출",
    "아이폰 판매 실적은?",
    "애플의 순매출은 얼마인가요?",
  ])("still grounds a supported product question: %s", (question) => {
    for (const score of [undefined, 0.025]) expect(supported(question, score)).toBe(true);
  });

  it.each([
    ["What is the revenue guidance for Q2?", "Our revenue outlook for the second quarter is $90 billion."],
    ["When is the launch date of the product?", "The product launched on March 3."],
  ])("grounds guidance or a launch date a region states: %s", (question, text) => {
    expect(supported(question, undefined, [text])).toBe(true);
  });

  it("trusts a confident reranker on a Korean wording the bridge does not list", () => {
    expect(apple("애플은 장사가 잘 되었나요?", 0.9).status).toBe("grounded");
  });
});

describe("reranker score thresholds", () => {
  const evidence = [{ text: "Total net sales increased.", rerankerScore: 0.2 }];

  it("defaults to the bge-reranker-base bars and takes another reranker's", () => {
    expect(BGE_RERANKER_BASE_THRESHOLDS).toEqual({ strong: 0.01, crossScript: 0.5 });
    expect(questionSupportedByEvidence("Who chairs the audit committee?", evidence)).toBe(true);
    expect(questionSupportedByEvidence("Who chairs the audit committee?", evidence, { strong: 0.3, crossScript: 0.5 })).toBe(false);
  });
});
