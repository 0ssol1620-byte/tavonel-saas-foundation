import { describe, expect, it } from "vitest";
import {
  assertSotaReaderConfig,
  formatSotaReaderContext,
  labelSotaReaderEvidence,
  orderSotaReaderEvidence,
  parseSotaReaderJson,
  runSotaReader,
  SOTA_READER_ESCALATION_BUDGET_TOKENS,
  SOTA_READER_ESCALATION_PACKED_BUDGET_TOKENS,
  SOTA_READER_ESCALATION_TOP1_THRESHOLD,
  SOTA_READER_FINALIZER_MAX_TOKENS,
  SOTA_READER_FINALIZER_SYSTEM_PROMPT,
  SOTA_READER_FINALIZER_TAIL_CHARS,
  SOTA_READER_MAX_TOKENS,
  SOTA_READER_MODEL,
  SOTA_READER_SYSTEM_PROMPT,
  sotaReaderActive,
  type SotaReaderChatRequest,
  type SotaReaderChatResponse,
  type SotaReaderConfig,
  type SotaReaderEvidenceUnit,
  type SotaReaderTargetedRequery,
  type SotaReaderTransport,
} from "./sota-reader";

const ENABLED: SotaReaderConfig = { enabled: true };

function chatResponse(
  payload: unknown,
  options: { content?: string | null; reasoning?: string | null; finishReason?: string | null } = {},
): SotaReaderChatResponse {
  return {
    choices: [{
      message: {
        content: options.content !== undefined ? options.content : JSON.stringify(payload),
        reasoning_content: options.reasoning ?? null,
      },
      finish_reason: options.finishReason ?? "stop",
    }],
  };
}

function queueTransport(responses: Array<SotaReaderChatResponse | Error>) {
  const requests: SotaReaderChatRequest[] = [];
  const chat: SotaReaderTransport = async (request) => {
    requests.push(request);
    const next = responses.shift();
    if (next === undefined) throw new Error("unexpected chat call");
    if (next instanceof Error) throw next;
    return next;
  };
  return { chat, requests };
}

const ANSWERED_E1 = {
  notes: ["[E1] the dated fact"],
  status: "answered",
  answer: "the answer",
  citations: ["E1"],
};

describe("SotaReaderConfig is default-OFF and fails closed", () => {
  it("accepts an empty object and a full documented config", () => {
    expect(assertSotaReaderConfig({})).toEqual({});
    const full = { enabled: true, escalation: false, escalationTop1Threshold: 0.5, model: "custom/reader" };
    expect(assertSotaReaderConfig(full)).toEqual(full);
  });

  it.each([
    ["a non-object", null],
    ["an array", []],
    ["an unknown key", { enabled: true, reader: true }],
    ["a non-boolean enabled", { enabled: "yes" }],
    ["a non-boolean escalation", { escalation: 1 }],
    ["a non-numeric threshold", { escalationTop1Threshold: "0.35" }],
    ["a NaN threshold", { escalationTop1Threshold: Number.NaN }],
    ["a negative threshold", { escalationTop1Threshold: -0.1 }],
    ["an empty model", { model: "  " }],
    ["a non-string model", { model: 7 }],
  ])("rejects %s", (_label, config) => {
    expect(() => assertSotaReaderConfig(config)).toThrow();
  });

  it("sotaReaderActive is true only for an explicit enabled: true", () => {
    expect(sotaReaderActive(undefined)).toBe(false);
    expect(sotaReaderActive(null)).toBe(false);
    expect(sotaReaderActive({})).toBe(false);
    expect(sotaReaderActive({ enabled: false })).toBe(false);
    expect(sotaReaderActive({ enabled: true })).toBe(true);
  });

  it("flag off (absent, {}, or enabled: false) makes no transport call", async () => {
    for (const config of [undefined, {}, { enabled: false }] as const) {
      const { chat, requests } = queueTransport([]);
      const result = await runSotaReader(
        { question: "What happened?", evidence: [{ id: "u1", text: "A fact" }], top1RerankScore: 0.9, config },
        { chat },
      );
      expect(result).toMatchObject({ ok: false, code: "SOTA_READER_DISABLED" });
      expect(requests).toHaveLength(0);
    }
  });

  it("an invalid enabled config fails closed with CONFIG_INVALID", async () => {
    const { chat, requests } = queueTransport([]);
    const result = await runSotaReader(
      {
        question: "What happened?",
        evidence: [{ id: "u1", text: "A fact" }],
        top1RerankScore: 0.9,
        config: { enabled: true, bogus: true } as unknown as SotaReaderConfig,
      },
      { chat },
    );
    expect(result).toMatchObject({ ok: false, code: "SOTA_READER_CONFIG_INVALID" });
    expect(requests).toHaveLength(0);
  });
});

