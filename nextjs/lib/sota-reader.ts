import { estimateTokens } from "@/public/developer/tavonel-mcp.mjs";

/*
  SOTAREADER: the C1 reader wrapper (research Top 1, P0) -- capacity guard, JSON Chain-of-Note,
  truncation recovery and selective abstention escalation.

  What it does, in one request:
    1. Orders the packed evidence chronologically (oldest first; undated last) and labels it E1..En,
       then asks the reader for JSON Chain-of-Note output (notes, status, answer, citations).
    2. Sends an EXPLICIT max_tokens=4096 and reasoning_effort ("low" for complex questions, "none"
       otherwise) with response_format json_object and temperature 0. DeepSeek V4-family models share
       one max_tokens budget between reasoning_content and content, so a 2K budget can end with
       finish_reason="length" and content=null; 4096 is a capacity guard, not a cost cap.
    3. Recovers a truncated first pass (finish_reason="length" with blank content) exactly once:
       from the tail of reasoning_content through a 512-token JSON finalizer when a draft exists,
       else by retrying the same prompt at 4096 tokens with reasoning_effort="none".
    4. Validates the JSON and keeps only citations naming evidence actually present (E#). An
       "answered" result with no grounded citation fails closed.
    5. When the reader says "thin_evidence" or "abstain" while the top-1 reranker score is at or
       above 0.35, it asks the caller's targeted requery for up to 400 tokens of new evidence, merges
       and de-duplicates it inside a 1450-token packed budget, and re-reads once with
       reasoning_effort="medium". An escalation that fails or adds nothing keeps the first answer.

  Posture, matching SOTAWIRE (sota-wiring.ts): everything here is OFF unless the caller passes an
  explicit SotaReaderConfig with `enabled: true`. There is no environment variable, no default and no
  route wiring; the Ask/Search routes never call this module. The transport and targeted requery are
  injected dependencies, so this file makes no network call of its own and its tests stay offline.

  Not here: valid_from/valid_to storage, the reranker, packing before the first pass, or citation
  signing. Those belong to the retrieval layer and the existing ContextPacket contract.
*/

export const SOTA_READER_MODEL = "deepseek-v4.1-flash-eco";
export const SOTA_READER_MAX_TOKENS = 4096;
export const SOTA_READER_FINALIZER_MAX_TOKENS = 512;
export const SOTA_READER_FINALIZER_TAIL_CHARS = 3000;
export const SOTA_READER_ESCALATION_TOP1_THRESHOLD = 0.35;
export const SOTA_READER_ESCALATION_BUDGET_TOKENS = 400;
export const SOTA_READER_ESCALATION_PACKED_BUDGET_TOKENS = 1450;
export const SOTA_READER_ESCALATION_SEED_UNITS = 3;
export const SOTA_READER_UNIT_OVERHEAD_TOKENS = 16;

export const SOTA_READER_SYSTEM_PROMPT = `You are TAVONEL C1's evidence-bound reader.
Evidence units are ordered chronologically (oldest -> newest).
For mutable facts, later valid_from statements supersede earlier ones unless the question asks for history.
Return ONLY valid JSON matching this schema:
{
  "notes": ["[E#] 1-line relevant fact + date"],
  "status": "answered" | "thin_evidence" | "abstain",
  "answer": "concise direct answer (mention updated value clearly if changed)",
  "citations": ["E1", "E3"]
}
Rules:
- Never fabricate facts outside Evidence.
- Use "thin_evidence" (not "abstain") if a clue exists but a bridge fact or exact date is missing.
- Use "abstain" ONLY if no evidence addresses the asked entity/event.
- If the question asks for multiple causes, factors, segments or parts, cover every part the Evidence supports, not just the first; synthesize facts that are split across different E# units and cite each unit that supports a part.
- If the question adds a conditional fallback ("if X is not a useful metric, then state that and explain why"), answer the main question from Evidence first; address the fallback only if Evidence supports it, and never let it replace an answer the Evidence supports.`;

export const SOTA_READER_FINALIZER_SYSTEM_PROMPT = "Extract the final JSON answer from the draft analysis.";

export type SotaReaderStatus = "answered" | "thin_evidence" | "abstain";
export type SotaReaderReasoningEffort = "none" | "low" | "medium";
export type SotaReaderTruncationRecovery = "reasoning_finalizer" | "retry_no_reasoning";

