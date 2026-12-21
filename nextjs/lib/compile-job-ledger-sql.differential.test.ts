import { beforeAll, describe, expect, it } from "vitest";
import type { PGlite } from "@electric-sql/pglite";
import { type Outcome, applyUp, createPhase, latePhase, memoryWorldLedger, openDb, runPhase, sqlWorldLedger } from "./compile-job-ledger-sql-testkit";

/*
  W35-08b differential test. The SAME generator (the W35-08 replay / restart / duplicate-delivery / crash scenarios,
  same seeds, same crash grid) is run against the in-memory port and against the SQL port (real PostgreSQL semantics
  in PGlite), and EVERY scenario's observable outcome is compared: what each delivery answered, the final envelope,
  the whole ledger (approvals, pins, intents, units, entries) and the job store. The invariants of W35-08 are
  asserted on both runs too.
*/

let db: PGlite;
beforeAll(async () => { db = await openDb(); await applyUp(db); }, 60_000);

type Phase = (newLedger: () => ReturnType<typeof sqlWorldLedger>, visit: (o: Outcome) => void) => Promise<{ executed: number; crashed: number; signatures: Set<string> }>;
async function both(phase: Phase) {
  const memory: Outcome[] = [];
  const sql: Outcome[] = [];
  const m = await phase(async () => memoryWorldLedger(), (o) => memory.push(o));
  const s = await phase(() => sqlWorldLedger(db), (o) => sql.push(o));
  return { memory, sql, m, s };
}
const compared = ({ enqueueCalls: _ignored, ...rest }: Outcome) => JSON.stringify(rest);
const firstDifference = (a: Outcome[], b: Outcome[]) => {
  expect(b.length).toBe(a.length);
  for (let i = 0; i < a.length; i += 1) if (compared(a[i]!) !== compared(b[i]!)) return { index: i, memory: a[i], sql: b[i] };
  return null;
};
const enqueueDiffers = (a: Outcome[], b: Outcome[]) => a.filter((o, i) => o.enqueueCalls !== b[i]!.enqueueCalls).length;

describe("one generator, two ports, identical outcomes", () => {
  it("create phase: every scenario, memory vs SQL", async () => {
    const { memory, sql, m, s } = await both(createPhase as unknown as Phase);
    console.log(JSON.stringify({ event: "w35-08b-create", executed: s.executed, crashed: s.crashed, distinct: s.signatures.size, memoryDistinct: m.signatures.size }));
    expect(sql.flatMap((o) => o.problems.map((p) => `${o.label}: ${p}`))).toEqual([]);
    expect(memory.flatMap((o) => o.problems.map((p) => `${o.label}: ${p}`))).toEqual([]);
    expect(s.signatures).toEqual(m.signatures);
    expect(s.crashed).toBe(s.executed);
    expect(firstDifference(memory, sql)).toBeNull();
    console.log(JSON.stringify({ event: "w35-08b-create-enqueue-call-count-differs", scenarios: enqueueDiffers(memory, sql), of: memory.length }));
    expect(sql.every((o) => o.enqueueCalls >= 1)).toBe(true);
  }, 900_000);

  it("run phase: every scenario, memory vs SQL", async () => {
    const { memory, sql, m, s } = await both(runPhase as unknown as Phase);
    console.log(JSON.stringify({ event: "w35-08b-run", executed: s.executed, crashed: s.crashed, distinct: s.signatures.size, memoryDistinct: m.signatures.size }));
    expect(sql.flatMap((o) => o.problems.map((p) => `${o.label}: ${p}`))).toEqual([]);
    expect(memory.flatMap((o) => o.problems.map((p) => `${o.label}: ${p}`))).toEqual([]);
    expect(s.signatures).toEqual(m.signatures);
    expect(firstDifference(memory, sql)).toBeNull();
    console.log(JSON.stringify({ event: "w35-08b-run-enqueue-call-count-differs", scenarios: enqueueDiffers(memory, sql), of: memory.length }));
  }, 900_000);

  it("late phase (W35-08 N1): begin / reserve-replay / complete / hold / candidate / cancel after the job stopped and settled: memory vs SQL, every reply identical, the ledger does not move", async () => {
    const { memory, sql, m, s } = await both(latePhase as unknown as Phase);
    console.log(JSON.stringify({ event: "w35-08b-late", executed: s.executed, memoryExecuted: m.executed }));
    expect(s.executed).toBeGreaterThanOrEqual(72);
    expect(sql.flatMap((o) => o.problems.map((p) => `${o.label}: ${p}`))).toEqual([]);
    expect(memory.flatMap((o) => o.problems.map((p) => `${o.label}: ${p}`))).toEqual([]);
    expect(firstDifference(memory, sql)).toBeNull();
  }, 900_000);
});
