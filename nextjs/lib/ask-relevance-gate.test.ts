import { describe, expect, it } from "vitest";

import { OFF_TOPIC_REASON, questionSupportedByEvidence } from "./ask-relevance-gate";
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
});