export type SotaReaderFailure =
  | "SOTA_READER_DISABLED"
  | "SOTA_READER_CONFIG_INVALID"
  | "SOTA_READER_INPUT_INVALID"
  | "SOTA_READER_EVIDENCE_EMPTY"
  | "SOTA_READER_TRANSPORT_FAILED"
  | "SOTA_READER_RESPONSE_INVALID"
  | "SOTA_READER_OUTPUT_INVALID"
  | "SOTA_READER_CITATION_UNGROUNDED";

export type SotaReaderConfig = {
  /** Explicit opt-in. Absent or false leaves the reader inert (no request is made). */
  enabled?: boolean;
  /** Selective abstention escalation on thin_evidence/abstain. Default true when enabled. */
  escalation?: boolean;
  /** Top-1 reranker score floor for escalation. Default SOTA_READER_ESCALATION_TOP1_THRESHOLD (0.35). */
  escalationTop1Threshold?: number;
  /** Model slug. Default SOTA_READER_MODEL. */
  model?: string;
};

const READER_CONFIG_KEYS = new Set(["enabled", "escalation", "escalationTop1Threshold", "model"]);

/** Fail closed on a malformed reader config: an unknown key is a typo that would silently change the arm. */
export function assertSotaReaderConfig(raw: unknown): SotaReaderConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("SotaReaderConfig must be an object");
  }
  const config = raw as Record<string, unknown>;
  for (const key of Object.keys(config)) {
    if (!READER_CONFIG_KEYS.has(key)) throw new Error(`SotaReaderConfig: unknown key ${key}`);
  }
  for (const key of ["enabled", "escalation"]) {
    if (config[key] !== undefined && typeof config[key] !== "boolean") {
      throw new Error(`SotaReaderConfig.${key} must be a boolean`);
    }
  }
  if (config.escalationTop1Threshold !== undefined) {
    const threshold = config.escalationTop1Threshold;
    if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold < 0) {
      throw new Error("SotaReaderConfig.escalationTop1Threshold must be a finite non-negative number");
    }
  }
  if (config.model !== undefined) {
    if (typeof config.model !== "string" || config.model.trim().length === 0 || config.model.length > 200) {
      throw new Error("SotaReaderConfig.model must be a non-empty string up to 200 characters");
    }
  }
  return config as SotaReaderConfig;
}

/** True only for an explicit `enabled: true`. Everything else is the flag-off arm. */
export function sotaReaderActive(config: SotaReaderConfig | null | undefined): boolean {
  return config?.enabled === true;
}

export type SotaReaderEvidenceUnit = {
  id: string;
  text: string;
  /** ISO calendar day (YYYY-MM-DD); dated units sort oldest -> newest, undated units follow in input order. */
  validFrom?: string | null;
};

export type SotaReaderChatRequest = {
  model: string;
  messages: Array<{ role: "system" | "user"; content: string }>;
  max_tokens: number;
  reasoning_effort: SotaReaderReasoningEffort;
  response_format: { type: "json_object" };
  temperature: number;
};

export type SotaReaderChatResponse = {
  choices?: Array<{
    message?: { content?: string | null; reasoning_content?: string | null } | null;
    finish_reason?: string | null;
  }> | null;
};

export type SotaReaderTransport = (request: SotaReaderChatRequest) => Promise<SotaReaderChatResponse>;

export type SotaReaderRequeryInput = {
  question: string;
  /** The first three evidence units as the reader saw them (chronological order). */
  seedUnits: SotaReaderEvidenceUnit[];
  budgetTokens: number;
};

export type SotaReaderTargetedRequery = (
  input: SotaReaderRequeryInput,
) => Promise<readonly SotaReaderEvidenceUnit[]> | readonly SotaReaderEvidenceUnit[];

export type SotaReaderDependencies = {
  chat: SotaReaderTransport;
  /** Optional targeted re-query used only when the selective escalation gate fires. */
  targetedRequery?: SotaReaderTargetedRequery;
};

