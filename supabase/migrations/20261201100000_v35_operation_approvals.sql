-- W35-08b: approvals of NON-money operations (today: the world transfer of W35-15). Separate from the job ledger on purpose.
--
-- DRAFT. Never applied by its author to any production or hosted database; proven against an in-process PostgreSQL (PGlite) and a throwaway
-- local PostgreSQL 17 by nextjs/lib/compile-job-operation-approvals*.test.ts. Real Supabase behaviour is NOT ASSESSED.
-- Ordering: PROVISIONAL, 20261201100000, after 20261130100000_v35_job_ledger.sql; the lead renames it at merge together with
-- supabase/drafts/rollback-20261201100000-v35-operation-approvals.sql.
--
-- Why a separate table (the independent reviewer's minimal design of W35-15, round 2): the compile path is money. Its approvals carry a quote and a
-- cap, its ledger has a reserve / incur / release / overage balance, and V1..V10 of checkLedgerInvariants run over every row of it. An approval of an
-- operation that costs nothing is NOT put there: no zero-unit ledger entry, no `kind` column on a money table. It has its own table, its own schema
-- id (tavonel.v35.operation_approval.v1, never the compile one tavonel.v35.job_approval.v1), and its own consume-once rule.
--
-- What it refuses, in the database:
--   * a binding that is not an operation binding (another schema, no schema, NULL schema) and a binding that carries a money field;
--   * a second consumer of one approval, and a second approval for one consumer (unique (consumed_by): one approval per transfer, review D14);
--   * rewriting a stored approval, un-consuming it, deleting it.
-- Consuming is ONE call that locks the approval row: of any number of connections presenting the same approval, exactly one consumes it; a replay by the
-- same consumer key gets the stored result; any other consumer is told it is already consumed.
--
-- NOT here (the transfer lane's own migration): the transfer tables. `consumed_by` names the ONE consumer by an opaque key (the transfer's approval
-- logical key); a foreign key to that table is added by the migration that creates it.
--
-- ADDITIVE ONLY, re-applicable. Access: RLS on, no policy, no table privilege to any role; service_role reaches the data only through the
-- security-definer functions below.
begin;

create table if not exists public.foundation_operation_approvals (
  token_hash text primary key check (token_hash ~ '^[a-f0-9]{64}$'),
  approval_id text not null check (approval_id ~ '^apid_[a-f0-9]{1,64}$'),
  -- the operations that exist; a new one is an additive migration of this CHECK
  kind text not null check (kind = 'world_transfer'),
  workspace_key text not null check (length(workspace_key) between 1 and 200),
  actor text not null check (length(actor) between 1 and 200),
  binding jsonb not null,
  binding_digest text not null check (binding_digest ~ '^sha256:[a-f0-9]{64}$'),
  state text not null default 'issued' check (state in ('issued', 'consumed')),
  -- the ONE consumer (opaque key) of this approval
  consumed_by text check (consumed_by is null or length(consumed_by) between 1 and 300),
  row_version bigint not null default 0 check (row_version >= 0),
  created_at timestamptz not null default clock_timestamp(),
  constraint foundation_operation_approvals_approval_id_key unique (approval_id),
  -- the binding is an OPERATION binding, says so itself, and agrees with the columns; coalesce closes the NULL hole of a missing key
  constraint foundation_operation_approvals_schema_chk check (coalesce(binding ->> 'schema', '') = 'tavonel.v35.operation_approval.v1'),
  constraint foundation_operation_approvals_kind_chk check (coalesce(binding ->> 'kind', '') = kind),
  constraint foundation_operation_approvals_workspace_chk check (coalesce(binding ->> 'workspaceKey', '') = workspace_key),
  constraint foundation_operation_approvals_actor_chk check (coalesce(binding ->> 'actor', '') = actor),
  -- no money: an approval that buys nothing says no quote and no cap (the false "1 unit" of review D9)
  constraint foundation_operation_approvals_no_money_chk check (not (binding ? 'quotedUnits') and not (binding ? 'costCapUnits')),
  constraint foundation_operation_approvals_times_chk check (
    jsonb_typeof(binding -> 'expiresAtMs') = 'number' and jsonb_typeof(binding -> 'policyEpoch') = 'number'
  ),
  -- consumed exactly when it names its consumer
  constraint foundation_operation_approvals_consumed_matches check ((state = 'consumed') = (consumed_by is not null)),
  -- a consumer holds at most ONE approval (D14), an approval has at most one consumer (the state check + the row lock)
  constraint foundation_operation_approvals_consumed_by_key unique (consumed_by)
);

-- immutability, consume-once, no delete
create or replace function public.foundation_operation_approvals_guard() returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    if new.state <> 'issued' or new.consumed_by is not null then raise exception 'OPERATION_APPROVAL_MUST_START_ISSUED'; end if;
    new.row_version := 0;
    return new;
  end if;
  if tg_op = 'DELETE' then raise exception 'OPERATION_APPROVAL_NO_DELETE'; end if;
  if new.token_hash <> old.token_hash or new.approval_id <> old.approval_id or new.kind <> old.kind or new.workspace_key <> old.workspace_key
     or new.actor <> old.actor or new.binding <> old.binding or new.binding_digest <> old.binding_digest or new.created_at <> old.created_at then
    raise exception 'OPERATION_APPROVAL_IMMUTABLE';
  end if;
  if old.state = 'consumed' then
    if new.state <> 'consumed' or new.consumed_by is distinct from old.consumed_by then raise exception 'OPERATION_APPROVAL_CONSUMED_IS_FINAL'; end if;
  elsif new.state <> 'consumed' then
    raise exception 'OPERATION_APPROVAL_ONLY_CONSUME';
  end if;
  new.row_version := old.row_version + 1;
  return new;
end;
$$;
drop trigger if exists foundation_operation_approvals_guard on public.foundation_operation_approvals;
create trigger foundation_operation_approvals_guard before insert or update or delete on public.foundation_operation_approvals
  for each row execute function public.foundation_operation_approvals_guard();

-- the stored record as the port reads it
create or replace function public.foundation_operation_approval_json(r public.foundation_operation_approvals) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_object('approvalId', r.approval_id, 'tokenHash', r.token_hash, 'binding', r.binding, 'bindingDigest', r.binding_digest,
                            'state', r.state, 'consumedBy', r.consumed_by);
$$;

-- issue: validates (same rules as the port's own validation), then inserts. Returns {ok:true} or {ok:false, code}.
create or replace function public.foundation_operation_approval_issue(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  rec jsonb := p -> 'record';
  b jsonb;
  v_rows integer;
begin
  b := rec -> 'binding';
  if jsonb_typeof(rec) is distinct from 'object' or jsonb_typeof(b) is distinct from 'object' then return jsonb_build_object('ok', false, 'code', 'APPROVAL_INPUT_INVALID'); end if;
  if coalesce(b ->> 'schema', '') <> 'tavonel.v35.operation_approval.v1' then return jsonb_build_object('ok', false, 'code', 'APPROVAL_BINDING_MISMATCH'); end if;
  if coalesce(rec ->> 'tokenHash', '') !~ '^[a-f0-9]{64}$' or coalesce(rec ->> 'approvalId', '') !~ '^apid_[a-f0-9]{1,64}$'
     or coalesce(rec ->> 'bindingDigest', '') !~ '^sha256:[a-f0-9]{64}$' or rec ->> 'state' is distinct from 'issued' or jsonb_typeof(rec -> 'consumedBy') is distinct from 'null'
     or b ->> 'kind' is distinct from 'world_transfer'
     or jsonb_typeof(b -> 'workspaceKey') is distinct from 'string' or jsonb_typeof(b -> 'actor') is distinct from 'string'
     or length(coalesce(b ->> 'workspaceKey', '')) not between 1 and 200 or length(coalesce(b ->> 'actor', '')) not between 1 and 200
     or b ? 'quotedUnits' or b ? 'costCapUnits' then
    return jsonb_build_object('ok', false, 'code', 'APPROVAL_INPUT_INVALID');
  end if;
  -- safe positive integers; a CASE so the cast is only ever applied to a JSON number
  if (case when jsonb_typeof(b -> 'expiresAtMs') = 'number' and jsonb_typeof(b -> 'policyEpoch') = 'number'
          then (b ->> 'expiresAtMs')::numeric <> trunc((b ->> 'expiresAtMs')::numeric) or (b ->> 'expiresAtMs')::numeric < 1
            or (b ->> 'policyEpoch')::numeric <> trunc((b ->> 'policyEpoch')::numeric) or (b ->> 'policyEpoch')::numeric < 1
          else true end) then
    return jsonb_build_object('ok', false, 'code', 'APPROVAL_INPUT_INVALID');
  end if;
  insert into public.foundation_operation_approvals (token_hash, approval_id, kind, workspace_key, actor, binding, binding_digest)
  values (rec ->> 'tokenHash', rec ->> 'approvalId', b ->> 'kind', b ->> 'workspaceKey', b ->> 'actor', b, rec ->> 'bindingDigest')
  on conflict do nothing;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then return jsonb_build_object('ok', false, 'code', 'APPROVAL_EXISTS'); end if;
  return jsonb_build_object('ok', true);
end;
$$;

create or replace function public.foundation_operation_approval_get(p jsonb) returns jsonb
language sql stable security definer set search_path = '' as $$
  select (select public.foundation_operation_approval_json(a) from public.foundation_operation_approvals a where a.token_hash = p ->> 'tokenHash');
$$;

-- consume: verifies like verifyApprovalUse (record, schema, binding, actor, replay or already consumed, expiry, epoch) and then the one-approval-per-consumer
-- rule, under the row lock of the approval. Returns {ok:true, replay} or {ok:false, code}.
create or replace function public.foundation_operation_approval_consume(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r public.foundation_operation_approvals%rowtype;
  pres jsonb := p -> 'presented';
  ck text := p ->> 'consumerKey';
begin
  if ck is null or length(ck) not between 1 and 300 or jsonb_typeof(pres) is distinct from 'object' or jsonb_typeof(p -> 'principal') is distinct from 'string' then
    return jsonb_build_object('ok', false, 'code', 'APPROVAL_INPUT_INVALID');
  end if;
  select * into r from public.foundation_operation_approvals a where a.token_hash = p ->> 'tokenHash' for update;
  if not found then return jsonb_build_object('ok', false, 'code', 'APPROVAL_UNKNOWN'); end if;
  if coalesce(r.binding ->> 'schema', '') <> 'tavonel.v35.operation_approval.v1' or coalesce(pres ->> 'schema', '') <> 'tavonel.v35.operation_approval.v1'
     or pres is distinct from r.binding or (p ->> 'presentedDigest') is distinct from r.binding_digest then
    return jsonb_build_object('ok', false, 'code', 'APPROVAL_BINDING_MISMATCH');
  end if;
  if r.actor is distinct from (p ->> 'principal') then return jsonb_build_object('ok', false, 'code', 'APPROVAL_ACTOR_MISMATCH'); end if;
  if r.state = 'consumed' then
    if r.consumed_by = ck then return jsonb_build_object('ok', true, 'replay', true); end if;
    return jsonb_build_object('ok', false, 'code', 'APPROVAL_ALREADY_CONSUMED');
  end if;
  -- a clock that is not a number cannot show the approval is still valid: expired
  if (case when jsonb_typeof(p -> 'nowMs') = 'number' then (p ->> 'nowMs')::numeric >= (r.binding ->> 'expiresAtMs')::numeric else true end) then
    return jsonb_build_object('ok', false, 'code', 'APPROVAL_EXPIRED');
  end if;
  if (case when jsonb_typeof(p -> 'policyEpoch') = 'number' then (p ->> 'policyEpoch')::numeric <> (r.binding ->> 'policyEpoch')::numeric else true end) then
    return jsonb_build_object('ok', false, 'code', 'POLICY_EPOCH_CHANGED');
  end if;
  if exists (select 1 from public.foundation_operation_approvals o where o.consumed_by = ck and o.token_hash <> r.token_hash) then
    return jsonb_build_object('ok', false, 'code', 'CONSUMER_HAS_APPROVAL');
  end if;
  begin
    update public.foundation_operation_approvals set state = 'consumed', consumed_by = ck where token_hash = r.token_hash;
  exception when unique_violation then
    -- two approvals of ONE consumer raced on different rows: the unique index let exactly one through
    return jsonb_build_object('ok', false, 'code', 'CONSUMER_HAS_APPROVAL');
  end;
  return jsonb_build_object('ok', true, 'replay', false);
end;
$$;

-- ---- access -----------------------------------------------------------------------------------------------------

alter table public.foundation_operation_approvals enable row level security;
revoke all on public.foundation_operation_approvals from public, anon, authenticated, service_role;
revoke all on function public.foundation_operation_approvals_guard() from public, anon, authenticated, service_role;
revoke all on function public.foundation_operation_approval_json(public.foundation_operation_approvals) from public, anon, authenticated, service_role;
revoke all on function public.foundation_operation_approval_issue(jsonb) from public, anon, authenticated, service_role;
revoke all on function public.foundation_operation_approval_get(jsonb) from public, anon, authenticated, service_role;
revoke all on function public.foundation_operation_approval_consume(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.foundation_operation_approval_issue(jsonb) to service_role;
grant execute on function public.foundation_operation_approval_get(jsonb) to service_role;
grant execute on function public.foundation_operation_approval_consume(jsonb) to service_role;

commit;
