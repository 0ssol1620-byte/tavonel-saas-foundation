-- W35-08b: the durable ledger behind the V35 job authority (nextjs/lib/compile-job-v35.ts, `LedgerPort`).
--
-- DRAFT. Never applied by its author to any production or hosted database; proven against an in-process PostgreSQL
-- (PGlite) and a throwaway local PostgreSQL 17 by nextjs/lib/compile-job-ledger-sql*.test.ts. Real Supabase behaviour (its
-- role setup, its policies, PostgREST error mapping) is NOT ASSESSED.
-- Ordering: PROVISIONAL, 20261130100000, after 20261127110000 and after the large-intake draft
-- 20261130013000; the lead renames it at merge together with
-- supabase/drafts/rollback-20261130100000-v35-job-ledger.sql.
--
-- ADDITIVE ONLY. It creates new objects and alters or drops no existing one. It holds no reference to
-- foundation_compile_jobs and to nothing that names an active world: a ledger row cannot move an active
-- pointer, and no function here updates a table outside the ledger.
--
-- Re-applicable: every statement is create-if-absent / create-or-replace / guarded, so running the file
-- twice changes nothing and loses no row.
--
-- What the tables are
--   foundation_job_approvals      one row per issued approval (token HASH only). `issued` -> `consumed` once.
--   foundation_job_intents        one logical job per (principal, operation, request digest). Written in the
--                                 same transaction that consumes its approval.
--   foundation_job_client_keys    client key -> the request digest it was first seen with (idempotency pin).
--   foundation_job_ledger_entries append-only charge ledger: reserve once, incur per unit, release/overage once.
--   foundation_job_tombstones     append-only revocation / consume-once marks (token jti, authorization code...).
--
-- Concurrency. There is NO global lock and NO whole-ledger read. A transaction reads only the rows its function
-- touches (`load_foundation_job_ledger_rows`: by approval token hash, logical key, job id, client key, plus the few
-- never-tied pins of one principal) and writes its change with `apply_foundation_job_ledger`, which FIRST takes
-- FOR UPDATE on every row the function READ, in one fixed order (approvals by key, then intents by key), and refuses
-- (40001 LEDGER_STALE) when any of them changed since it was read (row_version). Two writers on unrelated tenants never
-- touch the same rows; two on one row cannot both commit from the same version. Inserts are policed by the unique
-- constraints (23505). Every cost of a call is bounded by what the call touches, not by the size of the ledger.
--
-- Access: none for any client role. RLS is enabled with no policy and no table privilege is granted to anyone
-- but the owner; service_role reaches the data only through the security-definer functions below (the
-- convention of foundation_router_shadow_traces).
begin;

-- ---- approvals --------------------------------------------------------------------------------------------------

create table if not exists public.foundation_job_approvals (
  token_hash text primary key check (token_hash ~ '^[a-f0-9]{64}$'),
  approval_id text not null check (approval_id ~ '^apid_[A-Za-z0-9_-]{8,64}$'),
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  actor text not null check (length(actor) between 1 and 200),
  binding jsonb not null check (jsonb_typeof(binding) = 'object'),
  binding_digest text not null check (binding_digest ~ '^sha256:[a-f0-9]{64}$'),
  state text not null default 'issued' check (state in ('issued', 'consumed')),
  consumed_by text check (consumed_by ~ '^sha256:[a-f0-9]{64}$'),
  row_version bigint not null default 0 check (row_version >= 0),
  created_at timestamptz not null default clock_timestamp(),
  constraint foundation_job_approvals_id_key unique (approval_id),
  -- An approval is consumed by exactly one logical job, and one logical job consumed exactly one approval.
  constraint foundation_job_approvals_consumed_once_key unique (consumed_by),
  constraint foundation_job_approvals_state_matches check ((state = 'consumed') = (consumed_by is not null)),
  constraint foundation_job_approvals_binding_matches check (binding ->> 'workspaceKey' = workspace_key and binding ->> 'actor' = actor)
);

-- ---- intents ----------------------------------------------------------------------------------------------------

create table if not exists public.foundation_job_intents (
  logical_key text not null check (logical_key ~ '^sha256:[a-f0-9]{64}$'),
  principal text not null check (length(principal) between 1 and 200),
  operation text not null default 'create_job_from_approved_plan' check (operation = 'create_job_from_approved_plan'),
  request_digest text not null check (request_digest ~ '^sha256:[a-f0-9]{64}$'),
  approval_token_hash text not null references public.foundation_job_approvals (token_hash),
  binding jsonb not null check (jsonb_typeof(binding) = 'object'),
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  document_ids text[] not null check (cardinality(document_ids) between 1 and 1000),
  accepted_units bigint not null check (accepted_units >= 1),
  cap_units bigint not null check (cap_units >= 1),
  authorization_revision bigint not null check (authorization_revision >= 1),
  connector_viewer_enabled boolean not null,
  step text not null default 'begun' check (step in ('begun', 'reserved', 'enqueued', 'awaiting', 'queued', 'stopped')),
  job_id text check (job_id ~ '^cjob-[a-f0-9]{32}$'),
  held_code text check (length(held_code) between 1 and 200),
  fail_code text check (length(fail_code) between 1 and 200),
  cancel_requested boolean not null default false,
  candidate_digest text check (candidate_digest ~ '^sha256:[a-f0-9]{64}$'),
  units jsonb not null default '{}'::jsonb check (jsonb_typeof(units) = 'object'),
  settlement jsonb check (settlement is null or jsonb_typeof(settlement) = 'object'),
  row_version bigint not null default 0 check (row_version >= 0),
  created_seq bigint generated always as identity,
  created_at timestamptz not null default clock_timestamp(),
  constraint foundation_job_intents_pkey primary key (principal, operation, request_digest),
  constraint foundation_job_intents_logical_key_key unique (logical_key),
  -- An approval buys at most one job: a second intent over the same approval cannot exist.
  constraint foundation_job_intents_approval_once_key unique (approval_token_hash),
  -- One logical job per stored job row; the store's own key is the document set.
  constraint foundation_job_intents_job_once_key unique (job_id),
  constraint foundation_job_intents_binding_matches check (
    binding ->> 'actor' = principal and binding ->> 'workspaceKey' = workspace_key
    and (binding ->> 'quotedUnits')::bigint = accepted_units and (binding ->> 'costCapUnits')::bigint = cap_units
  ),
  constraint foundation_job_intents_cap_holds check (accepted_units <= cap_units)
);
create index if not exists foundation_job_intents_workspace_idx on public.foundation_job_intents (workspace_key, created_seq);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'foundation_job_approvals_consumed_by_fkey') then
    alter table public.foundation_job_approvals
      add constraint foundation_job_approvals_consumed_by_fkey foreign key (consumed_by)
      references public.foundation_job_intents (logical_key);
  end if;
