/*
  TAVONEL retrieval gateway -- a thin, authenticated front door to the models the retrieval
  runtime needs (two on Workers AI, plus allowlisted Qwen3 rerankers on DeepInfra), so the Next.js app never holds a Cloudflare account credential.

  Why this exists at all: the retrieval runtime's adapters speak to a model endpoint over HTTPS
  with a bearer key (see nextjs/lib/embedder-adapter-cloudflare.ts). Cloudflare's Workers AI is
  reachable with an *account API token*, which would put an account-wide credential in a Vercel
  environment variable. Deploying a Worker with an `AI` binding instead means the account
  credential never leaves Cloudflare: what Vercel holds is one random secret this Worker checks
  and nothing else can be done with.

  The wire contract is this repository's own, versioned, and deliberately small:

    POST /embed   {"inputs": ["..."], "normalize": true}
      -> {"schemaVersion":"tavonel.retrieval_gateway.embed.v1","provider":"cloudflare",
          "model":"@cf/baai/bge-m3","dimension":1024,"normalized":true,"vectors":[[...]]}

    POST /rerank  {"query": "...", "texts": ["..."]}
      -> {"schemaVersion":"tavonel.retrieval_gateway.rerank.v1","provider":"cloudflare",
          "model":"@cf/baai/bge-reranker-base","scores":[{"index":0,"score":0.99}]}

      Optional: "model" (the default, or an id in DEEPINFRA_RERANK_MODELS; anything else is
      refused) and "instruction" (Qwen3 only). A Qwen3 answer says "provider":"deepinfra". When
      DeepInfra is unconfigured or fails, bge answers instead and says so:
          "model":"@cf/baai/bge-reranker-base", "degraded":true,
          "degradation":{"requestedModel":"...","reason":"DEEPINFRA_..."}

    GET /health
      -> {"ok":true,"embedModel":"...","rerankModel":"...","schemaVersion":"..."}

  Invariants the caller relies on and this file enforces:
    - A vector is returned for every input, in input order, or the whole call is refused. A
      short response would misalign vectors with units, which is worse than a failed call.
    - Every rerank score is returned for every text (no top_k), because the adapter treats a
      missing candidate as a failed rerank and degrades to the fused order.
    - Normalization is applied here when asked for, so the adapter's declared `normalize: true`
      identity is true of the vectors it receives, not a hope about the provider.
    - Nothing about a request's text is logged or stored. A provider failure is logged as counts
      plus the provider's error message, with the message withheld if it repeats any input.
*/

import { DEEPINFRA_RERANK_MODELS, deepInfraRerank, validInstruction, type DeepInfraFailureReason } from "./deepinfra-rerank";

const EMBED_MODEL = "@cf/baai/bge-m3";
const RERANK_MODEL = "@cf/baai/bge-reranker-base";
const EMBED_SCHEMA = "tavonel.retrieval_gateway.embed.v1";
const RERANK_SCHEMA = "tavonel.retrieval_gateway.rerank.v1";

const MAX_INPUTS = 64;
const MAX_INPUT_CHARS = 8_000;
const MAX_QUERY_CHARS = 2_000;
const MAX_TEXTS = 64;
const MAX_TEXT_CHARS = 4_000;

export interface Env {
  AI: { run(model: string, input: unknown): Promise<unknown> };
  TAVONEL_RETRIEVAL_GATEWAY_TOKEN: string;
  /** Worker secret. Absent means every Qwen3 request is answered by bge, marked degraded. */
  DEEPINFRA_API_KEY?: string;
  /** Optional Qwen3 task instruction used when a request names none. */
  QWEN3_RERANK_INSTRUCTION?: string;
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

const refuse = (code: string, status = 400) => json({ code }, status);

function authorized(request: Request, env: Env): boolean {
  const expected = (env.TAVONEL_RETRIEVAL_GATEWAY_TOKEN ?? "").trim();
  // Fail closed: an unset secret refuses every call rather than opening the door.
  if (expected.length === 0) return false;
  const header = request.headers.get("authorization") ?? "";
  if (!header.startsWith("Bearer ")) return false;
  const given = header.slice("Bearer ".length).trim();
  // Length is compared first so the loop below always runs over the longer of the two, and the
  // comparison itself is constant-time in the length that matches.
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < given.length; i += 1) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

function textArray(value: unknown, maxItems: number, maxChars: number): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxItems) return null;
  if (!value.every((entry) => typeof entry === "string" && entry.length > 0 && entry.length <= maxChars)) return null;
  return value as string[];
}

function unitNormalize(vector: number[]): number[] {
  let sum = 0;
  for (const component of vector) sum += component * component;
  const norm = Math.sqrt(sum);
  if (!Number.isFinite(norm) || norm === 0) return vector;
  return vector.map((component) => component / norm);
}

/** The provider's own explanation, cut short and dropped whole if it quotes the request. */
function providerError(error: unknown, inputs: readonly string[]) {
  const raw = error instanceof Error ? error.message : String(error);
  const code = /^(?:\w*Error: )?(\d{3,5}):/.exec(raw)?.[1];
  // Any 12-character run shared with an input counts as a quote; shorter inputs must not appear at all.
  const joined = inputs.join("\n");
  let echoes = inputs.some((input) => input.length < 12 && input.trim().length > 2 && raw.includes(input));
  for (let at = 0; !echoes && at + 12 <= raw.length; at += 1) echoes = joined.includes(raw.slice(at, at + 12));
  return {
    providerCode: code ? Number(code) : null,
    name: error instanceof Error ? error.name.slice(0, 64) : null,
    message: echoes ? "[withheld: repeats input]" : raw.slice(0, 300),
  };
}

