import {
  digestOf, PROVIDER_CODE_CONTEXT_OVERFLOW, type EmbedderAdapter, type EmbedderInvokeOptions,
  type EmbedderModelIdentity, type EmbedderResult,
} from "./embedder-adapter";

// Hosted backend for EmbedderAdapter: the TAVONEL retrieval gateway
// (quarantine-sidecar/foundation-retrieval-gateway) in front of Cloudflare Workers AI's
// `@cf/baai/bge-m3`.
//
// Why a hosted provider and not the RunPod TEI endpoint this runtime shipped with: the TEI
// endpoints scale to zero, so the first query after idle answered HTTP 409 in 1.4 s and the
// pipeline degraded to lexical-only -- silently, for a month (deliverables/
// tavonel-gold-qa-benchmark-2026-12-12.md §3). Keeping a worker warm was quoted at ≈$245/month
// per endpoint. A per-token provider has no fixed cost and no cold start.
//
// What this adapter is careful about, and why:
//
//   TIME+BOUNDED RETRY  A single attempt is what made a 409 into a permanent degradation. One
//                       retry, on a transport error / timeout / 429 / 5xx only, is enough to
//                       absorb a transient upstream hiccup without doubling the latency budget
//                       of a request that is going to fail anyway.
//   SHAPE + IDENTITY    The gateway's answer must report the model, dimension and normalization
//                       this adapter claims in `identity()`; vectors are checked for count,
//                       dimension and finiteness. A provider that answers with something else is
//                       a provider_error, never trusted output (same rule as the RunPod adapter).
//   RECEIPT             Every call returns a receipt with input/output digests and duration, so
//                       a silent degradation cannot happen again: `attempts` and `providerModel`
//                       say what actually happened, not what was intended.
//   ALLOWLIST           The URL must be https (localhost excepted for tests) and its host must be
//                       one the deployment named. A URL that ends up in configuration by accident
//                       is not a destination.
export type HostedRetrievalConnection = {
  url: string;
  apiKey: string;
  timeoutMs?: number;
  /** The provider's own catalogue id for the model (Cloudflare's `@cf/...` handle). */
  providerModelId?: string;
};

export const HOSTED_EMBEDDER_REQUEST_TIMEOUT_MS = 15_000;
export const HOSTED_EMBEDDER_MAX_INPUTS = 32;
/**
 * BGE-M3 reads 8,192 tokens, and the TEI deployment this replaced truncated at exactly that
 * limit; a compiled unit may hold up to 20,000 characters (0020), so an untruncated request
 * would be refused by the gateway and fail every compile over one long section. The cut is the
 * same one the previous backend made, applied here so the digest in the receipt is the text that
 * was actually embedded.
 */
export const HOSTED_EMBEDDER_MAX_INPUT_CHARS = 8_000;

export const HOSTED_EMBEDDER_SCHEMA = "tavonel.retrieval_gateway.embed.v1";

/** https (or localhost for tests) and a host the deployment allowed by name. */
export function looksLikeHostedRetrievalUrl(url: string, allowedHosts: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "localhost" || host === "127.0.0.1") return parsed.protocol === "http:" || parsed.protocol === "https:";
  if (parsed.protocol !== "https:") return false;
  return allowedHosts.some((allowed) => {
    const normalized = allowed.trim().toLowerCase();
    if (normalized.length === 0) return false;
    // An entry may be a suffix (`.workers.dev`) or an exact host.
    return normalized.startsWith(".") ? host.endsWith(normalized) : host === normalized;
  });
}

type GatewayEmbedResponse = {
  schemaVersion?: unknown;
  provider?: unknown;
  model?: unknown;
  dimension?: unknown;
  normalized?: unknown;
  vectors?: unknown;
};

