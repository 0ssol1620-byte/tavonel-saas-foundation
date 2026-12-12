import { describe, expect, it, vi } from "vitest";
import { createHostedEmbedderAdapter, looksLikeHostedRetrievalUrl } from "./embedder-adapter-cloudflare";

const IDENTITY = {
  provider: "cloudflare",
  model: "BAAI/bge-m3",
  revision: "cf-2025-03-17",
  dimension: 4,
  normalize: true,
};

const HOSTS = [".workers.dev"];

function vector(seed: number): number[] {
  return [seed, seed + 1, seed + 2, seed + 3];
}

function gateway(vectors: number[][], overrides: Record<string, unknown> = {}) {
  return new Response(
    JSON.stringify({
      schemaVersion: "tavonel.retrieval_gateway.embed.v1",
      provider: "cloudflare",
      model: "@cf/baai/bge-m3",
      dimension: 4,
      normalized: true,
      vectors,
      ...overrides,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

const config = {
  url: "https://tavonel-retrieval.example.workers.dev",
  apiKey: "gateway-token",
  timeoutMs: 50,
  providerModelId: "@cf/baai/bge-m3",
};

describe("looksLikeHostedRetrievalUrl", () => {
  it("accepts an https host the deployment named, including a suffix entry", () => {
    expect(looksLikeHostedRetrievalUrl("https://tavonel-retrieval.example.workers.dev", HOSTS)).toBe(true);
    expect(looksLikeHostedRetrievalUrl("https://retrieval.tavonel.com", ["retrieval.tavonel.com"])).toBe(true);
  });

  it("refuses a host nobody named, plain http, and a value that is not a URL", () => {
    expect(looksLikeHostedRetrievalUrl("https://evil.example.com", HOSTS)).toBe(false);
    expect(looksLikeHostedRetrievalUrl("http://tavonel-retrieval.example.workers.dev", HOSTS)).toBe(false);
    expect(looksLikeHostedRetrievalUrl("not-a-url", HOSTS)).toBe(false);
  });
});

describe("createHostedEmbedderAdapter", () => {
  it("returns a vector per input and a receipt that says what answered", async () => {
    const fetcher = vi.fn(async () => gateway([vector(0), vector(1)]));
    const adapter = createHostedEmbedderAdapter(IDENTITY, config, HOSTS, fetcher as unknown as typeof fetch);
    const result = await adapter.embedDocuments(["a", "b"]);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.vectors).toHaveLength(2);
    expect(result.receipt.attempts).toBe(1);
    expect(result.receipt.providerModel).toBe("@cf/baai/bge-m3");
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://tavonel-retrieval.example.workers.dev/embed");
    expect(JSON.parse(String(init.body))).toEqual({ inputs: ["a", "b"], normalize: true });
  });

  it("retries once on a server error and succeeds on the second attempt", async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response("upstream", { status: 503 }))
      .mockResolvedValueOnce(gateway([vector(3)]));
    const adapter = createHostedEmbedderAdapter(IDENTITY, config, HOSTS, fetcher as unknown as typeof fetch);
    const result = await adapter.embedQuery("question");
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.receipt.attempts).toBe(2);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("does not retry a client error -- a bad request stays a bad request", async () => {
    const fetcher = vi.fn(async () => new Response("nope", { status: 400 }));
    const adapter = createHostedEmbedderAdapter(IDENTITY, config, HOSTS, fetcher as unknown as typeof fetch);
    const result = await adapter.embedQuery("question");
    expect(result.status).toBe("error");
    expect(fetcher).toHaveBeenCalledTimes(1);
    if (result.status !== "error") return;
    expect(result.reason).toContain("HTTP 400");
  });

  it("reports a timeout as a timed-out receipt rather than a provider answer", async () => {
    const fetcher = vi.fn(async () => {
      const error = new Error("The operation was aborted due to timeout");
      error.name = "TimeoutError";
      throw error;
    });
    const adapter = createHostedEmbedderAdapter(IDENTITY, config, HOSTS, fetcher as unknown as typeof fetch);
    const result = await adapter.embedQuery("question");
    expect(result.status).toBe("error");
    if (result.status !== "error") return;
    expect(result.receipt.timedOut).toBe(true);
    expect(result.receipt.attempts).toBe(2);
  });

  it("refuses vectors whose model, dimension or normalization are not the ones it claims", async () => {
    const cases: Array<Record<string, unknown>> = [
      { model: "@cf/baai/bge-large-en-v1.5" },
      { dimension: 1024 },
      { normalized: false },
      { vectors: [[1, 2, 3, 4], [5, 6, 7, 8]] },
      { vectors: [[1, 2, 3]] },
      { vectors: [["a", "b", "c", "d"]] },
    ];
    for (const overrides of cases) {
      const fetcher = vi.fn(async () => gateway([vector(0)], overrides));
      const adapter = createHostedEmbedderAdapter(IDENTITY, config, HOSTS, fetcher as unknown as typeof fetch);
      const result = await adapter.embedQuery("question");
      expect(result.status, JSON.stringify(overrides)).toBe("error");
    }
  });

  it("cuts a long unit to the model's window and says how many it cut", async () => {
    const fetcher = vi.fn(async () => gateway([vector(0)]));
    const adapter = createHostedEmbedderAdapter(IDENTITY, config, HOSTS, fetcher as unknown as typeof fetch);
    const long = "x".repeat(9_000);
    const result = await adapter.embedQuery(long);
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.receipt.truncatedInputs).toBe(1);
    const [, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    const sent = JSON.parse(String(init.body)) as { inputs: string[] };
    expect(sent.inputs[0]).toHaveLength(8_000);
  });

  it("never calls a host the deployment did not name", async () => {
    const fetcher = vi.fn(async () => gateway([vector(0)]));
    const adapter = createHostedEmbedderAdapter(
      IDENTITY,
      { ...config, url: "https://evil.example.com" },
      HOSTS,
      fetcher as unknown as typeof fetch,
    );
    const result = await adapter.embedQuery("question");
    expect(result.status).toBe("error");
    expect(fetcher).not.toHaveBeenCalled();
  });
});
