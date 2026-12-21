import { describe, expect, it } from "vitest";
import { type Intent, type LedgerEntry, type LedgerState, createMemoryLedger, emptyLedgerState } from "./compile-job-v35";
import { LEDGER_INVARIANTS, type LedgerInvariant, checkLedgerInvariants } from "./compile-job-v35-invariants";

/*
  The money invariants as one pure function over a ledger snapshot (W35-08, N1). Every test builds a state by hand
  and names the invariant it must trip; a clean job, in every phase of its life, trips none.
*/

const KEY = "job-key-1";
const unit = (maxUnits: number, actualUnits: number | null, outcome: Intent["units"][string]["outcome"] = "accepted", code?: string) =>
  ({ maxUnits, actualUnits, outcome, ...(code === undefined ? {} : { code }) }) as Intent["units"][string];
const closed = (maxUnits: number, actualUnits: number) => unit(maxUnits, actualUnits, "accepted", "OK");
const open = (maxUnits: number) => unit(maxUnits, null, "open");

function intentOf(over: Partial<Intent> = {}): Intent {
  return {
    logicalKey: KEY, principal: "p", requestDigest: "d", approvalTokenHash: "h", binding: {} as Intent["binding"], workspaceKey: "w", documentIds: [],
    acceptedUnits: 40, capUnits: 60, authorizationRevision: 1, connectorViewerEnabled: false, step: "queued", jobId: "cjob-1", heldCode: null, failCode: null,
    cancelRequested: false, candidateDigest: null, units: {}, settlement: null, ...over,
  };
}
let seq = 0;
const entry = (kind: LedgerEntry["kind"], units: number, ref: string, over: Partial<LedgerEntry> = {}): LedgerEntry => ({ seq: ++seq, logicalKey: KEY, kind, units, ref, ...over });
function stateOf(intent: Intent, entries: LedgerEntry[]): LedgerState {
  return { ...emptyLedgerState(), intents: { [KEY]: intent }, jobOwner: { "cjob-1": KEY }, entries };
}
const names = (state: LedgerState) => checkLedgerInvariants(state).map((v) => v.invariant);
const fresh = () => { seq = 0; };

describe("invariants: a healthy job trips nothing, in every phase of its life", () => {
  it("just begun, reserved, running with an open unit, running with a closed unit", () => {
    fresh();
    expect(names(stateOf(intentOf({ step: "begun", jobId: null }), []))).toEqual([]);
    fresh();
    expect(names(stateOf(intentOf({ step: "reserved" }), [entry("reserve", 40, `accept:${KEY}`)]))).toEqual([]);
    fresh();
    expect(names(stateOf(intentOf({ units: { u0: open(10) } }), [entry("reserve", 40, `accept:${KEY}`)]))).toEqual([]);
    fresh();
    expect(names(stateOf(intentOf({ units: { u0: closed(10, 10), u1: open(10) } }), [entry("reserve", 40, `accept:${KEY}`), entry("incur", 10, "unit:u0")]))).toEqual([]);
  });

  it("settled with a release, settled exactly spent, settled with an overage, settled before anything was reserved", () => {
    fresh();
    const released = intentOf({ cancelRequested: true, units: { u0: closed(10, 10) }, settlement: { acceptedUnits: 40, incurredUnits: 10, releasedUnits: 30, overageUnits: 0, atSeq: 3 } });
    expect(names(stateOf(released, [entry("reserve", 40, `accept:${KEY}`), entry("incur", 10, "unit:u0"), entry("reservation_release", 30, `settle:${KEY}`)]))).toEqual([]);
    fresh();
    const exact = intentOf({ units: { u0: closed(40, 40) }, settlement: { acceptedUnits: 40, incurredUnits: 40, releasedUnits: 0, overageUnits: 0, atSeq: 2 } });
    expect(names(stateOf(exact, [entry("reserve", 40, `accept:${KEY}`), entry("incur", 40, "unit:u0")]))).toEqual([]);
    fresh();
    const over = intentOf({ heldCode: "COST_CAP_EXCEEDED", units: { u0: unit(10, 55, "overrun", "COST_CAP_EXCEEDED") }, settlement: { acceptedUnits: 40, incurredUnits: 55, releasedUnits: 0, overageUnits: 15, atSeq: 3 } });
    expect(names(stateOf(over, [entry("reserve", 40, `accept:${KEY}`), entry("incur", 55, "unit:u0"), entry("overage_incurred", 15, `settle:${KEY}`)]))).toEqual([]);
    fresh();
    const early = intentOf({ step: "begun", jobId: null, heldCode: "COMPILE_SOURCE_AUTHORITY_REVOKED", settlement: { acceptedUnits: 0, incurredUnits: 0, releasedUnits: 0, overageUnits: 0, atSeq: 0 } });
    expect(names(stateOf(early, []))).toEqual([]);
  });

  it("a settlement written by an older build (no atSeq) is still judged on its balance", () => {
    fresh();
    const old = intentOf({ cancelRequested: true, units: { u0: closed(10, 10) }, settlement: { acceptedUnits: 40, incurredUnits: 10, releasedUnits: 30, overageUnits: 0 } });
    expect(names(stateOf(old, [entry("reserve", 40, `accept:${KEY}`), entry("incur", 10, "unit:u0"), entry("reservation_release", 30, `settle:${KEY}`)]))).toEqual([]);
  });

  it("the invariant list is the list the checker can return, once each", () => {
    expect(new Set(LEDGER_INVARIANTS).size).toBe(LEDGER_INVARIANTS.length);
    expect(LEDGER_INVARIANTS).toHaveLength(10);
  });
});

