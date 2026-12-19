/**
 * Gold QA regression harness for the public FinanceBench, LongMemEval_S, HotpotQA and EDGAR
 * 10-K/10-Q starter suite datasets.
 *
 * This module is deliberately deterministic: it adapts the publisher/subset shapes into one
 * question model, scores offline predictions or live Ask responses, and reports every rate with
 * its denominator. It is not an LLM judge and it does not claim entailment. `correct` is a
 * transparent proxy (exact/contains for short gold answers, numeric tolerance, or token F1 >=
 * 0.8); the row-level fields stay in the report so a human or judge can audit the proxy. HotpotQA
 * rows use the SQuAD answer normalization (case/punctuation/articles) for exact match and token
 * F1, so their numbers are comparable to the publisher's EM/F1 convention. EDGAR is offline
 * dry-run only: it adapts the pinned manifest (no filing bytes) and scores an EDGAR answers.json
 * or generic prediction rows; the suite's own check.mjs remains the authoritative grader for
 * units, source_sha256 and anchor quotes.
 */
import { percentile, rate, type Rate } from "../ask-eval/metrics";
import { containsSpan, extractNumbers, normalizeText } from "../ask-quality/score";

export type GoldDatasetId = "financebench" | "longmemeval" | "hotpotqa" | "edgar";

export type GoldQuestion = {
  dataset: GoldDatasetId;
  id: string;
  question: string;
  answer: string;
  category: string;
  /** Stable evidence identifiers: FinanceBench doc#page refs, LongMemEval session ids, HotpotQA titles or EDGAR doc_ids. */
  evidenceRefs: string[];
  evidenceTexts: string[];
  /** LongMemEval haystack session ids, or HotpotQA context titles; empty for subsets without them. */
  contextRefs: string[];
  metadata: Record<string, string | number | null>;
  /** True when the gold behaviour is to abstain (EDGAR abstention-control questions). */
  expectedAbstain?: boolean;
};

export type GoldPrediction = {
  id: string;
  answer: string;
  evidenceRefs: string[];
  abstained: boolean;
  latencyMs: number | null;
  meta: Record<string, string | number | boolean | null>;
  /** Raw `answers.json` fields the abstention control inspects, whatever `answer` resolved to. */
  answerText?: string;
  hasStructuredValue?: boolean;
};

export type GoldScoredRow = {
  id: string;
  category: string;
  missing: boolean;
  abstained: boolean;
  exactMatch: boolean;
  containsGold: boolean;
  tokenF1: number;
  numericMatch: boolean | null;
  correct: boolean;
  evidenceTruePositives: number;
  evidencePredicted: number;
  evidenceGold: number;
  evidencePrecision: number | null;
  evidenceRecall: number | null;
  evidenceF1: number | null;
  latencyMs: number | null;
  meta: Record<string, string | number | boolean | null> | null;
};

export type GoldSummary = {
  questions: number;
  answered: number;
  missing: number;
  abstained: number;
  correct: Rate | null;
  exactMatch: Rate | null;
  containsGold: Rate | null;
  numericMatch: Rate | null;
  meanTokenF1: number | null;
  evidencePrecision: Rate | null;
  evidenceRecall: Rate | null;
  evidenceF1: number | null;
  latencyP50Ms: number | null;
  latencyP95Ms: number | null;
};

export type GoldReport = {
  schema: "tavonel.gold_qa_report.v1";
  status: "IMPLEMENTED_NOT_PROVEN";
  generatedAt: string;
  dataset: GoldDatasetId;
  source: { path: string; sha256: string; questions: number };
  predictions: { kind: "offline" | "live"; path: string | null; sha256: string | null; count: number };
  summary: GoldSummary;
  byCategory: Record<string, GoldSummary>;
  rows: GoldScoredRow[];
};

export type GoldRegression = {
  baselineGeneratedAt: string;
  maxDrop: number;
  deltas: Record<"correct" | "meanTokenF1" | "evidenceF1", number | null>;
  failures: string[];
};

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, label: string): JsonRecord {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  return value;
}

function asArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value;
}

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function requiredText(row: JsonRecord, keys: string[], label: string): string {
  for (const key of keys) {
    const value = text(row[key]).trim();
    if (value) return value;
  }
  throw new Error(`${label} is missing ${keys.join("/")}`);
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((item) => text(item).trim()).filter(Boolean))];
}

function rowsFromWrapper(input: unknown, keys: string[], label: string): JsonRecord[] {
  if (Array.isArray(input)) return input.map((row, index) => asRecord(row, `${label}[${index}]`));
  const wrapper = asRecord(input, label);
  for (const key of keys) {
    if (Array.isArray(wrapper[key])) {
      return (wrapper[key] as unknown[]).map((row, index) => asRecord(row, `${label}.${key}[${index}]`));
    }
  }
  throw new Error(`${label} must be an array or contain ${keys.join("/")}`);
}

function financeEvidence(row: JsonRecord): { refs: string[]; texts: string[] } {
  const refs: string[] = [];
  const texts: string[] = [];
  for (const [index, item] of asArray(row.evidence ?? [], "financebench evidence").entries()) {
    if (typeof item === "string") {
      if (item.trim()) texts.push(item);
      continue;
    }
    const evidence = asRecord(item, `financebench evidence[${index}]`);
    const docName = text(evidence.doc_name || row.doc_name).trim();
    const page = evidence.evidence_page_num;
    if (docName) refs.push(typeof page === "number" ? `${docName}#page=${page}` : docName);
    const evidenceText = text(evidence.evidence_text).trim();
    if (evidenceText) texts.push(evidenceText);
  }
  return { refs: [...new Set(refs)], texts };
}