describe("ordering, labels and the Chain-of-Note request", () => {
  const evidence: SotaReaderEvidenceUnit[] = [
    { id: "u-late", text: "second dated fact", validFrom: "2023-05-17" },
    { id: "u-undated-first", text: "undated fact one" },
    { id: "u-early", text: "first dated fact", validFrom: "2023-05-01" },
    { id: "u-undated-second", text: "undated fact two", validFrom: null },
  ];

  it("orders dated units oldest -> newest and keeps undated units in input order", () => {
    expect(orderSotaReaderEvidence(evidence).map((unit) => unit.id)).toEqual([
      "u-early", "u-late", "u-undated-first", "u-undated-second",
    ]);
    expect(orderSotaReaderEvidence(evidence).map((unit) => unit.text)).toHaveLength(4);
  });

  it("formats chronological evidence with E# labels and date tags", () => {
    const ordered = orderSotaReaderEvidence(evidence);
    expect(labelSotaReaderEvidence(ordered).map(({ label }) => label)).toEqual(["E1", "E2", "E3", "E4"]);
    const context = formatSotaReaderContext(ordered, "When did it happen?");
    expect(context).toContain("[E1] [Date: 2023-05-01] first dated fact");
    expect(context).toContain("[E2] [Date: 2023-05-17] second dated fact");
    expect(context).toContain("[E3] undated fact one");
    expect(context).toContain("[E4] undated fact two");
    expect(context.endsWith("\n\nQuestion: When did it happen?")).toBe(true);
    expect(context.indexOf("[E1]")).toBeLessThan(context.indexOf("[E4]"));
  });

  it("pass 1 sends explicit max_tokens=4096, reasoning_effort=none, JSON mode, temperature 0 and the Chain-of-Note prompt", async () => {
    const { chat, requests } = queueTransport([chatResponse(ANSWERED_E1)]);
    const result = await runSotaReader(
      { question: "When did it happen?", evidence, top1RerankScore: 0.8, config: ENABLED },
      { chat },
    );
    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.model).toBe(SOTA_READER_MODEL);
    expect(request.max_tokens).toBe(SOTA_READER_MAX_TOKENS);
    expect(SOTA_READER_MAX_TOKENS).toBe(4096);
    expect(request.reasoning_effort).toBe("none");
    expect(request.response_format).toEqual({ type: "json_object" });
    expect(request.temperature).toBe(0);
    expect(request.messages).toHaveLength(2);
    expect(request.messages[0]).toEqual({ role: "system", content: SOTA_READER_SYSTEM_PROMPT });
    expect(request.messages[0]!.content).toContain('"status": "answered" | "thin_evidence" | "abstain"');
    expect(request.messages[1]!.role).toBe("user");
    expect(request.messages[1]!.content).toContain("[E1] [Date: 2023-05-01] first dated fact");
    expect(request.messages[1]!.content).toContain("Question: When did it happen?");
  });

  it("complexQuery raises only the first pass's reasoning_effort to low", async () => {
    const { chat, requests } = queueTransport([chatResponse(ANSWERED_E1)]);
    const result = await runSotaReader(
      { question: "Compare both years", evidence, top1RerankScore: 0.8, complexQuery: true, config: ENABLED },
      { chat },
    );
    expect(requests[0]!.reasoning_effort).toBe("low");
    expect(result.ok && result.diagnostics.reasoningEffort).toBe("low");
  });

  it("returns parsed notes/status/answer and maps citations to grounded unit ids", async () => {
    const { chat } = queueTransport([chatResponse({
      notes: ["[E1] first dated fact"],
      status: "answered",
      answer: "2023-05-01",
      citations: ["e2", "E2", " E1 ", "E99", 7],
    })]);
    const result = await runSotaReader(
      { question: "When did it happen?", evidence, top1RerankScore: 0.8, config: ENABLED },
      { chat },
    );
    expect(result).toMatchObject({
      ok: true,
      status: "answered",
      answer: "2023-05-01",
      notes: ["[E1] first dated fact"],
      citations: ["E2", "E1"],
      citedUnitIds: ["u-late", "u-early"],
      diagnostics: { model: SOTA_READER_MODEL, maxTokens: 4096, reasoningEffort: "none", attempts: 1, droppedCitations: 2 },
    });
    expect(result.ok && result.evidence).toEqual([
      { label: "E1", id: "u-early", text: "first dated fact", validFrom: "2023-05-01" },
      { label: "E2", id: "u-late", text: "second dated fact", validFrom: "2023-05-17" },
      { label: "E3", id: "u-undated-first", text: "undated fact one", validFrom: null },
      { label: "E4", id: "u-undated-second", text: "undated fact two", validFrom: null },
    ]);
  });

  it("honours a configured model slug and reports it in diagnostics", async () => {
    const { chat, requests } = queueTransport([chatResponse(ANSWERED_E1)]);
    const result = await runSotaReader(
      { question: "What happened?", evidence, top1RerankScore: 0.8, config: { enabled: true, model: "custom/reader" } },
      { chat },
    );
    expect(requests[0]!.model).toBe("custom/reader");
    expect(result.ok && result.diagnostics.model).toBe("custom/reader");
  });
});

