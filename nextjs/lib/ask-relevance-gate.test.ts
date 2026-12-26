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

  it("judges Korean evidence by word stems, and abstains off topic", () => {
    const evidence = [{ text: "회사는 2001년에 설립되었다. 환불 정책은 구매 후 30일이다." }];
    expect(questionSupportedByEvidence("회사는 언제 설립되었나요?", evidence)).toBe(true);
    expect(questionSupportedByEvidence("초콜릿 케이크 굽는 방법 알려줘", evidence)).toBe(false);
  });
});