end;
$$;

-- ---- client keys ------------------------------------------------------------------------------------------------

create table if not exists public.foundation_job_client_keys (
  scoped_key text primary key check (scoped_key ~ '^sha256:[a-f0-9]{64}$'),
  principal text not null check (length(principal) between 1 and 200),
  request_digest text not null check (request_digest ~ '^sha256:[a-f0-9]{64}$'),
  -- true once a logical job exists for (principal, request_digest); such a pin is never evicted. Maintained by triggers.
  tied boolean not null default false,
  pin_seq bigint generated always as identity,
  created_at timestamptz not null default clock_timestamp()
);
create index if not exists foundation_job_client_keys_principal_idx on public.foundation_job_client_keys (principal, pin_seq);
-- The only pins the controller ever enumerates (eviction): a few hundred per principal at most, however many jobs it has.
create index if not exists foundation_job_client_keys_untied_idx on public.foundation_job_client_keys (principal, pin_seq) where not tied;
create index if not exists foundation_job_client_keys_digest_idx on public.foundation_job_client_keys (principal, request_digest);

-- ---- ledger entries ---------------------------------------------------------------------------------------------

create table if not exists public.foundation_job_ledger_entries (
  -- Strictly increasing in commit order of the rows it charges; gaps are possible, a repeat is not.
  seq bigint generated always as identity primary key,
  logical_key text not null references public.foundation_job_intents (logical_key),
  kind text not null check (kind in ('reserve', 'incur', 'reservation_release', 'overage_incurred')),
  units bigint not null check (units >= 0),
  ref text not null check (length(ref) between 1 and 200),
  created_at timestamptz not null default clock_timestamp(),
  constraint foundation_job_ledger_entries_ref_key unique (logical_key, kind, ref),
  check (kind = 'incur' or units >= 1)
);
-- The accepted-unit charge happens once: one reserve, one release and one overage row per logical job, whatever the ref.
create unique index if not exists foundation_job_ledger_entries_once_idx
  on public.foundation_job_ledger_entries (logical_key, kind) where kind <> 'incur';

-- ---- tombstones -------------------------------------------------------------------------------------------------

