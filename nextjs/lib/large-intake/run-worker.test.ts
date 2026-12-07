import { describe, expect, it, vi } from "vitest";
import { planLargeIntake } from "./plan";
import { LARGE_QUOTE_SCHEMA, quoteLargeIntake } from "./quote";
import type { RunRecord, RunState } from "./run-state";
import {
  DEFAULT_BATCH_FILES, MAX_BATCH_FILES, MAX_BATCH_PAGES, RUN_WORKER_FLAG, advanceRun, allSettled, approvedItems, batchKey, controlKey, creditsInUse,
  envelopeLeft, nextBatch, pauseRun, progressView, readProgress, resumeRun, runWorkerEnabled, type BatchExecutor, type BatchRecord, type TurnOutcome,
} from "./run-worker";
import { memoryWorld, type World } from "./run-worker-fake";

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const FP = `sha256:${"f".repeat(64)}`;
const WS = "pilot-li6";
const RUN = "11111111-1111-4111-8111-111111111111";
const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

/** A running run of `count` Word files of `pages` declared pages each, planned and quoted by the real planner and quoter. */
function fixtureRun(count: number, options: { pages?: number; state?: RunState } = {}): RunRecord {
  const sources = Array.from({ length: count }, (_, index) => ({
    id: `d${String(index).padStart(3, "0")}`, name: `file-${index + 1}.docx`, nameHash: null, mime: DOCX, bytes: 1000 + index, claimedPages: options.pages ?? 10, probe: null,
  }));
  const plan = planLargeIntake(sources, { splitterAvailable: false });
  const quoted = quoteLargeIntake({
    plan, allowance: { creditsLeft: 100_000_000, envelopeCredits: null, billingHold: false, upgradeUrl: null }, pricingFingerprint: FP, order: "listed",
  });
  if (!quoted.ok) throw new Error(`fixture quote failed: ${quoted.reason}`);
  expect(quoted.quote.schema).toBe(LARGE_QUOTE_SCHEMA);
  return {
    runId: RUN, workspaceKey: WS, userId: USER, state: options.state ?? "running", version: 5, failureClass: null, failureCode: null,
    planDigest: plan.digest, quoteDigest: quoted.quote.digest, priceFingerprint: FP, plan, quote: quoted.quote, quoteIssuedAtMs: 0,
    approvedItemIds: quoted.quote.fit.coveredIds, approvedMaximumCredits: quoted.quote.fit.coveredMaximumCredits, createdAt: "t", updatedAt: "t",
  };
}

const batch = (ordinal: number, itemIds: string[], state: BatchRecord["state"], credits = 10): BatchRecord => ({
  ordinal, itemIds, files: itemIds.length, bytes: 0, pages: itemIds.length * 5, credits, state,
  settledCredits: state === "settled" ? credits : null, settledPages: state === "settled" ? itemIds.length * 5 : null, exceeded: false,
});

async function drive(world: World, executor: ReturnType<World["executor"]>, limit = 30): Promise<TurnOutcome[]> {
  const out: TurnOutcome[] = [];
  for (let turn = 0; turn < limit; turn += 1) {
    const result = await advanceRun(WS, RUN, world.deps({ executor: executor.impl }));
    out.push(result);
    if (result.kind !== "advanced") break;
  }
  return out;
}

describe("the switch", () => {
  it("is on only for the exact string true", () => {
    for (const value of [undefined, "", "1", "TRUE", "True", " true", "true ", "false", "yes"]) expect(runWorkerEnabled({ [RUN_WORKER_FLAG]: value }), String(value)).toBe(false);
    expect(runWorkerEnabled({ [RUN_WORKER_FLAG]: "true" })).toBe(true);
    expect(runWorkerEnabled({})).toBe(false);
  });
});