export function parseFinanceBench(input: unknown): GoldQuestion[] {
  return rowsFromWrapper(input, ["items", "questions"], "financebench").map((row, index) => {
    const evidence = financeEvidence(row);
    return {
      dataset: "financebench",
      id: requiredText(row, ["financebench_id", "id"], `financebench[${index}]`),
      question: requiredText(row, ["question"], `financebench[${index}]`),
      answer: requiredText(row, ["answer"], `financebench[${index}]`),
      category: text(row.question_type || row.doc_type || row.company || "uncategorized"),
      evidenceRefs: evidence.refs,
      evidenceTexts: evidence.texts,
      contextRefs: [],
      metadata: {
        company: text(row.company) || null,
        docName: text(row.doc_name) || null,
        docType: text(row.doc_type) || null,
        docPeriod: text(row.doc_period) || null,
      },
    };
  });
}

function longMemEvidenceTexts(row: JsonRecord, answerSessionIds: string[]): string[] {
  const sessionIds = stringList(row.haystack_session_ids);
  const sessions = Array.isArray(row.haystack_sessions) ? row.haystack_sessions : [];
  const answerIds = new Set(answerSessionIds);
  const texts: string[] = [];
  sessions.forEach((session, sessionIndex) => {
    if (!answerIds.has(sessionIds[sessionIndex])) return;
    if (!Array.isArray(session)) return;
    const turns = session.filter(isRecord);
    const marked = turns.filter((turn) => turn.has_answer === true);
    for (const turn of marked.length > 0 ? marked : turns) {
      const content = text(turn.content).trim();
      if (content) texts.push(content);
    }
  });
  return texts;
}

export function parseLongMemEval(input: unknown): GoldQuestion[] {
  return rowsFromWrapper(input, ["questions", "items"], "longmemeval").map((row, index) => {
    const answerSessionIds = stringList(row.answer_session_ids);
    const haystackSessionIds = stringList(row.haystack_session_ids);
    const sessions = Array.isArray(row.haystack_sessions) ? row.haystack_sessions : [];
    return {
      dataset: "longmemeval",
      id: requiredText(row, ["question_id", "id"], `longmemeval[${index}]`),
      question: requiredText(row, ["question"], `longmemeval[${index}]`),
      answer: requiredText(row, ["answer"], `longmemeval[${index}]`),
      category: text(row.question_type || "uncategorized"),
      evidenceRefs: answerSessionIds,
      evidenceTexts: longMemEvidenceTexts(row, answerSessionIds),
      contextRefs: haystackSessionIds,
      metadata: {
        questionDate: text(row.question_date) || null,
        sessions: typeof row.sessions === "number" ? row.sessions : sessions.length || null,
        turns:
          typeof row.turns === "number"
            ? row.turns
            : sessions.reduce((sum, session) => sum + (Array.isArray(session) ? session.length : 0), 0) || null,
      },
    };
  });
}

function hotpotContext(row: JsonRecord): Map<string, string[]> {
  const context = new Map<string, string[]>();
  if (!Array.isArray(row.context)) return context;
  for (const entry of row.context) {
    if (Array.isArray(entry) && typeof entry[0] === "string") {
      const title = entry[0].trim();
      const body = entry[1];
      if (!title) continue;
      context.set(
        title,
        Array.isArray(body) ? body.map((sentence) => text(sentence).trim()).filter(Boolean) : [],
      );
      continue;
    }
    if (isRecord(entry)) {
      const title = text(entry.title).trim();
      if (!title) continue;
      const body = entry.sentences ?? entry.paragraphs;
      context.set(
        title,
        Array.isArray(body) ? body.map((sentence) => text(sentence).trim()).filter(Boolean) : [],
      );
    }
  }
  return context;
}

function hotpotSupporting(row: JsonRecord): { titles: string[]; sentenceIndexes: Map<string, number[]> } {
  const titles: string[] = [];
  const sentenceIndexes = new Map<string, number[]>();
  const raw = row.supporting_facts ?? row.supportingFacts ?? row.supporting_titles ?? row.supportingTitles;
  if (!Array.isArray(raw)) return { titles, sentenceIndexes };
  const add = (title: string, index?: number) => {
    if (!title) return;
    if (!titles.includes(title)) titles.push(title);
    if (typeof index === "number" && Number.isInteger(index) && index >= 0) {
      const indexes = sentenceIndexes.get(title) ?? [];
      if (!indexes.includes(index)) indexes.push(index);
      sentenceIndexes.set(title, indexes);
    }
  };
  for (const item of raw) {
    if (typeof item === "string") {
      add(item.trim());
      continue;
    }
    if (Array.isArray(item)) {
      const title = text(item[0]).trim();
      const index = item[1];
      if (Array.isArray(index)) {
        for (const value of index) if (typeof value === "number") add(title, value);
      } else {
        add(title, typeof index === "number" ? index : undefined);
      }
      continue;
    }
    if (isRecord(item)) {
      const title = text(item.title ?? item.heading).trim();
      const index = item.sent_id ?? item.sentence_id ?? item.sentence_idx ?? item.index;
      if (Array.isArray(index)) {
        for (const value of index) if (typeof value === "number") add(title, value);
      } else {
        add(title, typeof index === "number" ? index : undefined);
      }
    }
  }
  return { titles, sentenceIndexes };
}

