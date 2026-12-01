import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CompileJob, CompileJobResult, CompileState } from "./compile-job-store";
import type { runCollectionCompile } from "./collection-compile-run";

/*
  W35-08c: the mode-off worker is byte-compatible with the worker as it was before the change.

  `compile-job-worker-base.fixture.ts` is the original file (git a50898c9, unchanged since the pin). Both workers run, one
  after the other, the same recorded scenarios against the same mocked outside world, and every call each makes to that
  world, in order and with its arguments, plus the turn it returns, must be identical. Four modes of the new worker are
  compared with the original: the mode unset and nothing configured; the mode unset or off with a ledger configured (it must
  never be touched); and the mode shadow, a ledger configured, and a job the ledger does not know (only `jobPhase` may be asked).
  Enforce is not compared here: it refuses a job the ledger does not know (W35-08c review D1), which is the point.
*/

const log: Array<[string, unknown]> = [];
const record = <T>(name: string, value: T): T => { log.push([name, structuredClone(value)]); return value; };

const advance = vi.fn(async (input: unknown): Promise<CompileJobResult<{ state: CompileState; changed: boolean }>> => { record("advance", input); return { ok: true, value: { state: "reading", changed: true } }; });
const claimLease = vi.fn(async (input: unknown): Promise<CompileJobResult<{ claimed: boolean }>> => { record("claim", input); return { ok: true, value: { claimed: true } }; });
const runCompile = vi.fn<(...args: Parameters<typeof runCollectionCompile>) => Promise<unknown>>();
const listObjects = vi.fn(async () => { record("list", null); return { ok: true as const, objects: [] as unknown[] }; });
const group = vi.fn();
const countDeferrals = vi.fn(async (...args: unknown[]): Promise<CompileJobResult<number>> => { record("count", args); return { ok: true, value: 0 }; });
const recordDeferral = vi.fn(async (input: unknown): Promise<CompileJobResult<{ recorded: true }>> => { record("deferral", input); return { ok: true, value: { recorded: true } }; });
const recordSizeLimit = vi.fn(async (input: unknown): Promise<CompileJobResult<{ recorded: true }>> => { record("sizeLimit", input); return { ok: true, value: { recorded: true } }; });

vi.mock("./compile-job-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./compile-job-store")>();
  return {
    ...actual,
    advanceCompileJob: (input: unknown) => advance(input),
    claimCompileJobLease: (input: unknown) => claimLease(input),
    readOpenCompileJobs: async () => ({ ok: true, value: [] }),
    countCompileJobDeferrals: (...args: unknown[]) => countDeferrals(...args),
    recordCompileJobDeferral: (input: unknown) => recordDeferral(input),
    recordCompileJobSizeLimit: (input: unknown) => recordSizeLimit(input),
  };
});
vi.mock("./collection-compile-run", () => ({
  runCollectionCompile: (...args: Parameters<typeof runCollectionCompile>) => { record("compile", args); return runCompile(...args); },
  isCompileWaitingOnReading: (code: string) => code === "OCR_NOT_READY" || code === "SOURCE_VERSION_CHANGED",
}));
vi.mock("./r2-objects", () => ({ listImmutableWorkspaceObjects: () => listObjects() }));
vi.mock("./compile-job-authority", () => ({
  authorizeCompileJobSourceAccess: async () => ({ ok: true }),
  classifyCompileJobSources: async () => ({ ok: true, scope: "direct_upload" }),
  compileJobAuthorityEnabled: () => false,
}));
vi.mock("./r2-synthetic-canary", () => ({ readR2SignerEnv: () => ({ bucket: "test" }) }));
vi.mock("./immutable-keys", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./immutable-keys")>();
  return { ...actual, groupImmutableDocuments: (...args: unknown[]) => group(...args) };
});

const current = await import("./compile-job-worker");
const original = await import("./compile-job-worker-base.fixture");
const { configureCompileRunLedger, COMPILE_LEDGER_FLAG } = await import("./compile-job-run-ledger");
const { CORE_CLIENT_TIMEOUT_MS } = await import("./execution-budget");