describe("the pure rules", () => {
  it("joins every approved item to its plan file, in the quote's order, and fails closed on one that is in neither", () => {
    const run = fixtureRun(3);
    expect(approvedItems(run)?.map((item) => item.id)).toEqual(["d000", "d001", "d002"]);
    expect(approvedItems({ ...run, approvedItemIds: [...run.approvedItemIds!, "ghost"] })).toBeNull();
    expect(approvedItems({ ...run, plan: { ...run.plan, files: run.plan.files.slice(1) } })).toBeNull();
    expect(approvedItems({ ...run, approvedItemIds: ["d001"] })?.map((item) => item.id)).toEqual(["d001"]);
  });

  it("picks at most the batch size, never above 128, skipping what a live batch holds and taking back what was released", () => {
    const items = approvedItems(fixtureRun(200))!;
    expect(nextBatch(items, [], DEFAULT_BATCH_FILES)!.itemIds).toHaveLength(32);
    expect(nextBatch(items, [], 500)!.itemIds).toHaveLength(MAX_BATCH_FILES);
    expect(nextBatch(items, [], 0)!.itemIds).toHaveLength(1);
    const first = nextBatch(items, [], 32)!;
    expect(nextBatch(items, [batch(1, first.itemIds, "reserved")], 32)!.itemIds[0]).toBe("d032");
    expect(nextBatch(items, [batch(1, first.itemIds, "settled")], 32)!.itemIds[0]).toBe("d032");
    expect(nextBatch(items, [batch(1, first.itemIds, "released")], 32)!.itemIds[0]).toBe("d000");
    expect(nextBatch(items, [batch(1, items.map((item) => item.id), "settled")], 32)).toBeNull();
  });

  it("stops a batch at the page bound, but always takes at least one item", () => {
    const heavy = (id: string, maxPages: number) => ({ id, bytes: 1, maxPages, maxCredits: 1, parts: 1 });
    const five = ["a", "b", "c", "d", "e"].map((id) => heavy(id, 4000));
    expect(nextBatch(five, [], 32)!.itemIds).toEqual(["a", "b"]);
    expect(nextBatch(five, [], 32)!.pages).toBeLessThanOrEqual(MAX_BATCH_PAGES);
    expect(nextBatch([heavy("x", 9000), heavy("y", 9000)], [], 32)!.itemIds).toEqual(["x"]);
    expect(nextBatch([heavy("z", MAX_BATCH_PAGES + 1)], [], 32)!.itemIds).toEqual(["z"]);
  });

  it("counts reserved credits at the reservation, settled at the charge, released at nothing", () => {
    const settled = { ...batch(2, ["b"], "settled", 100), settledCredits: 40 };
    expect(creditsInUse([batch(1, ["a"], "reserved", 30), settled, batch(3, ["c"], "released", 999)])).toBe(70);
    expect(envelopeLeft({ approvedMaximumCredits: 100 }, [batch(1, ["a"], "reserved", 30)])).toBe(70);
    expect(envelopeLeft({ approvedMaximumCredits: 100 }, [batch(1, ["a"], "reserved", 300)])).toBe(0);
  });

  it("is finished only when every approved item is in a settled batch", () => {
    const items = approvedItems(fixtureRun(3))!;
    expect(allSettled(items, [batch(1, ["d000", "d001", "d002"], "settled")])).toBe(true);
    expect(allSettled(items, [batch(1, ["d000", "d001", "d002"], "reserved")])).toBe(false);
    expect(allSettled(items, [batch(1, ["d000", "d001"], "settled")])).toBe(false);
    expect(allSettled([], [])).toBe(false);
  });

  it("derives the same key for the same batch and another for the next", () => {
    expect(batchKey(RUN, 1)).toBe(batchKey(RUN, 1));
    expect(batchKey(RUN, 1)).not.toBe(batchKey(RUN, 2));
    expect(batchKey(RUN, 1)).toMatch(/^bk-[a-f0-9]{64}$/);
    expect(controlKey(RUN, "pause", "x")).toMatch(/^ck-[a-f0-9]{64}$/);
    expect(controlKey(RUN, "pause", "x")).not.toBe(controlKey(RUN, "resume", "x"));
  });
});

