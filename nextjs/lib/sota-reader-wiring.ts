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

export const ASK_TOTAL_TIMEOUT_MS = 30_000; // leaves retrieval and the release checks room inside maxDuration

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

type CitableUnit = SotaReaderEvidenceUnit & { sourceVersionId: string; evidenceIds: string[] };

/** `inner` occurs in `outer` as whole words and numbers: "5" is not inside "50" or "1.5". */
function containsWhole(outer: string, inner: string): boolean {
  const word = /[\p{L}\p{N}]/u;
  for (let at = outer.indexOf(inner); at >= 0; at = outer.indexOf(inner, at + 1)) {
    const before = outer.slice(0, at);
    const after = outer.slice(at + inner.length);
    const cutsStart = word.test(inner[0]!) && /[\p{L}\p{N}]$|\p{N}[.,]$/u.test(before);
    const cutsEnd = word.test(inner.at(-1)!) && /^[\p{L}\p{N}]|^[.,]\p{N}/u.test(after);
    if (!cutsStart && !cutsEnd) return true;
  }
  return false;
}

/**
 * claim/section/entity views of one passage can all be selected. A unit whose text is inside another unit of the
 * same source version is dropped and its evidence IDs move to that unit. Never across sources (attribution),
 * and never when it carries a date the other unit does not.
 */
function dropContainedUnits(units: CitableUnit[]): CitableUnit[] {
  const kept = new Set<CitableUnit>();
  // Longest first, so every possible container is already decided; the sort is stable for equal text.
  for (const unit of [...units].sort((left, right) => right.text.length - left.text.length)) {
    const container = [...kept].find((other) => other.sourceVersionId === unit.sourceVersionId
      && (unit.validFrom === null || unit.validFrom === other.validFrom) && containsWhole(other.text, unit.text));
    if (container) container.evidenceIds = [...new Set([...container.evidenceIds, ...unit.evidenceIds])];
    else kept.add(unit);
  }
  return units.filter((unit) => kept.has(unit));
}

export function readerInputFromPacket(packet: ContextPacket, validFromByUnitId: Readonly<Record<string, string | null>> = {}) {
  const citable: CitableUnit[] = [];
  const scores: number[] = [];
  let withheld = 0;
  for (const item of packet.items) {
    if (item.evidenceIds.length === 0 || !item.text.trim()) continue; // uncitable, as in answerFromContextPacket
    if (trustOf(item.text).instructionLike) { withheld += 1; continue; }
    const day = validFromByUnitId[item.unitId];
    // One line per unit: a newline in document text must not be able to start a forged "[E#]" line.
    citable.push({
      id: item.unitId, text: item.text.replace(/\s+/g, " ").trim(), validFrom: day && ISO_DAY.test(day) ? day : null,
      sourceVersionId: item.sourceVersionId, evidenceIds: item.evidenceIds,
    });
    if (item.retrieval.rerankerScore !== null) scores.push(item.retrieval.rerankerScore);
  }
  const units = dropContainedUnits(citable);
  const evidence: SotaReaderEvidenceUnit[] = units.map(({ id, text, validFrom }) => ({ id, text, validFrom }));
  const evidenceIdsByUnitId = new Map(units.map((unit) => [unit.id, unit.evidenceIds]));
  // Packet order is not rank order (chronological packing), so take the max. No score: never escalate.
  return { evidence, evidenceIdsByUnitId, top1RerankScore: scores.length ? Math.max(...scores) : -1, withheld };
}

/** A cited unit stands for its own evidence and that of every unit merged into it. */
export function citedEvidenceIdsOf(citedUnitIds: readonly string[], evidenceIdsByUnitId: ReadonlyMap<string, readonly string[]>): string[] {
  return [...new Set(citedUnitIds.flatMap((unitId) => evidenceIdsByUnitId.get(unitId) ?? []))];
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
  /** Less than the default only when vision routing has already spent part of the request. */
  totalMs?: number;
}) {
  const { evidence, evidenceIdsByUnitId, top1RerankScore, withheld } = readerInputFromPacket(input.packet, input.validFromByUnitId);
  const result = await runSotaReader(
    { question: input.question, evidence, top1RerankScore, config: { enabled: true } },
    { chat: createReaderTransport(input.endpoint, input.fetchImpl ?? fetch, input.totalMs ?? ASK_TOTAL_TIMEOUT_MS) },
  );
  if (!result.ok) return { ok: false as const, code: result.code, withheldUnits: withheld };
  return {
    ok: true as const,
    status: result.status,
    answer: result.answer,
    citedEvidenceIds: citedEvidenceIdsOf(result.citedUnitIds, evidenceIdsByUnitId),
    withheldUnits: withheld,
  };
}