async function embed(env: Env, body: Record<string, unknown>): Promise<Response> {
  const inputs = textArray(body.inputs, MAX_INPUTS, MAX_INPUT_CHARS);
  if (!inputs) return refuse("EMBED_INPUT_INVALID");
  const normalize = body.normalize !== false;
  let result: unknown;
  try {
    result = await env.AI.run(EMBED_MODEL, { text: inputs });
  } catch (error) {
    const failure = providerError(error, inputs);
    console.error(JSON.stringify({
      event: "embed_provider_failed", ...failure,
      batchSize: inputs.length,
      batchChars: inputs.reduce((sum, text) => sum + text.length, 0),
    }));
    return json({ code: "EMBED_PROVIDER_FAILED", providerCode: failure.providerCode }, 502);
  }
  const rows = (result as { data?: unknown })?.data;
  // Shape is checked, never assumed: an unexpected provider answer must not become vectors.
  if (!Array.isArray(rows) || rows.length !== inputs.length) return refuse("EMBED_PROVIDER_SHAPE_INVALID", 502);
  const vectors: number[][] = [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length === 0) return refuse("EMBED_PROVIDER_SHAPE_INVALID", 502);
    if (!row.every((component) => typeof component === "number" && Number.isFinite(component))) {
      return refuse("EMBED_PROVIDER_SHAPE_INVALID", 502);
    }
    vectors.push(normalize ? unitNormalize(row as number[]) : (row as number[]));
  }
  return json({
    schemaVersion: EMBED_SCHEMA,
    provider: "cloudflare",
    model: EMBED_MODEL,
    dimension: vectors[0]!.length,
    normalized: normalize,
    vectors,
  });
}

async function rerank(env: Env, body: Record<string, unknown>): Promise<Response> {
  const query = typeof body.query === "string" ? body.query : "";
  if (query.length === 0 || query.length > MAX_QUERY_CHARS) return refuse("RERANK_QUERY_INVALID");
  const texts = textArray(body.texts, MAX_TEXTS, MAX_TEXT_CHARS);
  if (!texts) return refuse("RERANK_TEXTS_INVALID");
  const model = body.model === undefined ? RERANK_MODEL : body.model;
  if (typeof model !== "string" || (model !== RERANK_MODEL && !DEEPINFRA_RERANK_MODELS.includes(model))) {
    return refuse("RERANK_MODEL_NOT_ALLOWED");
  }
  if (body.instruction !== undefined && !validInstruction(body.instruction)) return refuse("RERANK_INSTRUCTION_INVALID");

  let degradation: { requestedModel: string; reason: DeepInfraFailureReason } | null = null;
  if (model !== RERANK_MODEL) {
    // A badly set env instruction is ignored rather than sent.
    const instruction = [body.instruction, env.QWEN3_RERANK_INSTRUCTION].find(validInstruction);
    const outcome = await deepInfraRerank(env.DEEPINFRA_API_KEY, model, query, texts, instruction);
    if (outcome.ok) {
      return json({ schemaVersion: RERANK_SCHEMA, provider: "deepinfra", model, scores: outcome.scores });
    }
    degradation = { requestedModel: model, reason: outcome.reason };
    console.error(JSON.stringify({
      event: "rerank_fallback", ...degradation, providerStatus: outcome.status, batchSize: texts.length,
    }));
  }
  let result: unknown;
  try {
    // No top_k: the caller scores every candidate it holds, and a truncated answer would be
    // read as an incomplete rerank (the adapter degrades rather than reorder a partial list).
    result = await env.AI.run(RERANK_MODEL, { query, contexts: texts.map((text) => ({ text })) });
  } catch {
    return refuse("RERANK_PROVIDER_FAILED", 502);
  }
  const rows = (result as { response?: unknown })?.response;
  if (!Array.isArray(rows) || rows.length !== texts.length) return refuse("RERANK_PROVIDER_SHAPE_INVALID", 502);
  const scores: Array<{ index: number; score: number }> = [];
  const seen = new Set<number>();
  for (const row of rows) {
    const id = (row as { id?: unknown })?.id;
    const score = (row as { score?: unknown })?.score;
    if (!Number.isInteger(id) || (id as number) < 0 || (id as number) >= texts.length) {
      return refuse("RERANK_PROVIDER_SHAPE_INVALID", 502);
    }
    if (typeof score !== "number" || !Number.isFinite(score)) return refuse("RERANK_PROVIDER_SHAPE_INVALID", 502);
    if (seen.has(id as number)) return refuse("RERANK_PROVIDER_SHAPE_INVALID", 502);
    seen.add(id as number);
    scores.push({ index: id as number, score });
  }
  scores.sort((a, b) => a.index - b.index);
  return json({
    schemaVersion: RERANK_SCHEMA, provider: "cloudflare", model: RERANK_MODEL, scores,
    ...(degradation ? { degraded: true, degradation } : {}),
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return json({ ok: true, embedModel: EMBED_MODEL, rerankModel: RERANK_MODEL, schemaVersion: EMBED_SCHEMA });
    }
    if (request.method !== "POST") return refuse("METHOD_NOT_ALLOWED", 405);
    if (url.pathname !== "/embed" && url.pathname !== "/rerank") return refuse("NOT_FOUND", 404);
    if (!authorized(request, env)) return refuse("UNAUTHORIZED", 401);
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return refuse("BODY_INVALID");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) return refuse("BODY_INVALID");
    return url.pathname === "/embed"
      ? embed(env, body as Record<string, unknown>)
      : rerank(env, body as Record<string, unknown>);
  },
};