describe("a run advances batch by batch inside its envelope", () => {
  it("runs 70 files as batches of 32, 32 and 6, each reserved before it is run and settled after, every item exactly once", async () => {
    const world = memoryWorld(fixtureRun(70));
    const executor = world.executor();
    const turns = await drive(world, executor);
    expect(turns.map((turn) => turn.kind)).toEqual(["advanced", "advanced", "advanced", "done"]);
    expect(turns.slice(0, 3).map((turn) => (turn as { files: number }).files)).toEqual([32, 32, 6]);
    expect(world.run.state).toBe("done");
    const spentItems = executor.calls.flatMap((call) => call.items.map((item) => item.id));
    expect(spentItems).toHaveLength(70);
    expect(new Set(spentItems).size).toBe(70);
    expect(executor.spent.size).toBe(3);
    for (const ordinal of [1, 2, 3]) {
      const log = world.log;
      expect(log.indexOf(`reserve:${ordinal}`), `reserve ${ordinal}`).toBeGreaterThanOrEqual(0);
      expect(log.indexOf(`reserve:${ordinal}`)).toBeLessThan(log.indexOf(`execute:${ordinal}`));
      expect(log.indexOf(`execute:${ordinal}`)).toBeLessThan(log.indexOf(`settle:${ordinal}`));
    }
    const charged = [...world.batches.values()].reduce((sum, each) => sum + (each.settledCredits ?? 0), 0);
    expect(charged).toBeLessThanOrEqual(world.run.approvedMaximumCredits!);
    expect(charged).toBe(world.run.approvedMaximumCredits);
  });

  it("starts an approved run that needs no splitter, and does not start one that does", async () => {
    const approved = fixtureRun(3, { state: "approved" });
    const world = memoryWorld(approved);
    const executor = world.executor();
    const [first] = await drive(world, executor);
    expect(first!.kind).toBe("advanced");
    expect(world.log[0]).toBe("transition:running");

    const needs = fixtureRun(3, { state: "approved" });
    const split = memoryWorld({ ...needs, plan: { ...needs.plan, files: needs.plan.files.map((file, index) => (index === 0 ? { ...file, disposition: "needs_splitter" as const } : file)) } });
    const none = split.executor();
    expect(await advanceRun(WS, RUN, split.deps({ executor: none.impl }))).toEqual({ kind: "blocked", code: "SPLITTER_UNAVAILABLE" });
    expect(split.run.state).toBe("approved");
    expect(none.calls).toHaveLength(0);
  });

  it("is idle for a run that is not running and for one that has finished, and names it", async () => {
    for (const state of ["quoted", "failed_operational"] as const) {
      const world = memoryWorld(fixtureRun(2, { state }));
      const executor = world.executor();
      expect(await advanceRun(WS, RUN, world.deps({ executor: executor.impl }))).toEqual({ kind: "idle", code: "RUN_NOT_RUNNING" });
      expect(executor.calls).toHaveLength(0);
    }
    const world = memoryWorld(fixtureRun(2, { state: "done" }));
    expect(await advanceRun(WS, RUN, world.deps({ executor: world.executor().impl }))).toEqual({ kind: "idle", code: "RUN_TERMINAL" });
  });

  it("does nothing and says so when no executor is wired, or an approved item is unknown to the plan", async () => {
    const world = memoryWorld(fixtureRun(3));
    expect(await advanceRun(WS, RUN, world.deps())).toEqual({ kind: "blocked", code: "EXECUTOR_UNAVAILABLE" });
    expect(world.log).toEqual([]);
    const run = fixtureRun(3);
    const odd = memoryWorld({ ...run, approvedItemIds: [...run.approvedItemIds!, "ghost"] });
    expect(await advanceRun(WS, RUN, odd.deps({ executor: odd.executor().impl }))).toEqual({ kind: "blocked", code: "RUN_ITEM_UNKNOWN" });
    expect(odd.log).toEqual([]);
  });

  it("does not start an approved run it cannot execute: no executor, or an approved item the plan does not know", async () => {
    const world = memoryWorld(fixtureRun(3, { state: "approved" }));
    expect(await advanceRun(WS, RUN, world.deps())).toEqual({ kind: "blocked", code: "EXECUTOR_UNAVAILABLE" });
    expect(world.run.state).toBe("approved");
    expect(world.run.version).toBe(5);
    expect(world.log).toEqual([]);
    const run = fixtureRun(3, { state: "approved" });
    const odd = memoryWorld({ ...run, approvedItemIds: [...run.approvedItemIds!, "ghost"] });
    expect(await advanceRun(WS, RUN, odd.deps({ executor: odd.executor().impl }))).toEqual({ kind: "blocked", code: "RUN_ITEM_UNKNOWN" });
    expect(odd.run.state).toBe("approved");
    expect(odd.log).toEqual([]);
  });

  it("answers a run that does not exist, and a store that fails, with their own codes", async () => {
    const world = memoryWorld(fixtureRun(2));
    expect(await advanceRun(WS, "99999999-9999-4999-8999-999999999999", world.deps({ executor: world.executor().impl }))).toEqual({ kind: "error", code: "RUN_NOT_FOUND", status: 404 });
    const broken = world.deps({ executor: world.executor().impl, store: { ...world.store, claimTurn: async () => ({ ok: false, code: "LARGE_INTAKE_STORE_UNAVAILABLE", status: 503 }) } });
    expect(await advanceRun(WS, RUN, broken)).toEqual({ kind: "error", code: "LARGE_INTAKE_STORE_UNAVAILABLE", status: 503 });
  });
});