export type SotaReaderInput = {
  question: string;
  evidence: readonly SotaReaderEvidenceUnit[];
  top1RerankScore: number;
  /** Raises the first pass's reasoning_effort from "none" to "low". Default false. */
  complexQuery?: boolean;
  /** Absent, or enabled !== true: returns SOTA_READER_DISABLED without calling the transport. */
  config?: SotaReaderConfig;
};

export type SotaReaderParsed = {
  notes: string[];
  status: SotaReaderStatus;
  answer: string;
  citations: string[];
  citedUnitIds: string[];
};

export type SotaReaderLabeledEvidence = {
  label: string;
  id: string;
  text: string;
  validFrom: string | null;
};

export type SotaReaderDiagnostics = {
  model: string;
  /** Always SOTA_READER_MAX_TOKENS (4096): the capacity guard on the reader pass. */
  maxTokens: number;
  /** Explicit effort sent on the accepted reader pass. */
  reasoningEffort: SotaReaderReasoningEffort;
  /** Total chat calls made, including recovery and escalation. */
  attempts: number;
  truncated: boolean;
  truncationRecovery: SotaReaderTruncationRecovery | null;
  escalationEligible: boolean;
  escalationAttempted: boolean;
  requeryAddedUnits: number;
  requeryFailed: boolean;
  escalated: boolean;
  escalationFallback: SotaReaderFailure | null;
  evidenceCount: number;
  droppedCitations: number;
};

export type SotaReaderFailureResult = {
  ok: false;
  code: SotaReaderFailure;
  detail?: string;
  /** Progress state up to the failure; JSON-clean counters and flags, never evidence text or prompts. */
  diagnostics: SotaReaderDiagnostics;
};

export type SotaReaderResult =
  | {
      ok: true;
      status: SotaReaderStatus;
      answer: string;
      notes: string[];
      citations: string[];
      citedUnitIds: string[];
      evidence: SotaReaderLabeledEvidence[];
      diagnostics: SotaReaderDiagnostics;
    }
  | SotaReaderFailureResult;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorDetail(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 200);
}

/** Zeroed progress diagnostics for a result that has not reached (or completed) a reader pass. */
function failureDiagnostics(overrides: Partial<SotaReaderDiagnostics> = {}): SotaReaderDiagnostics {
  return {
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
    ...overrides,
  };
}

function failure(code: SotaReaderFailure, diagnostics: SotaReaderDiagnostics, detail?: string): SotaReaderFailureResult {
  return {
    ok: false,
    code,
    ...(detail ? { detail: detail.slice(0, 200) } : {}),
    diagnostics,
  };
}

function validateInputEvidence(raw: unknown): { ok: true; units: SotaReaderEvidenceUnit[] } | { ok: false; detail: string } {
  if (!Array.isArray(raw)) return { ok: false, detail: "evidence must be an array" };
  const seen = new Set<string>();
  const units: SotaReaderEvidenceUnit[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) return { ok: false, detail: "evidence unit must be an object" };
    const { id, text, validFrom } = item;
    if (typeof id !== "string" || id.trim().length === 0 || id.length > 200) {
      return { ok: false, detail: "evidence unit id must be a non-empty string up to 200 characters" };
    }
    if (seen.has(id)) return { ok: false, detail: `duplicate evidence unit id: ${id}` };
    if (typeof text !== "string" || text.trim().length === 0) {
      return { ok: false, detail: "evidence unit text must be a non-empty string" };
    }
    if (validFrom !== undefined && validFrom !== null && (typeof validFrom !== "string" || !ISO_DAY.test(validFrom))) {
      return { ok: false, detail: "evidence unit validFrom must be YYYY-MM-DD or null" };
    }
    seen.add(id);
    units.push({ id, text: text.trim(), validFrom: validFrom ?? null });
  }
  return { ok: true, units };
}

/** Stable chronological order: dated units oldest -> newest, then undated units in input order. */
export function orderSotaReaderEvidence(units: readonly SotaReaderEvidenceUnit[]): SotaReaderEvidenceUnit[] {
  return units
    .map((unit, index) => ({ unit, index }))
    .sort((left, right) => {
      const leftDated = left.unit.validFrom != null;
      const rightDated = right.unit.validFrom != null;
      if (leftDated && rightDated) {
        const byDate = left.unit.validFrom!.localeCompare(right.unit.validFrom!);
        return byDate !== 0 ? byDate : left.index - right.index;
      }
      if (leftDated !== rightDated) return leftDated ? -1 : 1;
      return left.index - right.index;
    })
    .map(({ unit }) => unit);
}