describe("invariants: each way money can go wrong is named", () => {
  const settledBase = (units: Intent["units"], over: Partial<Intent["settlement"] & object> = {}) => intentOf({ cancelRequested: true, units, settlement: { acceptedUnits: 40, incurredUnits: 10, releasedUnits: 30, overageUnits: 0, atSeq: 3, ...over } });
  const base = () => [entry("reserve", 40, `accept:${KEY}`), entry("incur", 10, "unit:u0"), entry("reservation_release", 30, `settle:${KEY}`)];
  const trips = (invariant: LedgerInvariant, state: LedgerState) => expect(names(state)).toContain(invariant);

  it("N1: reserve 40, release 30, incur 20 (a unit opened and charged after settlement)", () => {
    fresh();
    const intent = settledBase({ u0: closed(10, 10), u1: closed(10, 10) });
    const state = stateOf(intent, [...base(), entry("incur", 10, "unit:u1")]);
    expect(names(state)).toEqual(expect.arrayContaining(["V4_SETTLED_BALANCE", "V7_NO_EXPOSURE_AFTER_SETTLEMENT"]));
  });

  it("V1: a second reserve, a reserve that is not the approved quote, a reserve over the cap, a queued job with no reserve", () => {
    fresh();
    trips("V1_RESERVE_ONCE_EQUALS_QUOTE", stateOf(intentOf(), [entry("reserve", 40, "a"), entry("reserve", 40, "b")]));
    fresh();
    trips("V1_RESERVE_ONCE_EQUALS_QUOTE", stateOf(intentOf(), [entry("reserve", 39, "a")]));
    fresh();
    trips("V1_RESERVE_ONCE_EQUALS_QUOTE", stateOf(intentOf({ acceptedUnits: 70, capUnits: 60 }), [entry("reserve", 70, "a")]));
    fresh();
    trips("V1_RESERVE_ONCE_EQUALS_QUOTE", stateOf(intentOf({ step: "reserved" }), []));
  });

  it("V2: an incur with no closed unit, a closed unit with no incur, an incur with a different amount", () => {
    fresh();
    trips("V2_ONE_INCUR_PER_CLOSED_UNIT", stateOf(intentOf({ units: { u0: open(10) } }), [entry("reserve", 40, "a"), entry("incur", 10, "unit:u0")]));
    fresh();
    trips("V2_ONE_INCUR_PER_CLOSED_UNIT", stateOf(intentOf({ units: { u0: closed(10, 10) } }), [entry("reserve", 40, "a")]));
    fresh();
    trips("V2_ONE_INCUR_PER_CLOSED_UNIT", stateOf(intentOf({ units: { u0: closed(10, 10) } }), [entry("reserve", 40, "a"), entry("incur", 9, "unit:u0")]));
  });

  it("V3: accepted work above min(accepted, cap)", () => {
    fresh();
    trips("V3_ACCEPTED_WORK_WITHIN_BOUND", stateOf(intentOf({ units: { u0: closed(30, 30), u1: closed(30, 30) } }), [entry("reserve", 40, "a"), entry("incur", 30, "unit:u0"), entry("incur", 30, "unit:u1")]));
  });

  it("V4: release does not balance, two releases, release and overage together, a settlement record that disagrees with the entries", () => {
    fresh();
    trips("V4_SETTLED_BALANCE", stateOf(settledBase({ u0: closed(10, 10) }), [entry("reserve", 40, "a"), entry("incur", 10, "unit:u0"), entry("reservation_release", 20, "r")]));
    fresh();
    trips("V4_SETTLED_BALANCE", stateOf(settledBase({ u0: closed(10, 10) }), [...base(), entry("reservation_release", 0, "r2")]));
    fresh();
    trips("V4_SETTLED_BALANCE", stateOf(settledBase({ u0: closed(10, 10) }, { releasedUnits: 29 }), base()));
    fresh();
    trips("V4_SETTLED_BALANCE", stateOf(settledBase({ u0: closed(10, 10) }, { incurredUnits: 11 }), base()));
    fresh();
    trips("V4_SETTLED_BALANCE", stateOf(settledBase({ u0: closed(10, 10) }, { overageUnits: 1 }), base()));
    fresh();
    trips("V4_SETTLED_BALANCE", stateOf(settledBase({ u0: closed(10, 10) }, { acceptedUnits: 41 }), base()));
  });

  it("V4 judges the balance itself, even when the settlement record agrees with the entries (reserve 40, release 30, incur 20)", () => {
    fresh();
    const intent = intentOf({ cancelRequested: true, units: { u0: closed(10, 10), u1: closed(10, 10) }, settlement: { acceptedUnits: 40, incurredUnits: 20, releasedUnits: 30, overageUnits: 0, atSeq: 4 } });
    const state = stateOf(intent, [entry("reserve", 40, `accept:${KEY}`), entry("incur", 10, "unit:u0"), entry("incur", 10, "unit:u1"), entry("reservation_release", 30, `settle:${KEY}`)]);
    const found = checkLedgerInvariants(state).filter((v) => v.invariant === "V4_SETTLED_BALANCE");
    expect(found).toHaveLength(1);
    expect(found[0]!.detail).toMatch(/reserve 40 - incur 20 - release 30/);
  });

  it("V1: two reserve entries are refused even when they add up to the quote", () => {
    fresh();
    trips("V1_RESERVE_ONCE_EQUALS_QUOTE", stateOf(intentOf({ step: "begun" }), [entry("reserve", 20, "a"), entry("reserve", 20, "b")]));
  });

  it("V5: more incurred than reserved on a job that is neither settled nor over a unit's own ask", () => {
    fresh();
    trips("V5_NO_NEGATIVE_REMAINING", stateOf(intentOf({ acceptedUnits: 10, units: { u0: closed(10, 10), u1: closed(10, 10) } }), [entry("reserve", 10, "a"), entry("incur", 10, "unit:u0"), entry("incur", 10, "unit:u1")]));
  });

  it("V5 does not fire when a unit overran its own ask: that is an overage, settled later", () => {
    fresh();
    const state = stateOf(intentOf({ heldCode: "COST_CAP_EXCEEDED", units: { u0: unit(10, 90, "overrun", "COST_CAP_EXCEEDED") } }), [entry("reserve", 40, "a"), entry("incur", 90, "unit:u0")]);
    expect(names(state)).not.toContain("V5_NO_NEGATIVE_REMAINING");
  });

  it("V5 does not fire for a discarded unit that cost more than it asked (cost is recorded as incurred, never trimmed)", () => {
    fresh();
    const state = stateOf(intentOf({ cancelRequested: true, units: { u0: unit(10, 80, "discarded_cancelled", "JOB_CANCELLED") } }), [entry("reserve", 40, "a"), entry("incur", 80, "unit:u0")]);
    expect(names(state)).not.toContain("V5_NO_NEGATIVE_REMAINING");
  });

  it("V6: reserve minus release above the cap", () => {
    fresh();
    trips("V6_HELD_WITHIN_CAP", stateOf(intentOf({ acceptedUnits: 70, capUnits: 60 }), [entry("reserve", 70, "a")]));
    fresh();
    expect(names(stateOf(settledBase({ u0: closed(10, 10) }), base()))).not.toContain("V6_HELD_WITHIN_CAP");
  });

  it("V7: an incur or a reserve written after the settlement, from the ledger position alone", () => {
    fresh();
    trips("V7_NO_EXPOSURE_AFTER_SETTLEMENT", stateOf(settledBase({ u0: closed(10, 10), u1: closed(0, 0) }), [...base(), entry("incur", 0, "unit:u1")]));
    fresh();
    const late = intentOf({ heldCode: "X", settlement: { acceptedUnits: 0, incurredUnits: 0, releasedUnits: 0, overageUnits: 0, atSeq: 0 } });
    trips("V7_NO_EXPOSURE_AFTER_SETTLEMENT", stateOf(late, [entry("reserve", 40, "a")]));
  });

  it("V8: a settled job that still has an open unit", () => {
    fresh();
    trips("V8_SETTLED_HAS_NO_OPEN_UNIT", stateOf(settledBase({ u0: closed(10, 10), u1: open(10) }), base()));
  });

  it("V9: an open unit with a reply code, a closed unit without one", () => {
    fresh();
    trips("V9_UNIT_CODE_MATCHES_STATE", stateOf(intentOf({ units: { u0: unit(10, null, "open", "OK") } }), [entry("reserve", 40, "a")]));
    fresh();
    trips("V9_UNIT_CODE_MATCHES_STATE", stateOf(intentOf({ units: { u0: unit(10, 10, "accepted") } }), [entry("reserve", 40, "a"), entry("incur", 10, "unit:u0")]));
  });

  it("V10: a repeated sequence number, a repeated (job, kind, ref), a negative or fractional amount", () => {
    fresh();
    trips("V10_ENTRIES_ORDERED_AND_UNIQUE", stateOf(intentOf(), [entry("reserve", 40, "a"), entry("incur", 1, "unit:u0", { seq: 1 })]));
    fresh();
    trips("V10_ENTRIES_ORDERED_AND_UNIQUE", stateOf(intentOf({ units: { u0: closed(10, 10) } }), [entry("reserve", 40, "a"), entry("incur", 10, "unit:u0"), entry("incur", 10, "unit:u0")]));
    fresh();
    trips("V10_ENTRIES_ORDERED_AND_UNIQUE", stateOf(intentOf(), [entry("reserve", -1, "a")]));
    fresh();
    trips("V10_ENTRIES_ORDERED_AND_UNIQUE", stateOf(intentOf(), [entry("reserve", 40.5, "a")]));
  });

  it("a violation names the job it belongs to and says why", () => {
    fresh();
    const [violation] = checkLedgerInvariants(stateOf(intentOf({ step: "reserved" }), []));
    expect(violation).toMatchObject({ invariant: "V1_RESERVE_ONCE_EQUALS_QUOTE", logicalKey: KEY });
    expect(violation!.detail).toMatch(/reserve entries 0/);
  });
});

