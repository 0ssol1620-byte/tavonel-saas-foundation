import type { RerankerAdapter, RerankerCandidate, RerankerInvokeOptions, RerankerModelIdentity, RerankerResult } from "./reranker-adapter";
import {
  HOSTED_EMBEDDER_REQUEST_TIMEOUT_MS,
  looksLikeHostedRetrievalUrl,
  type HostedRetrievalConnection,
} from "./embedder-adapter-cloudflare";

// Hosted backend for RerankerAdapter: the TAVONEL retrieval gateway in front of Cloudflare
// Workers AI's `@cf/baai/bge-reranker-base`. See embedder-adapter-cloudflare.ts for why the
// runtime moved off the RunPod TEI endpoint (cold-start 409 -> silent lexical-only service).
//
// Two rules carried over from the TEI adapter, for the same reasons:
//   - every candidate is scored; a partial answer is a failed rerank. `rerankWithFallback`
//     (reranker-adapter.ts) degrades to the RRF-fused order on any error, so a missing candidate
//     id must never be read as "ranked last".
//   - the response is validated (indices in range, unique, finite scores) before it is trusted.
export const HOSTED_RERANKER_REQUEST_TIMEOUT_MS = HOSTED_EMBEDDER_REQUEST_TIMEOUT_MS;
/**
 * The gateway accepts at most 32 texts per rerank call, while the retrieval pipeline's
 * candidate window is 50 (DEFAULT_CANDIDATE_LIMIT). Rejecting the whole rerank for that
 * mismatch degraded every large-corpus answer to `reranker_unavailable`, so the adapter
 * chunks instead: a cross-encoder score is a property of the (query, text) pair, so scores
 * from separate calls stay comparable when merged.
 */
export const HOSTED_RERANKER_MAX_CANDIDATES = 32;
/**
 * BGE-RERANKER-BASE scores the first 512 tokens of the pair and nothing after them, while a
 * corpus unit may hold up to 20,000 characters (0020). The gateway refuses a text over its own
 * cap rather than truncating silently, so the adapter sends the window the model actually reads:
 * without this, one long section failed the whole rerank call and every answer degraded to
 * `reranker_unavailable` while both roles were selected. The 8,192-token bge-reranker-v2-m3
 * path (retrieval-runtime/main.py) is not served by this Workers AI model; switching profiles
 * requires a new profile + reindex (see docs/runbooks/RERANKER_8192_CONFIG_2026-12-19.md).
 */
export const HOSTED_RERANKER_MAX_TEXT_CHARS = 3_500;
export const HOSTED_RERANKER_SCHEMA = "tavonel.retrieval_gateway.rerank.v1";

type GatewayRerankResponse = {
  schemaVersion?: unknown;
  provider?: unknown;
  model?: unknown;
  scores?: unknown;
};

function qualifyRerank(
  payload: GatewayRerankResponse,
  servedAs: string,
  expectedCount: number,
): string | null {
  if (payload.schemaVersion !== HOSTED_RERANKER_SCHEMA) return "retrieval gateway rerank response has an unknown schema";
  if (payload.model !== servedAs) return `retrieval gateway served ${String(payload.model)}, not ${servedAs}`;
  if (!Array.isArray(payload.scores) || payload.scores.length !== expectedCount) {
    return "retrieval gateway did not score every candidate";
  }
  const seen = new Set<number>();
  for (const entry of payload.scores) {
    const index = (entry as { index?: unknown })?.index;
    const score = (entry as { score?: unknown })?.score;
    if (!Number.isInteger(index) || (index as number) < 0 || (index as number) >= expectedCount) return "retrieval gateway scored a candidate that was not sent";
    if (seen.has(index as number)) return "retrieval gateway scored the same candidate twice";
    if (typeof score !== "number" || !Number.isFinite(score)) return "retrieval gateway returned a non-numeric score";
    seen.add(index as number);
  }
  return null;
}