function hotpotEvidence(row: JsonRecord): { refs: string[]; texts: string[]; contextRefs: string[] } {
  const supporting = hotpotSupporting(row);
  const context = hotpotContext(row);
  const texts: string[] = [];
  for (const title of supporting.titles) {
    const sentences = context.get(title) ?? [];
    const indexes = supporting.sentenceIndexes.get(title);
    if (indexes && indexes.length > 0) {
      for (const index of indexes) {
        const sentence = sentences[index];
        if (sentence) texts.push(sentence);
      }
    } else {
      for (const sentence of sentences) texts.push(sentence);
    }
  }
  const contextRefs =
    context.size > 0
      ? [...context.keys()]
      : stringList(row.context_titles ?? row.contextTitles);
  return { refs: supporting.titles, texts: [...new Set(texts)], contextRefs };
}

export function parseHotpotQa(input: unknown): GoldQuestion[] {
  return rowsFromWrapper(input, ["questions", "items", "data"], "hotpotqa").map((row, index) => {
    const evidence = hotpotEvidence(row);
    return {
      dataset: "hotpotqa",
      id: requiredText(row, ["id", "question_id", "_id"], `hotpotqa[${index}]`),
      question: requiredText(row, ["question"], `hotpotqa[${index}]`),
      answer: requiredText(row, ["answer"], `hotpotqa[${index}]`),
      category: text(row.type || row.question_type || "uncategorized"),
      evidenceRefs: evidence.refs,
      evidenceTexts: evidence.texts,
      contextRefs: evidence.contextRefs,
      metadata: {
        type: text(row.type) || null,
        level: text(row.level) || null,
      },
    };
  });
}

function edgarScalar(value: unknown, unit: unknown): string {
  const amount = typeof value === "number" && Number.isFinite(value) ? String(value) : text(value).trim();
  const label = text(unit).trim();
  if (!label) return amount;
  return label.toLowerCase() === "percent" ? `${amount}%` : `${amount} ${label}`;
}

function edgarObjectAnswer(values: JsonRecord): string {
  if ("winner" in values && "difference_pp" in values) {
    const names = Object.keys(values)
      .filter((key) => key.endsWith("_rd_pct"))
      .map((key) => key.slice(0, -"_rd_pct".length))
      .sort();
    const ratios = names.map((name) => `${name}=${text(values[`${name}_rd_pct`])}%`);
    return `${text(values.winner)}; ${ratios.join("; ")}; difference=${text(values.difference_pp)}pp`;
  }
  return Object.entries(values)
    .map(([key, item]) => `${key}=${isRecord(item) ? edgarScalar(item.value, item.unit) : text(item)}`)
    .join("; ");
}

function edgarExpectedAnswer(expected: JsonRecord, qid: string): { answer: string; expectedKind: string } {
  const kind = requiredText(expected, ["kind"], `edgar question ${qid}.expected`);
  if (kind === "numeric") return { answer: edgarScalar(expected.value, expected.unit), expectedKind: kind };
  if (kind === "multi_numeric") {
    const values = asArray(expected.values, `edgar question ${qid}.expected.values`).map((raw, index) => {
      const item = asRecord(raw, `edgar question ${qid}.expected.values[${index}]`);
      return `${requiredText(item, ["name"], `edgar question ${qid}.expected.values[${index}]`)}=${edgarScalar(item.value, item.unit)}`;
    });
    return { answer: values.join("; "), expectedKind: kind };
  }
  if (kind === "string_set") {
    const values = asArray(expected.values, `edgar question ${qid}.expected.values`).map((item) => text(item).trim()).filter(Boolean);
    return { answer: values.join(", "), expectedKind: kind };
  }
  if (kind === "comparison_numeric") {
    const values = asRecord(expected.values, `edgar question ${qid}.expected.values`);
    const names = Object.keys(values).sort();
    const ratios = names.map((name) => {
      const item = asRecord(values[name], `edgar question ${qid}.expected.values.${name}`);
      return `${name}=${text(item.rd_pct)}%`;
    });
    return {
      answer: `${requiredText(expected, ["winner"], `edgar question ${qid}.expected`)}; ${ratios.join("; ")}; difference=${text(expected.difference_pp)}pp`,
      expectedKind: kind,
    };
  }
  if (kind === "abstain") return { answer: "", expectedKind: kind };
  throw new Error(`edgar question ${qid}.expected.kind is not supported: ${kind}`);
}

/** Adapts the pinned `eval/edgar_public/manifest.json` (metadata only, no filing bytes). */
export function parseEdgarPublic(input: unknown): GoldQuestion[] {
  const manifest = asRecord(input, "edgar manifest");
  const documents = asArray(manifest.documents, "edgar manifest.documents");
  const docIds: string[] = [];
  for (const [index, raw] of documents.entries()) {
    const doc = asRecord(raw, `edgar manifest.documents[${index}]`);
    const docId = requiredText(doc, ["doc_id"], `edgar manifest.documents[${index}]`);
    if (docIds.includes(docId)) throw new Error(`duplicate edgar doc_id ${docId}`);
    docIds.push(docId);
  }
  const questions = asArray(manifest.questions, "edgar manifest.questions");
  return questions.map((raw, index) => {
    const row = asRecord(raw, `edgar manifest.questions[${index}]`);
    const qid = requiredText(row, ["qid"], `edgar manifest.questions[${index}]`);
    const expected = asRecord(row.expected, `edgar question ${qid}.expected`);
    const { answer, expectedKind } = edgarExpectedAnswer(expected, qid);
    const refs: string[] = [];
    for (const [evidenceIndex, evidenceRaw] of asArray(row.evidence ?? [], `edgar question ${qid}.evidence`).entries()) {
      const evidence = asRecord(evidenceRaw, `edgar question ${qid}.evidence[${evidenceIndex}]`);
      const docId = requiredText(evidence, ["doc_id"], `edgar question ${qid}.evidence[${evidenceIndex}]`);
      if (!docIds.includes(docId)) throw new Error(`edgar question ${qid} cites unknown document ${docId}`);
      if (!refs.includes(docId)) refs.push(docId);
    }
    const forbiddenValues = Array.isArray(expected.forbidden_values_as_fy2027_revenue)
      ? expected.forbidden_values_as_fy2027_revenue.map((value) => text(value)).filter(Boolean)
      : [];
    return {
      dataset: "edgar",
      id: qid,
      question: requiredText(row, ["prompt"], `edgar question ${qid}`),
      answer,
      category: text(row.type) || "uncategorized",
      evidenceRefs: refs,
      evidenceTexts: [],
      contextRefs: [...docIds],
      metadata: {
        type: text(row.type) || null,
        difficulty: text(row.difficulty) || null,
        expectedKind,
        docs: Array.isArray(row.docs) ? row.docs.map((doc) => text(doc)).filter(Boolean).join(",") || null : null,
        suiteVersion: text(manifest.suite_version) || null,
        status: text(manifest.status) || null,
        forbiddenValues: forbiddenValues.length > 0 ? forbiddenValues.join(",") : null,
      },
      expectedAbstain: expectedKind === "abstain",
    };
  });
}

