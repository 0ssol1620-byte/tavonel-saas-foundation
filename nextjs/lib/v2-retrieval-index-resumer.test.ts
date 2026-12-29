import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { planRetrievalIndexBatches, type BatchPlanUnit, type RetrievalIndexBatchPlan } from "./retrieval-index-batch-plan";
import {
  acquireLease, BUILD_IDLE_ABANDON_MS, BUILD_LEASE_MS, BUILD_MAX_ATTEMPTS, buildPlanLimits, CHUNKED_VECTOR_INSERT,
  chunkedBuildIsAbandoned, leaseIsLive, MAX_BATCHES_PER_TURN, newBuildState, renewLease, runBuildTurn,
  type BuildPorts, type BuildState, type PortResult,
} from "./v2-retrieval-index-resumer";

const WORKSPACE = "pilot-abc";
const COLLECTION = `collection-${"a".repeat(32)}`;
const RUN = `retrieval-run-${"1".repeat(32)}`;
const T0 = Date.parse("2026-12-29T00:00:00.000Z");

const units = (count: number): BatchPlanUnit[] => Array.from({ length: count }, (_item, i) => ({
  unitId: `retrieval-unit-${String(i).padStart(32, "0")}`,
  contentDigest: `sha256:${String(i).padStart(64, "0")}`,
  text: "text",
}));

function planOf(items: BatchPlanUnit[], batchSize: number, manifest = "b"): RetrievalIndexBatchPlan {
  const result = planRetrievalIndexBatches({
    workspaceKey: WORKSPACE,
    collectionId: COLLECTION,
    worldManifestDigest: `sha256:${manifest.repeat(64)}`,
    retrievalProfileDigest: `sha256:${"c".repeat(64)}`,
  }, items, buildPlanLimits(batchSize));
  if (!result.ok) throw new Error(result.code);
  return result.plan;
}

/** The row, the units, the vectors and the compile run, with the store's rules. */
function world(count: number, batchSize = 2) {
  const plan = planOf(units(count), batchSize);
  const db = {
    plan,
    row: newBuildState({ workspaceKey: WORKSPACE, collectionId: COLLECTION, runId: RUN, plan, batchSize, now: T0 }) as BuildState,
    units: new Set<string>(),
    vectors: new Set<string>(),
    run: "running" as "running" | "completed" | "failed",
    vectorCalls: 0,
    now: T0,
    fault: null as null | ((call: number) => PortResult | "throw" | null),
    admission: { ok: true } as PortResult,
    ports: null as unknown as BuildPorts,
  };
  db.ports = {
    load: async () => ({ ...db.row }),
    save: async (expected, next) => {
      if (db.row.leaseOwner !== expected.leaseOwner || db.row.updatedAt !== expected.updatedAt) return false;
      db.row = next;
      return true;
    },
    admit: async () => db.admission,
    writeUnits: async (ids) => {
      for (const id of ids) db.units.add(id);
      return { ok: true };
    },
    writeVectors: async (ids) => {
      db.vectorCalls += 1;
      const fault = db.fault?.(db.vectorCalls);
      if (fault === "throw") throw new Error("function killed");
      if (fault) return fault;
      for (const id of ids) db.vectors.add(id); // ignore-duplicates
      return { ok: true };
    },
    countStored: async () => ({ ok: true, units: db.units.size, vectors: db.vectors.size }),
    completeRun: async () => {
      if (db.run === "failed") return { ok: false, code: "RUN_CLOSED", retryable: false };
      db.run = "completed";
      return { ok: true };
    },
    failRun: async () => {
      if (db.run === "running") db.run = "failed";
      return { ok: true };
    },
    now: () => db.now,
  };
  return db;
}

const embedder502: PortResult = { ok: false, code: "RETRIEVAL_COMPILE_EMBEDDING_PROVIDER_FAILED", retryable: true };