async function sha256Hex(value: string): Promise<string> {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function retryable(status: number | null, timedOut: boolean, failed: boolean): boolean {
  if (failed || timedOut || status === null) return true;
  return status === 429 || status >= 500;
}

const RETRY_DELAY_MS = 250;

export function createHostedRerankerAdapter(
  identity: RerankerModelIdentity,
  config: HostedRetrievalConnection,
  allowedHosts: readonly string[],
  fetcher: typeof fetch = fetch,
): RerankerAdapter {
  const endpoint = config.url.trim().replace(/\/$/, "");
  const timeoutMs = config.timeoutMs ?? HOSTED_RERANKER_REQUEST_TIMEOUT_MS;

  return {
    identity: () => identity,
    rerank: async (
      query: string,
      candidates: RerankerCandidate[],
      options: RerankerInvokeOptions | undefined,
    ): Promise<RerankerResult> => {
      const startedAt = Date.now();
      const receiptBase = {
        provider: identity.provider,
        model: identity.model,
        revision: identity.revision,
        runtimeImage: identity.runtimeImage,
        candidateCount: candidates.length,
        providerModel: config.providerModelId ?? identity.model,
      };
      const inputDigest = `sha256:${await sha256Hex(JSON.stringify({ query, candidates }))}`;
      const errorReceipt = (durationMs: number, timedOut: boolean, attempts: number) => ({
        ...receiptBase,
        inputDigest,
        outputDigest: null,
        durationMs,
        timedOut,
        attempts,
      });

      if (!looksLikeHostedRetrievalUrl(endpoint, allowedHosts)) {
        return { status: "error", reason: "retrieval gateway URL failed the allowlist check", receipt: errorReceipt(0, false, 0) };
      }
      if (candidates.length === 0) {
        return { status: "error", reason: "no candidates to rerank", receipt: errorReceipt(0, false, 0) };
      }
      const headers: Record<string, string> = { "content-type": "application/json" };
      const apiKey = (config.apiKey || "").trim();
      if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

      const windowedQuery = query.length > HOSTED_RERANKER_MAX_TEXT_CHARS
        ? query.slice(0, HOSTED_RERANKER_MAX_TEXT_CHARS)
        : query;
      const chunks: RerankerCandidate[][] = [];
      for (let start = 0; start < candidates.length; start += HOSTED_RERANKER_MAX_CANDIDATES) {
        chunks.push(candidates.slice(start, start + HOSTED_RERANKER_MAX_CANDIDATES));
      }

      let totalAttempts = 0;
      const rankedAll: Array<{ id: string; score: number }> = [];
      for (const chunk of chunks) {
        const outcome = await rerankChunk(chunk);
        totalAttempts += outcome.attempts;
        if (!outcome.ok) {
          return {
            status: "error",
            reason: outcome.reason,
            receipt: errorReceipt(Date.now() - startedAt, outcome.timedOut, totalAttempts),
          };
        }
        rankedAll.push(...outcome.ranked);
      }
      const outputDigest = `sha256:${await sha256Hex(JSON.stringify(rankedAll))}`;
      return {
        status: "ok",
        ranked: rankedAll,
        receipt: { ...receiptBase, inputDigest, outputDigest, durationMs: Date.now() - startedAt, timedOut: false, attempts: totalAttempts },
      };

      async function rerankChunk(
        chunk: RerankerCandidate[],
      ): Promise<
        | { ok: true; ranked: Array<{ id: string; score: number }>; attempts: number }
        | { ok: false; reason: string; timedOut: boolean; attempts: number }
      > {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        let response: Response | null = null;
        let timedOut = false;
        let failed = false;
        try {
          response = await fetcher(`${endpoint}/rerank`, {
            method: "POST",
            headers,
            body: JSON.stringify({
              query: windowedQuery,
              texts: chunk.map((candidate) => (candidate.text.length > HOSTED_RERANKER_MAX_TEXT_CHARS
                ? candidate.text.slice(0, HOSTED_RERANKER_MAX_TEXT_CHARS)
                : candidate.text)),
            }),
            signal: AbortSignal.timeout(options?.timeoutMs ?? timeoutMs),
          });
        } catch (error) {
          failed = true;
          timedOut = error instanceof Error && error.name === "TimeoutError";
        }

        const status = response?.status ?? null;
        if (failed || !response || !response.ok) {
          if (attempt === 1 && retryable(status, timedOut, failed)) {
            await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
            continue;
          }
          const reason = failed
            ? timedOut
              ? "retrieval gateway rerank request timed out"
              : "retrieval gateway rerank request failed (network)"
            : `retrieval gateway rerank endpoint returned HTTP ${status}`;
          return { ok: false, reason, timedOut, attempts: attempt };
        }

        let payload: GatewayRerankResponse | null = null;
        try {
          payload = await response.json() as GatewayRerankResponse;
        } catch {
          return { ok: false, reason: "retrieval gateway rerank response is not JSON", timedOut: false, attempts: attempt };
        }
        const refusal = qualifyRerank(payload, config.providerModelId ?? identity.model, chunk.length);
        if (refusal) {
          return { ok: false, reason: refusal, timedOut: false, attempts: attempt };
        }

        const ranked = (payload.scores as Array<{ index: number; score: number }>)
          .map((entry) => ({ id: chunk[entry.index]!.id, score: entry.score }));
        return { ok: true, ranked, attempts: attempt };
      }

      return { ok: false, reason: "retrieval gateway rerank request was not attempted", timedOut: false, attempts: 0 };
      }
    },
  };
}