function qualifyVectors(
  payload: GatewayEmbedResponse,
  identity: EmbedderModelIdentity,
  servedAs: string,
  expectedCount: number,
): string | null {
  if (payload.schemaVersion !== HOSTED_EMBEDDER_SCHEMA) return "retrieval gateway embed response has an unknown schema";
  if (payload.model !== servedAs) return `retrieval gateway served ${String(payload.model)}, not ${servedAs}`;
  if (payload.dimension !== identity.dimension) return `retrieval gateway reports ${String(payload.dimension)}D, not ${identity.dimension}D`;
  if (payload.normalized !== identity.normalize) return "retrieval gateway vectors are not normalized as the profile declares";
  if (!Array.isArray(payload.vectors) || payload.vectors.length !== expectedCount) return "retrieval gateway returned the wrong number of vectors";
  for (const vector of payload.vectors) {
    if (
      !Array.isArray(vector) || vector.length !== identity.dimension ||
      !vector.every((component) => typeof component === "number" && Number.isFinite(component))
    ) return "retrieval gateway returned a vector that is not one the profile can use";
  }
  return null;
}

async function sha256Hex(value: string): Promise<string> {
  const { createHash } = await import("node:crypto");
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** One retry on the failures a second attempt can actually fix. */
function retryable(status: number | null, timedOut: boolean, failed: boolean): boolean {
  if (failed) return true;
  if (timedOut) return true;
  if (status === null) return true;
  return status === 429 || status >= 500;
}

const RETRY_DELAY_MS = 250;

/**
 * Why the gateway refused, from fields that cannot carry request text: its own code, the provider's
 * numeric code, or the number on a Cloudflare edge error page. The body itself is never logged.
 */
async function upstreamError(response: Response): Promise<{ code: string | null; providerCode: number | null }> {
  const body = await response.text().catch(() => "");
  let parsed: { code?: unknown; providerCode?: unknown } | null = null;
  try {
    parsed = JSON.parse(body) as { code?: unknown; providerCode?: unknown };
  } catch {
    // An edge error page is not JSON.
  }
  const code = typeof parsed?.code === "string" && /^[A-Z0-9_]{1,64}$/.test(parsed.code) ? parsed.code : null;
  const edge = /\berror code:? (\d{3,5})\b/i.exec(body)?.[1];
  const providerCode = typeof parsed?.providerCode === "number" ? parsed.providerCode : edge ? Number(edge) : null;
  return { code, providerCode };
}

export function createHostedEmbedderAdapter(
  identity: EmbedderModelIdentity,
  config: HostedRetrievalConnection,
  allowedHosts: readonly string[],
  fetcher: typeof fetch = fetch,
): EmbedderAdapter {
  const endpoint = config.url.trim().replace(/\/$/, "");
  const timeoutMs = config.timeoutMs ?? HOSTED_EMBEDDER_REQUEST_TIMEOUT_MS;

  async function call(texts: string[], options: EmbedderInvokeOptions | undefined): Promise<EmbedderResult> {
    const startedAt = Date.now();
    const prepared = options?.instruction ? texts.map((text) => `${options.instruction} ${text}`) : texts;
    const inputs = prepared.map((text) => (text.length > HOSTED_EMBEDDER_MAX_INPUT_CHARS
      ? text.slice(0, HOSTED_EMBEDDER_MAX_INPUT_CHARS)
      : text));
    const truncatedInputs = prepared.filter((text, index) => text.length !== inputs[index]!.length).length;
    const receiptBase = {
      provider: identity.provider,
      model: identity.model,
      revision: identity.revision,
      dimension: identity.dimension,
      normalize: identity.normalize,
      runtimeImage: identity.runtimeImage,
      instruction: options?.instruction,
      providerModel: config.providerModelId ?? identity.model,
      truncatedInputs,
    };
    const inputDigest = `sha256:${await sha256Hex(JSON.stringify(inputs))}`;
    const errorReceipt = (durationMs: number, timedOut: boolean, attempts: number) => ({
      ...receiptBase,
      inputDigest,
      outputDigest: null,
      durationMs,
      timedOut,
      attempts,
    });

    if (!looksLikeHostedRetrievalUrl(endpoint, allowedHosts)) {
      return {
        status: "error",
        reason: "retrieval gateway URL failed the allowlist check",
        receipt: errorReceipt(0, false, 0),
      };
    }
    if (texts.length === 0) {
      return { status: "error", reason: "no texts to embed", receipt: errorReceipt(0, false, 0) };
    }
    if (texts.length > HOSTED_EMBEDDER_MAX_INPUTS) {
      return {
        status: "error",
        reason: `embed request of ${texts.length} texts exceeds the ${HOSTED_EMBEDDER_MAX_INPUTS} the gateway accepts`,
        receipt: errorReceipt(0, false, 0),
      };
    }

    const headers: Record<string, string> = { "content-type": "application/json" };
    const apiKey = (config.apiKey || "").trim();
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      let response: Response | null = null;
      let timedOut = false;
      let failed = false;
      try {
        response = await fetcher(`${endpoint}/embed`, {
          method: "POST",
          headers,
          body: JSON.stringify({ inputs, normalize: identity.normalize }),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        failed = true;
        timedOut = error instanceof Error && error.name === "TimeoutError";
      }

      const status = response?.status ?? null;
      if (failed || !response || !response.ok) {
        let providerCode: number | null = null;
        // Server-side failures only: counts and codes, never texts, the URL or the key.
        if (status === null || status >= 500) {
          const upstream = response ? await upstreamError(response) : { code: null, providerCode: null };
          console.warn(JSON.stringify({
            event: "embed_provider_failed", status, ...upstream, attempt,
            batchSize: inputs.length,
            batchChars: inputs.reduce((sum, text) => sum + text.length, 0),
            timedOut,
          }));
          providerCode = upstream.providerCode;
        }
        // A context overflow is a property of the batch: the caller has to send a smaller one.
        const overflow = providerCode === PROVIDER_CODE_CONTEXT_OVERFLOW;
        if (attempt === 1 && !overflow && retryable(status, timedOut, failed)) {
          await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
          continue;
        }
        const reason = failed
          ? timedOut
            ? "retrieval gateway embed request timed out"
            : "retrieval gateway embed request failed (network)"
          : `retrieval gateway embed endpoint returned HTTP ${status}`;
        return {
          status: "error",
          reason,
          receipt: errorReceipt(Date.now() - startedAt, timedOut, attempt),
          ...(providerCode === null ? {} : { providerCode }),
        };
      }

      let payload: GatewayEmbedResponse | null = null;
      try {
        payload = await response.json() as GatewayEmbedResponse;
      } catch {
        return {
          status: "error",
          reason: "retrieval gateway embed response is not JSON",
          receipt: errorReceipt(Date.now() - startedAt, false, attempt),
        };
      }
      const refusal = qualifyVectors(payload, identity, config.providerModelId ?? identity.model, texts.length);
      if (refusal) {
        return {
          status: "error",
          reason: refusal,
          receipt: errorReceipt(Date.now() - startedAt, false, attempt),
        };
      }

      const vectors = payload.vectors as number[][];
      const outputDigest = `sha256:${await sha256Hex(JSON.stringify(vectors))}`;
      return {
        status: "ok",
        vectors,
        receipt: {
          ...receiptBase,
          inputDigest,
          outputDigest,
          durationMs: Date.now() - startedAt,
          timedOut: false,
          attempts: attempt,
        },
      };
    }

    // Unreachable: the loop returns on every path.
    return {
      status: "error",
      reason: "retrieval gateway embed request was not attempted",
      receipt: errorReceipt(Date.now() - startedAt, false, 0),
    };
  }

  return {
    identity: () => identity,
    endpointId: () => digestOf(endpoint),
    embedDocuments: (texts, options) => call(texts, options),
    embedQuery: (text, options) => call([text], options),
  };
}