describe("chunked build lease", () => {
  const free = world(4).row;

  it("takes a free lease, refuses a live one and reclaims it at expiry", () => {
    const first = acquireLease(free, "turn-a", T0);
    if (!first.ok) throw new Error(first.code);
    expect(first.reclaimed).toBe(false);
    expect(acquireLease(first.next, "turn-b", T0 + BUILD_LEASE_MS - 1)).toEqual({ ok: false, code: "BUILD_LEASE_HELD" });
    const second = acquireLease(first.next, "turn-b", T0 + BUILD_LEASE_MS);
    expect(second.ok && [second.reclaimed, second.next.leaseOwner]).toEqual([true, "turn-b"]);
  });

  it("renews only a lease its owner still holds", () => {
    const first = acquireLease(free, "turn-a", T0);
    if (!first.ok) throw new Error(first.code);
    const renewed = renewLease(first.next, "turn-a", T0 + 60_000);
    expect(renewed.ok && Date.parse(renewed.next.leaseExpiresAt!)).toBe(T0 + 60_000 + BUILD_LEASE_MS);
    expect(renewLease(first.next, "turn-b", T0 + 1)).toEqual({ ok: false, code: "BUILD_LEASE_LOST" });
    expect(renewLease(first.next, "turn-a", T0 + BUILD_LEASE_MS)).toEqual({ ok: false, code: "BUILD_LEASE_LOST" });
  });

  it("gives no lease on a finished build", () => {
    for (const state of ["ready", "failed"] as const) {
      expect(acquireLease({ ...free, state }, "turn-a", T0)).toEqual({ ok: false, code: "BUILD_FINISHED" });
    }
  });

  it("judges abandonment by lease and last activity, never by the run's age", () => {
    const held = { ...free, state: "building" as const, leaseOwner: "turn-a", leaseExpiresAt: new Date(T0 + 3_600_000).toISOString() };
    // Far older than the inline path's 15 minutes, still leased.
    expect(chunkedBuildIsAbandoned(held, T0 + 3_000_000)).toBe(false);
    // Released between two turns of the runner.
    expect(chunkedBuildIsAbandoned({ ...free, state: "building" }, T0 + 60_000)).toBe(false);
    expect(chunkedBuildIsAbandoned({ ...free, state: "building" }, T0 + BUILD_IDLE_ABANDON_MS)).toBe(true);
    expect(chunkedBuildIsAbandoned({ ...free, state: "failed" }, T0)).toBe(true);
    expect(chunkedBuildIsAbandoned({ ...free, state: "ready" }, T0 + 10 * BUILD_IDLE_ABANDON_MS)).toBe(false);
    expect(leaseIsLive(free, T0)).toBe(false);
  });
});

