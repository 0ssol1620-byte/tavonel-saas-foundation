import { createHash } from "node:crypto";
import type { WorkflowKind } from "./solution-proof-picks";

/*
  J12: from a short goal and document-type names to a suggested World template and starter checklist.

  A "template" here is a suggested starting workflow, one per /solutions page. It is not a compile setting:
  every compile uses the same blueprint, and nothing here creates, changes or reads anything in a workspace.

  TAVONEL_JEV_ONBOARDING_RECOMMEND_ENABLED, default off. Only the exact string "true" turns it on (G7).

  Keyword rules decide first, in process. A judge is asked only when they cannot, and only when both
  admission facts are a confirmed `false` (G0). Its answer must clear UNCALIBRATED probability and margin
  thresholds (G2). A judge that is absent, not admitted, refusing, throwing, slow or malformed leaves the
  general template, marked FALLBACK (G5). One call, no re-ask (G6). The log line carries a hash, never text (G8).

  NO JUDGE IS WIRED, so nothing leaves the process. Before one is: a model pin (G1), a spend reservation
  and the data-transfer policy for goal text are all open.
*/

export const ONBOARDING_FLAG = "TAVONEL_JEV_ONBOARDING_RECOMMEND_ENABLED";
export const ONBOARDING_EVENT = "tavonel.onboarding_recommend.v1" as const;
export const MAX_GOAL_CHARS = 500;
export const MAX_DOCUMENT_TYPES = 12;
export const MAX_DOCUMENT_TYPE_CHARS = 60;
export const JUDGE_TIMEOUT_MS = 5_000;
/** UNCALIBRATED. */
export const JUDGE_THRESHOLDS = Object.freeze({ probability: 0.6, margin: 0.2 });
export const FALLBACK_TEMPLATE: WorkflowKind = "ai-ready-knowledge";

type Template = Readonly<{ name: string; keywords: readonly string[]; checklist: readonly string[] }>;

export const WORLD_TEMPLATES: Readonly<Record<WorkflowKind, Template>> = {
  "ai-ready-knowledge": {
    name: "AI-ready knowledge",
    keywords: ["rag", "retrieval", "reuse", "llm", "knowledge base", "pipeline", "재사용", "검색"],
    checklist: [
      "Add the collection of sources your AI projects should share.",
      "Compile a candidate and decide each review reason.",
      "Activate the World yourself once the result is right.",
      "Connect your AI through MCP or the API, or take the signed package.",
    ],
  },
  "document-intelligence": {
    name: "Document intelligence",
    keywords: ["pdf", "scan", "scanned", "ocr", "extract", "extraction", "invoice", "form", "drawing", "스캔", "추출", "청구서", "도면"],
    checklist: [
      "Add a few representative PDFs or scans first.",
      "Check the read text and regions against the pages.",
      "Decide the pages opened for review before activating.",
      "Activate the World, then ask a question and open its citation.",
    ],
  },
  "knowledge-graph": {
    name: "Knowledge graph",
    keywords: ["graph", "ontology", "entity", "entities", "relation", "relationship", "taxonomy", "rdf", "turtle", "json-ld", "그래프", "온톨로지", "관계"],
    checklist: [
      "Add the documents that state the facts you want as objects and relations.",
      "Compile a candidate and inspect its objects and the evidence for each relation.",
      "Decide held identities instead of assuming they were merged.",
      "Activate the World, then export Turtle, JSON-LD or CSV.",
    ],
  },
  "source-grounded-assistants": {
    name: "Source-grounded assistants",
    keywords: ["assistant", "chatbot", "question", "answer", "q&a", "citation", "cite", "agent", "support", "질문", "답변", "챗봇", "인용"],
    checklist: [
      "Add the sources the assistant is allowed to answer from.",
      "Compile, review and activate a World.",
      "Ask real questions and open each citation.",
      "Connect the assistant through MCP or the API.",
    ],
  },
  "knowledge-operations": {
    name: "Knowledge operations",
    keywords: ["approval", "approve", "audit", "revision", "version", "change", "update", "rollback", "policy", "compliance", "governance", "승인", "개정", "감사", "규정", "버전"],
    checklist: [
      "Add the current collection and name who decides activation.",
      "Compile a candidate and route its review reasons to that person.",
      "Activate explicitly; a compile never activates itself.",
      "When sources change, compile a new candidate and compare before activating it.",
    ],
  },
};

const IDS = Object.keys(WORLD_TEMPLATES) as WorkflowKind[];

export type OnboardingInput = Readonly<{ goal: string; documentTypes: readonly string[] }>;

export type OnboardingJudge = Readonly<{
  /** Admission facts about the text. Only a confirmed `false` for both admits a call. */
  private?: boolean;
  sensitive?: boolean;
  judge: (
    input: OnboardingInput & Readonly<{ templates: readonly WorkflowKind[] }>,
    signal: AbortSignal,
  ) => Promise<{ ok: true; probabilities: Readonly<Record<string, unknown>> } | { ok: false }>;
  timeoutMs?: number;
}>;

export type ModelStage = "NOT_NEEDED" | "NOT_CONFIGURED" | "NOT_ADMITTED" | "ANSWERED" | "ABSTAINED" | "REFUSED" | "FAILED";

