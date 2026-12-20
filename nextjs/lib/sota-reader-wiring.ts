import type { ContextPacket } from "./context-packet";
import { trustOf } from "./document-content-trust";
import { runSotaReader, type SotaReaderEvidenceUnit, type SotaReaderTransport } from "./sota-reader";

// Glue between the retrieval ContextPacket and sota-reader.ts, for the measurement and Ask routes.

export const SOTA_READER_WIRING_ENV = Object.freeze({
  enable: "TAVONEL_SOTA_MEASUREMENT_READER",
  baseUrl: "TAVONEL_SOTA_MEASUREMENT_READER_BASE_URL",
  apiKey: "TAVONEL_SOTA_MEASUREMENT_READER_API_KEY",
});

/** Ask's own flag and provider, so enabling the measurement arm never enables a tenant path. */
export const SOTA_ASK_READER_ENV = Object.freeze({
  enable: "TAVONEL_SOTA_ASK_READER", // "all" or "collections:<id>,<id>", as TAVONEL_ASK_FACET_RETRIEVAL
  baseUrl: "TAVONEL_SOTA_ASK_READER_BASE_URL",
  apiKey: "TAVONEL_SOTA_ASK_READER_API_KEY",
});

const ASK_TOTAL_TIMEOUT_MS = 30_000; // leaves retrieval and the release checks room inside maxDuration

const CALL_TIMEOUT_MS = 20_000;
const TOTAL_TIMEOUT_MS = 40_000; // under the route's maxDuration of 60 s
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

export function readReaderEndpoint(env: Readonly<Record<string, string | undefined>>): { url: string; apiKey: string } | null {
  if (env[SOTA_READER_WIRING_ENV.enable] !== "enabled") return null;
  return endpointFrom(env[SOTA_READER_WIRING_ENV.baseUrl], env[SOTA_READER_WIRING_ENV.apiKey]);
}

/** Null unless the server flag covers this collection and the provider is configured. */
export function readAskReaderEndpoint(env: Readonly<Record<string, string | undefined>>, collectionId: string): { url: string; apiKey: string } | null {
  const flag = env[SOTA_ASK_READER_ENV.enable]?.trim() ?? "";
  const covered = flag === "all" || (flag.startsWith("collections:")
    && flag.slice("collections:".length).split(",").map((id) => id.trim()).includes(collectionId));
  return covered ? endpointFrom(env[SOTA_ASK_READER_ENV.baseUrl], env[SOTA_ASK_READER_ENV.apiKey]) : null;
}

function endpointFrom(rawBase: string | undefined, rawKey: string | undefined): { url: string; apiKey: string } | null {
  const base = rawBase?.trim().replace(/\/+$/, "") ?? "";
  const apiKey = rawKey?.trim() ?? "";
  if (!base.startsWith("https://") || !apiKey) return null;
  return { url: `${base}/chat/completions`, apiKey };
}

/** One deadline shared by every call the reader makes for one request. */
export function createReaderTransport(endpoint: { url: string; apiKey: string }, fetchImpl: typeof fetch = fetch, totalMs = TOTAL_TIMEOUT_MS): SotaReaderTransport {
  const deadline = AbortSignal.timeout(totalMs);
  return async (request) => {
    const response = await fetchImpl(endpoint.url, {
      method: "POST",
      headers: { authorization: `Bearer ${endpoint.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(request),
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.any([deadline, AbortSignal.timeout(CALL_TIMEOUT_MS)]),
    });
    // Status only: a provider error body may echo the prompt, which is document text.
    if (!response.ok) throw new Error(`reader provider HTTP ${response.status}`);
    return response.json();
  };
}

export function readerInputFromPacket(packet: ContextPacket, validFromByUnitId: Readonly<Record<string, string | null>> = {}) {
  const evidence: SotaReaderEvidenceUnit[] = [];
  const scores: number[] = [];
  let withheld = 0;
  for (const item of packet.items) {
    if (item.evidenceIds.length === 0 || !item.text.trim()) continue; // uncitable, as in answerFromContextPacket
    if (trustOf(item.text).instructionLike) { withheld += 1; continue; }
    const day = validFromByUnitId[item.unitId];
    // One line per unit: a newline in document text must not be able to start a forged "[E#]" line.
    evidence.push({ id: item.unitId, text: item.text.replace(/\s+/g, " ").trim(), validFrom: day && ISO_DAY.test(day) ? day : null });
    if (item.retrieval.rerankerScore !== null) scores.push(item.retrieval.rerankerScore);
  }
  // Packet order is not rank order (chronological packing), so take the max. No score: never escalate.
  return { evidence, top1RerankScore: scores.length ? Math.max(...scores) : -1, withheld };
}

/**
 * The Ask `reader` field. Additive: `answer`, `citations` and the receipt stay the excerpts.
 * A narrow projection on purpose: no notes, evidence text or provider detail leaves the server.
 */
export async function runAskReader(input: {
  endpoint: { url: string; apiKey: string };
  question: string;
  packet: ContextPacket;
  validFromByUnitId?: Readonly<Record<string, string | null>>;
  fetchImpl?: typeof fetch;
}) {
  const { evidence, top1RerankScore, withheld } = readerInputFromPacket(input.packet, input.validFromByUnitId);
  const result = await runSotaReader(
    { question: input.question, evidence, top1RerankScore, config: { enabled: true } },
    { chat: createReaderTransport(input.endpoint, input.fetchImpl ?? fetch, ASK_TOTAL_TIMEOUT_MS) },
  );
  if (!result.ok) return { ok: false as const, code: result.code, withheldUnits: withheld };
  const cited = new Set(result.citedUnitIds);
  return {
    ok: true as const,
    status: result.status,
    answer: result.answer,
    citedEvidenceIds: input.packet.items.filter((item) => cited.has(item.unitId)).flatMap((item) => item.evidenceIds),
    withheldUnits: withheld,
  };
}