describe("truncation recovery (finish_reason=length with blank content)", () => {
  it("finalizes from the last 3000 characters of reasoning_content with a 512-token, effort-none call", async () => {
    const prefix = "OLD_PREFIX_";
    const droppedDraft = "Q".repeat(100);
    const tail = "T".repeat(SOTA_READER_FINALIZER_TAIL_CHARS);
    const reasoning = `${prefix}${droppedDraft}${tail}`;
    const { chat, requests } = queueTransport([
      chatResponse(null, { content: null, reasoning, finishReason: "length" }),
      chatResponse(ANSWERED_E1),
    ]);
    const result = await runSotaReader(
      { question: "What happened?", evidence: [{ id: "u1", text: "A fact" }], top1RerankScore: 0.8, config: ENABLED },
      { chat },
    );
    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(2);
    const finalizer = requests[1]!;
    expect(finalizer.model).toBe(SOTA_READER_MODEL);
    expect(finalizer.max_tokens).toBe(SOTA_READER_FINALIZER_MAX_TOKENS);
    expect(finalizer.max_tokens).toBe(512);
    expect(finalizer.reasoning_effort).toBe("none");
    expect(finalizer.response_format).toEqual({ type: "json_object" });
    expect(finalizer.temperature).toBe(0);
    expect(finalizer.messages[0]).toEqual({ role: "system", content: SOTA_READER_FINALIZER_SYSTEM_PROMPT });
    expect(finalizer.messages[1]!.content).toBe(`Question: What happened?\nDraft:\n${tail}`);
    expect(finalizer.messages[1]!.content).not.toContain(prefix);
    expect(finalizer.messages[1]!.content).not.toContain(droppedDraft);
    expect(result).toMatchObject({
      ok: true,
      status: "answered",
      citations: ["E1"],
      diagnostics: { truncated: true, truncationRecovery: "reasoning_finalizer", attempts: 2, reasoningEffort: "none" },
    });
  });

  it("without reasoning_content retries the same prompt at 4096 with reasoning_effort=none", async () => {
    const { chat, requests } = queueTransport([
      chatResponse(null, { content: "", reasoning: null, finishReason: "length" }),
      chatResponse(ANSWERED_E1),
    ]);
    const result = await runSotaReader(
      {
        question: "Compare both years",
        evidence: [{ id: "u1", text: "A fact" }],
        top1RerankScore: 0.8,
        complexQuery: true,
        config: ENABLED,
      },
      { chat },
    );
    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.reasoning_effort).toBe("low");
    expect(requests[1]).toEqual({ ...requests[0]!, reasoning_effort: "none", max_tokens: 4096 });
    expect(result).toMatchObject({
      ok: true,
      diagnostics: { truncated: true, truncationRecovery: "retry_no_reasoning", attempts: 2, reasoningEffort: "none" },
    });
  });

  it("does not recover when finish_reason=length still carries content", async () => {
    const { chat, requests } = queueTransport([
      chatResponse(ANSWERED_E1, { finishReason: "length" }),
    ]);
    const result = await runSotaReader(
      { question: "What happened?", evidence: [{ id: "u1", text: "A fact" }], top1RerankScore: 0.8, config: ENABLED },
      { chat },
    );
    expect(result.ok).toBe(true);
    expect(requests).toHaveLength(1);
    expect(result.ok && result.diagnostics).toMatchObject({ truncated: false, truncationRecovery: null, attempts: 1 });
  });

  it("a blank non-length response is an invalid output, not a truncation", async () => {
    const { chat, requests } = queueTransport([chatResponse(null, { content: "   ", finishReason: "stop" })]);
    const result = await runSotaReader(
      { question: "What happened?", evidence: [{ id: "u1", text: "A fact" }], top1RerankScore: 0.8, config: ENABLED },
      { chat },
    );
    expect(result).toMatchObject({ ok: false, code: "SOTA_READER_OUTPUT_INVALID" });
    expect(requests).toHaveLength(1);
  });
});

describe("output parsing and evidence-bound citations", () => {
  const evidence = [{ id: "u1", text: "A fact" }];

  it("parses fenced JSON and prose-wrapped JSON", () => {
    expect(parseSotaReaderJson("```json\n{\"status\":\"abstain\"}\n```")).toEqual({ status: "abstain" });
    expect(parseSotaReaderJson("Here is the result: {\"status\":\"thin_evidence\"} — done")).toEqual({ status: "thin_evidence" });
    expect(parseSotaReaderJson("not json")).toBeNull();
    expect(parseSotaReaderJson(null)).toBeNull();
  });

  it("accepts fenced JSON content", async () => {
    const { chat } = queueTransport([chatResponse(null, { content: `\`\`\`json\n${JSON.stringify(ANSWERED_E1)}\n\`\`\`` })]);
    const result = await runSotaReader(
      { question: "What happened?", evidence, top1RerankScore: 0.8, config: ENABLED },
      { chat },
    );
    expect(result).toMatchObject({ ok: true, status: "answered", answer: "the answer" });
  });

  it("abstain and thin_evidence are valid without citations", async () => {
    for (const status of ["abstain", "thin_evidence"] as const) {
      const { chat } = queueTransport([chatResponse({ status, answer: "not enough evidence", notes: [], citations: [] })]);
      const result = await runSotaReader(
        { question: "What happened?", evidence, top1RerankScore: 0.1, config: ENABLED },
        { chat },
      );
      expect(result).toMatchObject({ ok: true, status, citations: [], citedUnitIds: [] });
    }
  });

  it.each([
    ["non-JSON content", "not json at all", "SOTA_READER_OUTPUT_INVALID"],
    ["a JSON array", "[]", "SOTA_READER_OUTPUT_INVALID"],
    ["an unknown status", JSON.stringify({ status: "guess", answer: "x", citations: ["E1"] }), "SOTA_READER_OUTPUT_INVALID"],
    ["a missing answer", JSON.stringify({ status: "answered", citations: ["E1"] }), "SOTA_READER_OUTPUT_INVALID"],
    ["an answered empty answer", JSON.stringify({ status: "answered", answer: " ", citations: ["E1"] }), "SOTA_READER_OUTPUT_INVALID"],
    ["non-string notes", JSON.stringify({ status: "abstain", answer: "x", notes: [1] }), "SOTA_READER_OUTPUT_INVALID"],
    ["non-array citations", JSON.stringify({ status: "abstain", answer: "x", citations: "E1" }), "SOTA_READER_OUTPUT_INVALID"],
    ["answered with no citations", JSON.stringify({ status: "answered", answer: "x", citations: [] }), "SOTA_READER_CITATION_UNGROUNDED"],
    ["answered citing only unknown evidence", JSON.stringify({ status: "answered", answer: "x", citations: ["E9"] }), "SOTA_READER_CITATION_UNGROUNDED"],
  ])("rejects %s", async (_label, content, code) => {
    const { chat } = queueTransport([chatResponse(null, { content })]);
    const result = await runSotaReader(
      { question: "What happened?", evidence, top1RerankScore: 0.8, config: ENABLED },
      { chat },
    );
    expect(result).toMatchObject({ ok: false, code });
  });
});