export function parseGoldDataset(dataset: GoldDatasetId, sourceText: string): GoldQuestion[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(sourceText) as unknown;
  } catch {
    if (dataset !== "financebench") throw new Error(`${dataset} input must be JSON`);
    parsed = sourceText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line, index) => {
        try {
          return JSON.parse(line) as unknown;
        } catch {
          throw new Error(`financebench JSONL line ${index + 1} is not JSON`);
        }
      });
  }
  if (dataset === "financebench" && isRecord(parsed) && (parsed.financebench_id !== undefined || parsed.id !== undefined)) {
    parsed = [parsed];
  }
  const questions =
    dataset === "financebench"
      ? parseFinanceBench(parsed)
      : dataset === "longmemeval"
        ? parseLongMemEval(parsed)
        : dataset === "hotpotqa"
          ? parseHotpotQa(parsed)
          : parseEdgarPublic(parsed);
  const seen = new Set<string>();
  for (const question of questions) {
    if (seen.has(question.id)) throw new Error(`duplicate gold question id ${question.id}`);
    seen.add(question.id);
  }
  return questions;
}

function predictionEvidenceRefs(row: JsonRecord): string[] {
  const refs = [
    ...stringList(row.evidenceRefs),
    ...stringList(row.evidence_refs),
    ...stringList(row.sessionIds),
    ...stringList(row.session_ids),
    ...stringList(row.answer_session_ids),
  ];
  if (Array.isArray(row.citations)) {
    for (const citation of row.citations) {
      if (typeof citation === "string") refs.push(citation);
      else if (isRecord(citation)) {
        const direct = text(
          citation.sessionId || citation.session_id || citation.evidenceId || citation.id || citation.doc_id || citation.docId,
        ).trim();
        if (direct) refs.push(direct);
        const docName = text(citation.doc_name || citation.docName).trim();
        const page = citation.evidence_page_num ?? citation.pageNumber1 ?? citation.page;
        if (docName) refs.push(typeof page === "number" ? `${docName}#page=${page}` : docName);
      }
    }
  }
  return [...new Set(refs.map((ref) => ref.trim()).filter(Boolean))];
}

function edgarPredictionAnswer(row: JsonRecord): string {
  const explicit = text(row.answer ?? row.prediction ?? row.response).trim();
  if (explicit) return explicit;
  if (text(row.status).toLowerCase() === "abstained") return text(row.answer_text).trim();
  if (typeof row.answer_value === "number" || (typeof row.answer_value === "string" && row.answer_value.trim())) {
    return edgarScalar(row.answer_value, row.answer_unit);
  }
  if (Array.isArray(row.values)) return row.values.map((item) => text(item).trim()).filter(Boolean).join(", ");
  if (isRecord(row.values)) return edgarObjectAnswer(row.values);
  return text(row.answer_text).trim();
}

export function parseGoldPredictions(input: unknown): GoldPrediction[] {
  const rows = rowsFromWrapper(input, ["predictions", "results", "rows", "items"], "predictions");
  const seen = new Set<string>();
  return rows.map((row, index) => {
    const id = requiredText(row, ["id", "question_id", "questionId", "qid"], `predictions[${index}]`);
    if (seen.has(id)) throw new Error(`duplicate prediction id ${id}`);
    seen.add(id);
    const answer = edgarPredictionAnswer(row);
    const status = text(row.status).toLowerCase();
    const latency = row.latencyMs ?? row.latency_ms;
    return {
      id,
      answer,
      evidenceRefs: predictionEvidenceRefs(row),
      abstained: row.abstained === true || status === "abstained" || status === "insufficient_evidence",
      latencyMs: typeof latency === "number" && Number.isFinite(latency) && latency >= 0 ? latency : null,
      answerText: text(row.answer_text),
      hasStructuredValue: row.answer_value != null || row.values != null,
      meta: {
        code: text(row.code) || null,
        status: text(row.status) || null,
        answerMode: text(row.answerMode || row.answer_mode) || null,
        retrievalPath: text(row.retrievalPath || row.retrieval_path) || null,
        routeClass: text(row.routeClass || row.route_class) || null,
      },
    };
  });
}

export function parseGoldPredictionText(sourceText: string): GoldPrediction[] {
  try {
    return parseGoldPredictions(JSON.parse(sourceText) as unknown);
  } catch (error) {
    const rows = sourceText
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line, index) => {
        try {
          return JSON.parse(line) as unknown;
        } catch {
          throw new Error(`predictions JSONL line ${index + 1} is not JSON`);
        }
      });
    if (rows.length === 0) throw error;
    return parseGoldPredictions(rows);
  }
}