describe("a run never goes past what the customer approved", () => {
  it("pauses for the envelope before it reserves or spends when the next batch does not fit", async () => {
    const run = fixtureRun(40);
    const world = memoryWorld({ ...run, approvedMaximumCredits: 10 });
    const executor = world.executor();
    expect(await advanceRun(WS, RUN, world.deps({ executor: executor.impl }))).toEqual({ kind: "paused", reason: "envelope" });
    expect(executor.calls).toHaveLength(0);
    expect(world.batches.size).toBe(0);
    expect(world.pauseReason).toBe("envelope");
    // Before it reserves: the database is not even asked (the worker's own check, ahead of the database's).
    expect(world.log.some((entry) => entry.startsWith("reserve:"))).toBe(false);
  });

  it("treats the database's own envelope refusal as a pause, never as a retry", async () => {
    const world = memoryWorld(fixtureRun(40));
    const executor = world.executor();
    const refusing = { ...world.store, reserveBatch: async () => ({ ok: false as const, code: "ENVELOPE_EXCEEDED", status: 409 }) };
    expect(await advanceRun(WS, RUN, world.deps({ executor: executor.impl, store: refusing }))).toEqual({ kind: "paused", reason: "envelope" });
    expect(executor.calls).toHaveLength(0);
  });

  it("pauses for the allowance when the account cannot cover the next batch, and spends nothing", async () => {
    const world = memoryWorld(fixtureRun(40), { creditsLeft: 5 });
    const executor = world.executor();
    expect(await advanceRun(WS, RUN, world.deps({ executor: executor.impl }))).toEqual({ kind: "paused", reason: "allowance" });
    expect(executor.calls).toHaveLength(0);
    expect(world.batches.size).toBe(0);
    const held = memoryWorld(fixtureRun(40), { billingHold: true });
    expect(await advanceRun(WS, RUN, held.deps({ executor: held.executor().impl }))).toEqual({ kind: "paused", reason: "allowance" });
    const refused = memoryWorld(fixtureRun(40));
    const refusing = { ...refused.store, reserveBatch: async () => ({ ok: false as const, code: "NEEDS_ALLOWANCE", status: 402 }) };
    expect(await advanceRun(WS, RUN, refused.deps({ executor: refused.executor().impl, store: refusing }))).toEqual({ kind: "paused", reason: "allowance" });
  });

  it("does not guess the allowance when the account cannot be read", async () => {
    const world = memoryWorld(fixtureRun(40));
    world.account.fails = true;
    const executor = world.executor();
    expect(await advanceRun(WS, RUN, world.deps({ executor: executor.impl }))).toEqual({ kind: "blocked", code: "ALLOWANCE_UNAVAILABLE" });
    expect(world.batches.size).toBe(0);
    expect(executor.calls).toHaveLength(0);
  });

  it("releases a batch whose executor ran out of allowance, pauses, and takes the same items again after the resume", async () => {
    const world = memoryWorld(fixtureRun(40));
    let refuse = true;
    const executor = world.executor({ fail: () => (refuse ? { kind: "allowance" as const, code: "NEEDS_ALLOWANCE" } : null) });
    expect(await advanceRun(WS, RUN, world.deps({ executor: executor.impl }))).toEqual({ kind: "paused", reason: "allowance" });
    expect(world.batches.get(1)!.state).toBe("released");
    expect((await resumeRun(WS, RUN, null, world.deps())).ok).toBe(true);
    refuse = false;
    const next = await advanceRun(WS, RUN, world.deps({ executor: executor.impl }));
    expect(next).toMatchObject({ kind: "advanced", ordinal: 2, files: 32 });
    expect(world.batches.get(2)!.itemIds[0]).toBe("d000");
  });

  it("charges the reservation and holds the run when the reader reports more pages than were approved, and the customer cannot lift it", async () => {
    const world = memoryWorld(fixtureRun(5));
    const executor = world.executor({ observed: (work) => ({ pages: work.items.reduce((sum, item) => sum + item.maxPages, 0) + 1, credits: work.items.reduce((sum, item) => sum + item.maxCredits, 0) }) });
    expect(await advanceRun(WS, RUN, world.deps({ executor: executor.impl }))).toEqual({ kind: "paused", reason: "count_exceeds" });
    expect(world.batches.get(1)).toMatchObject({ state: "settled", exceeded: true });
    expect(world.pauseReason).toBe("count_exceeds");
    const asked: string[] = [];
    const spying = { ...world.store, control: async (input: Parameters<typeof world.store.control>[0]) => { asked.push(input.action); return world.store.control(input); } };
    expect(await resumeRun(WS, RUN, null, world.deps({ store: spying }))).toMatchObject({ ok: false, code: "RUN_HELD", status: 409 });
    expect(asked).toEqual([]); // refused before the store is asked: a hold is not the customer's to lift
    const again = await pauseRun(WS, RUN, null, world.deps());
    expect(again.ok && again.progress.pauseReason).toBe("count_exceeds");
    expect(await advanceRun(WS, RUN, world.deps({ executor: executor.impl }))).toEqual({ kind: "paused", reason: "count_exceeds" });
    expect(executor.calls).toHaveLength(1);
  });

  it("never charges more credits than were reserved even when the reader says so", async () => {
    const world = memoryWorld(fixtureRun(5));
    const executor = world.executor({ observed: (work) => ({ pages: 1, credits: work.items.reduce((sum, item) => sum + item.maxCredits, 0) * 3 }) });
    await advanceRun(WS, RUN, world.deps({ executor: executor.impl }));
    const first = world.batches.get(1)!;
    expect(first.settledCredits).toBe(first.credits);
    expect(first.exceeded).toBe(true);
  });
});