export function labelSotaReaderEvidence(
  ordered: readonly SotaReaderEvidenceUnit[],
): Array<{ label: string; unit: SotaReaderEvidenceUnit }> {
  return ordered.map((unit, index) => ({ label: `E${index + 1}`, unit }));
}

/** The user message: chronological labelled evidence lines, then the question. */
export function formatSotaReaderContext(ordered: readonly SotaReaderEvidenceUnit[], question: string): string {
  const lines = labelSotaReaderEvidence(ordered).map(({ label, unit }) => (
    unit.validFrom ? `[${label}] [Date: ${unit.validFrom}] ${unit.text}` : `[${label}] ${unit.text}`
  ));
  return `Evidence (chronological, oldest -> newest):\n${lines.join("\n")}\n\nQuestion: ${question}`;
}

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/i.exec(trimmed);
  return fenced ? fenced[1]!.trim() : trimmed;
}

/** Safe JSON parse: returns null rather than throwing when the model output is not a JSON object candidate. */
export function parseSotaReaderJson(content: string | null): unknown | null {
  if (typeof content !== "string" || content.trim() === "") return null;
  const candidate = stripCodeFence(content);
  if (candidate === "") return null;
  try {
    return JSON.parse(candidate) as unknown;
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start === -1 || end <= start) return null;
    try {
      return JSON.parse(candidate.slice(start, end + 1)) as unknown;
    } catch {
      return null;
    }
  }
}

type NormalizeOutcome =
  | { ok: true; parsed: SotaReaderParsed; droppedCitations: number }
  | { ok: false; code: "SOTA_READER_OUTPUT_INVALID" | "SOTA_READER_CITATION_UNGROUNDED"; detail: string; droppedCitations?: number };

export function normalizeReaderOutput(
  content: string | null,
  labels: ReadonlyArray<{ label: string; unit: SotaReaderEvidenceUnit }>,
): NormalizeOutcome {
  const raw = parseSotaReaderJson(content);
  if (!isPlainRecord(raw)) return { ok: false, code: "SOTA_READER_OUTPUT_INVALID", detail: "content is not a JSON object" };
  const status = raw.status;
  if (status !== "answered" && status !== "thin_evidence" && status !== "abstain") {
    return { ok: false, code: "SOTA_READER_OUTPUT_INVALID", detail: "status must be answered, thin_evidence or abstain" };
  }
  if (typeof raw.answer !== "string") {
    return { ok: false, code: "SOTA_READER_OUTPUT_INVALID", detail: "answer must be a string" };
  }
  if (status === "answered" && raw.answer.trim() === "") {
    return { ok: false, code: "SOTA_READER_OUTPUT_INVALID", detail: "answered requires a non-empty answer" };
  }
  let notes: string[] = [];
  if (raw.notes !== undefined) {
    if (!Array.isArray(raw.notes) || !raw.notes.every((note) => typeof note === "string")) {
      return { ok: false, code: "SOTA_READER_OUTPUT_INVALID", detail: "notes must be an array of strings" };
    }
    notes = [...raw.notes];
  }
  let rawCitations: unknown[] = [];
  if (raw.citations !== undefined) {
    if (!Array.isArray(raw.citations)) {
      return { ok: false, code: "SOTA_READER_OUTPUT_INVALID", detail: "citations must be an array" };
    }
    rawCitations = raw.citations;
  }

  const unitIdByLabel = new Map(labels.map(({ label, unit }) => [label, unit.id]));
  const citations: string[] = [];
  const citedUnitIds: string[] = [];
  let droppedCitations = 0;
  for (const item of rawCitations) {
    const label = typeof item === "string" ? item.trim().toUpperCase() : "";
    const unitId = unitIdByLabel.get(label);
    if (unitId === undefined) {
      droppedCitations += 1;
      continue;
    }
    if (citations.includes(label)) continue;
    citations.push(label);
    citedUnitIds.push(unitId);
  }
  if (status === "answered" && citations.length === 0) {
    return {
      ok: false,
      code: "SOTA_READER_CITATION_UNGROUNDED",
      detail: droppedCitations > 0 ? "answered citing only evidence not present" : "answered without a grounded citation",
      droppedCitations,
    };
  }
  return {
    ok: true,
    parsed: { notes, status, answer: raw.answer, citations, citedUnitIds },
    droppedCitations,
  };
}