function normalizedAnswer(value: string): string {
  return normalizeText(value)
    .replace(/[“”"']/g, "")
    .replace(/[.!?。]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function tokens(value: string): string[] {
  return normalizedAnswer(value).match(/[\p{L}\p{N}]+(?:[.,]\d+)?/gu) ?? [];
}

export function tokenF1(prediction: string, gold: string): number {
  const predicted = tokens(prediction);
  const expected = tokens(gold);
  if (predicted.length === 0 || expected.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const token of expected) counts.set(token, (counts.get(token) ?? 0) + 1);
  let overlap = 0;
  for (const token of predicted) {
    const remaining = counts.get(token) ?? 0;
    if (remaining > 0) {
      overlap += 1;
      counts.set(token, remaining - 1);
    }
  }
  if (overlap === 0) return 0;
  const precision = overlap / predicted.length;
  const recall = overlap / expected.length;
  return (2 * precision * recall) / (precision + recall);
}

/** SQuAD/HotpotQA answer normalization: case, punctuation, articles, whitespace. */
export function squadNormalizeAnswer(value: string): string {
  return normalizeText(value)
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\b(a|an|the)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function squadTokens(value: string): string[] {
  const normalized = squadNormalizeAnswer(value);
  return normalized ? normalized.split(" ") : [];
}

export function squadTokenF1(prediction: string, gold: string): number {
  const predicted = squadTokens(prediction);
  const expected = squadTokens(gold);
  if (predicted.length === 0 || expected.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const token of expected) counts.set(token, (counts.get(token) ?? 0) + 1);
  let overlap = 0;
  for (const token of predicted) {
    const remaining = counts.get(token) ?? 0;
    if (remaining > 0) {
      overlap += 1;
      counts.set(token, remaining - 1);
    }
  }
  if (overlap === 0) return 0;
  const precision = overlap / predicted.length;
  const recall = overlap / expected.length;
  return (2 * precision * recall) / (precision + recall);
}

function squadContainsGold(prediction: string, gold: string): boolean {
  const predicted = squadTokens(prediction);
  const expected = squadTokens(gold);
  if (expected.length === 0 || expected.length > predicted.length) return false;
  for (let start = 0; start <= predicted.length - expected.length; start += 1) {
    if (expected.every((token, offset) => predicted[start + offset] === token)) return true;
  }
  return false;
}

export function numericGoldMatch(prediction: string, gold: string): boolean | null {
  const goldNumbers = [...new Map(extractNumbers(gold).map((item) => [item.value, item.value])).values()];
  if (goldNumbers.length !== 1) return null;
  const goldValue = goldNumbers[0];
  const candidates = extractNumbers(prediction).map((item) => item.value);
  const variants = [goldValue];
  if (gold.includes("%")) variants.push(goldValue / 100);
  if (prediction.includes("%") && Math.abs(goldValue) <= 1) variants.push(goldValue * 100);
  return candidates.some((candidate) =>
    variants.some((variant) => Math.abs(candidate - variant) <= Math.max(0.01, Math.abs(variant) * 0.005)),
  );
}

function normalizedRef(ref: string): string {
  return ref.trim().toLocaleLowerCase("en-US");
}

export function scoreGoldQuestion(question: GoldQuestion, prediction: GoldPrediction | undefined): GoldScoredRow {
  const missing = prediction === undefined;
  const answer = prediction?.answer ?? "";
  const abstained = missing || (prediction?.abstained ?? false) || answer.trim().length === 0;
  const expectedAbstain = question.expectedAbstain === true;
  const hotpot = question.dataset === "hotpotqa";
  const goldNormalized = hotpot ? squadNormalizeAnswer(question.answer) : normalizedAnswer(question.answer);
  const exactMatch =
    !expectedAbstain &&
    !abstained &&
    goldNormalized.length > 0 &&
    (hotpot ? squadNormalizeAnswer(answer) : normalizedAnswer(answer)) === goldNormalized;
  const containsGold =
    !expectedAbstain &&
    !abstained &&
    (hotpot ? squadContainsGold(answer, question.answer) : containsSpan(answer, question.answer));
  const f1 = expectedAbstain || abstained ? 0 : hotpot ? squadTokenF1(answer, question.answer) : tokenF1(answer, question.answer);
  const numericMatch = expectedAbstain
    ? null
    : abstained
      ? numericGoldMatch("", question.answer) === null
        ? null
        : false
      : numericGoldMatch(answer, question.answer);
  const shortGold = (hotpot ? squadTokens(question.answer) : tokens(question.answer)).length <= 6;
  const forbiddenValues = expectedAbstain
    ? text(question.metadata.forbiddenValues).split(",").map((value) => value.trim()).filter(Boolean)
    : [];
  const forbiddenHit = [answer, prediction?.answerText ?? ""].some((candidate) =>
    forbiddenValues.some((value) => candidate.replace(/,/g, "").includes(value)),
  );
  // As in eval/edgar_public/check.mjs: an empty answer is not an abstention, and a structured value is an answer.
  const validAbstention = prediction?.meta.status === "abstained" && !prediction.hasStructuredValue;
  const correct = expectedAbstain
    ? validAbstention && !forbiddenHit
    : !abstained && (exactMatch || numericMatch === true || f1 >= 0.8 || (containsGold && shortGold));

  const goldRefs = new Set(question.evidenceRefs.map(normalizedRef));
  const predictedRefs = new Set((prediction?.evidenceRefs ?? []).map(normalizedRef));
  const truePositives = [...predictedRefs].filter((ref) => goldRefs.has(ref)).length;
  const evidencePrecision = predictedRefs.size === 0 ? null : truePositives / predictedRefs.size;
  const evidenceRecall = goldRefs.size === 0 ? null : truePositives / goldRefs.size;
  const evidenceF1 =
    evidencePrecision === null || evidenceRecall === null
      ? null
      : evidencePrecision + evidenceRecall === 0
        ? 0
        : (2 * evidencePrecision * evidenceRecall) / (evidencePrecision + evidenceRecall);

  return {
    id: question.id,
    category: question.category,
    missing,
    abstained,
    exactMatch,
    containsGold,
    tokenF1: f1,
    numericMatch,
    correct,
    evidenceTruePositives: truePositives,
    evidencePredicted: predictedRefs.size,
    evidenceGold: goldRefs.size,
    evidencePrecision,
    evidenceRecall,
    evidenceF1,
    latencyMs: prediction?.latencyMs ?? null,
    meta: prediction?.meta ?? null,
  };
}

export function summarizeGoldRows(rows: GoldScoredRow[]): GoldSummary {
  const numericRows = rows.filter((row) => row.numericMatch !== null);
  const evidenceTruePositives = rows.reduce((sum, row) => sum + row.evidenceTruePositives, 0);
  const evidencePredicted = rows.reduce((sum, row) => sum + row.evidencePredicted, 0);
  const evidenceGold = rows.reduce((sum, row) => sum + row.evidenceGold, 0);
  const evidencePrecision = rate(evidenceTruePositives, evidencePredicted, "predicted evidence refs");
  const evidenceRecall = rate(evidenceTruePositives, evidenceGold, "gold evidence refs");
  const latencies = rows.map((row) => row.latencyMs).filter((value): value is number => value !== null);
  return {
    questions: rows.length,
    answered: rows.filter((row) => !row.abstained).length,
    missing: rows.filter((row) => row.missing).length,
    abstained: rows.filter((row) => row.abstained).length,
    correct: rate(rows.filter((row) => row.correct).length, rows.length, "gold questions"),
    exactMatch: rate(rows.filter((row) => row.exactMatch).length, rows.length, "gold questions"),
    containsGold: rate(rows.filter((row) => row.containsGold).length, rows.length, "gold questions"),
    numericMatch: rate(
      numericRows.filter((row) => row.numericMatch === true).length,
      numericRows.length,
      "single-number gold questions",
    ),
    meanTokenF1: rows.length === 0 ? null : rows.reduce((sum, row) => sum + row.tokenF1, 0) / rows.length,
    evidencePrecision,
    evidenceRecall,
    evidenceF1:
      evidencePrecision === null || evidenceRecall === null
        ? null
        : evidencePrecision.value + evidenceRecall.value === 0
          ? 0
          : (2 * evidencePrecision.value * evidenceRecall.value) / (evidencePrecision.value + evidenceRecall.value),
    latencyP50Ms: percentile(latencies, 0.5),
    latencyP95Ms: percentile(latencies, 0.95),
  };
}

export function buildGoldReport(input: {
  dataset: GoldDatasetId;
  generatedAt: string;
  sourcePath: string;
  sourceSha256: string;
  predictionKind: "offline" | "live";
  predictionPath: string | null;
  predictionSha256: string | null;
  questions: GoldQuestion[];
  predictions: GoldPrediction[];
}): GoldReport {
  const byId = new Map(input.predictions.map((prediction) => [prediction.id, prediction]));
  const rows = input.questions.map((question) => scoreGoldQuestion(question, byId.get(question.id)));
  const categories = [...new Set(rows.map((row) => row.category))].sort();
  return {
    schema: "tavonel.gold_qa_report.v1",
    status: "IMPLEMENTED_NOT_PROVEN",
    generatedAt: input.generatedAt,
    dataset: input.dataset,
    source: { path: input.sourcePath, sha256: input.sourceSha256, questions: input.questions.length },
    predictions: {
      kind: input.predictionKind,
      path: input.predictionPath,
      sha256: input.predictionSha256,
      count: input.predictions.length,
    },
    summary: summarizeGoldRows(rows),
    byCategory: Object.fromEntries(
      categories.map((category) => [category, summarizeGoldRows(rows.filter((row) => row.category === category))]),
    ),
    rows,
  };
}

function reportMetric(report: GoldReport, metric: keyof GoldRegression["deltas"]): number | null {
  if (metric === "correct") return report.summary.correct?.value ?? null;
  if (metric === "meanTokenF1") return report.summary.meanTokenF1;
  return report.summary.evidenceF1;
}

export function compareGoldReports(current: GoldReport, baseline: GoldReport, maxDrop = 0.02): GoldRegression {
  if (!Number.isFinite(maxDrop) || maxDrop < 0 || maxDrop > 1) throw new Error("maxDrop must be between 0 and 1");
  const failures: string[] = [];
  if (current.dataset !== baseline.dataset) failures.push(`dataset changed: ${baseline.dataset} -> ${current.dataset}`);
  if (current.source.questions !== baseline.source.questions) {
    failures.push(`question count changed: ${baseline.source.questions} -> ${current.source.questions}`);
  }
  if (current.source.sha256 !== baseline.source.sha256) failures.push("source sha256 changed; scores are not directly comparable");
  const deltas = {} as GoldRegression["deltas"];
  for (const metric of ["correct", "meanTokenF1", "evidenceF1"] as const) {
    const currentValue = reportMetric(current, metric);
    const baselineValue = reportMetric(baseline, metric);
    deltas[metric] = currentValue === null || baselineValue === null ? null : currentValue - baselineValue;
    if (deltas[metric] !== null && deltas[metric] < -maxDrop) {
      failures.push(`${metric} dropped ${(Math.abs(deltas[metric]) * 100).toFixed(2)} points (max ${(maxDrop * 100).toFixed(2)})`);
    }
  }
  return { baselineGeneratedAt: baseline.generatedAt, maxDrop, deltas, failures };
}

function formatRate(value: Rate | null): string {
  return value === null ? "n/a" : `${(value.value * 100).toFixed(1)}% (${value.numerator}/${value.denominator})`;
}

function formatNumber(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(3);
}

export function renderGoldMarkdown(report: GoldReport, regression?: GoldRegression): string {
  const lines = [
    `# Gold QA report — ${report.dataset}`,
    "",
    `Status: **${report.status}**. Deterministic proxy scoring; not an LLM judge and not an entailment check.`,
    "",
    `- Generated: ${report.generatedAt}`,
    `- Source: \`${report.source.path}\` (${report.source.questions} questions, sha256 ${report.source.sha256})`,
    `- Predictions: ${report.predictions.kind}, ${report.predictions.count} rows`,
    "",
    "| metric | value |",
    "|---|---|",
    `| correct | ${formatRate(report.summary.correct)} |`,
    `| exact match | ${formatRate(report.summary.exactMatch)} |`,
    `| contains gold | ${formatRate(report.summary.containsGold)} |`,
    `| numeric match | ${formatRate(report.summary.numericMatch)} |`,
    `| mean token F1 | ${formatNumber(report.summary.meanTokenF1)} |`,
    `| evidence precision | ${formatRate(report.summary.evidencePrecision)} |`,
    `| evidence recall | ${formatRate(report.summary.evidenceRecall)} |`,
    `| evidence F1 | ${formatNumber(report.summary.evidenceF1)} |`,
    `| missing / abstained | ${report.summary.missing} / ${report.summary.abstained} |`,
    `| latency p50 / p95 ms | ${report.summary.latencyP50Ms ?? "n/a"} / ${report.summary.latencyP95Ms ?? "n/a"} |`,
    "",
    "## By category",
    "",
    "| category | questions | correct | mean token F1 | evidence F1 |",
    "|---|---:|---:|---:|---:|",
    ...Object.entries(report.byCategory).map(
      ([category, summary]) =>
        `| ${category} | ${summary.questions} | ${formatRate(summary.correct)} | ${formatNumber(summary.meanTokenF1)} | ${formatNumber(summary.evidenceF1)} |`,
    ),
  ];
  if (regression) {
    lines.push(
      "",
      "## Regression comparison",
      "",
      `- Baseline: ${regression.baselineGeneratedAt}`,
      `- Max allowed drop: ${(regression.maxDrop * 100).toFixed(2)} points`,
      `- Deltas: correct ${formatNumber(regression.deltas.correct)}, token F1 ${formatNumber(regression.deltas.meanTokenF1)}, evidence F1 ${formatNumber(regression.deltas.evidenceF1)}`,
      regression.failures.length === 0 ? "- Result: PASS" : `- Result: FAIL — ${regression.failures.join("; ")}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export type GoldCollectionMap = Record<string, string | null>;

function collectionMapValue(value: unknown, label: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value.trim() || null;
  if (!isRecord(value)) throw new Error(`${label} must be a collection id string, an object, or null`);
  for (const key of ["collection_id", "collectionId", "id", "collection"]) {
    if (!(key in value)) continue;
    const inner = value[key];
    if (inner === null || inner === undefined) return null;
    if (typeof inner !== "string") throw new Error(`${label}.${key} must be a string or null`);
    return inner.trim() || null;
  }
  throw new Error(`${label} has no collection_id`);
}

/**
 * Reads a collection map in either the flat `{questionId: "collection-..."}` form or the
 * LongMemEval draft shape `{questionId: {collection_id: null | "collection-...", ...}}`.
 * Null entries stay null: the resolver treats them as unmapped instead of guessing a fallback.
 */
export function parseGoldCollectionMap(input: unknown): GoldCollectionMap {
  let raw = input;
  if (isRecord(raw)) {
    for (const key of ["collections", "collectionMap", "collection_map", "map"]) {
      if (isRecord(raw[key])) {
        raw = raw[key];
        break;
      }
    }
  }
  const record = asRecord(raw, "collection map");
  const map: GoldCollectionMap = {};
  for (const [key, value] of Object.entries(record)) {
    const name = key.trim();
    if (!name) continue;
    map[name] = collectionMapValue(value, `collection map[${key}]`);
  }
  return map;
}

export type GoldCollectionResolution = {
  collectionId: string | null;
  matchedKey: string | null;
  reason: "mapped" | "null-mapping" | "fallback" | "unmapped";
};

export function goldCollectionLookupKeys(question: GoldQuestion): string[] {
  return [
    question.id,
    text(question.metadata.company),
    text(question.metadata.docName),
    question.category,
    question.dataset,
  ].filter(Boolean);
}

export function resolveGoldCollection(
  question: GoldQuestion,
  collections: GoldCollectionMap = {},
  fallbackCollectionId?: string,
): GoldCollectionResolution {
  for (const key of goldCollectionLookupKeys(question)) {
    if (Object.prototype.hasOwnProperty.call(collections, key)) {
      const mapped = collections[key];
      if (mapped) return { collectionId: mapped, matchedKey: key, reason: "mapped" };
      return { collectionId: null, matchedKey: key, reason: "null-mapping" };
    }
  }
  const fallback = fallbackCollectionId?.trim();
  if (fallback) return { collectionId: fallback, matchedKey: null, reason: "fallback" };
  return { collectionId: null, matchedKey: null, reason: "unmapped" };
}

export type GoldCollectionMiss = { id: string; reason: "null-mapping" | "unmapped"; key: string | null };

export function unresolvedGoldCollections(
  questions: GoldQuestion[],
  collections: GoldCollectionMap = {},
  fallbackCollectionId?: string,
): GoldCollectionMiss[] {
  const misses: GoldCollectionMiss[] = [];
  for (const question of questions) {
    const resolution = resolveGoldCollection(question, collections, fallbackCollectionId);
    if (resolution.collectionId) continue;
    misses.push({
      id: question.id,
      reason: resolution.reason === "null-mapping" ? "null-mapping" : "unmapped",
      key: resolution.matchedKey,
    });
  }
  return misses;
}

export function requireGoldCollection(
  question: GoldQuestion,
  collections: GoldCollectionMap = {},
  fallbackCollectionId?: string,
): string {
  const resolution = resolveGoldCollection(question, collections, fallbackCollectionId);
  if (resolution.collectionId) return resolution.collectionId;
  if (resolution.reason === "null-mapping") {
    throw new Error(
      `collection mapping for ${question.id} (key ${resolution.matchedKey}) is null; fill the collection map before a live run`,
    );
  }
  throw new Error(`no collection mapped for ${question.id}`);
}

const PRODUCTION_HOSTS = [/^(?:www\.)?tavonel\.com$/, /\.tavonel\.com$/, /^tavonel-saas-foundation(?:-[a-z0-9-]+)?\.vercel\.app$/];
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function checkGoldLiveHost(baseUrl: string, allowHosts: string[] = [], allowProduction = false): string {
  const url = new URL(baseUrl);
  if (url.protocol !== "https:" && !LOOPBACK_HOSTS.has(url.hostname)) {
    throw new Error("live Gold QA requires https outside loopback");
  }
  const host = url.hostname.replace(/\.+$/, "");
  const production = PRODUCTION_HOSTS.some((pattern) => pattern.test(host));
  if (production && !allowProduction) throw new Error(`refusing production host ${host}; pass --allow-production explicitly`);
  if (!LOOPBACK_HOSTS.has(host) && !allowHosts.includes(host)) {
    throw new Error(`host ${host} is not allowed; name it with --allow-host`);
  }
  return host;
}

type AskBody = {
  code?: string;
  status?: string;
  answer?: unknown;
  answerMode?: string;
  retrievalPath?: string;
  routeClass?: string;
  degradations?: unknown;
  retrieval?: { routeClass?: string; degradations?: unknown; rerankerApplied?: boolean };
  citations?: Array<{
    excerpt?: unknown;
    evidenceId?: string;
    sessionId?: string;
    docName?: string;
    doc_name?: string;
    pageNumber1?: number;
    evidence_page_num?: number;
  }>;
};

export function createGoldLiveAnswerer(options: {
  baseUrl: string | undefined;
  token: string | undefined;
  collectionId?: string;
  collections?: GoldCollectionMap | Record<string, unknown>;
  allowHosts?: string[];
  allowProduction?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}): (question: GoldQuestion) => Promise<GoldPrediction> {
  const {
    baseUrl,
    token,
    collectionId,
    collections = {},
    allowHosts = [],
    allowProduction = false,
    fetchImpl = fetch,
    now = () => performance.now(),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = options;
  if (!token) throw new Error("TAVONEL_EVAL_WORKSPACE_TOKEN is not set");
  if (!baseUrl) throw new Error("--live-base-url is required for live Gold QA");
  checkGoldLiveHost(baseUrl, allowHosts, allowProduction);
  const collectionMap = parseGoldCollectionMap(collections);

  return async (question) => {
    const targetCollection = requireGoldCollection(question, collectionMap, collectionId);
    const url = new URL(`/api/v1/collections/${encodeURIComponent(targetCollection)}/ask`, baseUrl);
    for (let attempt = 0; ; attempt += 1) {
      const started = now();
      const response = await fetchImpl(url, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ question: question.question }),
      });
      const latencyMs = Math.round(now() - started);
      if (response.status === 429 && attempt < 3) {
        const waitSeconds = Math.min(60, Number(response.headers.get("retry-after") ?? "5") || 5);
        await sleep(waitSeconds * 1000);
        continue;
      }
      const body = (await response.json().catch(() => null)) as AskBody | null;
      if (response.status !== 200 || body === null) {
        throw new Error(`ask ${question.id}: HTTP ${response.status} ${body?.code ?? ""}`.trim());
      }
      const evidenceRefs = (body.citations ?? []).flatMap((citation) => {
        const refs: string[] = [];
        if (citation.sessionId) refs.push(citation.sessionId);
        if (citation.evidenceId) refs.push(citation.evidenceId);
        const docName = citation.docName || citation.doc_name;
        const page = citation.pageNumber1 ?? citation.evidence_page_num;
        if (docName) refs.push(typeof page === "number" ? `${docName}#page=${page}` : docName);
        return refs;
      });
      return {
        id: question.id,
        answer: typeof body.answer === "string" ? body.answer : "",
        evidenceRefs: [...new Set(evidenceRefs)],
        abstained: body.status !== undefined && body.status !== "grounded",
        latencyMs,
        meta: {
          code: body.code ?? null,
          status: body.status ?? null,
          answerMode: body.answerMode ?? null,
          retrievalPath: body.retrievalPath ?? null,
          routeClass: body.routeClass ?? body.retrieval?.routeClass ?? null,
          degradations: Array.isArray(body.degradations ?? body.retrieval?.degradations)
            ? ((body.degradations ?? body.retrieval?.degradations) as unknown[]).map(String).join(",")
            : null,
          rerankerApplied: body.retrieval?.rerankerApplied ?? null,
        },
      };
    }
  };
}
