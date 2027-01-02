import type { RerankerAdapter, RerankerCandidate, RerankerInvokeOptions, RerankerModelIdentity, RerankerResult } from "./reranker-adapter";
import {
  HOSTED_EMBEDDER_REQUEST_TIMEOUT_MS,
  looksLikeHostedRetrievalUrl,
  type HostedRetrievalConnection,
} from "./embedder-adapter-cloudflare";
import { CLOUDFLARE_GATEWAY_RERANK_MODEL } from "./retrieval-profile";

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
 * recipe is not served by this Workers AI model; switching profiles
 * requires a new profile + reindex (see docs/runbooks/RERANKER_8192_CONFIG_2026-12-19.md).
 */
export const HOSTED_RERANKER_MAX_TEXT_CHARS = 3_500;
export const HOSTED_RERANKER_SCHEMA = "tavonel.retrieval_gateway.rerank.v1";
/* Max-passage reading (off unless asked): window size and overlap as measured offline (ViDoRe V3 HR/CS). */
export const MAX_PASSAGE_WINDOW_CHARS = 1_400;
export const MAX_PASSAGE_OVERLAP_CHARS = 200;
/** Gateway calls in flight per rerank under max-passage; without it the calls stay sequential. */
export const MAX_PASSAGE_CONCURRENCY = 4;

/** The "[Date: ...]" line buildRerankText (temporal-rerank.ts) puts in front of a dated unit. */
const DATE_PREFIX = /^\[Date: [^\]\n]*\] /;

/**
 * Overlapping windows over a long text, cut at the last newline in a window's second half when there is
 * one. A dated text keeps its date on every window. A text that fits one window is returned unchanged.
 */
export function passageWindows(text: string): string[] {
  const prefix = DATE_PREFIX.exec(text)?.[0] ?? "";
  const body = text.slice(prefix.length);
  if (body.length <= MAX_PASSAGE_WINDOW_CHARS) return [text];
  const windows: string[] = [];
  for (let start = 0; ;) {
    let end = Math.min(body.length, start + MAX_PASSAGE_WINDOW_CHARS);
    if (end < body.length) {
      const newline = body.lastIndexOf("\n", end - 1);
      if (newline >= start + MAX_PASSAGE_WINDOW_CHARS / 2) end = newline;
    }
    const window = body.slice(start, end);
    if (window.trim().length > 0) windows.push(prefix + window);
    if (end >= body.length) break;
    start = end - MAX_PASSAGE_OVERLAP_CHARS;
  }
  return windows.length > 0 ? windows : [text.slice(0, MAX_PASSAGE_WINDOW_CHARS)];
}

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
  behavior: { maxPassage?: boolean; temporalProbabilityScores?: boolean } = {},
): RerankerAdapter {
  const maxPassage = behavior.maxPassage === true;
  const endpoint = config.url.trim().replace(/\/$/, "");
  const timeoutMs = config.timeoutMs ?? HOSTED_RERANKER_REQUEST_TIMEOUT_MS;

  return {
    identity: () => identity,
    ...(maxPassage ? { maxPassageRrf: true } : {}),
    ...(behavior.temporalProbabilityScores === true ? { temporalProbabilityScores: true } : {}),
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
      // Under max-passage each candidate becomes one entry per window, all under its own id.
      const passages = maxPassage
        ? candidates.flatMap((candidate) => passageWindows(candidate.text).map((text) => ({ id: candidate.id, text })))
        : candidates;
      const chunks: RerankerCandidate[][] = [];
      for (let start = 0; start < passages.length; start += HOSTED_RERANKER_MAX_CANDIDATES) {
        chunks.push(passages.slice(start, start + HOSTED_RERANKER_MAX_CANDIDATES));
      }

      let totalAttempts = 0;
      let next = 0;
      const scored: Array<Array<{ id: string; score: number }>> = [];
      const failures: Array<{ reason: string; timedOut: boolean }> = [];
      // One worker is the sequential loop; after a failure no further chunk is sent.
      const worker = async () => {
        while (failures.length === 0 && next < chunks.length) {
          const index = next++;
          const outcome = await rerankChunk(chunks[index]!);
          totalAttempts += outcome.attempts;
          if (outcome.ok) scored[index] = outcome.ranked;
          else failures.push(outcome);
        }
      };
      await Promise.all(Array.from({ length: Math.min(maxPassage ? MAX_PASSAGE_CONCURRENCY : 1, chunks.length) }, worker));
      const failure = failures[0];
      if (failure) {
        return {
          status: "error",
          reason: failure.reason,
          receipt: errorReceipt(Date.now() - startedAt, failure.timedOut, totalAttempts),
        };
      }
      let rankedAll = scored.flat();
      if (maxPassage) {
        const best = new Map<string, number>();
        for (const entry of rankedAll) best.set(entry.id, Math.max(entry.score, best.get(entry.id) ?? -Infinity));
        rankedAll = candidates.map((candidate) => ({ id: candidate.id, score: best.get(candidate.id)! }));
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
              // Named only for a non-default serving reranker, so the default request is unchanged.
              ...(config.providerModelId && config.providerModelId !== CLOUDFLARE_GATEWAY_RERANK_MODEL
                ? { model: config.providerModelId }
                : {}),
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