describe("a crash mid-batch resumes without a second spend", () => {
  it("finishes a batch whose executor died after spending with the same key, and never reserves a second batch over its items", async () => {
    const world = memoryWorld(fixtureRun(40));
    let crash = true;
    const executor = world.executor({ crashAfterSpend: () => crash });
    expect(await advanceRun(WS, RUN, world.deps({ executor: executor.impl }))).toEqual({ kind: "unresolved", ordinal: 1, code: "BATCH_RESULT_UNKNOWN" });
    expect(world.batches.get(1)!.state).toBe("reserved");
    expect(executor.spent.size).toBe(1);
    crash = false;
    const rest = await drive(world, executor);
    expect(rest.map((turn) => turn.kind)).toEqual(["advanced", "advanced", "done"]);
    expect(executor.spent.size).toBe(2);
    expect(world.log.filter((entry) => entry.startsWith("reserve:"))).toEqual(["reserve:1", "reserve:2"]);
    const items = executor.calls.flatMap((call) => call.items.map((item) => item.id));
    expect(new Set(items).size).toBe(40);
    expect([...executor.spent.keys()]).toEqual([batchKey(RUN, 1), batchKey(RUN, 2)]);
  });

  it("finishes a batch whose executor died before it spent anything", async () => {
    const world = memoryWorld(fixtureRun(10));
    let crash = true;
    const executor = world.executor({ crashBeforeSpend: () => crash });
    expect((await advanceRun(WS, RUN, world.deps({ executor: executor.impl }))).kind).toBe("unresolved");
    expect(executor.spent.size).toBe(0);
    crash = false;
    expect((await drive(world, executor)).map((turn) => turn.kind)).toEqual(["advanced", "done"]);
    expect(executor.spent.size).toBe(1);
  });

  it("does not release money it cannot account for: an unknown result leaves the batch reserved", async () => {
    const world = memoryWorld(fixtureRun(10));
    const executor = world.executor({ crashAfterSpend: () => true });
    await advanceRun(WS, RUN, world.deps({ executor: executor.impl }));
    expect(world.log.some((entry) => entry.startsWith("release:"))).toBe(false);
    expect(world.run.state).toBe("running");
  });

  it("is safe to call twice at once: the second caller is told the turn is taken", async () => {
    const world = memoryWorld(fixtureRun(10));
    const executor = world.executor();
    world.holdLease("another-worker", 60);
    expect(await advanceRun(WS, RUN, world.deps({ executor: executor.impl }))).toEqual({ kind: "busy" });
    expect(executor.calls).toHaveLength(0);
    world.clock.now += 61_000;
    expect((await advanceRun(WS, RUN, world.deps({ executor: executor.impl }))).kind).toBe("advanced");
  });

  it("gives its turn up when it is done, so the next worker is not kept waiting", async () => {
    const world = memoryWorld(fixtureRun(70));
    const executor = world.executor();
    await advanceRun(WS, RUN, world.deps({ executor: executor.impl }));
    expect((await advanceRun(WS, RUN, world.deps({ executor: executor.impl, holder: "worker-bbbb" }))).kind).toBe("advanced");
  });
});