type ChatOutcome =
  | {
      ok: true;
      message: { content: string | null; reasoning: string | null };
      finishReason: string | null;
    }
  | { ok: false; code: "SOTA_READER_TRANSPORT_FAILED" | "SOTA_READER_RESPONSE_INVALID"; detail: string };

async function invokeChat(chat: SotaReaderTransport, request: SotaReaderChatRequest): Promise<ChatOutcome> {
  let raw: unknown;
  try {
    raw = await chat(request);
  } catch (error) {
    return { ok: false, code: "SOTA_READER_TRANSPORT_FAILED", detail: errorDetail(error) };
  }
  if (!isPlainRecord(raw) || !Array.isArray(raw.choices) || raw.choices.length === 0) {
    return { ok: false, code: "SOTA_READER_RESPONSE_INVALID", detail: "response has no choices[0]" };
  }
  const choice = raw.choices[0];
  if (!isPlainRecord(choice) || !isPlainRecord(choice.message)) {
    return { ok: false, code: "SOTA_READER_RESPONSE_INVALID", detail: "response has no choices[0].message" };
  }
  const { content, reasoning_content: reasoningContent } = choice.message;
  return {
    ok: true,
    message: {
      content: typeof content === "string" ? content : null,
      reasoning: typeof reasoningContent === "string" ? reasoningContent : null,
    },
    finishReason: typeof choice.finish_reason === "string" ? choice.finish_reason : null,
  };
}

type ReaderPassInput = {
  question: string;
  ordered: readonly SotaReaderEvidenceUnit[];
  effort: SotaReaderReasoningEffort;
  chat: SotaReaderTransport;
  model: string;
};

type ReaderPassSuccess = {
  ok: true;
  parsed: SotaReaderParsed;
  labels: Array<{ label: string; unit: SotaReaderEvidenceUnit }>;
  attempts: number;
  truncated: boolean;
  truncationRecovery: SotaReaderTruncationRecovery | null;
  reasoningEffort: SotaReaderReasoningEffort;
  droppedCitations: number;
};

type ReaderPassFailure = {
  ok: false;
  code: SotaReaderFailure;
  detail?: string;
  attempts: number;
  truncated: boolean;
  truncationRecovery: SotaReaderTruncationRecovery | null;
  reasoningEffort: SotaReaderReasoningEffort;
  droppedCitations: number;
};