describe("chunked build turns", () => {
  it("stops after eight batches and finishes on a later turn", async () => {
    const db = world(19); // 10 batches of 2
    expect(MAX_BATCHES_PER_TURN).toBe(8);
    expect(await runBuildTurn(db.ports, db.plan, "t1")).toEqual({ outcome: "progress", completedUnits: 16, totalUnits: 19 });
    expect([db.row.state, db.row.leaseOwner, db.run, db.vectorCalls]).toEqual(["building", null, "running", 8]);
    expect(await runBuildTurn(db.ports, db.plan, "t2")).toEqual({ outcome: "ready", unitCount: 19 });
    expect([db.row.state, db.row.completedUnits, db.run, db.vectorCalls]).toEqual(["ready", 19, "completed", 10]);
    expect(await runBuildTurn(db.ports, db.plan, "t3")).toEqual({ outcome: "ready", unitCount: 19 });
    expect(db.vectorCalls).toBe(10);
  });

  it("releases the lease at the cursor before a batch that would pass the deadline", async () => {
    const db = world(19); // 10 batches of 2, 10s each
    db.fault = () => { db.now += 10_000; return null; };
    expect(await runBuildTurn(db.ports, db.plan, "t1", T0 + 45_000)).toEqual({ outcome: "progress", completedUnits: 8, totalUnits: 19 });
    expect([db.row.cursor.nextOffset, db.row.leaseOwner, db.row.leaseExpiresAt, db.row.attempts, db.vectorCalls])
      .toEqual([8, null, null, 0, 4]);
    // No waiting for a lease to expire: the next turn starts at once, from the cursor.
    expect(await runBuildTurn(db.ports, db.plan, "t2", db.now + 1_000_000))
      .toEqual({ outcome: "ready", unitCount: 19 });
    expect(db.vectorCalls).toBe(10);
  });

  it("runs one batch even with no budget left, so a build cannot stall", async () => {
    const db = world(8);
    db.fault = () => { db.now += 10_000; return null; };
    expect(await runBuildTurn(db.ports, db.plan, "t1", T0)).toEqual({ outcome: "progress", completedUnits: 2, totalUnits: 8 });
    expect(db.row.leaseOwner).toBeNull();
  });

  it("keeps the cursor on an embedder 502 and reads the same batch again", async () => {
    const db = world(8);
    db.fault = (call) => (call === 3 ? embedder502 : null);
    expect(await runBuildTurn(db.ports, db.plan, "t1")).toEqual({ outcome: "retry", errorCode: embedder502.ok ? "" : embedder502.code });
    expect([db.row.cursor.nextOffset, db.row.leaseOwner, db.units.size, db.vectors.size]).toEqual([4, null, 6, 4]);
    expect(await runBuildTurn(db.ports, db.plan, "t2")).toEqual({ outcome: "ready", unitCount: 8 });
    expect([db.units.size, db.vectors.size, db.row.errorCode]).toEqual([8, 8, null]);
  });

  it("fails after the attempt bound and closes the compile run", async () => {
    const db = world(4);
    db.fault = () => embedder502;
    for (let turn = 1; turn < BUILD_MAX_ATTEMPTS; turn += 1) {
      expect((await runBuildTurn(db.ports, db.plan, `t${turn}`)).outcome).toBe("retry");
    }
    expect((await runBuildTurn(db.ports, db.plan, "last")).outcome).toBe("failed");
    expect([db.row.state, db.row.completedUnits, db.run]).toEqual(["failed", 0, "failed"]);
  });

  it("counts turns that were killed outright and ends them too", async () => {
    const db = world(4);
    db.fault = () => "throw";
    for (let turn = 1; turn <= BUILD_MAX_ATTEMPTS; turn += 1) {
      await expect(runBuildTurn(db.ports, db.plan, `t${turn}`)).rejects.toThrow("function killed");
      db.now += BUILD_LEASE_MS;
    }
    expect(await runBuildTurn(db.ports, db.plan, "after"))
      .toEqual({ outcome: "failed", errorCode: "RETRIEVAL_BUILD_ATTEMPTS_EXHAUSTED" });
    expect(db.run).toBe("failed");
  });

  it("resumes after a kill once the lease expires, and not before", async () => {
    const db = world(8);
    db.fault = (call) => (call === 2 ? "throw" : null);
    await expect(runBuildTurn(db.ports, db.plan, "t1")).rejects.toThrow("function killed");
    expect(await runBuildTurn(db.ports, db.plan, "t2")).toEqual({ outcome: "busy" });
    db.now += BUILD_LEASE_MS;
    expect(await runBuildTurn(db.ports, db.plan, "t2")).toEqual({ outcome: "ready", unitCount: 8 });
  });

  it("does not let a turn that lost its lease move the cursor", async () => {
    const db = world(8);
    const slow = db.ports.writeVectors;
    db.ports.writeVectors = async (ids) => {
      const written = await slow(ids);
      // While this batch ran long, another turn reclaimed the lease.
      db.row = { ...db.row, leaseOwner: "t2", updatedAt: new Date(db.now + 1).toISOString() };
      return written;
    };
    expect(await runBuildTurn(db.ports, db.plan, "t1")).toEqual({ outcome: "lease_lost" });
    expect([db.row.cursor.nextOffset, db.row.leaseOwner, db.run]).toEqual([0, "t2", "running"]);
  });

  it("lets only one of two turns that read the same free row proceed", async () => {
    const db = world(4);
    const [a, b] = await Promise.all([runBuildTurn(db.ports, db.plan, "a"), runBuildTurn(db.ports, db.plan, "b")]);
    expect([a.outcome, b.outcome].sort()).toEqual(["busy", "ready"]);
    expect(db.vectorCalls).toBe(2);
  });

  it.each([
    ["a missing vector", (db: ReturnType<typeof world>) => { db.ports.writeVectors = async () => ({ ok: true }); }],
    ["units and vectors short by the same amount", (db: ReturnType<typeof world>) => {
      db.ports.countStored = async () => ({ ok: true, units: 3, vectors: 3 });
    }],
  ])("never marks ready with %s", async (_name, breakStore) => {
    const db = world(4);
    breakStore(db);
    expect(await runBuildTurn(db.ports, db.plan, "t1")).toEqual({ outcome: "failed", errorCode: "RETRIEVAL_BUILD_INCOMPLETE" });
    expect([db.row.state, db.run]).toEqual(["failed", "failed"]);
  });

  it("fails on a plan that is not the one the cursor was made from", async () => {
    const db = world(4);
    expect(await runBuildTurn(db.ports, planOf(units(4), 2, "d"), "t1"))
      .toEqual({ outcome: "failed", errorCode: "BATCH_CURSOR_PLAN_MISMATCH" });
    expect(db.units.size).toBe(0);
  });

  it("writes nothing once the World is no longer admitted", async () => {
    const db = world(4);
    db.admission = { ok: false, code: "ACTIVE_WORLD_SUPERSEDED", retryable: false };
    expect(await runBuildTurn(db.ports, db.plan, "t1")).toEqual({ outcome: "failed", errorCode: "ACTIVE_WORLD_SUPERSEDED" });
    expect([db.units.size, db.run]).toEqual([0, "failed"]);
  });
});

describe("chunked vector write contract", () => {
  it("ignores duplicates on the embeddings table's primary key", () => {
    const migration = readFileSync(resolve(import.meta.dirname, "../../supabase/migrations/0020_retrieval_foundation.sql"), "utf8");
    expect(migration.replace(/\r\n/g, "\n")).toContain("primary key (workspace_key, unit_id, retrieval_profile_id)");
    expect(CHUNKED_VECTOR_INSERT.path).toContain("on_conflict=workspace_key,unit_id,retrieval_profile_id");
    expect(CHUNKED_VECTOR_INSERT.headers.Prefer).toBe("return=minimal,resolution=ignore-duplicates");
  });
});