describe("input validation and transport failures", () => {
  const evidence = [{ id: "u1", text: "A fact" }];

  it.each([
    ["an empty question", { question: "   ", evidence, top1RerankScore: 0.5, config: ENABLED }],
    ["an over-long question", { question: "x".repeat(501), evidence, top1RerankScore: 0.5, config: ENABLED }],
    ["a NaN score", { question: "What?", evidence, top1RerankScore: Number.NaN, config: ENABLED }],
    ["an infinite score", { question: "What?", evidence, top1RerankScore: Number.POSITIVE_INFINITY, config: ENABLED }],
    ["non-array evidence", { question: "What?", evidence: "nope" as unknown as SotaReaderEvidenceUnit[], top1RerankScore: 0.5, config: ENABLED }],
    ["an empty unit text", { question: "What?", evidence: [{ id: "u1", text: "  " }], top1RerankScore: 0.5, config: ENABLED }],
    ["a duplicate unit id", { question: "What?", evidence: [{ id: "u1", text: "a" }, { id: "u1", text: "b" }], top1RerankScore: 0.5, config: ENABLED }],
    ["a malformed validFrom", { question: "What?", evidence: [{ id: "u1", text: "a", validFrom: "2023-5-1" }], top1RerankScore: 0.5, config: ENABLED }],
  ])("rejects %s without a model call", async (_label, input) => {
    const { chat, requests } = queueTransport([]);
    const result = await runSotaReader(input, { chat });
    expect(result).toMatchObject({ ok: false, code: "SOTA_READER_INPUT_INVALID" });
    expect(requests).toHaveLength(0);
  });

  it("empty evidence fails closed without a model call", async () => {
    const { chat, requests } = queueTransport([]);
    const result = await runSotaReader(
      { question: "What happened?", evidence: [], top1RerankScore: 0.5, config: ENABLED },
      { chat },
    );
    expect(result).toMatchObject({ ok: false, code: "SOTA_READER_EVIDENCE_EMPTY" });
    expect(requests).toHaveLength(0);
  });

  it("a missing chat transport is an input error", async () => {
    const result = await runSotaReader(
      { question: "What happened?", evidence, top1RerankScore: 0.5, config: ENABLED },
      {} as never,
    );
    expect(result).toMatchObject({ ok: false, code: "SOTA_READER_INPUT_INVALID" });
  });

  it("transport throws map to TRANSPORT_FAILED; malformed response maps to RESPONSE_INVALID", async () => {
    const thrown = queueTransport([new Error("socket closed")]);
    expect(await runSotaReader(
      { question: "What happened?", evidence, top1RerankScore: 0.5, config: ENABLED },
      { chat: thrown.chat },
    )).toMatchObject({ ok: false, code: "SOTA_READER_TRANSPORT_FAILED" });

    for (const malformed of [{}, { choices: [] }, { choices: [{ message: null }] }] as SotaReaderChatResponse[]) {
      const { chat } = queueTransport([malformed]);
      expect(await runSotaReader(
        { question: "What happened?", evidence, top1RerankScore: 0.5, config: ENABLED },
        { chat },
      )).toMatchObject({ ok: false, code: "SOTA_READER_RESPONSE_INVALID" });
    }
  });
});

