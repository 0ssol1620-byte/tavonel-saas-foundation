import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROCESSING_CEILING } from "../../../shared/intakeCeiling";
import { quoteCompilePages } from "../usage-pricing";
import { handleCreateRun, handleGetRun, handlePlan, handleRunAction, type RouteDeps } from "./handlers";
import { bufferSource, type ByteSource } from "./pdf-probe";
import { buildPdf, type PdfSpec } from "./pdf-fixtures";
import { LARGE_QUOTE_TTL_MS } from "./quote";
import { applyTransition, deriveRunId, type RunReceipt, type RunRecord } from "./run-state";
import type { RunStore, StoreResult } from "./run-store";
import { MAX_PLAN_SOURCES, type Principal } from "./service";

const FLAG = "TAVONEL_LARGE_INTAKE_PLAN_ENABLED";
const FP = `sha256:${"f".repeat(64)}`;
const MIB = 1024 * 1024;
const maxCredits = (pages: number) => quoteCompilePages(pages)!.maximumUnits;

const PEOPLE: Record<string, Principal> = {
  u1: { workspaceKey: "pilot-li1", userId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", workspaceRole: "member" },
  u2: { workspaceKey: "pilot-li1", userId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", workspaceRole: "member" },
  admin: { workspaceKey: "pilot-li1", userId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", workspaceRole: "admin" },
  other: { workspaceKey: "pilot-li2", userId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", workspaceRole: "owner" },
  trial: { workspaceKey: "pilot-li3", userId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", workspaceRole: "owner", accessSource: "trial" },
};

/** The database's rules, in memory, for the handlers' tests. supabase/tests/large_intake_runs.sql is the proof of the real ones. */
function memoryStore(clock: () => number) {
  const runs = new Map<string, RunRecord>();
  const receipts = new Map<string, RunReceipt[]>();
  const hooks = { failNextTransition: false, calls: { create: 0, approve: 0, transition: 0, read: 0 } };
  const no = <T>(code: string, status: number): StoreResult<T> => ({ ok: false, code, status });
  const store: RunStore = {
    async create(input) {
      hooks.calls.create += 1;
      const existing = runs.get(input.runId);
      if (existing) {
        const same = existing.workspaceKey === input.workspaceKey && existing.userId === input.userId && existing.planDigest === input.plan.digest && existing.quoteDigest === input.quote.digest;
        return same ? { ok: true, value: { created: false, run: existing } } : no("RUN_CONFLICT", 409);
      }
      const run: RunRecord = {
        runId: input.runId, workspaceKey: input.workspaceKey, userId: input.userId, state: "quoted", version: 2, failureClass: null, failureCode: null,
        planDigest: input.plan.digest, quoteDigest: input.quote.digest, priceFingerprint: input.quote.pricingFingerprint, plan: input.plan, quote: input.quote,
        quoteIssuedAtMs: clock(), approvedItemIds: null, approvedMaximumCredits: null, createdAt: "t", updatedAt: "t",
      };
      runs.set(run.runId, run);
      receipts.set(run.runId, []);
      return { ok: true, value: { created: true, run } };
    },
    async read(workspaceKey, runId) {
      hooks.calls.read += 1;
      const run = runs.get(runId);
      return { ok: true, value: run && run.workspaceKey === workspaceKey ? run : null };
    },
    async approve(input) {
      hooks.calls.approve += 1;
      const run = runs.get(input.runId);
      if (!run || run.workspaceKey !== input.workspaceKey) return no("RUN_NOT_FOUND", 404);
      const list = receipts.get(run.runId)!;
      const prior = list.find((receipt) => receipt.key === input.key);
      if (prior) return prior.to === "approved" ? { ok: true, value: { replayed: true, run } } : no("RUN_KEY_CONFLICT", 409);
      if (run.state !== "quoted") return no("RUN_TRANSITION_REFUSED", 409);
      if (run.quoteDigest !== input.quoteDigest) return no("QUOTE_DIGEST_MISMATCH", 409);
      if (run.priceFingerprint !== input.priceFingerprint || clock() >= run.quoteIssuedAtMs + LARGE_QUOTE_TTL_MS) return no("QUOTE_STALE", 409);
      const covered = new Set(run.quote.fit.coveredIds);
      if (new Set(input.itemIds).size !== input.itemIds.length || input.itemIds.some((id) => !covered.has(id))) return no("ITEM_NOT_COVERED", 409);
      const expected = run.quote.items.filter((item) => input.itemIds.includes(item.id)).reduce((sum, item) => sum + item.maximumCredits, 0);
      if (expected !== input.maximumCredits) return no("APPROVAL_CREDITS_MISMATCH", 409);
      if (input.maximumCredits > input.creditsLeft) return no("NEEDS_ALLOWANCE", 402);
      const applied = applyTransition(run, list, { key: input.key, to: "approved" });
      if (!applied.ok) return no("RUN_TRANSITION_REFUSED", 409);
      const next = { ...applied.run, approvedItemIds: [...input.itemIds], approvedMaximumCredits: input.maximumCredits };
      runs.set(run.runId, next);
      list.push(applied.receipt);
      return { ok: true, value: { replayed: false, run: next } };
    },
    async transition(input) {
      hooks.calls.transition += 1;
      if (hooks.failNextTransition) { hooks.failNextTransition = false; return no("LARGE_INTAKE_STORE_UNAVAILABLE", 503); }
      const run = runs.get(input.runId);
      if (!run || run.workspaceKey !== input.workspaceKey) return no("RUN_NOT_FOUND", 404);
      const list = receipts.get(run.runId)!;
      const applied = applyTransition(run, list, { key: input.key, to: input.to, code: input.code ?? null });
      if (!applied.ok) return no(applied.code === "KEY_CONFLICT" ? "RUN_KEY_CONFLICT" : "RUN_TRANSITION_REFUSED", 409);
      if (!applied.replayed) { runs.set(run.runId, applied.run); list.push(applied.receipt); }
      return { ok: true, value: { replayed: applied.replayed, run: applied.run } };
    },
  };
  return { store, hooks, runs, receipts };
}

type World = ReturnType<typeof build>;
function build(options: { splitter?: boolean } = {}) {
  const now = { ms: 1_000_000 };
  const files = new Map<string, Buffer>();
  const opened: string[] = [];
  const state = { creditsLeft: 1_000_000, billingHold: false, fingerprint: FP, splitter: options.splitter ?? false, readFails: false };
  const memory = memoryStore(() => now.ms);
  const authorized: string[] = [];
  const deps: RouteDeps = {
    store: memory.store,
    authorize: async (request) => {
      const who = request.headers.get("x-who") ?? "";
      authorized.push(who);
      const principal = PEOPLE[who];
      return principal ? { ok: true, principal } : { ok: false, code: "AUTH_REQUIRED", status: 401 };
    },
    openSource: async (workspaceKey, key) => {
      opened.push(key);
      if (state.readFails) return { ok: false, code: "SOURCE_READ_FAILED" };
      const bytes = files.get(key);
      if (!bytes) return { ok: false, code: "SOURCE_NOT_FOUND" };
      return { ok: true, source: bufferSource(bytes) as ByteSource };
    },
    readAllowance: async () => ({ ok: true, creditsLeft: state.creditsLeft, billingHold: state.billingHold, upgradeUrl: "/pricing" }),
    pricingFingerprint: async () => state.fingerprint,
    splitterAvailable: () => state.splitter,
    now: () => now.ms,
  };
  const put = (who: string, documentId: string, spec: PdfSpec | Buffer, area = "staging") => {
    files.set(`${area}/${PEOPLE[who]!.workspaceKey}/${documentId}/source`, Buffer.isBuffer(spec) ? spec : buildPdf(spec));
  };
  return { deps, now, files, opened, state, memory, authorized, put };
}

const call = (path: string, who: string | null, body: unknown, init: { method?: string; contentType?: string | null; raw?: string } = {}) =>
  new Request(`http://localhost${path}`, {
    method: init.method ?? "POST",
    headers: { ...(init.contentType === null ? {} : { "content-type": init.contentType ?? "application/json" }), ...(who ? { "x-who": who } : {}) },
    ...(init.method === "GET" ? {} : { body: init.raw ?? JSON.stringify(body) }),
  });
type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const json = async (response: Response) => (await response.json()) as Json;
const source = (documentId: string, extra: Record<string, unknown> = {}) => ({ documentId, mime: "application/pdf", ...extra });

beforeEach(() => { vi.stubEnv(FLAG, "true"); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("flag OFF: every route is a 404 and nothing else happens", () => {
  for (const value of [undefined, "", "1", "TRUE", " true", "false", "yes"]) {
    it(`answers 404 and touches nothing when the flag is ${JSON.stringify(value)}`, async () => {
      vi.unstubAllEnvs();
      if (value !== undefined) vi.stubEnv(FLAG, value);
      const world = build();
      world.put("u1", "doc-aaaa0001", { pages: 3 });
      const id = deriveRunId("pilot-li1", PEOPLE.u1!.userId, "req-00000001");
      const responses = await Promise.all([
        handlePlan(call("/api/intake/plan", "u1", { sources: [source("doc-aaaa0001")] }), world.deps),
        handleCreateRun(call("/api/intake/runs", "u1", { sources: [source("doc-aaaa0001")], clientRequestId: "req-00000001" }), world.deps),
        handleGetRun(call(`/api/intake/runs/${id}`, "u1", null, { method: "GET" }), id, world.deps),
        handleRunAction(call(`/api/intake/runs/${id}`, "u1", { action: "cancel" }), id, world.deps),
      ]);
      for (const response of responses) {
        expect(response.status).toBe(404);
        expect(await json(response)).toEqual({ code: "LARGE_INTAKE_DISABLED" });
      }
      expect(world.authorized).toEqual([]);
      expect(world.opened).toEqual([]);
      expect(world.memory.hooks.calls).toEqual({ create: 0, approve: 0, transition: 0, read: 0 });
    });
  }
});

describe("POST /api/intake/plan", () => {
  it("counts the pages on the server, plans and quotes, and writes nothing", async () => {
    const world = build();
    world.put("u1", "doc-aaaa0001", { pages: 12 });
    const response = await handlePlan(call("/api/intake/plan", "u1", { sources: [source("doc-aaaa0001", { claimedPages: 3, displayName: "Manual.pdf" })] }), world.deps);
    const body = await json(response);
    expect(response.status).toBe(200);
    expect(body.code).toBe("LARGE_INTAKE_PLAN");
    expect(body.plan.files[0]).toMatchObject({ name: "Manual.pdf", disposition: "ready", pages: { basis: "server_counted", pages: 12 }, claimMatchesServer: false });
    expect(body.quote.items[0]).toMatchObject({ reservedPages: 12, maximumCredits: maxCredits(12), state: "covered" });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(world.memory.hooks.calls.create).toBe(0);
    expect(world.opened).toEqual(["staging/pilot-li1/doc-aaaa0001/source"]);
  });

  it("reads only the caller's own workspace, whatever the request names", async () => {
    const world = build();
    world.put("other", "doc-aaaa0001", { pages: 4 });
    const body = await json(await handlePlan(call("/api/intake/plan", "u1", { sources: [source("doc-aaaa0001")] }), world.deps));
    expect(body.code).toBe("LARGE_INTAKE_SOURCE_NOT_FOUND");
    expect(world.opened).toEqual(["staging/pilot-li1/doc-aaaa0001/source"]);
    for (const bad of ["../pilot-li2/doc", "a/b", "", "x".repeat(81)]) {
      const refused = await handlePlan(call("/api/intake/plan", "u1", { sources: [source(bad)] }), world.deps);
      expect(refused.status, bad).toBe(400);
    }
  });

  it("reports a lying /Count as unknown with the ceiling as the upper bound, and quotes it there", async () => {
    const world = build();
    world.put("u1", "doc-aaaa0001", { pages: 3, count: 10_000_000 });
    const body = await json(await handlePlan(call("/api/intake/plan", "u1", { sources: [source("doc-aaaa0001", { claimedPages: 3 })] }), world.deps));
    expect(body.plan.files[0]).toMatchObject({ disposition: "ready", pages: { basis: "unknown", reason: "COUNT_MISMATCH", lowerBound: 3, upperBound: PROCESSING_CEILING.maxSourcePages } });
    expect(body.quote.items[0]).toMatchObject({ pageBasis: "unknown", reservedPages: PROCESSING_CEILING.maxSourcePages });
  });

  it("refuses an encrypted PDF and a file that is not a PDF, before any quote", async () => {
    const world = build();
    world.put("u1", "doc-aaaa0001", { pages: 3, encrypt: "trailer" });
    world.put("u1", "doc-aaaa0002", Buffer.from("this is not a pdf at all"));
    const body = await json(await handlePlan(call("/api/intake/plan", "u1", { sources: [source("doc-aaaa0001"), source("doc-aaaa0002")] }), world.deps));
    expect(body.plan.files.map((file: Json) => file.refusal.code)).toEqual(["ENCRYPTED_SOURCE", "NOT_A_PDF"]);
    expect(body.quote.items).toEqual([]);
    expect(body.plan.blocked).toBe(true);
  });

  it("refuses a source above the ceiling with no splitter, and plans it as needing one when a splitter can take it", async () => {
    const world = build();
    world.put("u1", "doc-aaaa0001", { pages: 200, padding: 6 * MIB });
    const off = await json(await handlePlan(call("/api/intake/plan", "u1", { sources: [source("doc-aaaa0001")] }), world.deps));
    expect(off.plan.files[0]).toMatchObject({ disposition: "refused", refusal: { code: "SPLIT_NOT_AVAILABLE" }, split: { parts: 3, available: false } });
    world.state.splitter = true;
    const on = await json(await handlePlan(call("/api/intake/plan", "u1", { sources: [source("doc-aaaa0001")] }), world.deps));
    expect(on.plan.files[0]).toMatchObject({ disposition: "needs_splitter", pages: { basis: "server_counted", pages: 200 }, split: { available: true } });
    expect(on.quote.items[0]).toMatchObject({ disposition: "needs_splitter", reservedPages: 200, maximumCredits: maxCredits(200) });
  });

  it("states a source it could not count and cannot read whole as refused, not quoted", async () => {
    const world = build();
    world.put("u1", "doc-aaaa0001", { pages: 5, count: 99, padding: 6 * MIB });
    const body = await json(await handlePlan(call("/api/intake/plan", "u1", { sources: [source("doc-aaaa0001")] }), world.deps));
    expect(body.plan.files[0]).toMatchObject({ disposition: "refused", refusal: { code: "PAGE_COUNT_UNKNOWN" }, pages: { basis: "unknown" } });
    expect(body.quote.items).toEqual([]);
  });

  it("answers 404 for a missing object and a retryable 503 for an unreadable one", async () => {
    const world = build();
    const missing = await handlePlan(call("/api/intake/plan", "u1", { sources: [source("doc-aaaa0009")] }), world.deps);
    expect(missing.status).toBe(404);
    world.state.readFails = true;
    world.put("u1", "doc-aaaa0001", { pages: 2 });
    const failing = await handlePlan(call("/api/intake/plan", "u1", { sources: [source("doc-aaaa0001")] }), world.deps);
    expect(failing.status).toBe(503);
    expect(failing.headers.get("retry-after")).toBe("5");
    expect(await json(failing)).toEqual({ code: "LARGE_INTAKE_SOURCE_READ_FAILED" });
  });

  it("refuses without authentication, on the wrong content type, an oversize body, bad JSON and bad input", async () => {
    const world = build();
    expect((await handlePlan(call("/api/intake/plan", null, { sources: [] }), world.deps)).status).toBe(401);
    expect((await handlePlan(call("/api/intake/plan", "u1", {}, { contentType: "text/plain" }), world.deps)).status).toBe(415);
    expect((await handlePlan(call("/api/intake/plan", "u1", null, { raw: "x".repeat(70_000) }), world.deps)).status).toBe(413);
    expect((await handlePlan(call("/api/intake/plan", "u1", null, { raw: "{not json" }), world.deps)).status).toBe(400);
    for (const body of [{}, { sources: [] }, { sources: ["x"] }, { sources: [source("doc-aaaa0001", { claimedPages: -1 })] }, { sources: [source("doc-aaaa0001", { area: "elsewhere" })] },
      { sources: [{ documentId: "doc-aaaa0001" }] }, { sources: [source("doc-aaaa0001")], order: "random" }, { sources: [source("doc-aaaa0001")], envelopeCredits: -4 }]) {
      expect((await handlePlan(call("/api/intake/plan", "u1", body), world.deps)).status, JSON.stringify(body)).toBe(400);
    }
    const many = { sources: Array.from({ length: MAX_PLAN_SOURCES + 1 }, (_, i) => source(`doc-${String(i).padStart(8, "0")}`)) };
    expect((await handlePlan(call("/api/intake/plan", "u1", many), world.deps)).status).toBe(413);
    expect(world.opened).toEqual([]);
  });

  it("does not offer a free evaluation what it does not include", async () => {
    const world = build();
    expect((await handlePlan(call("/api/intake/plan", "trial", { sources: [source("doc-aaaa0001")] }), world.deps)).status).toBe(402);
    expect(world.opened).toEqual([]);
  });

  it("refuses when the allowance cannot be read, rather than quote against nothing", async () => {
    const world = build();
    world.put("u1", "doc-aaaa0001", { pages: 2 });
    world.deps.readAllowance = async () => ({ ok: false, code: "LARGE_INTAKE_ALLOWANCE_UNAVAILABLE", status: 503 });
    const response = await handlePlan(call("/api/intake/plan", "u1", { sources: [source("doc-aaaa0001")] }), world.deps);
    expect(response.status).toBe(503);
    expect(await json(response)).toEqual({ code: "LARGE_INTAKE_ALLOWANCE_UNAVAILABLE" });
  });

  it("stops reading once the call's byte budget is spent, and says the rest were not counted", async () => {
    const world = build();
    world.deps.scanBudgetBytes = 9_000;
    for (let i = 0; i < 4; i += 1) world.put("u1", `doc-aaaa000${i}`, { pages: 3 });
    const sources = Array.from({ length: 4 }, (_, i) => source(`doc-aaaa000${i}`));
    const body = await json(await handlePlan(call("/api/intake/plan", "u1", { sources }), world.deps));
    const bases = body.plan.files.map((file: Json) => file.pages.basis);
    expect(bases[0]).toBe("server_counted");
    expect(bases[3]).toBe("unknown");
    expect(body.plan.files[3].pages).toMatchObject({ reason: "SCAN_BUDGET_EXHAUSTED", upperBound: PROCESSING_CEILING.maxSourcePages });
    expect(body.plan.files[3].disposition).toBe("ready");
  });
});

describe("POST /api/intake/runs and the owner's view", () => {
  const create = (world: World, who = "u1", requestId = "req-00000001", extra: Record<string, unknown> = {}) =>
    handleCreateRun(call("/api/intake/runs", who, { sources: [source("doc-aaaa0001"), source("doc-aaaa0002")], clientRequestId: requestId, ...extra }), world.deps);
  const seed = (world: World) => { world.put("u1", "doc-aaaa0001", { pages: 5 }); world.put("u1", "doc-aaaa0002", { pages: 10 }); };

  it("persists the plan and quote as a quoted run, idempotently on the client's request id", async () => {
    const world = build(); seed(world);
    const first = await create(world);
    const body = await json(first);
    expect(first.status).toBe(201);
    expect(body).toMatchObject({ code: "LARGE_INTAKE_RUN_CREATED", run: { state: "quoted", phase: "waiting_for_you", canApprove: true, counts: { items: 2, covered: 2 } } });
    const again = await create(world);
    expect(again.status).toBe(200);
    expect(await json(again)).toMatchObject({ code: "LARGE_INTAKE_RUN_EXISTS", run: { runId: body.run.runId, version: 2 } });
    expect(world.memory.runs.size).toBe(1);
    expect(body.run.runId).toBe(deriveRunId("pilot-li1", PEOPLE.u1!.userId, "req-00000001"));
  });

  it("needs a client request id, and refuses a different request under the same id", async () => {
    const world = build(); seed(world);
    expect((await handleCreateRun(call("/api/intake/runs", "u1", { sources: [source("doc-aaaa0001")] }), world.deps)).status).toBe(400);
    expect((await create(world)).status).toBe(201);
    world.put("u1", "doc-aaaa0002", { pages: 11 });
    expect((await create(world)).status).toBe(409);
  });

  it("answers 503 and creates nothing when the store is missing", async () => {
    const world = build(); seed(world);
    world.deps.store = { ...world.deps.store, create: async () => ({ ok: false, code: "LARGE_INTAKE_STORE_UNAVAILABLE", status: 503 }) };
    const response = await create(world);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
    expect(await json(response)).toEqual({ code: "LARGE_INTAKE_STORE_UNAVAILABLE" });
  });

  it("shows the run to its creator and to an admin, and to no one else", async () => {
    const world = build(); seed(world);
    const id = (await json(await create(world))).run.runId as string;
    const view = (who: string, runId = id) => handleGetRun(call(`/api/intake/runs/${runId}`, who, null, { method: "GET" }), runId, world.deps);
    expect((await view("u1")).status).toBe(200);
    expect((await view("admin")).status).toBe(200);
    expect((await view("u2")).status).toBe(404);
    expect((await view("other")).status).toBe(404);
    expect((await view("u1", "not-a-uuid")).status).toBe(404);
    expect((await view("u1", "00000000-0000-4000-8000-000000000000")).status).toBe(404);
    expect((await handleGetRun(call(`/api/intake/runs/${id}`, null, null, { method: "GET" }), id, world.deps)).status).toBe(401);
  });
});

describe("approve, cancel and retry", () => {
  async function quoted(options: { splitter?: boolean; pages?: PdfSpec[] } = {}) {
    const world = build({ splitter: options.splitter });
    const specs = options.pages ?? [{ pages: 5 }, { pages: 10 }];
    specs.forEach((spec, index) => world.put("u1", `doc-aaaa000${index + 1}`, spec));
    const sources = specs.map((_, index) => source(`doc-aaaa000${index + 1}`));
    const created = await json(await handleCreateRun(call("/api/intake/runs", "u1", { sources, clientRequestId: "req-00000001" }), world.deps));
    const run = world.memory.runs.get(created.run.runId)!;
    const act = (who: string, body: unknown) => handleRunAction(call(`/api/intake/runs/${run.runId}`, who, body), run.runId, world.deps);
    return { world, run, id: run.runId, act, digest: run.quoteDigest };
  }

  it("approves the whole selection when it fits, and replays the same request without moving again", async () => {
    const { world, act, digest, id } = await quoted();
    const first = await act("u1", { action: "approve", quoteDigest: digest, mode: "all" });
    expect(first.status).toBe(200);
    expect(await json(first)).toMatchObject({ replayed: false, run: { state: "approved", version: 3, counts: { approved: 2 } } });
    const second = await json(await act("u1", { action: "approve", quoteDigest: digest, mode: "all" }));
    expect(second).toMatchObject({ replayed: true, run: { state: "approved", version: 3 } });
    expect(world.memory.receipts.get(id)).toHaveLength(1);
  });

  it("handles two approvals racing: one lands, the other replays", async () => {
    const { world, act, digest, id } = await quoted();
    const results = await Promise.all([1, 2, 3].map(() => act("u1", { action: "approve", quoteDigest: digest, mode: "all" })));
    expect(results.map((response) => response.status)).toEqual([200, 200, 200]);
    expect((await Promise.all(results.map(json))).filter((body: Json) => body.replayed === false)).toHaveLength(1);
    expect(world.memory.runs.get(id)!.version).toBe(3);
  });

  it("approves a subset and holds the rest", async () => {
    const { act, digest } = await quoted();
    expect(await json(await act("u1", { action: "approve", quoteDigest: digest, mode: "subset", itemIds: ["doc-aaaa0001"] }))).toMatchObject({
      run: { state: "approved", counts: { approved: 1 }, items: [{ id: "doc-aaaa0001", approved: true }, { id: "doc-aaaa0002", approved: false }] },
    });
  });

  it("refuses a held item, never spends past the allowance, and says what is short", async () => {
    const world = build();
    world.state.creditsLeft = maxCredits(5);
    world.put("u1", "doc-aaaa0001", { pages: 5 }); world.put("u1", "doc-aaaa0002", { pages: 10 });
    const created = await json(await handleCreateRun(call("/api/intake/runs", "u1", { sources: [source("doc-aaaa0001"), source("doc-aaaa0002")], clientRequestId: "req-00000001" }), world.deps));
    expect(created.run).toMatchObject({ counts: { covered: 1, held: 1 }, options: expect.arrayContaining([{ kind: "top_up", available: false, reason: "not_available_yet" }]) });
    const run = world.memory.runs.get(created.run.runId)!;
    const act = (body: unknown) => handleRunAction(call(`/api/intake/runs/${run.runId}`, "u1", body), run.runId, world.deps);
    expect((await act({ action: "approve", quoteDigest: run.quoteDigest, mode: "all" })).status).toBe(402);
    expect((await act({ action: "approve", quoteDigest: run.quoteDigest, mode: "subset", itemIds: ["doc-aaaa0002"] })).status).toBe(402);
    expect(await json(await act({ action: "approve", quoteDigest: run.quoteDigest, mode: "subset", itemIds: ["doc-aaaa0001"] }))).toMatchObject({ run: { state: "approved" } });
    expect(world.memory.runs.get(run.runId)!.approvedMaximumCredits).toBeLessThanOrEqual(world.state.creditsLeft);
  });

  it("refuses an allowance that shrank, a billing hold, a changed price, a wrong digest and an expired quote", async () => {
    const { world, act, digest } = await quoted();
    const approve = (extra: Record<string, unknown> = {}) => act("u1", { action: "approve", quoteDigest: digest, mode: "all", ...extra });
    world.state.creditsLeft = 1;
    expect((await approve()).status).toBe(402);
    world.state.creditsLeft = 1_000_000;
    world.state.billingHold = true;
    expect((await approve()).status).toBe(402);
    world.state.billingHold = false;
    world.state.fingerprint = `sha256:${"9".repeat(64)}`;
    expect(await json(await approve())).toMatchObject({ code: "QUOTE_STALE", reason: "pricing_changed" });
    world.state.fingerprint = FP;
    expect(await json(await approve({ quoteDigest: `sha256:${"0".repeat(64)}` }))).toMatchObject({ code: "QUOTE_DIGEST_MISMATCH" });
    world.now.ms += LARGE_QUOTE_TTL_MS;
    expect(await json(await approve())).toMatchObject({ code: "QUOTE_STALE", reason: "expired" });
    expect(world.memory.runs.size).toBe(1);
    expect([...world.memory.runs.values()][0]!.state).toBe("quoted");
  });

  it("refuses malformed actions and another member's run", async () => {
    const { act } = await quoted();
    for (const body of [{}, { action: "delete" }, { action: "approve" }, { action: "approve", quoteDigest: "x", mode: "some" }, { action: "approve", quoteDigest: "x", mode: "subset", itemIds: [1] }]) {
      expect((await act("u1", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await act("u2", { action: "cancel" })).status).toBe(404);
    expect((await act("other", { action: "cancel" })).status).toBe(404);
    expect((await act("admin", { action: "cancel" })).status).toBe(200);
  });

  it("cancels once and replays a repeated cancel; a cancelled run cannot be approved", async () => {
    const { act, digest } = await quoted();
    expect(await json(await act("u1", { action: "cancel" }))).toMatchObject({ replayed: false, run: { state: "cancelled", canCancel: false } });
    expect(await json(await act("u1", { action: "cancel" }))).toMatchObject({ replayed: true, run: { state: "cancelled" } });
    expect((await act("u1", { action: "approve", quoteDigest: digest, mode: "all" })).status).toBe(409);
    expect((await act("u1", { action: "retry" })).status).toBe(409);
  });

  describe("a source that needs a splitter, with none available", () => {
    const big: PdfSpec[] = [{ pages: 200, padding: 6 * MIB }];

    it("is approved while a splitter is believed available, then fails honestly when it is not, and can be retried or cancelled", async () => {
      const { world, act, digest, id } = await quoted({ splitter: true, pages: big });
      expect(world.memory.runs.get(id)!.plan.files[0]!.disposition).toBe("needs_splitter");
      world.state.splitter = false;
      const approved = await json(await act("u1", { action: "approve", quoteDigest: digest, mode: "all" }));
      expect(approved.run).toMatchObject({
        state: "failed_operational", phase: "stopped", canRetry: true, canCancel: true,
        failure: { class: "operational", code: "SPLITTER_UNAVAILABLE", retryable: true },
      });
      expect(approved.run.summary).toContain("not available yet");
      expect(world.memory.runs.get(id)!.approvedItemIds).toEqual(["doc-aaaa0001"]);

      // A retry while it is still unavailable fails again, as a new failure with its own receipts.
      const before = world.memory.receipts.get(id)!.length;
      const retried = await json(await act("u1", { action: "retry", requestId: "retry-token-1" }));
      expect(retried.run).toMatchObject({ state: "failed_operational", failure: { code: "SPLITTER_UNAVAILABLE" } });
      expect(retried.run.version).toBe(approved.run.version + 2);
      expect(world.memory.receipts.get(id)!.length).toBe(before + 2);
      // The same retry request delivered again is the same result and writes nothing.
      const again = await json(await act("u1", { action: "retry", requestId: "retry-token-1" }));
      expect(again).toMatchObject({ replayed: true, run: { state: "failed_operational", version: retried.run.version } });
      expect(world.memory.receipts.get(id)!.length).toBe(before + 2);
      expect((await act("u1", { action: "retry", requestId: "x" })).status).toBe(400);
      expect(await json(await act("u1", { action: "cancel" }))).toMatchObject({ run: { state: "cancelled" } });
    });

    it("recovers from a crash between approval and its next step: the repeated request finishes the job once", async () => {
      const { world, act, digest, id } = await quoted({ splitter: true, pages: big });
      world.state.splitter = false;
      world.memory.hooks.failNextTransition = true;
      const crashed = await act("u1", { action: "approve", quoteDigest: digest, mode: "all" });
      expect(crashed.status).toBe(503);
      expect(world.memory.runs.get(id)!.state).toBe("approved");
      const repaired = await json(await act("u1", { action: "approve", quoteDigest: digest, mode: "all" }));
      expect(repaired).toMatchObject({ replayed: true, run: { state: "failed_operational", failure: { code: "SPLITTER_UNAVAILABLE" } } });
      const version = world.memory.runs.get(id)!.version;
      const third = await json(await act("u1", { action: "approve", quoteDigest: digest, mode: "all" }));
      expect(third).toMatchObject({ replayed: true, run: { state: "failed_operational", version } });
      expect(world.memory.runs.get(id)!.version).toBe(version);
    });

    it("refuses a repeated approval for a different selection once approved", async () => {
      const { act, digest } = await quoted({ pages: [{ pages: 5 }, { pages: 10 }] });
      await act("u1", { action: "approve", quoteDigest: digest, mode: "subset", itemIds: ["doc-aaaa0001"] });
      expect((await act("u1", { action: "approve", quoteDigest: digest, mode: "all" })).status).toBe(409);
    });
  });
});