async function runReaderPass(input: ReaderPassInput): Promise<ReaderPassSuccess | ReaderPassFailure> {
  const labels = labelSotaReaderEvidence(input.ordered);
  const request: SotaReaderChatRequest = {
    model: input.model,
    messages: [
      { role: "system", content: SOTA_READER_SYSTEM_PROMPT },
      { role: "user", content: formatSotaReaderContext(input.ordered, input.question) },
    ],
    max_tokens: SOTA_READER_MAX_TOKENS,
    reasoning_effort: input.effort,
    response_format: { type: "json_object" },
    temperature: 0,
  };

  let attempts = 1;
  let truncated = false;
  let truncationRecovery: SotaReaderTruncationRecovery | null = null;
  let effort: SotaReaderReasoningEffort = input.effort;

  const first = await invokeChat(input.chat, request);
  if (!first.ok) {
    return { ok: false, code: first.code, detail: first.detail, attempts, truncated, truncationRecovery, reasoningEffort: effort, droppedCitations: 0 };
  }
  let message = first.message;

  if (first.finishReason === "length" && (message.content ?? "").trim() === "") {
    truncated = true;
    effort = "none";
    if ((message.reasoning ?? "").trim() !== "") {
      truncationRecovery = "reasoning_finalizer";
      attempts += 1;
      const draft = message.reasoning!.slice(-SOTA_READER_FINALIZER_TAIL_CHARS);
      const finalized = await invokeChat(input.chat, {
        model: input.model,
        messages: [
          { role: "system", content: SOTA_READER_FINALIZER_SYSTEM_PROMPT },
          { role: "user", content: `Question: ${input.question}\nDraft:\n${draft}` },
        ],
        max_tokens: SOTA_READER_FINALIZER_MAX_TOKENS,
        reasoning_effort: "none",
        response_format: { type: "json_object" },
        temperature: 0,
      });
      if (!finalized.ok) {
        return { ok: false, code: finalized.code, detail: finalized.detail, attempts, truncated, truncationRecovery, reasoningEffort: effort, droppedCitations: 0 };
      }
      message = finalized.message;
    } else {
      truncationRecovery = "retry_no_reasoning";
      attempts += 1;
      const retried = await invokeChat(input.chat, { ...request, max_tokens: SOTA_READER_MAX_TOKENS, reasoning_effort: "none" });
      if (!retried.ok) {
        return { ok: false, code: retried.code, detail: retried.detail, attempts, truncated, truncationRecovery, reasoningEffort: effort, droppedCitations: 0 };
      }
      message = retried.message;
    }
  }

  const normalized = normalizeReaderOutput(message.content, labels);
  if (!normalized.ok) {
    return {
      ok: false,
      code: normalized.code,
      detail: normalized.detail,
      attempts,
      truncated,
      truncationRecovery,
      reasoningEffort: effort,
      droppedCitations: normalized.droppedCitations ?? 0,
    };
  }
  return {
    ok: true,
    parsed: normalized.parsed,
    labels,
    attempts,
    truncated,
    truncationRecovery,
    reasoningEffort: effort,
    droppedCitations: normalized.droppedCitations,
  };
}

function unitTokenCost(unit: SotaReaderEvidenceUnit): number {
  return estimateTokens(unit.text) + SOTA_READER_UNIT_OVERHEAD_TOKENS;
}

function normalizeExtraUnits(raw: unknown, existingIds: ReadonlySet<string>): SotaReaderEvidenceUnit[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set(existingIds);
  const units: SotaReaderEvidenceUnit[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item)) continue;
    const { id, text, validFrom } = item;
    if (typeof id !== "string" || id.trim().length === 0 || id.length > 200 || seen.has(id)) continue;
    if (typeof text !== "string" || text.trim().length === 0) continue;
    if (validFrom !== undefined && validFrom !== null && (typeof validFrom !== "string" || !ISO_DAY.test(validFrom))) continue;
    seen.add(id);
    units.push({ id, text: text.trim(), validFrom: validFrom ?? null });
  }
  return units;
}

function mergeEvidenceWithinBudget(
  primary: readonly SotaReaderEvidenceUnit[],
  extras: readonly SotaReaderEvidenceUnit[],
  budgetTokens: number,
): { units: SotaReaderEvidenceUnit[]; added: number } {
  let used = primary.reduce((total, unit) => total + unitTokenCost(unit), 0);
  const units = [...primary];
  let added = 0;
  for (const extra of extras) {
    const cost = unitTokenCost(extra);
    if (used + cost > budgetTokens) continue;
    units.push(extra);
    used += cost;
    added += 1;
  }
  return { units, added };
}

/**
 * Run the evidence-bound C1 reader. Disabled unless input.config.enabled is exactly true; makes no
 * provider request when disabled, invalid, or without evidence.
 */
