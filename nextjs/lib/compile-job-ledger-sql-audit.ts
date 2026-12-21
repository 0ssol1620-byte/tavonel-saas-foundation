import { checkLedgerInvariants } from "./compile-job-v35-invariants";
import { type Sql, sqlSnapshot } from "./compile-job-ledger-sql-testkit";

/*
  The money-invariant audit of the job ledger, as ONE read-only query over the stored state (PGlite or real PostgreSQL), run after every
  stress round and at the end of the money tests. It is deliberately independent of the controller and of the port: it reads tables only.
  Derived from the independent re-review's V1-V11 (W35-08b R2); every row it returns is a violation.

    V1  reserve exactly once, equal to the approved quote, inside the cap
    V2  exactly one incur per closed unit, for exactly that unit's actual units; V2b an incur names a closed unit with the same units
    V3  accepted work never exceeds min(accepted, cap); V3b open max + closed actual stays inside it (when nothing overran)
    V4  a settled job balances: reserve - incur - release + overage = 0, and the settlement record equals the entries (so nothing is charged
        or released that the settlement never saw: a unit begun after settlement shows up here)
    V5  nothing is spent beyond the reserve before settlement unless a unit overran; V6 holds + charges (reserve - released) <= cap
    V7  an approval is consumed iff exactly one intent consumed it; V8 one intent per approval; V9 one stored job per job id
    V10 a closed unit carries its reply code, an open unit none
    V11 a client-key pin is tied as soon as the logical job it names exists
    V12 a settled job has no open unit (settlement needs none in flight, so an open unit on a settled job was begun AFTER the stop)
*/
export const AUDIT_SQL = `
with i as (select * from public.foundation_job_intents),
ue as (select i.logical_key, k.key as unit_id, k.value as u from i, lateral jsonb_each(i.units) k),
en as (
  select logical_key,
    count(*) filter (where kind = 'reserve') n_reserve, coalesce(sum(units) filter (where kind = 'reserve'), 0) reserve,
    count(*) filter (where kind = 'incur') n_incur, coalesce(sum(units) filter (where kind = 'incur'), 0) incur,
    count(*) filter (where kind = 'reservation_release') n_rel, coalesce(sum(units) filter (where kind = 'reservation_release'), 0) rel,
    count(*) filter (where kind = 'overage_incurred') n_over, coalesce(sum(units) filter (where kind = 'overage_incurred'), 0) ovg
  from public.foundation_job_ledger_entries group by logical_key),
x as (
  select i.logical_key, i.accepted_units, i.cap_units, i.settlement, i.step,
    coalesce(en.n_reserve, 0) n_reserve, coalesce(en.reserve, 0) reserve, coalesce(en.n_incur, 0) n_incur, coalesce(en.incur, 0) incur,
    coalesce(en.n_rel, 0) n_rel, coalesce(en.rel, 0) rel, coalesce(en.n_over, 0) n_over, coalesce(en.ovg, 0) ovg,
    (select count(*) from ue where ue.logical_key = i.logical_key and ue.u ->> 'outcome' <> 'open') n_closed,
    (select count(*) from ue where ue.logical_key = i.logical_key and ue.u ->> 'outcome' = 'open') n_open,
    (select coalesce(sum((ue.u ->> 'actualUnits')::bigint), 0) from ue where ue.logical_key = i.logical_key and ue.u ->> 'outcome' <> 'open') closed_actual,
    (select coalesce(sum((ue.u ->> 'actualUnits')::bigint), 0) from ue where ue.logical_key = i.logical_key and ue.u ->> 'outcome' = 'accepted') accepted_actual,
    (select coalesce(sum(coalesce((ue.u ->> 'actualUnits')::bigint, (ue.u ->> 'maxUnits')::bigint)), 0) from ue where ue.logical_key = i.logical_key) committed,
    (select count(*) from ue where ue.logical_key = i.logical_key and ue.u ->> 'outcome' = 'overrun') n_overrun
  from i left join en using (logical_key))
select 'V1 reserve exactly once, = approved quote, <= cap' as v, logical_key, to_jsonb(x)::text as detail from x
  where n_reserve > 1 or (n_reserve = 1 and (reserve <> accepted_units or reserve > cap_units)) or (step in ('reserved', 'enqueued', 'awaiting', 'queued') and n_reserve <> 1)
union all select 'V2 exactly one incur per closed unit, equal to its actual units', logical_key, to_jsonb(x)::text from x where n_incur <> n_closed or incur <> closed_actual
union all select 'V2b incur entry names a closed unit with the same units', e.logical_key, to_jsonb(e)::text from public.foundation_job_ledger_entries e
  where e.kind = 'incur' and not exists (select 1 from ue where ue.logical_key = e.logical_key and 'unit:' || ue.unit_id = e.ref and ue.u ->> 'outcome' <> 'open' and (ue.u ->> 'actualUnits')::bigint = e.units)
union all select 'V3 accepted work <= min(accepted, cap)', logical_key, to_jsonb(x)::text from x where accepted_actual > least(accepted_units, cap_units)
union all select 'V3b open max + closed actual <= min(accepted, cap) (no overrun)', logical_key, to_jsonb(x)::text from x where n_overrun = 0 and committed > least(accepted_units, cap_units)
union all select 'V4 settled: reserve - incur - release + overage = 0 and the settlement record = the entries', logical_key, to_jsonb(x)::text from x
  where settlement is not null and (reserve - incur - rel + ovg <> 0 or n_rel > 1 or n_over > 1 or (rel > 0 and ovg > 0)
     or (settlement ->> 'incurredUnits')::bigint <> incur or (settlement ->> 'releasedUnits')::bigint <> rel or (settlement ->> 'overageUnits')::bigint <> ovg)
union all select 'V5 no negative remaining (unsettled, no overrun): incur <= reserve', logical_key, to_jsonb(x)::text from x where settlement is null and n_overrun = 0 and incur > reserve
union all select 'V6 holds + charges (reserve - released) <= cap', logical_key, to_jsonb(x)::text from x where reserve - rel > cap_units
union all select 'V7 approval consumed <=> exactly one intent', a.token_hash, to_jsonb(a)::text from public.foundation_job_approvals a
  where (a.state = 'consumed') <> exists (select 1 from i where i.approval_token_hash = a.token_hash and i.logical_key = a.consumed_by)
union all select 'V8 one intent per approval', approval_token_hash, count(*)::text from i group by approval_token_hash having count(*) > 1
union all select 'V9 one stored job per intent job id', job_id, count(*)::text from i where job_id is not null group by job_id having count(*) > 1
union all select 'V10 closed unit carries a code, open unit none', logical_key, unit_id from ue where (u ->> 'outcome' = 'open') <> (u -> 'code' is null or jsonb_typeof(u -> 'code') = 'null')
union all select 'V11 client-key pin is untied although the logical job exists', k.scoped_key, to_jsonb(k)::text from public.foundation_job_client_keys k
  where not k.tied and exists (select 1 from i where i.logical_key = public.foundation_job_logical_key(k.principal, 'create_job_from_approved_plan', k.request_digest))
union all select 'V12 a settled job has no open unit', logical_key, to_jsonb(x)::text from x where settlement is not null and n_open > 0
`;

export type Violation = { v: string; logical_key: string; detail: string };

/**
 * Every violation of the money invariants in the stored state; an empty array is the only passing answer. Two independent audits: the SQL above
 * (reads tables only) and W35-08's own pure `checkLedgerInvariants` (V1..V10) run over the state loaded back from the database, the very function
 * the in-memory port enforces after every transaction.
 */
export async function auditLedger(db: Sql): Promise<Violation[]> {
  const sqlSide = (await db.query<Violation>(AUDIT_SQL)).rows;
  const loaded = checkLedgerInvariants(await sqlSnapshot(db)).map((v) => ({ v: `W35 ${v.invariant}`, logical_key: v.logicalKey, detail: v.detail }));
  return [...sqlSide, ...loaded];
}