create table if not exists public.foundation_job_tombstones (
  kind text not null check (kind in ('token_jti', 'auth_code', 'approval_token', 'job')),
  ref_hash text not null check (ref_hash ~ '^sha256:[a-f0-9]{64}$'),
  workspace_key text check (workspace_key is null or workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  reason text not null check (reason ~ '^[A-Z][A-Z0-9_]{2,80}$'),
  created_at timestamptz not null default clock_timestamp(),
  primary key (kind, ref_hash)
);

-- ---- guards -----------------------------------------------------------------------------------------------------

create or replace function public.foundation_job_append_only()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'JOB_LEDGER_APPEND_ONLY: % on %', tg_op, tg_table_name;
end;
$$;

create or replace function public.foundation_job_approvals_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then raise exception 'JOB_LEDGER_APPEND_ONLY: approvals are never deleted'; end if;
  if tg_op = 'INSERT' then
    if new.state <> 'issued' then raise exception 'JOB_APPROVAL_MUST_START_ISSUED'; end if;
    return new;
  end if;
  if new.token_hash is distinct from old.token_hash or new.approval_id is distinct from old.approval_id
     or new.workspace_key is distinct from old.workspace_key or new.actor is distinct from old.actor
     or new.binding is distinct from old.binding or new.binding_digest is distinct from old.binding_digest
     or new.created_at is distinct from old.created_at then
    raise exception 'JOB_APPROVAL_IMMUTABLE';
  end if;
  new.row_version := old.row_version + 1;
  if old.state = 'consumed' then
    if new.state <> 'consumed' or new.consumed_by is distinct from old.consumed_by then raise exception 'JOB_APPROVAL_ALREADY_CONSUMED'; end if;
    return new;
  end if;
  -- issued -> consumed, only for the logical job that was written FROM this approval, by the same person, in the same workspace.
  if new.state = 'consumed' and not exists (
    select 1 from public.foundation_job_intents i
     where i.logical_key = new.consumed_by and i.approval_token_hash = new.token_hash
       and i.principal = new.actor and i.workspace_key = new.workspace_key
  ) then
    raise exception 'JOB_APPROVAL_CONSUMER_MISMATCH';
  end if;
  return new;
end;
$$;

create or replace function public.foundation_job_logical_key(p_principal text, p_operation text, p_digest text)
returns text language sql immutable set search_path = '' as $$
  select 'sha256:' || encode(sha256(convert_to(p_principal || E'\n' || p_operation || E'\n' || p_digest, 'UTF8')), 'hex');
$$;

create or replace function public.foundation_job_step_rank(p_step text)
returns integer language sql immutable set search_path = '' as $$
  select case p_step when 'begun' then 1 when 'reserved' then 2 when 'enqueued' then 3 when 'awaiting' then 4 when 'queued' then 5 when 'stopped' then 6 end;
$$;

create or replace function public.foundation_job_units_total(p_units jsonb)
returns numeric language sql immutable set search_path = '' as $$
  select coalesce(sum(coalesce(nullif(u.value ->> 'actualUnits', '')::numeric, (u.value ->> 'maxUnits')::numeric)), 0)
    from jsonb_each(p_units) u;
$$;

create or replace function public.foundation_job_intents_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_approval public.foundation_job_approvals%rowtype;
  v_unit record;
  v_old jsonb;
begin
  if tg_op = 'DELETE' then raise exception 'JOB_LEDGER_APPEND_ONLY: intents are never deleted'; end if;
  if tg_op = 'INSERT' then
    if new.logical_key is distinct from public.foundation_job_logical_key(new.principal, new.operation, new.request_digest) then
      raise exception 'JOB_INTENT_KEY_MISMATCH';
    end if;
    -- The tie decision (is there a job for this pin?) is made under one transaction-scoped lock per (principal, request digest), taken here and in
    -- the pin insert guard: a pin and its job can no longer each miss the other's uncommitted row.
    perform pg_advisory_xact_lock(hashtextextended(new.principal || chr(31) || new.request_digest, 0));
    select * into v_approval from public.foundation_job_approvals where token_hash = new.approval_token_hash for update;
    if not found then raise exception 'JOB_INTENT_APPROVAL_UNKNOWN'; end if;
    -- The approval is spent in the same transaction; an intent over an approval already spent cannot be written.
    if v_approval.state <> 'issued' then raise exception 'JOB_INTENT_APPROVAL_NOT_ISSUED' using errcode = '23505'; end if; -- the approval is already spent: a unique violation in effect
    if v_approval.binding is distinct from new.binding or v_approval.actor <> new.principal or v_approval.workspace_key <> new.workspace_key then
      raise exception 'JOB_INTENT_APPROVAL_MISMATCH';
    end if;
    if new.step <> 'begun' or new.job_id is not null or new.held_code is not null or new.fail_code is not null
       or new.cancel_requested or new.candidate_digest is not null or new.units <> '{}'::jsonb or new.settlement is not null then
      raise exception 'JOB_INTENT_MUST_START_FRESH';
    end if;
    return new;
  end if;
  -- update: identity and what was approved never change
  if new.logical_key is distinct from old.logical_key or new.principal is distinct from old.principal or new.operation is distinct from old.operation
     or new.request_digest is distinct from old.request_digest or new.approval_token_hash is distinct from old.approval_token_hash
     or new.binding is distinct from old.binding or new.workspace_key is distinct from old.workspace_key
     or new.document_ids is distinct from old.document_ids or new.accepted_units is distinct from old.accepted_units
     or new.cap_units is distinct from old.cap_units or new.authorization_revision is distinct from old.authorization_revision
     or new.connector_viewer_enabled is distinct from old.connector_viewer_enabled or new.created_seq is distinct from old.created_seq then
    raise exception 'JOB_INTENT_IMMUTABLE';
  end if;
  new.row_version := old.row_version + 1;
  -- A stale writer may carry an earlier step; the step only moves forward, so keep the later one.
  if public.foundation_job_step_rank(new.step) < public.foundation_job_step_rank(old.step) then new.step := old.step; end if;
  -- First write wins and is permanent: the job, a hold, a failure, the candidate and the settlement are tombstones.
  if old.job_id is not null and new.job_id is distinct from old.job_id then raise exception 'JOB_INTENT_JOB_ID_FIXED'; end if;
  if old.held_code is not null and new.held_code is distinct from old.held_code then raise exception 'JOB_INTENT_HOLD_FIXED'; end if;
  if old.fail_code is not null and new.fail_code is distinct from old.fail_code then raise exception 'JOB_INTENT_FAILURE_FIXED'; end if;
  if old.cancel_requested and not new.cancel_requested then raise exception 'JOB_INTENT_CANCEL_FIXED'; end if;
  if old.candidate_digest is not null and new.candidate_digest is distinct from old.candidate_digest then raise exception 'JOB_INTENT_CANDIDATE_FIXED'; end if;
  if old.settlement is not null and new.settlement is distinct from old.settlement then raise exception 'JOB_INTENT_SETTLEMENT_FIXED'; end if;
  -- W35-08 N1, mirrored from the controller (its closedReason / hold / completeJob), so the database refuses what the controller already refuses:
  -- a hold is not put on a job that was cancelled, failed, delivered or settled; a candidate is not recorded on a job that was cancelled, held or failed,
  -- nor while a unit is still open.
  if old.held_code is null and new.held_code is not null
     and (old.cancel_requested or old.fail_code is not null or old.settlement is not null or old.candidate_digest is not null) then
    raise exception 'JOB_HOLD_AFTER_STOP';
  end if;
  if old.candidate_digest is null and new.candidate_digest is not null then
    if old.cancel_requested or old.held_code is not null or old.fail_code is not null then raise exception 'JOB_CANDIDATE_AFTER_STOP'; end if;
    if exists (select 1 from jsonb_each(new.units) u where u.value ->> 'outcome' = 'open') then raise exception 'JOB_CANDIDATE_UNITS_OPEN'; end if;
  end if;
  -- settlement.atSeq is the ledger length when the job settled; the database writes it (the controller's own count is of the rows it loaded, not of the ledger):
  -- no reserve or incur of this job may carry a later sequence number.
  if old.settlement is null and new.settlement is not null then
    new.settlement := new.settlement || jsonb_build_object('atSeq', (select coalesce(max(e.seq), 0) from public.foundation_job_ledger_entries e));
  end if;
  -- Units: none disappears, a closed one never changes, an open one only closes, a new one starts open and fits the cap.
  for v_unit in select key, value from jsonb_each(old.units) loop
    if not (new.units ? v_unit.key) then raise exception 'JOB_UNIT_REMOVED'; end if;
    if v_unit.value ->> 'outcome' <> 'open' then
      if new.units -> v_unit.key is distinct from v_unit.value then raise exception 'JOB_UNIT_CLOSED_FIXED'; end if;
    elsif (new.units -> v_unit.key ->> 'maxUnits') is distinct from (v_unit.value ->> 'maxUnits') then
      raise exception 'JOB_UNIT_MAX_FIXED';
    end if;
  end loop;
  v_old := old.units;
  for v_unit in select key, value from jsonb_each(new.units) loop
    if v_unit.value ->> 'outcome' = 'open' and v_unit.value ? 'code' then raise exception 'JOB_UNIT_OPEN_WITH_CODE'; end if;
    if v_old ? v_unit.key then
      -- accepted work never exceeds what its unit asked for; an overrun is recorded as an overrun
      if v_unit.value ->> 'outcome' = 'accepted' and (v_unit.value ->> 'actualUnits')::numeric > (v_unit.value ->> 'maxUnits')::numeric then
        raise exception 'JOB_UNIT_ACCEPTED_OVER_MAX';
      end if;
      if v_unit.value ->> 'outcome' <> 'open' and (v_unit.value ->> 'actualUnits') is null then raise exception 'JOB_UNIT_CLOSED_WITHOUT_COST'; end if;
      -- A unit closes exactly once (open -> one outcome), and closing stores the reply the winning completion gave: the loser of a race repeats it.
      -- (An already-closed unit is held equal to the old one by the loop above, so these run only for the transition.)
      if (v_old -> v_unit.key ->> 'outcome') = 'open' and v_unit.value ->> 'outcome' <> 'open' then
        if v_unit.value ->> 'outcome' not in ('accepted', 'discarded_revoked', 'discarded_cancelled', 'discarded_held', 'overrun') then raise exception 'JOB_UNIT_OUTCOME_UNKNOWN'; end if;
        if jsonb_typeof(v_unit.value -> 'code') is null or jsonb_typeof(v_unit.value -> 'code') = 'null' then raise exception 'JOB_UNIT_CLOSED_WITHOUT_CODE'; end if;
        if jsonb_typeof(v_unit.value -> 'code') <> 'string' or (v_unit.value ->> 'code') !~ '^[A-Z][A-Z0-9_]{1,80}$' then raise exception 'JOB_UNIT_CODE_SHAPE'; end if;
      end if;
    else
      if v_unit.value ->> 'outcome' <> 'open' or (v_unit.value ->> 'actualUnits') is not null then raise exception 'JOB_UNIT_MUST_START_OPEN'; end if;
      -- A unit cannot be opened once the job stopped (cancel, hold, failure, candidate, settlement): work begun after settlement would be charged
      -- by an incur the settlement never saw. Judged on the row as it was committed (this update holds its lock), so a stale begin loses.
      if old.cancel_requested or old.held_code is not null or old.fail_code is not null or old.candidate_digest is not null or old.settlement is not null then
        raise exception 'JOB_UNIT_AFTER_STOP';
      end if;
      if public.foundation_job_units_total(new.units) > least(new.accepted_units, new.cap_units) then raise exception 'JOB_UNIT_OVER_CAP'; end if;
    end if;
  end loop;
  return new;
end;
$$;

-- A pin is TIED once a logical job exists for (principal, request digest). Tied pins are never evicted.
create or replace function public.foundation_job_client_keys_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    perform pg_advisory_xact_lock(hashtextextended(new.principal || chr(31) || new.request_digest, 0));
    new.tied := exists (
      select 1 from public.foundation_job_intents i
       where i.principal = new.principal and i.operation = 'create_job_from_approved_plan' and i.request_digest = new.request_digest);
    return new;
  end if;
  if tg_op = 'UPDATE' then
    -- the only change a pin ever gets is becoming tied
    if new.scoped_key is distinct from old.scoped_key or new.principal is distinct from old.principal
       or new.request_digest is distinct from old.request_digest or new.pin_seq is distinct from old.pin_seq
       or new.created_at is distinct from old.created_at or (old.tied and not new.tied) then
      raise exception 'JOB_CLIENT_KEY_PIN_FIXED';
    end if;
    return new;
  end if;
  -- delete: only a pin that never became a job may be evicted
  -- (no advisory lock here: the tie update of a creating transaction takes this pin's row lock at once, and the apply's delete only takes untied rows)
  if old.tied then raise exception 'JOB_CLIENT_KEY_TIED_TO_JOB'; end if;
  if exists (
    select 1 from public.foundation_job_intents i
     where i.logical_key = public.foundation_job_logical_key(old.principal, 'create_job_from_approved_plan', old.request_digest)
  ) then
    -- A pin that was never tied although its job exists (it raced the job before the lock existed): heal it, keep it, and do not fail the
    -- caller. Raising here made every later create of the principal throw for ever once 256 pins had piled up behind it.
    update public.foundation_job_client_keys set tied = true where scoped_key = old.scoped_key;
    return null;
  end if;
  return old;
end;
$$;

create or replace function public.foundation_job_intents_tie_pins()
returns trigger language plpgsql set search_path = '' as $$
begin
  update public.foundation_job_client_keys set tied = true
   where principal = new.principal and request_digest = new.request_digest and not tied;
  return null;
end;
$$;

create or replace function public.foundation_job_entries_guard()
returns trigger language plpgsql set search_path = '' as $$
declare
  v_intent public.foundation_job_intents%rowtype;
  v_unit jsonb;
begin
  if tg_op <> 'INSERT' then raise exception 'JOB_LEDGER_APPEND_ONLY: % on entries', tg_op; end if;
  select * into v_intent from public.foundation_job_intents where logical_key = new.logical_key;
  if new.kind = 'reserve' then
    -- the accepted-unit charge is exactly the approved quote, inside the approved cap
    if new.units <> v_intent.accepted_units or new.units > v_intent.cap_units then raise exception 'JOB_LEDGER_RESERVE_MISMATCH'; end if;
    -- (W35-08 N1) no reserve on a job that is held, cancelled, failed, delivered or settled
    if v_intent.held_code is not null or v_intent.cancel_requested or v_intent.fail_code is not null or v_intent.candidate_digest is not null or v_intent.settlement is not null then
      raise exception 'JOB_LEDGER_RESERVE_AFTER_STOP';
    end if;
  elsif not exists (select 1 from public.foundation_job_ledger_entries e where e.logical_key = new.logical_key and e.kind = 'reserve') then
    raise exception 'JOB_LEDGER_NO_RESERVATION';
  end if;
  -- A unit's cost is charged once, by the completion that closed it, for exactly the units that completion recorded: the entry names its unit
  -- (ref 'unit:<id>'), the unit must already be closed in the same transaction, and unique(logical_key, kind, ref) refuses a second charge.
  if new.kind = 'incur' then
    if new.ref !~ '^unit:.+$' then raise exception 'JOB_LEDGER_INCUR_REF'; end if;
    v_unit := v_intent.units -> substr(new.ref, 6);
    if v_intent.settlement is not null then raise exception 'JOB_LEDGER_INCUR_AFTER_SETTLEMENT'; end if; -- (W35-08 N1) nothing adds exposure to a settled job
    if v_unit is null or v_unit ->> 'outcome' = 'open' then raise exception 'JOB_LEDGER_INCUR_UNIT_OPEN'; end if;
    if new.units is distinct from (v_unit ->> 'actualUnits')::bigint then raise exception 'JOB_LEDGER_INCUR_MISMATCH'; end if;
  end if;
  return new;
end;
$$;

drop trigger if exists foundation_job_approvals_guard on public.foundation_job_approvals;
create trigger foundation_job_approvals_guard before insert or update or delete on public.foundation_job_approvals
  for each row execute function public.foundation_job_approvals_guard();
drop trigger if exists foundation_job_intents_guard on public.foundation_job_intents;
create trigger foundation_job_intents_guard before insert or update or delete on public.foundation_job_intents
  for each row execute function public.foundation_job_intents_guard();
drop trigger if exists foundation_job_intents_tie_pins on public.foundation_job_intents;
create trigger foundation_job_intents_tie_pins after insert on public.foundation_job_intents
  for each row execute function public.foundation_job_intents_tie_pins();
drop trigger if exists foundation_job_client_keys_guard on public.foundation_job_client_keys;
create trigger foundation_job_client_keys_guard before insert or update or delete on public.foundation_job_client_keys
  for each row execute function public.foundation_job_client_keys_guard();
drop trigger if exists foundation_job_ledger_entries_guard on public.foundation_job_ledger_entries;
create trigger foundation_job_ledger_entries_guard before insert or update or delete on public.foundation_job_ledger_entries
  for each row execute function public.foundation_job_entries_guard();
drop trigger if exists foundation_job_tombstones_append_only on public.foundation_job_tombstones;
create trigger foundation_job_tombstones_append_only before update or delete on public.foundation_job_tombstones
  for each row execute function public.foundation_job_append_only();

-- ---- read: only what the caller names, one statement, one snapshot -----------------------------------------------
--
-- p_request keys (all optional arrays of text): approvals (token hashes), intents (logical keys), jobs (job ids),
-- clientKeys (scoped keys), pinPrincipals (principals whose NEVER-TIED pins are wanted, for eviction).
-- Returns exactly those rows (+ every ledger entry of each returned intent). Every lookup is a primary-key or
-- unique-index probe; nothing here scans a table. plpgsql, and a table is only queried when its key list is non-empty: the single-statement
-- SQL form cost about 0.8 ms per call on a 100k-job table (planning five sub-selects every time), this form about 0.35 ms, and a create makes ~14 loads.

create or replace function public.load_foundation_job_ledger_rows(p_request jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  a_keys text[] := array(select jsonb_array_elements_text(coalesce(p_request -> 'approvals', '[]'::jsonb)));
  i_keys text[] := array(select jsonb_array_elements_text(coalesce(p_request -> 'intents', '[]'::jsonb)));
  j_ids  text[] := array(select jsonb_array_elements_text(coalesce(p_request -> 'jobs', '[]'::jsonb)));
  k_keys text[] := array(select jsonb_array_elements_text(coalesce(p_request -> 'clientKeys', '[]'::jsonb)));
  p_prin text[] := array(select jsonb_array_elements_text(coalesce(p_request -> 'pinPrincipals', '[]'::jsonb)));
  v_appr jsonb := '[]'::jsonb;
  v_ints jsonb := '[]'::jsonb;
  v_ents jsonb := '[]'::jsonb;
  v_cks jsonb := '[]'::jsonb;
  v_ups jsonb := '[]'::jsonb;
  l_keys text[] := '{}';
begin
  if cardinality(a_keys) > 0 then
    select coalesce(jsonb_agg(jsonb_build_object(
        'approvalId', a.approval_id, 'tokenHash', a.token_hash, 'binding', a.binding, 'bindingDigest', a.binding_digest,
        'state', a.state, 'consumedBy', a.consumed_by, 'rowVersion', a.row_version)), '[]'::jsonb)
      into v_appr from public.foundation_job_approvals a where a.token_hash = any(a_keys);
  end if;
  if cardinality(i_keys) + cardinality(j_ids) > 0 then
    select coalesce(jsonb_agg(jsonb_build_object(
        'logicalKey', i.logical_key, 'principal', i.principal, 'requestDigest', i.request_digest, 'approvalTokenHash', i.approval_token_hash,
        'binding', i.binding, 'workspaceKey', i.workspace_key, 'documentIds', to_jsonb(i.document_ids),
        'acceptedUnits', i.accepted_units, 'capUnits', i.cap_units, 'authorizationRevision', i.authorization_revision,
        'connectorViewerEnabled', i.connector_viewer_enabled, 'step', i.step, 'jobId', i.job_id, 'heldCode', i.held_code,
        'failCode', i.fail_code, 'cancelRequested', i.cancel_requested, 'candidateDigest', i.candidate_digest,
        'units', i.units, 'settlement', i.settlement, 'rowVersion', i.row_version)), '[]'::jsonb),
      coalesce(array_agg(i.logical_key), '{}')
      into v_ints, l_keys
      from (select * from public.foundation_job_intents where logical_key = any(i_keys)
            union all
            select * from public.foundation_job_intents where job_id = any(j_ids) and not (logical_key = any(i_keys))) i;
    if cardinality(l_keys) > 0 then
      select coalesce(jsonb_agg(jsonb_build_object('seq', e.seq, 'logicalKey', e.logical_key, 'kind', e.kind, 'units', e.units, 'ref', e.ref) order by e.seq), '[]'::jsonb)
        into v_ents from public.foundation_job_ledger_entries e where e.logical_key = any(l_keys);
    end if;
  end if;
  if cardinality(k_keys) > 0 then
    select coalesce(jsonb_agg(jsonb_build_object('scopedKey', k.scoped_key, 'principal', k.principal, 'digest', k.request_digest, 'tied', k.tied, 'pinSeq', k.pin_seq)), '[]'::jsonb)
      into v_cks from public.foundation_job_client_keys k where k.scoped_key = any(k_keys);
  end if;
  if cardinality(p_prin) > 0 then
    select coalesce(jsonb_agg(jsonb_build_object('scopedKey', k.scoped_key, 'principal', k.principal, 'digest', k.request_digest, 'tied', k.tied, 'pinSeq', k.pin_seq) order by k.pin_seq), '[]'::jsonb)
      into v_ups from public.foundation_job_client_keys k
     where not k.tied and k.principal = any(p_prin)
       and not exists (select 1 from public.foundation_job_intents j where j.principal = k.principal and j.operation = 'create_job_from_approved_plan' and j.request_digest = k.request_digest);
  end if;
  return jsonb_build_object('approvals', v_appr, 'intents', v_ints, 'entries', v_ents, 'clientKeys', v_cks, 'untiedPins', v_ups);
end;
$$;

-- ---- write: one call = one transaction ---------------------------------------------------------------------------
--
-- p_reads: { approvals: [{key, version}], intents: [{key, version}] } -- every row the caller's function READ.
-- p_diff keys (all optional arrays): approvalsInsert, intentsInsert, approvalsConsume, intentsUpdate, clientKeysInsert,
-- clientKeysDelete, entriesInsert. Order matters and is fixed: lock + validate the read rows, approval rows, intents
-- (FK + guard), the consume (needs the intent), intent updates, pins, entries. Any failure rolls the whole call back: no
-- partial state exists. A row that changed since it was read raises 40001 LEDGER_STALE; the caller reloads and replays
-- its function on the committed state.

create or replace function public.apply_foundation_job_ledger(p_reads jsonb, p_diff jsonb)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_rows integer;
  e jsonb;
begin
  if p_diff is null or jsonb_typeof(p_diff) <> 'object' or p_reads is null or jsonb_typeof(p_reads) <> 'object' then
    raise exception 'JOB_LEDGER_DIFF_INVALID';
  end if;

  -- Lock every row that was read, approvals first, then intents, each by key: one global order, so no two calls deadlock.
  for e in select t.value from jsonb_array_elements(coalesce(p_reads -> 'approvals', '[]'::jsonb)) as t(value) order by t.value ->> 'key' loop
    perform 1 from public.foundation_job_approvals a
     where a.token_hash = e ->> 'key' and a.row_version = (e ->> 'version')::bigint for update;
    if not found then raise exception 'LEDGER_STALE' using errcode = '40001'; end if;
  end loop;
  for e in select t.value from jsonb_array_elements(coalesce(p_reads -> 'intents', '[]'::jsonb)) as t(value) order by t.value ->> 'key' loop
    perform 1 from public.foundation_job_intents i
     where i.logical_key = e ->> 'key' and i.row_version = (e ->> 'version')::bigint for update;
    if not found then raise exception 'LEDGER_STALE' using errcode = '40001'; end if;
  end loop;

  for e in select * from jsonb_array_elements(coalesce(p_diff -> 'approvalsInsert', '[]'::jsonb)) loop
    insert into public.foundation_job_approvals (token_hash, approval_id, workspace_key, actor, binding, binding_digest, state)
    values (e ->> 'tokenHash', e ->> 'approvalId', e -> 'binding' ->> 'workspaceKey', e -> 'binding' ->> 'actor',
            e -> 'binding', e ->> 'bindingDigest', coalesce(e ->> 'state', 'issued'));
  end loop;

  for e in select * from jsonb_array_elements(coalesce(p_diff -> 'intentsInsert', '[]'::jsonb)) loop
    insert into public.foundation_job_intents (
      logical_key, principal, request_digest, approval_token_hash, binding, workspace_key, document_ids, accepted_units, cap_units,
      authorization_revision, connector_viewer_enabled, step, job_id, held_code, fail_code, cancel_requested, candidate_digest, units, settlement)
    values (
      e ->> 'logicalKey', e ->> 'principal', e ->> 'requestDigest', e ->> 'approvalTokenHash', e -> 'binding', e ->> 'workspaceKey',
      array(select jsonb_array_elements_text(e -> 'documentIds')), (e ->> 'acceptedUnits')::bigint, (e ->> 'capUnits')::bigint,
      (e ->> 'authorizationRevision')::bigint, (e ->> 'connectorViewerEnabled')::boolean, e ->> 'step', e ->> 'jobId', e ->> 'heldCode',
      e ->> 'failCode', (e ->> 'cancelRequested')::boolean, e ->> 'candidateDigest', coalesce(e -> 'units', '{}'::jsonb),
      case when jsonb_typeof(e -> 'settlement') = 'object' then e -> 'settlement' else null end);
  end loop;

  -- The consume is a compare-and-set on `issued`: the row is spent for one logical job or the whole call fails.
  for e in select * from jsonb_array_elements(coalesce(p_diff -> 'approvalsConsume', '[]'::jsonb)) loop
    update public.foundation_job_approvals set state = 'consumed', consumed_by = e ->> 'consumedBy'
     where token_hash = e ->> 'tokenHash' and state = 'issued';
    get diagnostics v_rows = row_count;
    if v_rows <> 1 then raise exception 'LEDGER_APPROVAL_NOT_ISSUED' using errcode = '40001'; end if;
  end loop;

  for e in select * from jsonb_array_elements(coalesce(p_diff -> 'intentsUpdate', '[]'::jsonb)) loop
    update public.foundation_job_intents set
      step = e ->> 'step', job_id = e ->> 'jobId', held_code = e ->> 'heldCode', fail_code = e ->> 'failCode',
      cancel_requested = (e ->> 'cancelRequested')::boolean, candidate_digest = e ->> 'candidateDigest',
      units = coalesce(e -> 'units', '{}'::jsonb),
      settlement = case when jsonb_typeof(e -> 'settlement') = 'object' then e -> 'settlement' else null end
     where logical_key = e ->> 'logicalKey';
    get diagnostics v_rows = row_count;
    if v_rows <> 1 then raise exception 'LEDGER_ROW_MISSING' using errcode = '40001'; end if;
  end loop;

  -- Eviction never takes a tied pin, even if the caller's snapshot said it was free (a job appeared meanwhile).
  for e in select * from jsonb_array_elements(coalesce(p_diff -> 'clientKeysDelete', '[]'::jsonb)) loop
    delete from public.foundation_job_client_keys where scoped_key = e #>> '{}' and not tied;
  end loop;
  for e in select * from jsonb_array_elements(coalesce(p_diff -> 'clientKeysInsert', '[]'::jsonb)) loop
    insert into public.foundation_job_client_keys (scoped_key, principal, request_digest)
    values (e ->> 'scopedKey', e ->> 'principal', e ->> 'digest');
  end loop;

  for e in select * from jsonb_array_elements(coalesce(p_diff -> 'entriesInsert', '[]'::jsonb)) loop
    insert into public.foundation_job_ledger_entries (logical_key, kind, units, ref)
    values (e ->> 'logicalKey', e ->> 'kind', (e ->> 'units')::bigint, e ->> 'ref');
  end loop;

  return true;
end;
$$;

-- ---- tombstones: record once, answer the first outcome, fail closed on error -------------------------------------

create or replace function public.record_foundation_job_tombstone(p_kind text, p_ref_hash text, p_workspace_key text, p_reason text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_rows integer;
begin
  insert into public.foundation_job_tombstones (kind, ref_hash, workspace_key, reason)
  values (p_kind, p_ref_hash, p_workspace_key, p_reason) on conflict (kind, ref_hash) do nothing;
  get diagnostics v_rows = row_count;
  return v_rows = 1;
end;
$$;

create or replace function public.foundation_job_tombstoned(p_kind text, p_ref_hash text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.foundation_job_tombstones t where t.kind = p_kind and t.ref_hash = p_ref_hash);
$$;

-- ---- binding schema guard (W35-08 a50898c9) ---------------------------------------------------------------------
-- The compile path only ever accepts an approval whose binding says `schema = tavonel.v35.job_approval.v1` (verifyApprovalUse judges it first).
-- This is the same rule at the database: an approval of another consumer (the world transfer binds tavonel.v35.operation_approval.v1) can
-- never be stored as a compile approval, nor as an intent's binding. `coalesce` closes the NULL hole: a bare `binding ->> 'schema' = '...'`
-- is NULL, not false, for a binding without a schema, and a CHECK lets NULL through.
-- Existing data: a database that holds a row of any other schema is NOT touched and the migration stops (job_ledger_binding_schema_violations_exist,
-- one transaction, nothing changed): the operator decides what those rows are. Clean data (the only data the controller ever wrote) validates.
-- Idempotent: each constraint is added once, NOT VALID first and then validated, so a re-run adds nothing.
do $$
declare
  v_bad bigint;
begin
  if not exists (select 1 from pg_constraint where conname = 'foundation_job_approvals_schema_chk' and conrelid = 'public.foundation_job_approvals'::regclass) then
    select count(*) into v_bad from public.foundation_job_approvals where coalesce(binding ->> 'schema', '') <> 'tavonel.v35.job_approval.v1';
    if v_bad > 0 then raise exception 'job_ledger_binding_schema_violations_exist' using detail = v_bad || ' approval row(s) carry another binding schema'; end if;
    alter table public.foundation_job_approvals add constraint foundation_job_approvals_schema_chk
      check (coalesce(binding ->> 'schema', '') = 'tavonel.v35.job_approval.v1') not valid;
    alter table public.foundation_job_approvals validate constraint foundation_job_approvals_schema_chk;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'foundation_job_intents_binding_schema_chk' and conrelid = 'public.foundation_job_intents'::regclass) then
    select count(*) into v_bad from public.foundation_job_intents where coalesce(binding ->> 'schema', '') <> 'tavonel.v35.job_approval.v1';
    if v_bad > 0 then raise exception 'job_ledger_binding_schema_violations_exist' using detail = v_bad || ' intent row(s) carry another binding schema'; end if;
    alter table public.foundation_job_intents add constraint foundation_job_intents_binding_schema_chk
      check (coalesce(binding ->> 'schema', '') = 'tavonel.v35.job_approval.v1') not valid;
    alter table public.foundation_job_intents validate constraint foundation_job_intents_binding_schema_chk;
  end if;
end;
$$;

-- ---- the open intents, listed (W35-08c request A2) ---------------------------------------------------------------
-- The settlement sweeper needs the KEYS of the unsettled intents (an orphaned reservation, a stopped job nobody read). The ledger port never scans, so the list
-- is a read-only query that answers from partial indexes over the unsettled rows only: a page costs the page, not the ledger, however many jobs are settled.
-- Keys only (opaque hashes), nothing of the request or the approval; service_role only; an optional workspace filter; keyset pagination in the "C" collation.
create index if not exists foundation_job_intents_open_idx on public.foundation_job_intents ((logical_key collate "C")) where settlement is null;
create index if not exists foundation_job_intents_open_ws_idx on public.foundation_job_intents (workspace_key, (logical_key collate "C")) where settlement is null;
-- what a sweep can act on without asking the store: no job yet, or the ledger already knows the job stopped
create index if not exists foundation_job_intents_actionable_idx on public.foundation_job_intents ((logical_key collate "C"))
  where settlement is null and (job_id is null or held_code is not null or fail_code is not null or cancel_requested or candidate_digest is not null);

create or replace function public.list_foundation_job_open_intent_keys(p_request jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_limit integer := 100;
  v_after text := '';
  v_ws text;
  v_first boolean := false;
  v_keys text[];
  v_next text;
begin
  if jsonb_typeof(p_request) = 'object' then
    if jsonb_typeof(p_request -> 'limit') = 'number' then v_limit := least(greatest(floor((p_request ->> 'limit')::numeric), 1), 500)::integer; end if;
    if jsonb_typeof(p_request -> 'after') = 'string' then v_after := p_request ->> 'after'; end if;
    if jsonb_typeof(p_request -> 'workspaceKey') = 'string' then v_ws := p_request ->> 'workspaceKey'; end if;
    v_first := p_request -> 'actionableFirst' = 'true'::jsonb;
  end if;
  if v_first then
    -- one page, no cursor: the intents a sweep can act on first, then the running ones
    if v_ws is null then
      select coalesce(array_agg(u.k order by u.ord, u.k collate "C"), '{}') into v_keys from (
        select k, ord from (
          (select i.logical_key as k, 0 as ord from public.foundation_job_intents i
            where i.settlement is null and (i.job_id is null or i.held_code is not null or i.fail_code is not null or i.cancel_requested or i.candidate_digest is not null)
            order by i.logical_key collate "C" limit v_limit)
          union all
          (select i.logical_key, 1 from public.foundation_job_intents i
            where i.settlement is null and not (i.job_id is null or i.held_code is not null or i.fail_code is not null or i.cancel_requested or i.candidate_digest is not null)
            order by i.logical_key collate "C" limit v_limit)
        ) both_parts order by ord, k collate "C" limit v_limit) u;
    else
      select coalesce(array_agg(u.k order by u.ord, u.k collate "C"), '{}') into v_keys from (
        select k, ord from (
          (select i.logical_key as k, 0 as ord from public.foundation_job_intents i
            where i.settlement is null and i.workspace_key = v_ws and (i.job_id is null or i.held_code is not null or i.fail_code is not null or i.cancel_requested or i.candidate_digest is not null)
            order by i.logical_key collate "C" limit v_limit)
          union all
          (select i.logical_key, 1 from public.foundation_job_intents i
            where i.settlement is null and i.workspace_key = v_ws and not (i.job_id is null or i.held_code is not null or i.fail_code is not null or i.cancel_requested or i.candidate_digest is not null)
            order by i.logical_key collate "C" limit v_limit)
        ) both_parts order by ord, k collate "C" limit v_limit) u;
    end if;
    return jsonb_build_object('keys', to_jsonb(v_keys), 'next', null);
  end if;
  -- keyset pagination: one extra row says whether there is a next page
  if v_ws is null then
    select coalesce(array_agg(s.k order by s.k collate "C"), '{}') into v_keys from (
      select i.logical_key as k from public.foundation_job_intents i
       where i.settlement is null and i.logical_key collate "C" > v_after collate "C"
       order by i.logical_key collate "C" limit v_limit + 1) s;
  else
    select coalesce(array_agg(s.k order by s.k collate "C"), '{}') into v_keys from (
      select i.logical_key as k from public.foundation_job_intents i
       where i.settlement is null and i.workspace_key = v_ws and i.logical_key collate "C" > v_after collate "C"
       order by i.logical_key collate "C" limit v_limit + 1) s;
  end if;
  if cardinality(v_keys) > v_limit then
    v_keys := v_keys[1:v_limit];
    v_next := v_keys[v_limit];
  end if;
  return jsonb_build_object('keys', to_jsonb(v_keys), 'next', to_jsonb(v_next));
end;
$$;

-- ---- access -----------------------------------------------------------------------------------------------------

alter table public.foundation_job_approvals enable row level security;
alter table public.foundation_job_intents enable row level security;
alter table public.foundation_job_client_keys enable row level security;
alter table public.foundation_job_ledger_entries enable row level security;
alter table public.foundation_job_tombstones enable row level security;
revoke all on public.foundation_job_approvals, public.foundation_job_intents,
  public.foundation_job_client_keys, public.foundation_job_ledger_entries, public.foundation_job_tombstones from public, anon, authenticated, service_role;

revoke all on function public.foundation_job_append_only() from public, anon, authenticated, service_role;
revoke all on function public.foundation_job_approvals_guard() from public, anon, authenticated, service_role;
revoke all on function public.foundation_job_intents_guard() from public, anon, authenticated, service_role;
revoke all on function public.foundation_job_intents_tie_pins() from public, anon, authenticated, service_role;
revoke all on function public.foundation_job_client_keys_guard() from public, anon, authenticated, service_role;
revoke all on function public.foundation_job_entries_guard() from public, anon, authenticated, service_role;
revoke all on function public.foundation_job_logical_key(text, text, text) from public, anon, authenticated, service_role;
revoke all on function public.foundation_job_step_rank(text) from public, anon, authenticated, service_role;
revoke all on function public.foundation_job_units_total(jsonb) from public, anon, authenticated, service_role;
revoke all on function public.load_foundation_job_ledger_rows(jsonb) from public, anon, authenticated, service_role;
revoke all on function public.apply_foundation_job_ledger(jsonb, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.record_foundation_job_tombstone(text, text, text, text) from public, anon, authenticated, service_role;
revoke all on function public.foundation_job_tombstoned(text, text) from public, anon, authenticated, service_role;
revoke all on function public.list_foundation_job_open_intent_keys(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.load_foundation_job_ledger_rows(jsonb) to service_role;
grant execute on function public.apply_foundation_job_ledger(jsonb, jsonb) to service_role;
grant execute on function public.record_foundation_job_tombstone(text, text, text, text) to service_role;
grant execute on function public.foundation_job_tombstoned(text, text) to service_role;
grant execute on function public.list_foundation_job_open_intent_keys(jsonb) to service_role;

commit;
