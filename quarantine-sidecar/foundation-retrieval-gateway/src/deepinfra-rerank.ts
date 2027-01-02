/*
  Qwen3 reranking through DeepInfra, for the two allowlisted models only.

  Off unless both are true: the caller names one of these models, and the Worker holds
  DEEPINFRA_API_KEY (`wrangler secret put`, never in vars, source or a committed file).

  Wire shape (DeepInfra model API page, read 2027-01-03; not yet confirmed by a live call):
    POST /v1/inference/<model>  {"queries":[...], "documents":[...], "instruction"?: "..."}
      -> {"scores":[...]}
  `documents` must be as long as `queries`, so the one query is repeated once per document.
  The Qwen chat template is not built here: DeepInfra takes the instruction as its own field,
  and wrapping the strings as well could apply the template twice.
*/

export const DEEPINFRA_RERANK_MODELS: readonly string[] = ["Qwen/Qwen3-Reranker-4B", "Qwen/Qwen3-Reranker-0.6B"];
export const MAX_INSTRUCTION_CHARS = 500;
/** Shorter than the caller's 15s request timeout, so the fallback still has time to answer. */
export const DEEPINFRA_TIMEOUT_MS = 8_000;
const DEEPINFRA_ENDPOINT = "https://api.deepinfra.com/v1/inference/";

export type DeepInfraFailureReason =
  | "DEEPINFRA_NOT_CONFIGURED"
  | "DEEPINFRA_REQUEST_FAILED"
  | "DEEPINFRA_HTTP_ERROR"
  | "DEEPINFRA_SHAPE_INVALID";

export type DeepInfraOutcome =
  | { ok: true; scores: Array<{ index: number; score: number }> }
  | { ok: false; reason: DeepInfraFailureReason; status: number | null };

/** One line of plain text, without chat-template control tokens. */
export function validInstruction(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= MAX_INSTRUCTION_CHARS
    && !/[\u0000-\u001f\u007f]|<\|/.test(value);
}

/** The DeepInfra request body. With no instruction the field is left out and the model's default applies. */
export function qwen3RerankInput(query: string, texts: readonly string[], instruction?: string) {
  return {
    queries: texts.map(() => query),
    documents: [...texts],
    ...(instruction ? { instruction } : {}),
  };
}

/** Never throws and never returns provider text: a provider message may repeat the request. */
export async function deepInfraRerank(
  apiKey: string | undefined,
  model: string,
  query: string,
  texts: readonly string[],
  instruction?: string,
): Promise<DeepInfraOutcome> {
  const key = (apiKey ?? "").trim();
  if (!key) return { ok: false, reason: "DEEPINFRA_NOT_CONFIGURED", status: null };
  let response: Response;
  try {
    response = await fetch(DEEPINFRA_ENDPOINT + model, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify(qwen3RerankInput(query, texts, instruction)),
      // Workers' fetch has no "error" mode; "manual" leaves a redirect as a non-ok response.
      redirect: "manual",
      signal: AbortSignal.timeout(DEEPINFRA_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, reason: "DEEPINFRA_REQUEST_FAILED", status: null };
  }
  if (!response.ok) return { ok: false, reason: "DEEPINFRA_HTTP_ERROR", status: response.status };
  let scores: unknown;
  try {
    scores = ((await response.json()) as { scores?: unknown } | null)?.scores;
  } catch {
    return { ok: false, reason: "DEEPINFRA_SHAPE_INVALID", status: response.status };
  }
  // One finite score per document, in document order, or nothing.
  if (
    !Array.isArray(scores) || scores.length !== texts.length ||
    !scores.every((score) => typeof score === "number" && Number.isFinite(score))
  ) {
    return { ok: false, reason: "DEEPINFRA_SHAPE_INVALID", status: response.status };
  }
  return { ok: true, scores: (scores as number[]).map((score, index) => ({ index, score })) };
}