describe("a failed batch is released, and operational and semantic failures stay apart", () => {
  it("releases the batch, fails the run operationally with the executor's own code, and a retry takes the same items without a second spend", async () => {
    const world = memoryWorld(fixtureRun(10));
    let fail = true;
    const executor = world.executor({ fail: () => (fail ? { kind: "operational" as const, code: "POD_LOST" } : null) });
    expect(await advanceRun(WS, RUN, world.deps({ executor: executor.impl }))).toEqual({ kind: "failed", failureClass: "operational", code: "POD_LOST" });
    expect(world.run).toMatchObject({ state: "failed_operational", failureClass: "operational", failureCode: "POD_LOST" });
    expect(world.batches.get(1)!.state).toBe("released");
    expect(executor.spent.size).toBe(0);
    // the retry the owner asks for: failed_operational -> approved
    const retried = await world.runs.transition({ workspaceKey: WS, runId: RUN, key: `tk-${"a".repeat(64)}`, to: "approved" });
    expect(retried.ok).toBe(true);
    fail = false;
    expect((await drive(world, executor)).map((turn) => turn.kind)).toEqual(["advanced", "done"]);
    expect(world.batches.get(2)!.itemIds).toHaveLength(10);
    expect(executor.spent.size).toBe(1);
  });

  it("fails the run semantically for a batch the data makes impossible, and the state machine refuses to move it again", async () => {
    const world = memoryWorld(fixtureRun(10));
    const executor = world.executor({ fail: () => ({ kind: "semantic" as const, code: "FILE_UNREADABLE" }) });
    expect(await advanceRun(WS, RUN, world.deps({ executor: executor.impl }))).toEqual({ kind: "failed", failureClass: "semantic", code: "FILE_UNREADABLE" });
    expect(world.run.state).toBe("failed_semantic");
    expect(world.batches.get(1)!.state).toBe("released");
    const moved = await world.runs.transition({ workspaceKey: WS, runId: RUN, key: `tk-${"b".repeat(64)}`, to: "running" });
    expect(moved).toMatchObject({ ok: false, code: "RUN_TRANSITION_REFUSED" });
  });

  it("replaces a failure code that is not a code with a named one", async () => {
    const world = memoryWorld(fixtureRun(10));
    const executor = world.executor({ fail: () => ({ kind: "operational" as const, code: "not a code" }) });
    expect(await advanceRun(WS, RUN, world.deps({ executor: executor.impl }))).toEqual({ kind: "failed", failureClass: "operational", code: "BATCH_FAILED_OPERATIONAL" });
  });
});

describe("a run that ends mid-batch has its open batch closed from what the executor knows", () => {
  it("settles a cancelled run's batch that was spent, and releases one that was not", async () => {
    const spentWorld = memoryWorld(fixtureRun(10));
    const spent = spentWorld.executor({ crashAfterSpend: () => true });
    await advanceRun(WS, RUN, spentWorld.deps({ executor: spent.impl }));
    await spentWorld.runs.transition({ workspaceKey: WS, runId: RUN, key: `tk-${"c".repeat(64)}`, to: "cancelled" });
    expect(await advanceRun(WS, RUN, spentWorld.deps({ executor: spent.impl }))).toEqual({ kind: "idle", code: "RUN_TERMINAL" });
    expect(spentWorld.batches.get(1)!.state).toBe("settled");

    const freshWorld = memoryWorld(fixtureRun(10));
    const fresh = freshWorld.executor({ crashBeforeSpend: () => true });
    await advanceRun(WS, RUN, freshWorld.deps({ executor: fresh.impl }));
    await freshWorld.runs.transition({ workspaceKey: WS, runId: RUN, key: `tk-${"d".repeat(64)}`, to: "cancelled" });
    expect(await advanceRun(WS, RUN, freshWorld.deps({ executor: fresh.impl }))).toEqual({ kind: "idle", code: "RUN_TERMINAL" });
    expect(freshWorld.batches.get(1)!.state).toBe("released");
    expect(fresh.calls).toHaveLength(1);
  });

  it("leaves a cancelled run's batch alone while another worker's turn is in flight, so a spend that lands is still recorded", async () => {
    const world = memoryWorld(fixtureRun(10));
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const spent = new Map<string, { pages: number; credits: number }>();
    const slow: BatchExecutor = {
      async run(work) {
        await gate;
        const done = { pages: work.items.reduce((sum, item) => sum + item.maxPages, 0), credits: work.items.reduce((sum, item) => sum + item.maxCredits, 0) };
        spent.set(work.key, done);
        return { ok: true, ...done };
      },
      async outcome(work) { const found = spent.get(work.key); return found ? { state: "spent", ...found } : { state: "unspent" }; },
    };
    const turn = advanceRun(WS, RUN, world.deps({ executor: slow }));
    await vi.waitFor(() => expect(world.batches.get(1)?.state).toBe("reserved"));
    await world.runs.transition({ workspaceKey: WS, runId: RUN, key: `tk-${"f".repeat(64)}`, to: "cancelled" });
    expect(await advanceRun(WS, RUN, world.deps({ executor: slow, holder: "cancel-bbbb" }))).toEqual({ kind: "busy" });
    expect(world.batches.get(1)!.state).toBe("reserved");
    finish();
    expect((await turn).kind).toBe("advanced");
    expect(world.batches.get(1)!.state).toBe("settled");
    expect(world.log.some((entry) => entry.startsWith("release:"))).toBe(false);
  });

  it("does not close a batch it cannot ask about", async () => {
    const world = memoryWorld(fixtureRun(10));
    await advanceRun(WS, RUN, world.deps({ executor: world.executor({ crashAfterSpend: () => true }).impl }));
    await world.runs.transition({ workspaceKey: WS, runId: RUN, key: `tk-${"e".repeat(64)}`, to: "cancelled" });
    expect(await advanceRun(WS, RUN, world.deps())).toEqual({ kind: "blocked", code: "EXECUTOR_UNAVAILABLE" });
    expect(world.batches.get(1)!.state).toBe("reserved");
  });
});

