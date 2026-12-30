/* eslint-disable @typescript-eslint/no-explicit-any */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runCorpusReduceTick = vi.fn<(...args: any[]) => any>();
vi.mock("@/lib/v2-corpus-reduce-runtime", () => ({ runCorpusReduceTick }));

const { GET, POST } = await import("../app/api/internal/corpus-reduce-tick/route");

const SECRET = "c".repeat(48);
const URL_BASE = "https://tavonel.com/api/internal/corpus-reduce-tick";
const CORPUS = `corpus-${"0".repeat(32)}`;

const request = (token?: string, query = "", body?: unknown) => new Request(`${URL_BASE}${query}`, {
  method: "POST",
  headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
  ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("TAVONEL_CORPUS_REDUCE", "true");
  vi.stubEnv("CRON_SECRET", SECRET);
  vi.stubEnv("FOUNDATION_WORKER_SECRET", "");
  runCorpusReduceTick.mockResolvedValue({ outcome: "ran", corpora: [] });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("corpus_reduce tick route", () => {
  it("is a 404 no-op unless the flag is exactly true, even with the secret", async () => {
    for (const value of ["", "TRUE", "1", "false"]) {
      vi.stubEnv("TAVONEL_CORPUS_REDUCE", value);
      const response = await POST(request(SECRET));
      expect(response.status).toBe(404);
    }
    expect(runCorpusReduceTick).not.toHaveBeenCalled();
  });

  it("refuses a missing, wrong, short or unconfigured secret", async () => {
    for (const token of [undefined, "x".repeat(48), "short"]) {
      expect((await POST(request(token))).status).toBe(401);
    }
    vi.stubEnv("CRON_SECRET", "");
    expect((await GET(new Request(URL_BASE, { headers: { authorization: `Bearer ${SECRET}` } }))).status).toBe(401);
    expect(runCorpusReduceTick).not.toHaveBeenCalled();
  });

  it("runs one build tick under a deadline, and a sync tick when asked", async () => {
    const before = Date.now();
    const response = await GET(new Request(URL_BASE, { headers: { authorization: `Bearer ${SECRET}` } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: "ran", corpora: [] });
    const [input] = runCorpusReduceTick.mock.calls[0]!;
    expect(input).toMatchObject({ mode: "build", only: undefined });
    expect(input.deadline - before).toBeLessThan(60_000);

    await POST(request(SECRET, "?mode=sync"));
    expect(runCorpusReduceTick.mock.calls[1]![0]).toMatchObject({ mode: "sync", only: undefined });
  });

  it("takes one named corpus only in sync mode and only well formed", async () => {
    const named = { workspaceKey: "pilot-abc", corpusId: CORPUS };
    expect((await POST(request(SECRET, "?mode=sync", named))).status).toBe(200);
    expect(runCorpusReduceTick.mock.calls[0]![0]).toMatchObject({ mode: "sync", only: named });

    runCorpusReduceTick.mockClear();
    for (const bad of [
      request(SECRET, "", named),
      request(SECRET, "?mode=sync", { workspaceKey: "pilot-abc" }),
      request(SECRET, "?mode=sync", { ...named, corpusId: "corpus-1" }),
      request(SECRET, "?mode=all"),
      request(SECRET, "?mode=sync", "{not json"),
    ]) {
      expect((await POST(bad)).status).toBe(400);
    }
    expect(runCorpusReduceTick).not.toHaveBeenCalled();
  });

  it("treats an empty POST body as a plain tick", async () => {
    expect((await POST(request(SECRET, "", ""))).status).toBe(200);
    expect(runCorpusReduceTick.mock.calls[0]![0]).toMatchObject({ mode: "build", only: undefined });
  });

  it("answers 503 when the candidates cannot be listed", async () => {
    runCorpusReduceTick.mockResolvedValue({ outcome: "store_error", errorCode: "V2_STORE_FAILED" });
    expect((await POST(request(SECRET))).status).toBe(503);
  });
});