export type OnboardingRecommendation =
  | { status: "DISABLED" }
  | { status: "INVALID_INPUT" }
  | {
    status: "RECOMMENDED" | "FALLBACK";
    advisoryOnly: true;
    decidedBy: "keywords" | "judge" | "fallback";
    templateId: WorkflowKind;
    templateName: string;
    guidePath: string;
    checklist: readonly string[];
    modelStage: ModelStage;
  };

// Tab, line feed and carriage return are ordinary in typed text; other control characters are not.
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const text = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.trim() !== "" && value.length <= max && !CONTROL.test(value);

/** Exact keys and bounded strings. The bounds are what keep document contents out. */
export function parseOnboardingInput(value: unknown): OnboardingInput | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  if (Object.keys(value).some((key) => key !== "goal" && key !== "documentTypes")) return null;
  const { goal, documentTypes = [] } = value as { goal?: unknown; documentTypes?: unknown };
  if (!text(goal, MAX_GOAL_CHARS)) return null;
  if (!Array.isArray(documentTypes) || documentTypes.length > MAX_DOCUMENT_TYPES) return null;
  if (!documentTypes.every((item) => text(item, MAX_DOCUMENT_TYPE_CHARS))) return null;
  return { goal: goal.trim(), documentTypes: documentTypes.map((item: string) => item.trim()) };
}

// Latin keywords match whole words (with a plural); Korean takes particles, so it matches as a substring.
const matchers = Object.fromEntries(IDS.map((id) => [id, WORLD_TEMPLATES[id].keywords.map((keyword) =>
  /^[\x20-\x7e]+$/.test(keyword)
    ? new RegExp(`(?:^|[^a-z0-9])${keyword}(?:e?s)?(?![a-z0-9])`)
    : new RegExp(keyword))])) as Record<WorkflowKind, RegExp[]>;

/** The one template with strictly the most distinct keyword hits, or null. */
export function matchKeywords(input: OnboardingInput): WorkflowKind | null {
  const haystack = [input.goal, ...input.documentTypes].join("\n").normalize("NFKC").toLowerCase();
  const ranked = IDS.map((id) => ({ id, hits: matchers[id].filter((pattern) => pattern.test(haystack)).length }))
    .sort((a, b) => b.hits - a.hits);
  return ranked[0]!.hits > ranked[1]!.hits ? ranked[0]!.id : null;
}

function choose(probabilities: Readonly<Record<string, unknown>>): WorkflowKind | null {
  const entries = Object.entries(probabilities);
  const valid = entries.every(([id, p]) =>
    Object.hasOwn(WORLD_TEMPLATES, id) && typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 1);
  if (!valid || entries.length === 0) return null;
  const ranked = (entries as [WorkflowKind, number][]).sort((a, b) => b[1] - a[1]);
  const [id, top] = ranked[0]!;
  const runnerUp = ranked[1]?.[1] ?? 0;
  return top >= JUDGE_THRESHOLDS.probability && top - runnerUp >= JUDGE_THRESHOLDS.margin ? id : null;
}

async function judgeStage(input: OnboardingInput, judge: OnboardingJudge | undefined): Promise<{ id: WorkflowKind | null; modelStage: ModelStage }> {
  if (!judge) return { id: null, modelStage: "NOT_CONFIGURED" };
  if (judge.private !== false || judge.sensitive !== false) return { id: null, modelStage: "NOT_ADMITTED" };
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { abort.abort(); reject(new Error("timeout")); }, judge.timeoutMs ?? JUDGE_TIMEOUT_MS);
    });
    const result = await Promise.race([judge.judge({ ...input, templates: IDS }, abort.signal), deadline]);
    if (result.ok !== true) return { id: null, modelStage: "REFUSED" };
    const id = choose(result.probabilities);
    return { id, modelStage: id ? "ANSWERED" : "ABSTAINED" };
  } catch {
    return { id: null, modelStage: "FAILED" }; // the error is not logged: a provider error body can echo the input
  } finally {
    clearTimeout(timer);
  }
}

export async function recommendOnboarding(
  value: unknown,
  options: { env?: Readonly<Record<string, string | undefined>>; judge?: OnboardingJudge } = {},
): Promise<OnboardingRecommendation> {
  if ((options.env ?? process.env)[ONBOARDING_FLAG] !== "true") return { status: "DISABLED" };
  const input = parseOnboardingInput(value);
  if (!input) return { status: "INVALID_INPUT" };

  const matched = matchKeywords(input);
  const model = matched ? { id: null, modelStage: "NOT_NEEDED" as const } : await judgeStage(input, options.judge);
  const decidedBy = matched ? "keywords" : model.id ? "judge" : "fallback";
  const templateId = matched ?? model.id ?? FALLBACK_TEMPLATE;
  const status = decidedBy === "fallback" ? "FALLBACK" : "RECOMMENDED";

  try {
    console.info(JSON.stringify({
      event: ONBOARDING_EVENT, status, decidedBy, templateId, modelStage: model.modelStage,
      inputSha256: createHash("sha256").update(JSON.stringify(input)).digest("hex"),
    }));
  } catch { /* telemetry never changes a recommendation */ }

  return {
    status,
    advisoryOnly: true,
    decidedBy,
    templateId,
    templateName: WORLD_TEMPLATES[templateId].name,
    guidePath: `/solutions/${templateId}`,
    checklist: WORLD_TEMPLATES[templateId].checklist,
    modelStage: model.modelStage,
  };
}