describe("pause and resume", () => {
  it("pauses once, replays the same request, and a pause delivered again after a resume does not pause again", async () => {
    const world = memoryWorld(fixtureRun(10));
    const first = await pauseRun(WS, RUN, "abc12345", world.deps());
    expect(first).toMatchObject({ ok: true, replayed: false });
    expect(first.ok && first.progress.stage).toBe("paused_by_you");
    expect(await pauseRun(WS, RUN, "abc12345", world.deps())).toMatchObject({ ok: true, replayed: true });
    expect(await resumeRun(WS, RUN, "def12345", world.deps())).toMatchObject({ ok: true, replayed: false });
    expect(world.pauseReason).toBeNull();
    const late = await pauseRun(WS, RUN, "abc12345", world.deps());
    expect(late).toMatchObject({ ok: true, replayed: true });
    expect(world.pauseReason).toBeNull();
    expect(late.ok && late.progress.canPause).toBe(true);
  });

  it("without a request id, one pause per cycle: a second pause after a resume pauses again", async () => {
    const world = memoryWorld(fixtureRun(10));
    await pauseRun(WS, RUN, null, world.deps());
    await resumeRun(WS, RUN, null, world.deps());
    expect(world.pauseReason).toBeNull();
    expect(await pauseRun(WS, RUN, null, world.deps())).toMatchObject({ ok: true, replayed: false });
    expect(world.pauseReason).toBe("customer");
  });

  it("does not run a paused run, and runs it again after the resume", async () => {
    const world = memoryWorld(fixtureRun(10));
    const executor = world.executor();
    await pauseRun(WS, RUN, null, world.deps());
    expect(await advanceRun(WS, RUN, world.deps({ executor: executor.impl }))).toEqual({ kind: "paused", reason: "customer" });
    expect(executor.calls).toHaveLength(0);
    await resumeRun(WS, RUN, null, world.deps());
    expect((await advanceRun(WS, RUN, world.deps({ executor: executor.impl }))).kind).toBe("advanced");
  });

  it("holds an open batch while paused and finishes it, not a new one, after the resume", async () => {
    const world = memoryWorld(fixtureRun(40));
    const executor = world.executor({ crashAfterSpend: () => world.batches.size === 1 && !world.pauseReason && world.log.filter((entry) => entry === "execute:1").length === 1 });
    await advanceRun(WS, RUN, world.deps({ executor: executor.impl }));
    await pauseRun(WS, RUN, null, world.deps());
    expect(await advanceRun(WS, RUN, world.deps({ executor: executor.impl }))).toEqual({ kind: "paused", reason: "customer" });
    await resumeRun(WS, RUN, null, world.deps());
    expect(await advanceRun(WS, RUN, world.deps({ executor: executor.impl }))).toMatchObject({ kind: "advanced", ordinal: 1 });
    expect(executor.spent.size).toBe(1);
  });

  it("refuses to pause a run that is not running and to resume one that is not paused, each with its own code", async () => {
    const quoted = memoryWorld(fixtureRun(3, { state: "quoted" }));
    expect(await pauseRun(WS, RUN, null, quoted.deps())).toMatchObject({ ok: false, code: "RUN_NOT_RUNNING", status: 409 });
    expect(await resumeRun(WS, RUN, null, quoted.deps())).toMatchObject({ ok: false, code: "RUN_NOT_RUNNING", status: 409 });
    const running = memoryWorld(fixtureRun(3));
    expect(await resumeRun(WS, RUN, null, running.deps())).toMatchObject({ ok: false, code: "RUN_NOT_PAUSED", status: 409 });
    expect(await pauseRun(WS, "99999999-9999-4999-8999-999999999999", null, running.deps())).toMatchObject({ ok: false, code: "RUN_NOT_FOUND", status: 404 });
  });

  it("refuses a resume when the price changed since the approval, and when the account cannot cover the next batch", async () => {
    const world = memoryWorld(fixtureRun(40));
    await pauseRun(WS, RUN, null, world.deps());
    world.price.fingerprint = "a-different-price";
    expect(await resumeRun(WS, RUN, null, world.deps())).toMatchObject({ ok: false, code: "PRICE_CHANGED_RECONFIRM", status: 409 });
    world.price.fingerprint = FP;
    world.account.creditsLeft = 1;
    expect(await resumeRun(WS, RUN, null, world.deps())).toMatchObject({ ok: false, code: "NEEDS_ALLOWANCE", status: 402 });
    world.account.billingHold = true;
    expect(await resumeRun(WS, RUN, null, world.deps())).toMatchObject({ ok: false, code: "BILLING_HOLD", status: 402 });
    world.account.billingHold = false;
    world.account.fails = true;
    expect(await resumeRun(WS, RUN, null, world.deps())).toMatchObject({ ok: false, code: "LARGE_INTAKE_ALLOWANCE_UNAVAILABLE", status: 503 });
    world.account.fails = false;
    world.account.creditsLeft = 1_000_000;
    expect(await resumeRun(WS, RUN, null, world.deps())).toMatchObject({ ok: true });
    expect(world.pauseReason).toBeNull();
  });

  it("treats an unreadable price as a changed price", async () => {
    const world = memoryWorld(fixtureRun(5));
    await pauseRun(WS, RUN, null, world.deps());
    expect(await resumeRun(WS, RUN, null, world.deps({ pricingFingerprint: async () => { throw new Error("down"); } }))).toMatchObject({ ok: false, code: "PRICE_CHANGED_RECONFIRM" });
  });
});

