import { describe, expect, it, vi } from "vitest";
import { createHostedRerankerAdapter, MAX_PASSAGE_CONCURRENCY, passageWindows } from "./reranker-adapter-cloudflare";

const IDENTITY = { provider: "cloudflare", model: "BAAI/bge-reranker-base", revision: "cf-2025-03-17" };
const HOSTS = [".workers.dev"];
const config = {
  url: "https://tavonel-retrieval.example.workers.dev",
  apiKey: "gateway-token",
  timeoutMs: 50,
  providerModelId: "@cf/baai/bge-reranker-base",
};
const candidates = [
  { id: "unit-1", text: "The interval is 2,000 hours." },
  { id: "unit-2", text: "Revenue grew 22 percent." },
];

function gateway(scores: Array<{ index: number; score: number }>) {
  return new Response(
    JSON.stringify({
      schemaVersion: "tavonel.retrieval_gateway.rerank.v1",
      provider: "cloudflare",
      model: "@cf/baai/bge-reranker-base",
      scores,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

describe("createHostedRerankerAdapter", () => {
  it("maps every score back to the candidate id it was sent for", async () => {
    const fetcher = vi.fn(async () => gateway([{ index: 1, score: 0.1 }, { index: 0, score: 0.9 }]));
    const adapter = createHostedRerankerAdapter(IDENTITY, config, HOSTS, fetcher as unknown as typeof fetch);
    const result = await adapter.rerank("interval?", candidates);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.ranked).toEqual([{ id: "unit-2", score: 0.1 }, { id: "unit-1", score: 0.9 }]);
    expect(result.receipt.attempts).toBe(1);
    const [, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      query: "interval?",
      texts: candidates.map((candidate) => candidate.text),
    });
  });

  it("treats a partial answer as a failed rerank, never as 'ranked last'", async () => {
    const fetcher = vi.fn(async () => gateway([{ index: 0, score: 0.9 }]));
    const adapter = createHostedRerankerAdapter(IDENTITY, config, HOSTS, fetcher as unknown as typeof fetch);
    const result = await adapter.rerank("interval?", candidates);
    expect(result.status).toBe("error");
    if (result.status !== "error") return;
    expect(result.reason).toContain("score every candidate");
  });

  it("refuses duplicate, out-of-range and non-numeric scores", async () => {
    for (const scores of [
      [{ index: 0, score: 0.9 }, { index: 0, score: 0.1 }],
      [{ index: 0, score: 0.9 }, { index: 5, score: 0.1 }],
      [{ index: 0, score: 0.9 }, { index: 1, score: Number.NaN }],
    ]) {
      const fetcher = vi.fn(async () => gateway(scores));
      const adapter = createHostedRerankerAdapter(IDENTITY, config, HOSTS, fetcher as unknown as typeof fetch);
      const result = await adapter.rerank("interval?", candidates);
      expect(result.status, JSON.stringify(scores)).toBe("error");
    }
  });

  it("retries once on a rate limit", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response("slow down", { status: 429 }))
      .mockResolvedValueOnce(gateway([{ index: 0, score: 0.9 }, { index: 1, score: 0.1 }]));
    const adapter = createHostedRerankerAdapter(IDENTITY, config, HOSTS, fetcher as unknown as typeof fetch);
    const result = await adapter.rerank("interval?", candidates);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.receipt.attempts).toBe(2);
  });

  it("sends the window the model reads, not a whole 20,000-character section", async () => {
    const fetcher = vi.fn(async () => gateway([{ index: 0, score: 0.9 }, { index: 1, score: 0.1 }]));
    const adapter = createHostedRerankerAdapter(IDENTITY, config, HOSTS, fetcher as unknown as typeof fetch);
    const result = await adapter.rerank("what changed?", [
      { id: "unit-1", text: "y".repeat(20_000) },
      { id: "unit-2", text: "Revenue grew 22 percent." },
    ]);
    expect(result.status).toBe("ok");
    const [, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    const sent = JSON.parse(String(init.body)) as { query: string; texts: string[] };
    expect(sent.texts[0]).toHaveLength(3_500);
    expect(sent.texts[1]).toBe("Revenue grew 22 percent.");
  });

  it("chunks a candidate window wider than the gateway's per-call cap instead of refusing it", async () => {
    const many = Array.from({ length: 50 }, (_, index) => ({
      id: `unit-${index + 1}`,
      text: `Section ${index + 1} of the filing.`,
    }));
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      const sent = JSON.parse(String(init.body)) as { texts: string[] };
      expect(sent.texts.length).toBeLessThanOrEqual(32);
      return gateway(sent.texts.map((_, index) => ({ index, score: 1 - index / 100 })));
    });
    const adapter = createHostedRerankerAdapter(IDENTITY, config, HOSTS, fetcher as unknown as typeof fetch);
    const result = await adapter.rerank("interval?", many);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(result.ranked).toHaveLength(50);
    expect(new Set(result.ranked.map((entry) => entry.id)).size).toBe(50);
    expect(result.receipt.candidateCount).toBe(50);
    expect(result.receipt.attempts).toBe(2);
  });

  it("fails the whole rerank when a later chunk fails, never scoring a subset", async () => {
    const many = Array.from({ length: 40 }, (_, index) => ({
      id: `unit-${index + 1}`,
      text: `Section ${index + 1} of the filing.`,
    }));
    const fetcher = vi
      .fn()
      .mockImplementationOnce(async (_url: string, init: RequestInit) => {
        const sent = JSON.parse(String(init.body)) as { texts: string[] };
        return gateway(sent.texts.map((_, index) => ({ index, score: 0.5 })));
      })
      .mockResolvedValue(new Response("bad request", { status: 400 }));
    const adapter = createHostedRerankerAdapter(IDENTITY, config, HOSTS, fetcher as unknown as typeof fetch);
    const result = await adapter.rerank("interval?", many);
    expect(result.status).toBe("error");
    if (result.status !== "error") return;
    expect(result.reason).toContain("HTTP 400");
    expect(result.receipt.candidateCount).toBe(40);
  });

  it("refuses a model other than the one the profile pins", async () => {
    const fetcher = vi.fn(async () =>
      new Response(
        JSON.stringify({ schemaVersion: "tavonel.retrieval_gateway.rerank.v1", model: "@cf/baai/bge-reranker-v2-m3", scores: [] }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
    const adapter = createHostedRerankerAdapter(IDENTITY, config, HOSTS, fetcher as unknown as typeof fetch);
    const result = await adapter.rerank("interval?", candidates);
    expect(result.status).toBe("error");
  });
});

describe("max-passage reading (TAVONEL_RETRIEVAL_MAX_PASSAGE_RRF, default off)", () => {
  // A gateway that scores a text 0.9 when it holds the answer, and records what it was sent and how many calls overlapped.
  function recordingGateway() {
    const bodies: string[] = [];
    let inFlight = 0;
    let peak = 0;
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      peak = Math.max(peak, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      const { texts } = JSON.parse(String(init.body)) as { texts: string[] };
      return gateway(texts.map((text, index) => ({ index, score: text.includes("ANSWER") ? 0.9 : 0.1 })));
    });
    const adapter = (behavior?: { maxPassage?: boolean }) =>
      createHostedRerankerAdapter(IDENTITY, config, HOSTS, fetcher as unknown as typeof fetch, behavior);
    return { fetcher, bodies, adapter, peak: () => peak };
  }
  const long = { id: "long", text: "y".repeat(5_000) + " ANSWER" };
  const short = { id: "short", text: "Revenue grew 22 percent." };
  const wide = Array.from({ length: 50 }, (_, index) => ({ id: "unit-" + index, text: "z".repeat(5_000) }));

  it("cuts 1,400-character windows overlapping by 200 and covers the whole text", () => {
    const text = Array.from({ length: 5_000 }, (_, index) => String.fromCharCode(97 + (index % 26))).join("");
    const windows = passageWindows(text);
    expect(windows.map((window) => window.length)).toEqual([1_400, 1_400, 1_400, 1_400]);
    windows.forEach((window, index) => expect(window).toBe(text.slice(index * 1_200, index * 1_200 + 1_400)));
    expect(passageWindows(text.slice(0, 1_400))).toEqual([text.slice(0, 1_400)]);
  });

  it("prefers a newline in the second half and repeats the date line on every window", () => {
    const body = "a".repeat(1_000) + "\n" + "b".repeat(1_000);
    expect(passageWindows(body)).toEqual(["a".repeat(1_000), "a".repeat(200) + "\n" + "b".repeat(1_000)]);
    const date = "[Date: January 2, 2027 (2027-01-02)] ";
    expect(passageWindows(date + body)).toEqual(passageWindows(body).map((window) => date + window));
  });

  it("flag off: one sequential request per 32 candidates with the head of each text, byte for byte", async () => {
    for (const behavior of [undefined, {}, { maxPassage: false }]) {
      const { adapter, bodies, peak } = recordingGateway();
      const built = adapter(behavior);
      expect("maxPassageRrf" in built).toBe(false);
      await built.rerank("q", wide);
      expect(bodies).toEqual([wide.slice(0, 32), wide.slice(32)].map((chunk) =>
        JSON.stringify({ query: "q", texts: chunk.map((candidate) => candidate.text.slice(0, 3_500)) })));
      expect(peak()).toBe(1);
    }
  });

  it("scores a unit as its best window, so an answer past the head is found", async () => {
    const off = await recordingGateway().adapter().rerank("q", [short, long]);
    const on = await recordingGateway().adapter({ maxPassage: true }).rerank("q", [short, long]);
    expect(off.status === "ok" && off.ranked.find((entry) => entry.id === "long")?.score).toBe(0.1);
    expect(on.status === "ok" && on.ranked).toEqual([{ id: "short", score: 0.1 }, { id: "long", score: 0.9 }]);
    expect(on.receipt.candidateCount).toBe(2);
  });

  it("keeps at most four gateway calls in flight and still scores all 50 candidates", async () => {
    const { adapter, fetcher, peak } = recordingGateway();
    const result = await adapter({ maxPassage: true }).rerank("q", wide);
    expect(fetcher).toHaveBeenCalledTimes(Math.ceil((50 * 4) / 32));
    expect(peak()).toBe(MAX_PASSAGE_CONCURRENCY);
    expect(result.status === "ok" && result.ranked.map((entry) => entry.id)).toEqual(wide.map((entry) => entry.id));
  });

  it("fails the whole rerank on one failed call and sends no further chunk", async () => {
    const fetcher = vi.fn(async () => new Response("bad request", { status: 400 }));
    const result = await createHostedRerankerAdapter(IDENTITY, config, HOSTS, fetcher as unknown as typeof fetch, { maxPassage: true })
      .rerank("q", wide);
    expect(result.status).toBe("error");
    expect(fetcher).toHaveBeenCalledTimes(MAX_PASSAGE_CONCURRENCY);
  });
});