describe("selective abstention escalation", () => {
  const orderedEvidence: SotaReaderEvidenceUnit[] = [
    { id: "u-a", text: "clue alpha about the case", validFrom: "2023-01-01" },
    { id: "u-b", text: "clue beta about the case", validFrom: "2023-01-02" },
    { id: "u-c", text: "clue gamma about the case", validFrom: "2023-01-03" },
    { id: "u-d", text: "clue delta about the case", validFrom: "2023-01-04" },
    { id: "u-e", text: "clue epsilon about the case", validFrom: "2023-01-05" },
  ];
  const THIN = { notes: ["[E1] clue alpha"], status: "thin_evidence", answer: "a bridge fact is missing", citations: ["E1"] };

  function requeryStub(units: readonly SotaReaderEvidenceUnit[]) {
    const calls: Parameters<SotaReaderTargetedRequery>[0][] = [];
    const targetedRequery: SotaReaderTargetedRequery = async (input) => {
      calls.push(input);
      return units;
    };
    return { calls, targetedRequery };
  }

  it("thin_evidence with top1 >= 0.35 re-queries (seeds = first 3 chronological units, budget 400) and re-reads with priority medium", async () => {
    const extra: SotaReaderEvidenceUnit = { id: "u-extra", text: "extra bridge fact", validFrom: "2023-01-02" };
    const requery = requeryStub([extra]);
    const { chat, requests } = queueTransport([
      chatResponse(THIN),
      chatResponse({ notes: ["[E3] extra bridge"], status: "answered", answer: "full evidence answer", citations: ["E3"] }),
    ]);
    const result = await runSotaReader(
      { question: "What happened?", evidence: orderedEvidence, top1RerankScore: 0.35, config: ENABLED },
      { chat, targetedRequery: requery.targetedRequery },
    );
    expect(requery.calls).toEqual([{
      question: "What happened?",
      seedUnits: [orderedEvidence[0], orderedEvidence[1], orderedEvidence[2]],
      budgetTokens: SOTA_READER_ESCALATION_BUDGET_TOKENS,
    }]);
    expect(SOTA_READER_ESCALATION_BUDGET_TOKENS).toBe(400);
    expect(requery.calls[0]!.budgetTokens).toBe(400);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.reasoning_effort).toBe("medium");
    expect(requests[1]!.max_tokens).toBe(4096);
    expect(requests[1]!.messages[0]!.content).toBe(SOTA_READER_SYSTEM_PROMPT);
    const escalatedContext = requests[1]!.messages[1]!.content;
    expect(escalatedContext).toContain("[E1] [Date: 2023-01-01] clue alpha about the case");
    expect(escalatedContext).toContain("[E3] [Date: 2023-01-02] extra bridge fact");
    expect(escalatedContext).toContain("[E4] [Date: 2023-01-03] clue gamma about the case");
    expect(escalatedContext).toContain("[E6] [Date: 2023-01-05] clue epsilon about the case");
    expect(result).toMatchObject({
      ok: true,
      status: "answered",
      answer: "full evidence answer",
      citations: ["E3"],
      citedUnitIds: ["u-extra"],
      diagnostics: {
        reasoningEffort: "medium",
        attempts: 2,
        escalationEligible: true,
        escalationAttempted: true,
        requeryAddedUnits: 1,
        requeryFailed: false,
        escalated: true,
        escalationFallback: null,
        evidenceCount: 6,
      },
    });
    if (result.ok) {
      expect(result.evidence.map((unit) => [unit.label, unit.id])).toEqual([
        ["E1", "u-a"], ["E2", "u-b"], ["E3", "u-extra"], ["E4", "u-c"], ["E5", "u-d"], ["E6", "u-e"],
      ]);
    }
  });

  it("abstain with top1 >= 0.35 escalates too", async () => {
    const requery = requeryStub([{ id: "u-extra", text: "bridge fact", validFrom: "2023-01-06" }]);
    const { chat, requests } = queueTransport([
      chatResponse({ notes: [], status: "abstain", answer: "no evidence", citations: [] }),
      chatResponse({ notes: ["[E6] bridge"], status: "answered", answer: "now answered", citations: ["E6"] }),
    ]);
    const result = await runSotaReader(
      { question: "What happened?", evidence: orderedEvidence, top1RerankScore: 0.9, config: ENABLED },
      { chat, targetedRequery: requery.targetedRequery },
    );
    expect(requests).toHaveLength(2);
    expect(result).toMatchObject({ ok: true, status: "answered", answer: "now answered", citedUnitIds: ["u-extra"] });
  });

  it("does not escalate below the threshold, on answered, or when escalation is disabled", async () => {
    const low = queueTransport([chatResponse(THIN)]);
    const requeryLow = requeryStub([{ id: "u-extra", text: "bridge", validFrom: "2023-01-06" }]);
    const lowResult = await runSotaReader(
      { question: "What happened?", evidence: orderedEvidence, top1RerankScore: 0.34, config: ENABLED },
      { chat: low.chat, targetedRequery: requeryLow.targetedRequery },
    );
    expect(requeryLow.calls).toHaveLength(0);
    expect(low.requests).toHaveLength(1);
    expect(lowResult.ok && lowResult.diagnostics).toMatchObject({ escalationEligible: false, escalationAttempted: false, escalated: false });

    const answered = queueTransport([chatResponse(ANSWERED_E1)]);
    const requeryAnswered = requeryStub([{ id: "u-extra", text: "bridge", validFrom: "2023-01-06" }]);
    const answeredResult = await runSotaReader(
      { question: "What happened?", evidence: orderedEvidence, top1RerankScore: 0.99, config: ENABLED },
      { chat: answered.chat, targetedRequery: requeryAnswered.targetedRequery },
    );
    expect(requeryAnswered.calls).toHaveLength(0);
    expect(answeredResult.ok && answeredResult.diagnostics.escalationEligible).toBe(false);

    const disabled = queueTransport([chatResponse(THIN)]);
    const requeryDisabled = requeryStub([{ id: "u-extra", text: "bridge", validFrom: "2023-01-06" }]);
    const disabledResult = await runSotaReader(
      { question: "What happened?", evidence: orderedEvidence, top1RerankScore: 0.99, config: { enabled: true, escalation: false } },
      { chat: disabled.chat, targetedRequery: requeryDisabled.targetedRequery },
    );
    expect(requeryDisabled.calls).toHaveLength(0);
    expect(disabledResult.ok && disabledResult.diagnostics).toMatchObject({ escalationEligible: false, escalated: false });
  });

  it("without a targetedRequery dependency the gate is reported but no escalation runs", async () => {
    const { chat, requests } = queueTransport([chatResponse(THIN)]);
    const result = await runSotaReader(
      { question: "What happened?", evidence: orderedEvidence, top1RerankScore: 0.9, config: ENABLED },
      { chat },
    );
    expect(requests).toHaveLength(1);
    expect(result).toMatchObject({
      ok: true,
      status: "thin_evidence",
      diagnostics: { escalationEligible: true, escalationAttempted: false, escalated: false, requeryAddedUnits: 0 },
    });
  });

  it("honours an escalationTop1Threshold override", async () => {
    const requery = requeryStub([{ id: "u-extra", text: "bridge", validFrom: "2023-01-06" }]);
    const { chat, requests } = queueTransport([
      chatResponse(THIN),
      chatResponse({ notes: ["[E6] bridge"], status: "answered", answer: "escalated", citations: ["E6"] }),
    ]);
    const result = await runSotaReader(
      { question: "What happened?", evidence: orderedEvidence, top1RerankScore: 0.25, config: { enabled: true, escalationTop1Threshold: 0.2 } },
      { chat, targetedRequery: requery.targetedRequery },
    );
    expect(requery.calls).toHaveLength(1);
    expect(requests).toHaveLength(2);
    expect(result).toMatchObject({ ok: true, answer: "escalated" });
    expect(SOTA_READER_ESCALATION_TOP1_THRESHOLD).toBe(0.35);
  });

  it("returns the first answer when the requery is empty, throws, or only repeats existing ids", async () => {
    for (const scenario of ["empty", "throw", "duplicate"] as const) {
      const targetedRequery: SotaReaderTargetedRequery = async () => {
        if (scenario === "throw") throw new Error("requery unavailable");
        if (scenario === "duplicate") return [{ id: "u-a", text: "already present" }];
        return [];
      };
      const { chat, requests } = queueTransport([chatResponse(THIN)]);
      const result = await runSotaReader(
        { question: "What happened?", evidence: orderedEvidence, top1RerankScore: 0.8, config: ENABLED },
        { chat, targetedRequery },
      );
      expect(requests).toHaveLength(1);
      expect(result).toMatchObject({
        ok: true,
        status: "thin_evidence",
        answer: "a bridge fact is missing",
        diagnostics: {
          escalationAttempted: true,
          requeryAddedUnits: 0,
          requeryFailed: scenario === "throw",
          escalated: false,
          escalationFallback: null,
        },
      });
    }
  });

  it("skips extra units that do not fit the 1450-token packed budget and adds later smaller ones", async () => {
    const primary: SotaReaderEvidenceUnit[] = [
      { id: "p1", text: "alpha ".repeat(200), validFrom: "2023-01-01" },
      { id: "p2", text: "alpha ".repeat(200), validFrom: "2023-01-02" },
    ];
    const big: SotaReaderEvidenceUnit = { id: "big", text: "beta ".repeat(500), validFrom: "2023-01-03" };
    const small: SotaReaderEvidenceUnit = { id: "small", text: "small clue", validFrom: "2023-01-03" };
    const requery = requeryStub([big, small]);
    const { chat, requests } = queueTransport([
      chatResponse({ notes: [], status: "thin_evidence", answer: "missing", citations: ["E1"] }),
      chatResponse({ notes: ["[E3] small"], status: "answered", answer: "answered with small", citations: ["E3"] }),
    ]);
    const result = await runSotaReader(
      { question: "What happened?", evidence: primary, top1RerankScore: 0.8, config: ENABLED },
      { chat, targetedRequery: requery.targetedRequery },
    );
    expect(SOTA_READER_ESCALATION_PACKED_BUDGET_TOKENS).toBe(1450);
    expect(requests).toHaveLength(2);
    expect(result).toMatchObject({
      ok: true,
      status: "answered",
      citedUnitIds: ["small"],
      diagnostics: { requeryAddedUnits: 1, escalated: true, evidenceCount: 3 },
    });
    if (result.ok) expect(result.evidence.map((unit) => unit.id)).toEqual(["p1", "p2", "small"]);

    const onlyBig = requeryStub([big]);
    const single = queueTransport([chatResponse({ notes: [], status: "thin_evidence", answer: "missing", citations: ["E1"] })]);
    const skipped = await runSotaReader(
      { question: "What happened?", evidence: primary, top1RerankScore: 0.8, config: ENABLED },
      { chat: single.chat, targetedRequery: onlyBig.targetedRequery },
    );
    expect(single.requests).toHaveLength(1);
    expect(skipped.ok && skipped.diagnostics).toMatchObject({ requeryAddedUnits: 0, escalated: false });
  });

  it("falls back to the first answer when the escalated read fails", async () => {
    for (const [second, fallback] of [
      [new Error("provider timeout"), "SOTA_READER_TRANSPORT_FAILED"],
      [chatResponse(null, { content: "not json" }), "SOTA_READER_OUTPUT_INVALID"],
    ] as const) {
      const requery = requeryStub([{ id: "u-extra", text: "bridge", validFrom: "2023-01-06" }]);
      const { chat, requests } = queueTransport([chatResponse(THIN), second]);
      const result = await runSotaReader(
        { question: "What happened?", evidence: orderedEvidence, top1RerankScore: 0.8, config: ENABLED },
        { chat, targetedRequery: requery.targetedRequery },
      );
      expect(requests).toHaveLength(2);
      expect(result).toMatchObject({
        ok: true,
        status: "thin_evidence",
        answer: "a bridge fact is missing",
        citations: ["E1"],
        citedUnitIds: ["u-a"],
        diagnostics: {
          attempts: 2,
          escalationAttempted: true,
          escalated: false,
          escalationFallback: fallback,
          evidenceCount: 5,
        },
      });
    }
  });
});

