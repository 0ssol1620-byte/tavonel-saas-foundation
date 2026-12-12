import { describe, expect, it, vi } from "vitest";
import { createHostedRerankerAdapter } from "./reranker-adapter-cloudflare";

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
