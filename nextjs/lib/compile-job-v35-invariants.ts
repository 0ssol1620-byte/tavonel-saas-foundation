import type { LedgerState } from "./compile-job-v35";

/*
  W35-08: the money invariants of the job ledger, as ONE pure function over a ledger snapshot.

  It is the audit the in-memory port runs on itself (and, with `enforce`, after every transaction), and it
  is written over plain `LedgerState` so the SQL port can load its rows into that shape and run the very same
  function against a real database. "Reserve 40, release 30, incur 20" is exactly the kind of state it names.

  Units are integer credits. `settlement.atSeq` is the ledger length when the job was settled: nothing that
  adds exposure (a reserve or an incur) may carry a later sequence number.
*/

export const LEDGER_INVARIANTS = [
  "V1_RESERVE_ONCE_EQUALS_QUOTE",
  "V2_ONE_INCUR_PER_CLOSED_UNIT",
  "V3_ACCEPTED_WORK_WITHIN_BOUND",
  "V4_SETTLED_BALANCE",
  "V5_NO_NEGATIVE_REMAINING",
  "V6_HELD_WITHIN_CAP",
  "V7_NO_EXPOSURE_AFTER_SETTLEMENT",
  "V8_SETTLED_HAS_NO_OPEN_UNIT",
  "V9_UNIT_CODE_MATCHES_STATE",
  "V10_ENTRIES_ORDERED_AND_UNIQUE",
] as const;
export type LedgerInvariant = (typeof LEDGER_INVARIANTS)[number];
export type LedgerViolation = { invariant: LedgerInvariant; logicalKey: string; detail: string };

const total = (values: Iterable<number>) => { let n = 0; for (const v of values) n += v; return n; };

export function checkLedgerInvariants(state: LedgerState): LedgerViolation[] {
  const found: LedgerViolation[] = [];
  const add = (invariant: LedgerInvariant, logicalKey: string, detail: string) => { found.push({ invariant, logicalKey, detail }); };

  // V10 is about the ledger as a whole: strictly increasing sequence, one entry per (job, kind, ref).
  const seen = new Set<string>();
  let last = 0;
  for (const entry of state.entries) {
    const id = `${entry.logicalKey}|${entry.kind}|${entry.ref}`;
    if (!(entry.seq > last) || seen.has(id) || !Number.isSafeInteger(entry.units) || entry.units < 0) add("V10_ENTRIES_ORDERED_AND_UNIQUE", entry.logicalKey, `${id} seq ${entry.seq} units ${entry.units}`);
    seen.add(id);
    last = Math.max(last, entry.seq);
  }

  for (const [key, intent] of Object.entries(state.intents)) {
    const mine = state.entries.filter((e) => e.logicalKey === key);
    const of = (kind: string) => mine.filter((e) => e.kind === kind);
    const reserves = of("reserve"), incurs = of("incur"), releases = of("reservation_release"), overages = of("overage_incurred");
    const reserve = total(reserves.map((e) => e.units)), incur = total(incurs.map((e) => e.units));
    const released = total(releases.map((e) => e.units)), overage = total(overages.map((e) => e.units));
    const units = Object.entries(intent.units);
    const closed = units.filter(([, u]) => u.outcome !== "open");
    const open = units.filter(([, u]) => u.outcome === "open");
    const bound = Math.min(intent.acceptedUnits, intent.capUnits);
    // A unit that cost more than it asked is recorded as incurred, never trimmed: the excess is an overage, settled later.
    const overrun = units.some(([, u]) => (u.actualUnits ?? 0) > u.maxUnits);

    if (reserves.length > 1 || (reserves.length === 1 && (reserve !== intent.acceptedUnits || reserve > intent.capUnits))
      || (["reserved", "enqueued", "awaiting", "queued"].includes(intent.step) && reserves.length !== 1)) add("V1_RESERVE_ONCE_EQUALS_QUOTE", key, `reserve entries ${reserves.length} sum ${reserve}, accepted ${intent.acceptedUnits}, cap ${intent.capUnits}, step ${intent.step}`);

    const incurRefs = new Map(incurs.map((e) => [e.ref, e.units]));
    if (incurs.length !== closed.length || closed.some(([id, u]) => incurRefs.get(`unit:${id}`) !== u.actualUnits)) add("V2_ONE_INCUR_PER_CLOSED_UNIT", key, `incur entries ${incurs.length} (sum ${incur}), closed units ${closed.length} (sum ${total(closed.map(([, u]) => u.actualUnits ?? 0))})`);

    const acceptedWork = total(units.filter(([, u]) => u.outcome === "accepted").map(([, u]) => u.actualUnits ?? 0));
    if (acceptedWork > bound) add("V3_ACCEPTED_WORK_WITHIN_BOUND", key, `accepted work ${acceptedWork} > min(accepted, cap) ${bound}`);

    if (intent.settlement) {
      const s = intent.settlement;
      if (reserve - incur - released + overage !== 0 || releases.length > 1 || overages.length > 1 || (released > 0 && overage > 0)
        || s.incurredUnits !== incur || s.releasedUnits !== released || s.overageUnits !== overage || s.acceptedUnits !== reserve) add("V4_SETTLED_BALANCE", key, `reserve ${reserve} - incur ${incur} - release ${released} + overage ${overage}; record ${JSON.stringify(s)}`);
      if (open.length > 0) add("V8_SETTLED_HAS_NO_OPEN_UNIT", key, `open units ${open.map(([id]) => id).join(",")}`);
      if (typeof s.atSeq === "number") {
        const late = mine.filter((e) => (e.kind === "reserve" || e.kind === "incur") && e.seq > s.atSeq!);
        if (late.length > 0) add("V7_NO_EXPOSURE_AFTER_SETTLEMENT", key, `${late.map((e) => `${e.kind}#${e.seq}=${e.units}`).join(",")} after settlement at seq ${s.atSeq}`);
      }
    } else if (!overrun && incur > reserve) add("V5_NO_NEGATIVE_REMAINING", key, `incur ${incur} > reserve ${reserve} on an unsettled job`);

    if (reserve - released > intent.capUnits) add("V6_HELD_WITHIN_CAP", key, `reserve ${reserve} - release ${released} > cap ${intent.capUnits}`);

    for (const [id, u] of units) {
      const hasCode = typeof u.code === "string";
      if ((u.outcome === "open") === hasCode) add("V9_UNIT_CODE_MATCHES_STATE", key, `unit ${id} outcome ${u.outcome} code ${String(u.code)}`);
    }
  }
  return found;
}