describe("structured diagnostics on failure", () => {
  const evidence: SotaReaderEvidenceUnit[] = [
    { id: "u1", text: "A dated fact", validFrom: "2023-01-01" },
    { id: "u2", text: "An undated fact" },
  ];

  const IDLE_DIAGNOSTICS = {
    model: SOTA_READER_MODEL,
    maxTokens: SOTA_READER_MAX_TOKENS,
    reasoningEffort: "none",
    attempts: 0,
    truncated: false,
    truncationRecovery: null,
    escalationEligible: false,
    escalationAttempted: false,
    requeryAddedUnits: 0,
    requeryFailed: false,
    escalated: false,
    escalationFallback: null,
    evidenceCount: 0,
    droppedCitations: 0,
  };

  it.each([
    ["an absent config", { question: "What happened?", evidence, top1RerankScore: 0.5 }, {}, "SOTA_READER_DISABLED"],
    ["enabled: false", { question: "What happened?", evidence, top1RerankScore: 0.5, config: { enabled: false } }, {}, "SOTA_READER_DISABLED"],
    ["an invalid config", { question: "What happened?", evidence, top1RerankScore: 0.5, config: { enabled: true, bogus: true } as unknown as SotaReaderConfig }, {}, "SOTA_READER_CONFIG_INVALID"],
    ["a missing transport", { question: "What happened?", evidence, top1RerankScore: 0.5, config: ENABLED }, null, "SOTA_READER_INPUT_INVALID"],
    ["an empty question", { question: "  ", evidence, top1RerankScore: 0.5, config: ENABLED }, {}, "SOTA_READER_INPUT_INVALID"],
    ["a NaN score", { question: "What happened?", evidence, top1RerankScore: Number.NaN, config: ENABLED }, {}, "SOTA_READER_INPUT_INVALID"],
    ["malformed evidence", { question: "What happened?", evidence: "nope" as unknown as SotaReaderEvidenceUnit[], top1RerankScore: 0.5, config: ENABLED }, {}, "SOTA_READER_INPUT_INVALID"],
    ["empty evidence", { question: "What happened?", evidence: [], top1RerankScore: 0.5, config: ENABLED }, {}, "SOTA_READER_EVIDENCE_EMPTY"],
  ] as const)("pre-call failure (%s) reports idle diagnostics with zero attempts", async (_label, input, deps, code) => {
    const { chat, requests } = queueTransport([]);
    const result = await runSotaReader(input as never, deps === null ? ({} as never) : { chat });
    expect(requests).toHaveLength(0);
    expect(result).toMatchObject({ ok: false, code, diagnostics: IDLE_DIAGNOSTICS });
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it("first-pass transport and response failures report attempts=1 and the evidence count", async () => {
    const thrown = queueTransport([new Error("socket closed")]);
    const transportFailed = await runSotaReader(
      { question: "What happened?", evidence, top1RerankScore: 0.8, complexQuery: true, config: ENABLED },
      { chat: thrown.chat },
    );
    expect(transportFailed).toMatchObject({
      ok: false,
      code: "SOTA_READER_TRANSPORT_FAILED",
      diagnostics: { model: SOTA_READER_MODEL, reasoningEffort: "low", attempts: 1, truncated: false, truncationRecovery: null, evidenceCount: 2 },
    });

    for (const malformed of [{}, { choices: [] }, { choices: [{ message: null }] }] as SotaReaderChatResponse[]) {
      const { chat } = queueTransport([malformed]);
      const responseInvalid = await runSotaReader(
        { question: "What happened?", evidence, top1RerankScore: 0.8, config: ENABLED },
        { chat },
      );
      expect(responseInvalid).toMatchObject({
        ok: false,
        code: "SOTA_READER_RESPONSE_INVALID",
        diagnostics: { reasoningEffort: "none", attempts: 1, truncated: false, evidenceCount: 2 },
      });
    }
  });

  it("finalizer failures keep attempts=2 and the reasoning_finalizer recovery state", async () => {
    const cases = [
      [new Error("finalizer timeout"), "SOTA_READER_TRANSPORT_FAILED"] as const,
      [{} as SotaReaderChatResponse, "SOTA_READER_RESPONSE_INVALID"] as const,
    ];
    for (const [second, code] of cases) {
      const { chat } = queueTransport([
        chatResponse(null, { content: null, reasoning: "draft reasoning", finishReason: "length" }),
        second,
      ]);
      const result = await runSotaReader(
        { question: "What happened?", evidence, top1RerankScore: 0.8, config: ENABLED },
        { chat },
      );
      expect(result).toMatchObject({
        ok: false,
        code,
        diagnostics: { attempts: 2, truncated: true, truncationRecovery: "reasoning_finalizer", reasoningEffort: "none", evidenceCount: 2 },
      });
    }
  });

  it("retry_no_reasoning failures keep attempts=2 and the retry recovery state", async () => {
    const { chat } = queueTransport([
      chatResponse(null, { content: "", reasoning: null, finishReason: "length" }),
      new Error("retry refused"),
    ]);
    const result = await runSotaReader(
      { question: "What happened?", evidence, top1RerankScore: 0.8, config: ENABLED },
      { chat },
    );
    expect(result).toMatchObject({
      ok: false,
      code: "SOTA_READER_TRANSPORT_FAILED",
      diagnostics: { attempts: 2, truncated: true, truncationRecovery: "retry_no_reasoning", reasoningEffort: "none", evidenceCount: 2 },
    });
  });

  it("output validation failures report pass diagnostics, including dropped citations", async () => {
    const invalid = queueTransport([chatResponse(null, { content: "not json" })]);
    const outputInvalid = await runSotaReader(
      { question: "What happened?", evidence, top1RerankScore: 0.8, config: ENABLED },
      { chat: invalid.chat },
    );
    expect(outputInvalid).toMatchObject({
      ok: false,
      code: "SOTA_READER_OUTPUT_INVALID",
      diagnostics: { attempts: 1, truncated: false, truncationRecovery: null, evidenceCount: 2, droppedCitations: 0 },
    });

    const ungrounded = queueTransport([chatResponse({ status: "answered", answer: "x", citations: ["E9", "E8"] })]);
    const citationFailed = await runSotaReader(
      { question: "What happened?", evidence, top1RerankScore: 0.8, config: ENABLED },
      { chat: ungrounded.chat },
    );
    expect(citationFailed).toMatchObject({
      ok: false,
      code: "SOTA_READER_CITATION_UNGROUNDED",
      diagnostics: { attempts: 1, evidenceCount: 2, droppedCitations: 2 },
    });
  });

  it("caps detail at 200 characters and keeps every failure result JSON-clean", async () => {
    const { chat } = queueTransport([new Error("e".repeat(500))]);
    const result = await runSotaReader(
      { question: "What happened?", evidence, top1RerankScore: 0.8, config: { enabled: true, model: "custom/reader" } },
      { chat },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.detail).toHaveLength(200);
    expect(result.diagnostics.model).toBe("custom/reader");
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it("never echoes evidence text, the question, prompts or reasoning_content in failure results", async () => {
    const secretQuestion = "QUESTION_SECRET_73a1";
    const secretEvidence = "EVIDENCE_SECRET_9c2f";
    const secretReasoning = "REASONING_SECRET_41bd";
    const secretContent = "CONTENT_SECRET_5e8a";
    const evidenceWithSecret: SotaReaderEvidenceUnit[] = [{ id: "u1", text: secretEvidence, validFrom: "2023-01-01" }];
    const promptMarkers = [SOTA_READER_SYSTEM_PROMPT.slice(0, 40), SOTA_READER_FINALIZER_SYSTEM_PROMPT.slice(0, 40)];

    const failures = [
      // Normalized output rejection whose parsed JSON carries the secret content.
      await runSotaReader(
        { question: secretQuestion, evidence: evidenceWithSecret, top1RerankScore: 0.8, config: ENABLED },
        { chat: queueTransport([chatResponse({ status: secretContent, answer: secretContent })]).chat },
      ),
      // Finalizer response rejected while reasoning_content held the secret draft.
      await runSotaReader(
        { question: secretQuestion, evidence: evidenceWithSecret, top1RerankScore: 0.8, config: ENABLED },
        {
          chat: queueTransport([
            chatResponse(null, { content: null, reasoning: secretReasoning, finishReason: "length" }),
            {} as SotaReaderChatResponse,
          ]).chat,
        },
      ),
      // Retry response rejected after the truncated first pass carried secret reasoning.
      await runSotaReader(
        { question: secretQuestion, evidence: evidenceWithSecret, top1RerankScore: 0.8, config: ENABLED },
        {
          chat: queueTransport([
            chatResponse(null, { content: "", reasoning: secretReasoning, finishReason: "length" }),
            chatResponse(null, { content: secretContent }),
          ]).chat,
        },
      ),
    ];

    for (const failure of failures) {
      expect(failure.ok).toBe(false);
      const serialized = JSON.stringify(failure);
      for (const secret of [secretQuestion, secretEvidence, secretReasoning, secretContent, ...promptMarkers]) {
        expect(serialized).not.toContain(secret);
      }
      expect(JSON.parse(serialized)).toEqual(failure);
    }
  });

  it("failure diagnostics include escalation state even when escalation never ran", async () => {
    const { chat } = queueTransport([new Error("boom")]);
    const result = await runSotaReader(
      { question: "What happened?", evidence, top1RerankScore: 0.9, config: ENABLED },
      { chat },
    );
    expect(result).toMatchObject({
      ok: false,
      diagnostics: {
        escalationEligible: false,
        escalationAttempted: false,
        requeryAddedUnits: 0,
        requeryFailed: false,
        escalated: false,
        escalationFallback: null,
      },
    });
  });
});

describe("multi-aspect reader synthesis (q-d02)", () => {
  const evidence: SotaReaderEvidenceUnit[] = [
    { id: "u1", text: "Cost of products sold increased as a percent to sales driven by: - One-time COVID-19 vaccine manufacturing exit related costs - Currency impacts in the Pharmaceutical segment", validFrom: null },
    { id: "u2", text: "- Commodity inflation in the MedTech and Consumer Health segments partially offset by - Supply chain benefits in the Consumer Health segment", validFrom: null },
  ];

  it("instructs the reader to cover every asked part, synthesize across units, and not let a conditional fallback replace the answer", () => {
    expect(SOTA_READER_SYSTEM_PROMPT).toContain("multiple causes, factors, segments or parts");
    expect(SOTA_READER_SYSTEM_PROMPT).toContain("cite each unit that supports a part");
    expect(SOTA_READER_SYSTEM_PROMPT).toContain("conditional fallback");
    expect(SOTA_READER_SYSTEM_PROMPT).toContain("never let it replace an answer the Evidence supports");
  });

  it("sends the synthesis rules on the first pass and keeps citations grounded across split aspect units", async () => {
    const { chat, requests } = queueTransport([
      chatResponse({
        notes: ["[E1] cost of products sold drivers list", "[E2] commodity inflation offset by supply chain benefits"],
        status: "answered",
        answer: "Cost of products sold rose on one-time COVID-19 vaccine exit costs and Pharmaceutical currency impacts, offset by Consumer Health supply chain benefits.",
        citations: ["E1", "E2"],
      }),
    ]);
    const result = await runSotaReader(
      { question: "What drove gross margin change as of FY2022 for JnJ? If gross margin is not a useful metric for a company like this, then please state that and explain why.", evidence, top1RerankScore: 0.9, config: ENABLED },
      { chat },
    );
    expect(requests[0]!.messages[0]).toEqual({ role: "system", content: SOTA_READER_SYSTEM_PROMPT });
    expect(requests[0]!.messages[1]!.content).toContain("Evidence (chronological, oldest -> newest)");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.citedUnitIds).toEqual(["u1", "u2"]);
    expect(result.answer).toContain("Pharmaceutical currency impacts");
    expect(result.answer).toContain("supply chain benefits");
  });
});