describe("the in-memory port audits itself and refuses to commit a transaction that breaks an invariant", () => {
  const healthy = (): LedgerState => {
    fresh();
    return stateOf(intentOf({ cancelRequested: true, units: { u0: closed(10, 10) }, settlement: { acceptedUnits: 40, incurredUnits: 10, releasedUnits: 30, overageUnits: 0, atSeq: 3 } }),
      [entry("reserve", 40, `accept:${KEY}`), entry("incur", 10, "unit:u0"), entry("reservation_release", 30, `settle:${KEY}`)]);
  };

  it("audit() reports nothing for a healthy ledger and the violations for a corrupt one it was handed", async () => {
    expect(createMemoryLedger(healthy()).audit()).toEqual([]);
    const corrupt = healthy();
    corrupt.entries.push(entry("incur", 10, "unit:u1"));
    expect(createMemoryLedger(corrupt).audit().map((v) => v.invariant)).toContain("V7_NO_EXPOSURE_AFTER_SETTLEMENT");
  });

  it("a transaction that adds exposure after settlement throws and leaves the state exactly as it was", async () => {
    const ledger = createMemoryLedger(healthy());
    const before = JSON.stringify(ledger.snapshot());
    await expect(ledger.transact((s) => {
      s.intents[KEY]!.units.u1 = open(10);
    })).rejects.toThrow(/V8_SETTLED_HAS_NO_OPEN_UNIT/);
    await expect(ledger.transact((s) => { s.entries.push({ seq: s.entries.length + 1, logicalKey: KEY, kind: "incur", units: 20, ref: "unit:u1" }); })).rejects.toThrow(/LEDGER_INVARIANT_VIOLATED/);
    expect(JSON.stringify(ledger.snapshot())).toBe(before);
  });

  it("an ordinary transaction commits, and a throw inside the function still leaves nothing behind", async () => {
    const ledger = createMemoryLedger(healthy());
    await ledger.transact((s) => { s.clientKeys["k"] = { digest: "d", principal: "p" }; });
    expect(ledger.snapshot().clientKeys["k"]).toBeDefined();
    await expect(ledger.transact((s) => { s.clientKeys["z"] = { digest: "d", principal: "p" }; throw new Error("boom"); })).rejects.toThrow("boom");
    expect(ledger.snapshot().clientKeys["z"]).toBeUndefined();
  });

  it("the audit can be switched off for a test that builds a deliberately corrupt state", async () => {
    const ledger = createMemoryLedger(healthy(), { enforce: false });
    await ledger.transact((s) => { s.intents[KEY]!.units.u1 = open(10); });
    expect(ledger.audit().map((v) => v.invariant)).toContain("V8_SETTLED_HAS_NO_OPEN_UNIT");
  });
});