const DOC = (id: string, state: "ocr_ready" | "sanitized" | "operator_review") => ({
  documentId: id, versionKey: "a".repeat(32), sanitizedKey: `k/${id}/sanitized.pdf`, sanitizedSize: 10,
  ocrJsonKey: state === "ocr_ready" ? `k/${id}/ocr.json` : null, ocrJsonSize: state === "ocr_ready" ? 10 : null, hasOcrJson: state === "ocr_ready",
  cdrReceiptKey: null, ocrReviewKey: state === "operator_review" ? `k/${id}/ocr-review.json` : null, processingState: state,
});
const FIXED = "2026-11-30T00:00:00.000Z";
const jobOf = (over: Partial<CompileJob> = {}): CompileJob => ({
  jobId: "cjob-00000000000000000000000000000001", workspaceKey: "pilot-alpha", createdByUserId: "00000000-0000-4000-8000-000000000001", authorizationRevision: 1,
  documentIds: ["doc-a", "doc-b"], state: "reading", collectionId: null, errorCode: null, corpusId: null, batchIndex: null, batchCount: null, blocked: [], blockedResolution: null,
  documentsTotal: 2, documentsReady: 0, createdAt: new Date().toISOString(), updatedAt: FIXED, settledAt: null, ...over,
} as CompileJob);
const OK = (over: Record<string, unknown> = {}) => ({ ok: true, status: 200, payload: { collectionId: `collection-${"b".repeat(32)}`, manifestDigest: `sha256:${"c".repeat(64)}`, lifecycle: "candidate", ...over } });
const READY2 = [DOC("doc-a", "ocr_ready"), DOC("doc-b", "ocr_ready")];
const OLD = "2020-01-01T00:00:00.000Z";

type Scenario = { name: string; job?: Partial<CompileJob>; docs?: unknown[]; run?: unknown; claim?: { ok: boolean; value?: { claimed: boolean } } | "lost"; deferrals?: number; deadlineAt?: number; advanceFails?: number; rpcUndefined?: boolean };
const SCENARIOS: Scenario[] = [
  { name: "a resting state", job: { state: "review_required" } },
  { name: "a global collection with the switch off", job: { compilationMode: "global_collection" } as never },
  { name: "nothing listed yet", docs: [] },
  { name: "nothing listed, stalled", docs: [], job: { createdAt: OLD } },
  { name: "partial reading", docs: [DOC("doc-a", "ocr_ready"), DOC("doc-b", "sanitized")] },
  { name: "an operator-review blocker", docs: [DOC("doc-a", "ocr_ready"), DOC("doc-b", "operator_review")] },
  { name: "everything ready, compiled", docs: READY2, run: OK() },
  { name: "everything ready, review required", docs: READY2, run: OK({ lifecycle: "review_required" }) },
  { name: "continue with what read cleanly", docs: [DOC("doc-a", "ocr_ready"), DOC("doc-b", "operator_review")], run: OK(),
    job: { blocked: [{ documentId: "doc-b", kind: "input", reason: "READING_NEEDS_OPERATOR_REVIEW" }], blockedResolution: "continue" } },
  { name: "every document blocked and removed", docs: [DOC("doc-a", "operator_review"), DOC("doc-b", "operator_review")],
    job: { blocked: [{ documentId: "doc-a", kind: "input", reason: "READING_NEEDS_OPERATOR_REVIEW" }, { documentId: "doc-b", kind: "input", reason: "READING_NEEDS_OPERATOR_REVIEW" }], blockedResolution: "remove_blocked" } },
  { name: "the compiler refuses", docs: READY2, run: { ok: false, status: 503, code: "CORE_V2_TIMEOUT", payload: {} } },
  { name: "a size refusal", docs: READY2, run: { ok: false, status: 503, code: "JSON_TOO_LARGE", payload: { sizeLimit: { object: "candidate-world.json", bytes: 9, bound: 8 } } } },
  { name: "the listing disagrees (deferred)", docs: READY2, run: { ok: false, status: 409, code: "OCR_NOT_READY", payload: {} } },
  { name: "the listing disagrees for the last time (settled)", docs: READY2, run: { ok: false, status: 409, code: "OCR_NOT_READY", payload: {} }, deferrals: 1_000 },
  { name: "the release gate is not ready", docs: READY2, run: { ok: false, status: 409, code: "RELEASE_GATE_NOT_READY", payload: {} } },
  { name: "the lease is lost", docs: READY2, claim: "lost", run: OK() },
  { name: "a live lease", docs: READY2, job: { state: "structuring", updatedAt: new Date().toISOString() }, run: OK() },
  { name: "a stale lease taken over", docs: READY2, job: { state: "structuring", updatedAt: OLD }, run: OK() },
  { name: "the tick has no time left", docs: READY2, deadlineAt: Date.now() + CORE_CLIENT_TIMEOUT_MS - 1_000, run: OK() },
  { name: "the claim cannot be written", docs: READY2, claim: { ok: false }, run: OK() },
  { name: "a refused store write after the compile", docs: READY2, run: OK(), advanceFails: 1 },
  { name: "a database the digest migration has not reached", docs: READY2, run: OK(), rpcUndefined: true },
];

