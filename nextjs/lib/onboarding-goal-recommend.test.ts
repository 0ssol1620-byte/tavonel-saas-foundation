import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentToolFor } from "./agent-mcp-registry";
import {
  FALLBACK_TEMPLATE, MAX_DOCUMENT_TYPES, MAX_GOAL_CHARS, ONBOARDING_FLAG, WORLD_TEMPLATES,
  recommendOnboarding, type OnboardingJudge,
} from "./onboarding-goal-recommend";
import { SOLUTION_PROOF_PICKS } from "./solution-proof-picks";

const on = { [ONBOARDING_FLAG]: "true" };
const vague = { goal: "Help us get started." };
const judgeSaying = (probabilities: Record<string, unknown>, facts: Partial<OnboardingJudge> = {}) => {
  const judge = vi.fn<OnboardingJudge["judge"]>(async () => ({ ok: true, probabilities }));
  return { private: false, sensitive: false, ...facts, judge };
};

let logged: string[];
beforeEach(() => {
  logged = [];
  vi.spyOn(console, "info").mockImplementation((line: string) => { logged.push(line); });
});
afterEach(() => { vi.restoreAllMocks(); });

describe("J12 onboarding recommender", () => {
  it("has one template per solution page", () => {
    expect(Object.keys(WORLD_TEMPLATES).sort()).toEqual(Object.keys(SOLUTION_PROOF_PICKS).sort());
  });

  it.each([
    [{ goal: "Extract text from scanned invoices" }, "document-intelligence"],
    [{ goal: "Build an ontology of suppliers and their relationships" }, "knowledge-graph"],
    [{ goal: "A chatbot that answers with citations" }, "source-grounded-assistants"],
    [{ goal: "Approval and audit of every revision" }, "knowledge-operations"],
    [{ goal: "Reuse one knowledge base for RAG" }, "ai-ready-knowledge"],
    [{ goal: "사내 규정 개정 승인을 관리하고 싶어요" }, "knowledge-operations"],
    [{ goal: "Get started", documentTypes: ["scanned PDFs", "forms"] }, "document-intelligence"],
  ])("recommends from %j", async (input, templateId) => {
    const judge = judgeSaying({ "knowledge-graph": 1 });
    expect(await recommendOnboarding(input, { env: on, judge })).toMatchObject({
      status: "RECOMMENDED", advisoryOnly: true, decidedBy: "keywords", templateId,
      guidePath: `/solutions/${templateId}`, modelStage: "NOT_NEEDED",
      checklist: WORLD_TEMPLATES[templateId as keyof typeof WORLD_TEMPLATES].checklist,
    });
    expect(judge.judge).not.toHaveBeenCalled();
  });

  it("does not match a keyword inside another word", async () => {
    expect(await recommendOnboarding({ goal: "storage and formation information" }, { env: on }))
      .toMatchObject({ status: "FALLBACK" });
  });

  it.each([
    ["nothing matches", vague],
    ["two templates tie", { goal: "scanned graph" }],
  ])("falls back when %s", async (_name, input) => {
    expect(await recommendOnboarding(input, { env: on })).toMatchObject({
      status: "FALLBACK", decidedBy: "fallback", templateId: FALLBACK_TEMPLATE, modelStage: "NOT_CONFIGURED",
    });
  });

  it("asks an admitted judge only when keywords cannot decide", async () => {
    const judge = judgeSaying({ "knowledge-graph": 0.9, "knowledge-operations": 0.1 });
    expect(await recommendOnboarding(vague, { env: on, judge })).toMatchObject({
      status: "RECOMMENDED", decidedBy: "judge", templateId: "knowledge-graph", modelStage: "ANSWERED",
    });
  });

  it.each([{ private: true }, { sensitive: true }, { private: undefined }, { sensitive: undefined }])(
    "does not call a judge that is not admitted: %j", async (facts) => {
      const judge = judgeSaying({ "knowledge-graph": 1 }, facts);
      expect(await recommendOnboarding(vague, { env: on, judge })).toMatchObject({ status: "FALLBACK", modelStage: "NOT_ADMITTED" });
      expect(judge.judge).not.toHaveBeenCalled();
    });

  it.each([
    [{ "knowledge-graph": 0.5 }],
    [{ "knowledge-graph": 0.65, "knowledge-operations": 0.6 }],
    [{ "delete-workspace": 1 }],
    [{ "knowledge-graph": Number.NaN }],
    [{ "knowledge-graph": "1" }],
    [{}],
  ])("falls back on a weak or malformed answer: %j", async (probabilities) => {
    expect(await recommendOnboarding(vague, { env: on, judge: judgeSaying(probabilities) }))
      .toMatchObject({ status: "FALLBACK", templateId: FALLBACK_TEMPLATE, modelStage: "ABSTAINED" });
  });

  it.each<[string, OnboardingJudge["judge"], string]>([
    ["refuses", async () => ({ ok: false }), "REFUSED"],
    ["throws", async () => { throw new Error("boom"); }, "FAILED"],
    ["hangs", () => new Promise(() => {}), "FAILED"],
  ])("falls back when the judge %s", async (_name, judge, modelStage) => {
    const result = await recommendOnboarding(vague, { env: on, judge: { private: false, sensitive: false, timeoutMs: 5, judge } });
    expect(result).toMatchObject({ status: "FALLBACK", modelStage });
  });

  it.each([
    undefined, null, "goal", [], {}, { goal: "" }, { goal: "   " }, { goal: 1 },
    { goal: "x".repeat(MAX_GOAL_CHARS + 1) }, { goal: "a\u0000b" },
    { goal: "ok", documentTypes: "pdf" }, { goal: "ok", documentTypes: [""] }, { goal: "ok", documentTypes: ["x".repeat(61)] },
    { goal: "ok", documentTypes: Array(MAX_DOCUMENT_TYPES + 1).fill("pdf") },
    { goal: "ok", documentText: "raw contents" },
  ])("rejects invalid input %j", async (input) => {
    expect(await recommendOnboarding(input, { env: on })).toEqual({ status: "INVALID_INPUT" });
    expect(logged).toEqual([]);
  });

  it.each([{}, { [ONBOARDING_FLAG]: "1" }, { [ONBOARDING_FLAG]: "TRUE" }])("does nothing with the flag at %j", async (env) => {
    const judge = judgeSaying({ "knowledge-graph": 1 });
    expect(await recommendOnboarding(vague, { env, judge })).toEqual({ status: "DISABLED" });
    expect(judge.judge).not.toHaveBeenCalled();
    expect(logged).toEqual([]);
  });

  it("never logs the goal or document types", async () => {
    await recommendOnboarding({ goal: "Acme secret scan", documentTypes: ["Zephyr memo"] }, { env: on });
    expect(logged).toHaveLength(1);
    expect(logged[0]).not.toMatch(/Acme|Zephyr/);
  });

  it("is an agent tool only with the flag on, and read-only", async () => {
    const workspaceKey = "11111111-1111-4111-8111-111111111111";
    expect(agentToolFor("recommend_world_template", workspaceKey, {})).toBeNull();
    const tool = agentToolFor("recommend_world_template", workspaceKey, on);
    expect(tool).toMatchObject({ mode: "read", scope: "agent:read", annotations: { readOnlyHint: true, destructiveHint: false } });
    vi.stubEnv(ONBOARDING_FLAG, "true");
    try {
      const context = {} as Parameters<NonNullable<typeof tool>["handler"]>[0];
      expect(await tool!.handler(context, { goal: "Approve each revision" }))
        .toMatchObject({ ok: true, output: { templateId: "knowledge-operations" } });
      expect(await tool!.handler(context, { goal: "" })).toMatchObject({ ok: false });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