export async function runSotaReader(input: SotaReaderInput, deps: SotaReaderDependencies): Promise<SotaReaderResult> {
  if (input.config === undefined) return failure("SOTA_READER_DISABLED", failureDiagnostics());
  let config: SotaReaderConfig;
  try {
    config = assertSotaReaderConfig(input.config);
  } catch (error) {
    return failure("SOTA_READER_CONFIG_INVALID", failureDiagnostics(), errorDetail(error));
  }
  const model = config.model ?? SOTA_READER_MODEL;
  if (!sotaReaderActive(config)) return failure("SOTA_READER_DISABLED", failureDiagnostics({ model }));
  if (typeof deps?.chat !== "function") {
    return failure("SOTA_READER_INPUT_INVALID", failureDiagnostics({ model }), "chat transport is required");
  }

  if (typeof input.question !== "string") {
    return failure("SOTA_READER_INPUT_INVALID", failureDiagnostics({ model }), "question must be a string");
  }
  const question = input.question.trim();
  if (question.length === 0 || question.length > 500) {
    return failure("SOTA_READER_INPUT_INVALID", failureDiagnostics({ model }), "question must be 1-500 characters");
  }
  if (typeof input.top1RerankScore !== "number" || !Number.isFinite(input.top1RerankScore)) {
    return failure("SOTA_READER_INPUT_INVALID", failureDiagnostics({ model }), "top1RerankScore must be a finite number");
  }
  const validated = validateInputEvidence(input.evidence);
  if (!validated.ok) return failure("SOTA_READER_INPUT_INVALID", failureDiagnostics({ model }), validated.detail);
  if (validated.units.length === 0) return failure("SOTA_READER_EVIDENCE_EMPTY", failureDiagnostics({ model }));

  const threshold = config.escalationTop1Threshold ?? SOTA_READER_ESCALATION_TOP1_THRESHOLD;
  const escalationEnabled = config.escalation !== false;
  const ordered = orderSotaReaderEvidence(validated.units);

  const first = await runReaderPass({
    question,
    ordered,
    effort: input.complexQuery === true ? "low" : "none",
    chat: deps.chat,
    model,
  });
  if (!first.ok) {
    return failure(first.code, failureDiagnostics({
      model,
      reasoningEffort: first.reasoningEffort,
      attempts: first.attempts,
      truncated: first.truncated,
      truncationRecovery: first.truncationRecovery,
      evidenceCount: ordered.length,
      droppedCitations: first.droppedCitations,
    }), first.detail);
  }

  let accepted: ReaderPassSuccess = first;
  let totalAttempts = first.attempts;
  const escalationEligible = escalationEnabled
    && (first.parsed.status === "thin_evidence" || first.parsed.status === "abstain")
    && input.top1RerankScore >= threshold;
  let escalationAttempted = false;
  let requeryAddedUnits = 0;
  let requeryFailed = false;
  let escalated = false;
  let escalationFallback: SotaReaderFailure | null = null;

  if (escalationEligible && typeof deps.targetedRequery === "function") {
    escalationAttempted = true;
    let extraRaw: unknown = [];
    try {
      extraRaw = await deps.targetedRequery({
        question,
        seedUnits: ordered.slice(0, SOTA_READER_ESCALATION_SEED_UNITS).map((unit) => ({ ...unit })),
        budgetTokens: SOTA_READER_ESCALATION_BUDGET_TOKENS,
      });
    } catch {
      requeryFailed = true;
      extraRaw = [];
    }
    const extras = normalizeExtraUnits(extraRaw, new Set(ordered.map((unit) => unit.id)));
    const merged = mergeEvidenceWithinBudget(ordered, extras, SOTA_READER_ESCALATION_PACKED_BUDGET_TOKENS);
    requeryAddedUnits = merged.added;
    if (merged.added > 0) {
      const escalatedOrdered = orderSotaReaderEvidence(merged.units);
      const second = await runReaderPass({
        question,
        ordered: escalatedOrdered,
        effort: "medium",
        chat: deps.chat,
        model,
      });
      totalAttempts += second.attempts;
      if (second.ok) {
        accepted = second;
        escalated = true;
      } else {
        escalationFallback = second.code;
      }
    }
  }

  const evidence: SotaReaderLabeledEvidence[] = accepted.labels.map(({ label, unit }) => ({
    label,
    id: unit.id,
    text: unit.text,
    validFrom: unit.validFrom ?? null,
  }));

  return {
    ok: true,
    status: accepted.parsed.status,
    answer: accepted.parsed.answer,
    notes: accepted.parsed.notes,
    citations: accepted.parsed.citations,
    citedUnitIds: accepted.parsed.citedUnitIds,
    evidence,
    diagnostics: {
      model,
      maxTokens: SOTA_READER_MAX_TOKENS,
      reasoningEffort: accepted.reasoningEffort,
      attempts: totalAttempts,
      truncated: accepted.truncated,
      truncationRecovery: accepted.truncationRecovery,
      escalationEligible,
      escalationAttempted,
      requeryAddedUnits,
      requeryFailed,
      escalated,
      escalationFallback,
      evidenceCount: evidence.length,
      droppedCitations: accepted.droppedCitations,
    },
  };
}