describe("progress", () => {
  it("shows pages done, parts done and a stage, never a time", async () => {
    const world = memoryWorld(fixtureRun(70));
    const executor = world.executor();
    const start = await readProgress(WS, RUN, world.deps());
    expect(start).toMatchObject({ ok: true, progress: { stage: "waiting", files: { done: 0, total: 70 }, pages: { done: 0, atMost: 700 }, parts: { done: 0, total: 70 } } });
    await advanceRun(WS, RUN, world.deps({ executor: executor.impl }));
    const mid = await readProgress(WS, RUN, world.deps());
    expect(mid).toMatchObject({ ok: true, progress: { stage: "reading", files: { done: 32, total: 70 }, pages: { done: 320, atMost: 700 }, parts: { done: 32, total: 70 }, canPause: true, canResume: false } });
    await drive(world, executor);
    const end = await readProgress(WS, RUN, world.deps());
    expect(end).toMatchObject({ ok: true, progress: { stage: "finished", files: { done: 70, total: 70 }, pages: { done: 700, atMost: 700 }, canPause: false, canResume: false } });
    const text = JSON.stringify([start, mid, end]);
    expect(text).not.toMatch(/eta|remaining|seconds|minutes|duration|estimate|per_minute|perMinute|rate/i);
  });

  it("names the stage of every pause and of a stopped run", async () => {
    const run = fixtureRun(10);
    const stage = (state: RunState, pauseReason: "customer" | "allowance" | "envelope" | "count_exceeds" | null) =>
      progressView({ ...run, state }, { pauseReason, controlCount: 0, batches: [] });
    expect(stage("running", "customer")).toMatchObject({ stage: "paused_by_you", canPause: false, canResume: true });
    expect(stage("running", "allowance")).toMatchObject({ stage: "paused_allowance", canResume: true });
    expect(stage("running", "envelope")).toMatchObject({ stage: "paused_envelope", canResume: true });
    expect(stage("running", "count_exceeds")).toMatchObject({ stage: "held_count", canResume: false, canPause: false });
    expect(stage("failed_operational", null)).toMatchObject({ stage: "stopped", canPause: false });
    expect(stage("cancelled", "customer")).toMatchObject({ stage: "stopped", pauseReason: null });
    expect(stage("approved", null)).toMatchObject({ stage: "waiting" });
  });

  it("counts a split file's parts, from the plan, as parts", () => {
    const run = fixtureRun(2);
    const split = { ...run, plan: { ...run.plan, files: run.plan.files.map((file, index) => (index === 0 ? { ...file, split: { parts: 7, pagesPerPart: 80, available: false } } : file)) } };
    const view = progressView(split, { pauseReason: null, controlCount: 0, batches: [batch(1, ["d000"], "settled")] });
    expect(view.parts).toEqual({ done: 7, total: 8 });
    expect(view.files).toEqual({ done: 1, total: 2 });
  });
});