type Mode = { name: string; flag: string | undefined; configured: boolean };
const MODES: Mode[] = [
  { name: "mode unset, nothing configured", flag: undefined, configured: false },
  { name: "mode unset, a ledger configured (never touched)", flag: undefined, configured: true },
  { name: "mode explicitly off, a ledger configured (never touched)", flag: "off", configured: true },
  { name: "mode shadow, a ledger configured, a job it does not know (only jobPhase is asked, the log says what enforce would do)", flag: "shadow", configured: true },
];

const authorityCalls: string[] = [];
const spyAuthority = {
  jobPhase: async (id: string) => { authorityCalls.push(`jobPhase ${id}`); return { phase: "unknown" as const, candidateDigest: null }; },
  beginUnit: async () => { authorityCalls.push("beginUnit"); throw new Error("must not be called"); },
  completeUnit: async () => { authorityCalls.push("completeUnit"); throw new Error("must not be called"); },
  recordCandidate: async () => { authorityCalls.push("recordCandidate"); throw new Error("must not be called"); },
};

async function play(worker: typeof current, scenario: Scenario) {
  log.length = 0;
  advance.mockReset(); claimLease.mockReset(); runCompile.mockReset(); group.mockReset(); countDeferrals.mockReset(); recordDeferral.mockReset(); recordSizeLimit.mockReset(); listObjects.mockReset();
  let advances = 0;
  advance.mockImplementation(async (input: unknown) => {
    record("advance", input); advances += 1;
    if (scenario.advanceFails && advances === scenario.advanceFails) return { ok: false, code: "COMPILE_JOB_STORE_WRITE_FAILED" } as never;
    if (scenario.rpcUndefined && advances === 1) return { ok: false, code: "COMPILE_JOB_RPC_UNDEFINED" } as never;
    return { ok: true, value: { state: "reading", changed: true } };
  });
  claimLease.mockImplementation(async (input: unknown) => {
    record("claim", input);
    if (scenario.claim === "lost") return { ok: true, value: { claimed: false } };
    if (scenario.claim && typeof scenario.claim === "object") return { ok: false, code: "COMPILE_JOB_STORE_WRITE_FAILED" } as never;
    return { ok: true, value: { claimed: true } };
  });
  listObjects.mockImplementation(async () => { record("list", null); return { ok: true as const, objects: [] }; });
  countDeferrals.mockImplementation(async (...args: unknown[]) => { record("count", args); return { ok: true, value: scenario.deferrals ?? 0 } as never; });
  recordDeferral.mockImplementation(async (input: unknown) => { record("deferral", input); return { ok: true, value: { recorded: true } } as never; });
  recordSizeLimit.mockImplementation(async (input: unknown) => { record("sizeLimit", input); return { ok: true, value: { recorded: true } } as never; });
  group.mockReturnValue(scenario.docs ?? READY2);
  if (scenario.run !== undefined) runCompile.mockResolvedValue(scenario.run);
  const turn = await worker.runCompileJobTurn(jobOf({ ...scenario.job, createdAt: scenario.job?.createdAt ?? FIXED_RECENT }), scenario.deadlineAt);
  return { turn, log: structuredClone(log) };
}
const FIXED_RECENT = new Date(Date.now() - 1000).toISOString();

describe("the mode-off worker is the original worker, call for call", () => {
  beforeEach(() => { vi.unstubAllEnvs(); configureCompileRunLedger(null); authorityCalls.length = 0; });

  for (const mode of MODES) {
    it(`${mode.name}: ${SCENARIOS.length} recorded scenarios produce the same turn and the same calls, in order`, async () => {
      const notes = new Set<string>();
      const logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
      for (const scenario of SCENARIOS) {
        if (mode.flag) vi.stubEnv(COMPILE_LEDGER_FLAG, mode.flag);
        configureCompileRunLedger(mode.configured ? { authority: spyAuthority as never, unitsPerDocument: 10 } : null);
        const base = await play(original as never, scenario);
        const now = await play(current, scenario);
        expect(now.turn, scenario.name).toEqual(base.turn);
        expect(now.log, scenario.name).toEqual(base.log);
        notes.add(`${now.turn.note}`);
        vi.unstubAllEnvs();
      }
      // the scenarios really reach different endings
      logged.mockRestore();
      expect([...notes].sort()).toEqual(expect.arrayContaining(["blocked", "compiled", "failed", "skipped", "waiting"]));
      if (mode.flag === "shadow") expect(authorityCalls.every((call) => call.startsWith("jobPhase "))).toBe(true);
      else expect(authorityCalls).toEqual([]);
    });
  }

  it("the original really is the file before the change (it does not know the ledger)", async () => {
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(new URL("./compile-job-worker-base.fixture.ts", import.meta.url), "utf8")).not.toMatch(/compile-job-run-ledger/);
    expect(readFileSync(new URL("./compile-job-worker.ts", import.meta.url), "utf8")).toMatch(/compile-job-run-ledger/);
  });
});
