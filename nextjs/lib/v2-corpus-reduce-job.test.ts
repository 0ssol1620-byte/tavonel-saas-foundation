import { describe, expect, it, vi } from "vitest";
import {
  CORPUS_SYNC_STATUSES, corpusWindow, listCorpusReduceCandidates, runCorpusReduceJob, type CorpusJobPorts,
} from "./v2-corpus-reduce-job";
import type { CorpusRunnerPorts } from "./v2-corpus-reduce-runner";

const env = { TAVONEL_CORPUS_REDUCE: "true" } as unknown as NodeJS.ProcessEnv;
const candidates = Array.from({ length: 6 }, (_, i) => ({ workspaceKey: "pilot-abc", corpusId: `corpus-${i}` }));

/** A runner whose row is missing: each turn answers not_found after one load. */
const runner = (load: CorpusRunnerPorts["load"] = async () => ({ ok: true, value: null })) =>
  ({ load }) as unknown as CorpusRunnerPorts;

const jobPorts = (over: Partial<CorpusJobPorts> = {}): CorpusJobPorts => ({
  listCandidates: async () => ({ ok: true, value: candidates }),
  open: async () => ({ runner: runner() }),
  now: () => 0,
  ...over,
});

describe("corpus_reduce job", () => {
  it("uses no port while the flag is off", async () => {
    const untouchable = new Proxy({} as CorpusJobPorts, { get: () => { throw new Error("port used"); } });
    for (const off of [{}, { TAVONEL_CORPUS_REDUCE: "TRUE" }]) {
      expect(await runCorpusReduceJob(untouchable, { env: off as unknown as NodeJS.ProcessEnv })).toEqual({ outcome: "disabled" });
    }
    const request = vi.fn();
    expect(await listCorpusReduceCandidates({ env: {}, request })).toEqual({ ok: false, code: "V2_STORE_DISABLED" });
    expect(request).not.toHaveBeenCalled();
  });

  it("takes a bounded window of corpora that moves each tick", async () => {
    const seen = new Set<string>();
    for (const minute of [0, 5, 10]) {
      const result = await runCorpusReduceJob(jobPorts({ now: () => minute * 60_000 }), { env, maxCorpora: 2 });
      if (result.outcome !== "ran") throw new Error("did not run");
      expect(result.corpora).toHaveLength(2);
      for (const report of result.corpora) seen.add(report.corpusId);
    }
    expect(seen.size).toBe(6);
  });

  it("visits all 5 corpora on the :04, :09, :14, :19, :24 ticks, even first in line", async () => {
    const five = candidates.slice(0, 5);
    const first = new Set<string>();
    const seen = new Set<string>();
    for (const minute of [4, 9, 14, 19, 24]) {
      const result = await runCorpusReduceJob(jobPorts({
        listCandidates: async () => ({ ok: true, value: five }),
        now: () => Date.UTC(2026, 11, 31, 10, minute, 7),
      }), { env });
      if (result.outcome !== "ran") throw new Error("did not run");
      first.add(result.corpora[0]!.corpusId);
      for (const report of result.corpora) seen.add(report.corpusId);
    }
    expect(seen.size).toBe(5);
    // A tick whose budget ends after one corpus still reaches each of them.
    expect(first.size).toBe(5);
  });

  it("leaves no corpus out for any length and window size", () => {
    for (let size = 1; size <= 6; size += 1) {
      for (let length = 1; length <= 40; length += 1) {
        for (const from of [0, 7]) {
          const window = new Set<number>();
          for (let tick = from; tick < from + Math.ceil(length / size); tick += 1) {
            for (const index of corpusWindow(tick, length, size)) window.add(index);
          }
          expect(window.size).toBe(length);
          const heads = new Set<number>();
          for (let tick = from; tick < from + length * size * 2; tick += 1) heads.add(corpusWindow(tick, length, size)[0]!);
          expect(heads.size).toBe(length <= size ? 1 : length);
        }
      }
    }
  });

  it("keeps going past a skipped or throwing corpus and stops at the deadline", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const open: CorpusJobPorts["open"] = async ({ corpusId }) => {
      if (corpusId === "corpus-0") return null;
      if (corpusId === "corpus-1") throw new Error("boom");
      return { runner: runner() };
    };
    const result = await runCorpusReduceJob(jobPorts({ open }), { env, maxCorpora: 3 });
    expect(result).toMatchObject({ corpora: [
      { outcome: "skipped", turns: 0 }, { outcome: "error" }, { outcome: "not_found", turns: 1 },
    ] });
    expect(await runCorpusReduceJob(jobPorts({ now: () => 10 }), { env, deadline: 10 })).toEqual({ outcome: "ran", corpora: [] });
    error.mockRestore();
  });

  it("repeats a turn that lost a race, but no more than the bound", async () => {
    const load = vi.fn(async () => ({ ok: false as const, code: "V2_STORE_FAILED" as const }));
    await runCorpusReduceJob(jobPorts({ open: async () => ({ runner: runner(load) }) }), { env, maxCorpora: 1 });
    expect(load).toHaveBeenCalledTimes(1);

    const conflicting = {
      load: async () => ({ ok: true as const, value: { status: "planned", version: 1, plan: { root: { digest: "d" }, shards: [] } } }),
      countRunnable: async () => null,
      save: async () => ({ ok: false as const, code: "V2_STORE_CONFLICT" as const }),
      now: () => 0,
    } as unknown as CorpusRunnerPorts;
    const result = await runCorpusReduceJob(jobPorts({ open: async () => ({ runner: conflicting }) }),
      { env, maxCorpora: 1, maxTurnsPerCorpus: 2 });
    expect(result).toMatchObject({ corpora: [{ outcome: "conflict", turns: 2 }] });
  });

  it("lists stored corpora in the asked statuses", async () => {
    const paths: string[] = [];
    const request = async (path: string) => {
      paths.push(path);
      return new Response(paths.length === 1 ? JSON.stringify([{ workspace_key: "pilot-abc", corpus_id: "corpus-0" }]) : "[]");
    };
    expect(await listCorpusReduceCandidates({ env: { TAVONEL_CORPUS_REDUCE: "true" }, request }))
      .toEqual({ ok: true, value: [{ workspaceKey: "pilot-abc", corpusId: "corpus-0" }] });
    expect(new URL(paths[0], "http://db").searchParams.get("status")).toBe("in.(planned,building,review_blocked)");
    await listCorpusReduceCandidates({ env: { TAVONEL_CORPUS_REDUCE: "true" }, request }, CORPUS_SYNC_STATUSES);
    expect(new URL(paths.at(-1)!, "http://db").searchParams.get("status")).toBe("in.(planned,building,review_blocked,ready,failed,invalidated)");
  });
});
