-- WO-LI-6 (large intake, durable corpus run): the batch ledger, pause/resume and the worker's turn lease.
-- Behind flags that are OFF (TAVONEL_LARGE_INTAKE_PLAN_ENABLED and TAVONEL_LARGE_INTAKE_RUN_WORKER).
--
-- DRAFT. Not applied by its author; supabase/tests/large_intake_run_worker.sql is the proof and the hosted
-- DB rehearsal is the first run of it on a real Supabase image. Rollback:
-- supabase/drafts/rollback-20261207020000-large-intake-run-worker.sql.
--
-- Why a migration at all: the LI-1 run row holds the approved envelope (items and credits) but nothing that
-- says which of those items a worker has already put money behind. A worker that advances batch by batch
-- needs that record to be durable BEFORE the spend, so a crash after the spend and before the settle is
-- resumed (the same batch, the same key) instead of redone. LI-1's five functions and three tables are not
-- touched: this file only adds columns to foundation_intake_runs and three tables of its own.
--
-- The envelope, in one rule. A batch is a set of approved items. At reserve time the database itself
--   * takes the credits, pages, bytes and file count from the stored quote and plan (the caller's numbers
--     are not believed),
--   * refuses an item that was not approved, or that sits in another batch that is not released (one item,
--     one reservation: this is what makes a double spend impossible by construction),
--   * refuses a batch whose credits, added to what the run's reserved and settled batches already hold,
--     exceed approved_maximum_credits (the customer's envelope), and a batch the caller says the account
--     cannot cover,
--   * refuses everything unless the run is 'running' and not paused.
-- Files and bytes cannot exceed the envelope either: each approved item is reservable once, so the sum of
-- all batches never exceeds the approved set.
--
-- Settlement. settle_foundation_intake_batch charges at most what the batch reserved. A reader that reports
-- more credits or more pages than the batch was approved for is recorded (exceeded) and the run is held
-- ('count_exceeds'): the customer cannot lift that hold; the run can be cancelled. This is the settlement
-- rule LI-1 left to this work order (cap at the approved maximum, HOLD on a count above the approved one).
--
-- Pause. A run is paused by pause_reason, not by a new state: the LI-1 state table is unchanged, so a
-- paused run is still 'running' and a cancel or a failure moves it exactly as before. Reasons: customer,
-- allowance, envelope, count_exceeds. control_foundation_intake_run is idempotent by a caller-derived key
-- (ck- plus sha256), kept in its own table, so a redelivered pause after a resume does not pause again.
--
-- Lease. claim_foundation_intake_turn lets one worker at a time advance a run for a short time; it is a
-- courtesy against duplicate work, not a lock the correctness depends on (reserve is idempotent by ordinal
-- and the executor's key is derived from the run and the ordinal).
--
-- Client access: none. RLS on, no policy, no table privilege for any role; service_role reaches the
-- tables only through the security-definer functions below, each scoped by workspace.
begin;

alter table public.foundation_intake_runs
  add column if not exists pause_reason text check (pause_reason is null or pause_reason in ('customer', 'allowance', 'envelope', 'count_exceeds')),
  add column if not exists paused_at timestamptz,
  add column if not exists turn_holder text check (turn_holder is null or pg_catalog.char_length(turn_holder) between 8 and 80),
  add column if not exists turn_until timestamptz;

create table if not exists public.foundation_intake_run_batches (
  run_id uuid not null references public.foundation_intake_runs (run_id) on delete restrict,
  ordinal integer not null check (ordinal >= 1),
  item_ids jsonb not null check (pg_catalog.jsonb_typeof(item_ids) = 'array' and pg_catalog.jsonb_array_length(item_ids) between 1 and 128),
  files integer not null check (files between 1 and 128),
  bytes bigint not null check (bytes >= 0),
  pages integer not null check (pages >= 0),
  credits integer not null check (credits >= 0),
  state text not null check (state in ('reserved', 'settled', 'released')),
  settled_credits integer check (settled_credits is null or settled_credits >= 0),
  settled_pages integer check (settled_pages is null or settled_pages >= 0),
  exceeded boolean not null default false,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  primary key (run_id, ordinal),
  -- A settled batch carries what it was charged, never more than it reserved; no other state carries one.
  check (coalesce(case state
    when 'settled' then settled_credits is not null and settled_pages is not null and settled_credits <= credits
    else settled_credits is null and settled_pages is null and not exceeded end, false))
);

create table if not exists public.foundation_intake_run_controls (
  run_id uuid not null references public.foundation_intake_runs (run_id) on delete restrict,
  control_key text not null check (control_key ~ '^ck-[a-f0-9]{64}$'),
  action text not null check (action in ('pause', 'resume')),
  reason text check (reason is null or reason in ('customer', 'allowance', 'envelope')),
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  primary key (run_id, control_key)
);

alter table public.foundation_intake_run_batches enable row level security;
alter table public.foundation_intake_run_controls enable row level security;
revoke all on public.foundation_intake_run_batches from public, anon, authenticated, service_role;
revoke all on public.foundation_intake_run_controls from public, anon, authenticated, service_role;

create or replace function public.foundation_intake_batch_json(p_batch public.foundation_intake_run_batches)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select pg_catalog.jsonb_build_object(
    'ordinal', p_batch.ordinal, 'item_ids', p_batch.item_ids, 'files', p_batch.files, 'bytes', p_batch.bytes,
    'pages', p_batch.pages, 'credits', p_batch.credits, 'state', p_batch.state,
    'settled_credits', p_batch.settled_credits, 'settled_pages', p_batch.settled_pages, 'exceeded', p_batch.exceeded);
$$;

-- ---------------------------------------------------------------------------------------------
-- reserve: the approval of one batch, recorded before any spend. Idempotent by (run, ordinal).
-- ---------------------------------------------------------------------------------------------
create or replace function public.reserve_foundation_intake_batch(
  p_workspace_key text, p_run_id uuid, p_ordinal integer, p_item_ids jsonb, p_credits_left integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_run public.foundation_intake_runs%rowtype;
  v_batch public.foundation_intake_run_batches%rowtype;
  v_files integer;
  v_known integer;
  v_credits integer;
  v_pages integer;
  v_bytes bigint;
  v_spent bigint;
begin
  if p_workspace_key is null or p_run_id is null or p_ordinal is null or p_ordinal < 1
     or p_item_ids is null or pg_catalog.jsonb_typeof(p_item_ids) <> 'array'
     or pg_catalog.jsonb_array_length(p_item_ids) not between 1 and 128
     or p_credits_left is null or p_credits_left < 0 then
    raise exception 'foundation_intake_run_invalid' using errcode = '22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('foundation_intake_run:' || p_workspace_key, 0));
  select * into v_run from public.foundation_intake_runs
   where run_id = p_run_id and workspace_key = p_workspace_key for update;
  if not found then raise exception 'foundation_intake_run_not_found' using errcode = 'P0002'; end if;

  -- The same ordinal for the same items is the same reservation, whatever state the run is in now.
  select * into v_batch from public.foundation_intake_run_batches where run_id = p_run_id and ordinal = p_ordinal;
  if found then
    if v_batch.item_ids = p_item_ids and v_batch.state <> 'released' then
      return pg_catalog.jsonb_build_object('replayed', true, 'batch', public.foundation_intake_batch_json(v_batch));
    end if;
    raise exception 'foundation_intake_run_batch_conflict' using errcode = '23505';
  end if;

  if v_run.state <> 'running' then raise exception 'foundation_intake_run_not_running' using errcode = 'P0001'; end if;
  if v_run.pause_reason is not null then raise exception 'foundation_intake_run_paused' using errcode = 'P0001'; end if;

  v_files := pg_catalog.jsonb_array_length(p_item_ids);
  if (select pg_catalog.count(distinct chosen.id) from pg_catalog.jsonb_array_elements(p_item_ids) as chosen(id)) <> v_files
     or exists (
       select 1 from pg_catalog.jsonb_array_elements(p_item_ids) as chosen(id)
        where pg_catalog.jsonb_typeof(chosen.id) <> 'string'
           or v_run.approved_item_ids is null
           or not v_run.approved_item_ids @> pg_catalog.jsonb_build_array(chosen.id)) then
    raise exception 'foundation_intake_run_item_not_approved' using errcode = 'P0001';
  end if;
  -- One item, one reservation: an item in any batch that is not released cannot be chosen again.
  if exists (
       select 1 from public.foundation_intake_run_batches other
        where other.run_id = p_run_id and other.state <> 'released'
          and exists (select 1 from pg_catalog.jsonb_array_elements(other.item_ids) as held(id)
                       where p_item_ids @> pg_catalog.jsonb_build_array(held.id))) then
    raise exception 'foundation_intake_run_item_reserved' using errcode = 'P0001';
  end if;

  -- What the batch is worth comes from the stored quote and plan, never from the caller.
  select pg_catalog.count(*), coalesce(pg_catalog.sum((priced.item ->> 'maximumCredits')::integer), 0),
         coalesce(pg_catalog.sum((priced.item ->> 'reservedPages')::integer), 0)
    into v_known, v_credits, v_pages
    from pg_catalog.jsonb_array_elements(v_run.quote -> 'items') as priced(item)
   where p_item_ids @> pg_catalog.jsonb_build_array(priced.item ->> 'id');
  if v_known <> v_files then raise exception 'foundation_intake_run_item_not_approved' using errcode = 'P0001'; end if;
  select coalesce(pg_catalog.sum((planned.file ->> 'bytes')::bigint), 0) into v_bytes
    from pg_catalog.jsonb_array_elements(v_run.plan -> 'files') as planned(file)
   where p_item_ids @> pg_catalog.jsonb_build_array(planned.file ->> 'id');

  -- The customer's envelope: held and charged credits of this run, plus this batch, never above the approved maximum.
  select coalesce(pg_catalog.sum(case state when 'reserved' then credits when 'settled' then settled_credits else 0 end), 0) into v_spent
    from public.foundation_intake_run_batches where run_id = p_run_id;
  if v_spent + v_credits > coalesce(v_run.approved_maximum_credits, 0) then
    raise exception 'foundation_intake_run_envelope_exceeded' using errcode = 'P0001';
  end if;
  if v_credits > p_credits_left then raise exception 'foundation_intake_run_batch_allowance' using errcode = 'P0001'; end if;

  insert into public.foundation_intake_run_batches (run_id, ordinal, item_ids, files, bytes, pages, credits, state)
  values (p_run_id, p_ordinal, p_item_ids, v_files, v_bytes, v_pages, v_credits, 'reserved')
  returning * into v_batch;
  return pg_catalog.jsonb_build_object('replayed', false, 'batch', public.foundation_intake_batch_json(v_batch));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- settle: charge what was observed, at most what was reserved; a count above the approval holds the run.
-- ---------------------------------------------------------------------------------------------
create or replace function public.settle_foundation_intake_batch(
  p_workspace_key text, p_run_id uuid, p_ordinal integer, p_observed_credits integer, p_observed_pages integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_run public.foundation_intake_runs%rowtype;
  v_batch public.foundation_intake_run_batches%rowtype;
  v_exceeded boolean;
begin
  if p_workspace_key is null or p_run_id is null or p_ordinal is null or p_ordinal < 1
     or p_observed_credits is null or p_observed_credits < 0 or p_observed_pages is null or p_observed_pages < 0 then
    raise exception 'foundation_intake_run_invalid' using errcode = '22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('foundation_intake_run:' || p_workspace_key, 0));
  select * into v_run from public.foundation_intake_runs
   where run_id = p_run_id and workspace_key = p_workspace_key for update;
  if not found then raise exception 'foundation_intake_run_not_found' using errcode = 'P0002'; end if;
  select * into v_batch from public.foundation_intake_run_batches where run_id = p_run_id and ordinal = p_ordinal for update;
  if not found then raise exception 'foundation_intake_run_batch_not_found' using errcode = 'P0002'; end if;
  if v_batch.state = 'released' then raise exception 'foundation_intake_run_batch_released' using errcode = 'P0001'; end if;
  if v_batch.state = 'settled' then
    -- The same observation again is the same settlement; another one is not accepted over the first.
    if least(p_observed_credits, v_batch.credits) <> v_batch.settled_credits or p_observed_pages <> v_batch.settled_pages then
      raise exception 'foundation_intake_run_batch_conflict' using errcode = '23505';
    end if;
    return pg_catalog.jsonb_build_object('replayed', true, 'held', v_batch.exceeded, 'batch', public.foundation_intake_batch_json(v_batch));
  end if;

  v_exceeded := p_observed_credits > v_batch.credits or p_observed_pages > v_batch.pages;
  update public.foundation_intake_run_batches
     set state = 'settled', settled_credits = least(p_observed_credits, credits), settled_pages = p_observed_pages,
         exceeded = v_exceeded, updated_at = pg_catalog.clock_timestamp()
   where run_id = p_run_id and ordinal = p_ordinal
   returning * into v_batch;
  if v_exceeded then
    update public.foundation_intake_runs
       set pause_reason = 'count_exceeds', paused_at = coalesce(paused_at, pg_catalog.clock_timestamp()), updated_at = pg_catalog.clock_timestamp()
     where run_id = p_run_id;
  end if;
  return pg_catalog.jsonb_build_object('replayed', false, 'held', v_exceeded, 'batch', public.foundation_intake_batch_json(v_batch));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- release: a batch that failed before it spent. Its items can be chosen again.
-- ---------------------------------------------------------------------------------------------
create or replace function public.release_foundation_intake_batch(p_workspace_key text, p_run_id uuid, p_ordinal integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_batch public.foundation_intake_run_batches%rowtype;
begin
  if p_workspace_key is null or p_run_id is null or p_ordinal is null or p_ordinal < 1 then
    raise exception 'foundation_intake_run_invalid' using errcode = '22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('foundation_intake_run:' || p_workspace_key, 0));
  perform 1 from public.foundation_intake_runs where run_id = p_run_id and workspace_key = p_workspace_key for update;
  if not found then raise exception 'foundation_intake_run_not_found' using errcode = 'P0002'; end if;
  select * into v_batch from public.foundation_intake_run_batches where run_id = p_run_id and ordinal = p_ordinal for update;
  if not found then raise exception 'foundation_intake_run_batch_not_found' using errcode = 'P0002'; end if;
  if v_batch.state = 'settled' then raise exception 'foundation_intake_run_batch_settled' using errcode = 'P0001'; end if;
  if v_batch.state = 'released' then
    return pg_catalog.jsonb_build_object('replayed', true, 'batch', public.foundation_intake_batch_json(v_batch));
  end if;
  update public.foundation_intake_run_batches set state = 'released', updated_at = pg_catalog.clock_timestamp()
   where run_id = p_run_id and ordinal = p_ordinal returning * into v_batch;
  return pg_catalog.jsonb_build_object('replayed', false, 'batch', public.foundation_intake_batch_json(v_batch));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- control: pause and resume, idempotent by a caller-derived key.
-- ---------------------------------------------------------------------------------------------
create or replace function public.control_foundation_intake_run(
  p_workspace_key text, p_run_id uuid, p_key text, p_action text, p_reason text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_run public.foundation_intake_runs%rowtype;
  v_control public.foundation_intake_run_controls%rowtype;
begin
  if p_workspace_key is null or p_run_id is null or p_key is null or p_key !~ '^ck-[a-f0-9]{64}$'
     or p_action is null or p_action not in ('pause', 'resume')
     or (p_action = 'pause' and (p_reason is null or p_reason not in ('customer', 'allowance', 'envelope')))
     or (p_action = 'resume' and p_reason is not null) then
    raise exception 'foundation_intake_run_invalid' using errcode = '22023';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('foundation_intake_run:' || p_workspace_key, 0));
  select * into v_run from public.foundation_intake_runs
   where run_id = p_run_id and workspace_key = p_workspace_key for update;
  if not found then raise exception 'foundation_intake_run_not_found' using errcode = 'P0002'; end if;

  select * into v_control from public.foundation_intake_run_controls where run_id = p_run_id and control_key = p_key;
  if found then
    if v_control.action = p_action then
      return pg_catalog.jsonb_build_object('replayed', true, 'pause_reason', v_run.pause_reason);
    end if;
    raise exception 'foundation_intake_run_key_conflict' using errcode = '23505';
  end if;

  if v_run.state <> 'running' then raise exception 'foundation_intake_run_not_running' using errcode = 'P0001'; end if;
  if p_action = 'pause' then
    -- The first reason stands: a customer's pause never overwrites a hold.
    if v_run.pause_reason is null then
      update public.foundation_intake_runs
         set pause_reason = p_reason, paused_at = pg_catalog.clock_timestamp(), updated_at = pg_catalog.clock_timestamp()
       where run_id = p_run_id returning * into v_run;
    end if;
  else
    if v_run.pause_reason is null then raise exception 'foundation_intake_run_not_paused' using errcode = 'P0001'; end if;
    if v_run.pause_reason = 'count_exceeds' then raise exception 'foundation_intake_run_hold' using errcode = 'P0001'; end if;
    update public.foundation_intake_runs
       set pause_reason = null, paused_at = null, updated_at = pg_catalog.clock_timestamp()
     where run_id = p_run_id returning * into v_run;
  end if;
  insert into public.foundation_intake_run_controls (run_id, control_key, action, reason) values (p_run_id, p_key, p_action, p_reason);
  return pg_catalog.jsonb_build_object('replayed', false, 'pause_reason', v_run.pause_reason);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- lease: one worker at a time advances a run for a short while. ttl 0 gives it up.
-- ---------------------------------------------------------------------------------------------
create or replace function public.claim_foundation_intake_turn(
  p_workspace_key text, p_run_id uuid, p_holder text, p_ttl_seconds integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_run public.foundation_intake_runs%rowtype;
  v_now timestamptz := pg_catalog.clock_timestamp();
begin
  if p_workspace_key is null or p_run_id is null or p_holder is null or pg_catalog.char_length(p_holder) not between 8 and 80
     or p_ttl_seconds is null or p_ttl_seconds not between 0 and 600 then
    raise exception 'foundation_intake_run_invalid' using errcode = '22023';
  end if;
  select * into v_run from public.foundation_intake_runs
   where run_id = p_run_id and workspace_key = p_workspace_key for update;
  if not found then raise exception 'foundation_intake_run_not_found' using errcode = 'P0002'; end if;
  if v_run.turn_until is not null and v_run.turn_until > v_now and v_run.turn_holder is distinct from p_holder then
    return pg_catalog.jsonb_build_object('granted', false);
  end if;
  update public.foundation_intake_runs
     set turn_holder = case when p_ttl_seconds = 0 then null else p_holder end,
         turn_until = case when p_ttl_seconds = 0 then null else v_now + pg_catalog.make_interval(secs => p_ttl_seconds) end
   where run_id = p_run_id;
  return pg_catalog.jsonb_build_object('granted', true);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- progress: what the run has done, as rows. Not locked: a read.
-- ---------------------------------------------------------------------------------------------
create or replace function public.read_foundation_intake_run_progress(p_workspace_key text, p_run_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_run public.foundation_intake_runs%rowtype;
begin
  if p_workspace_key is null or p_run_id is null then
    raise exception 'foundation_intake_run_invalid' using errcode = '22023';
  end if;
  select * into v_run from public.foundation_intake_runs where run_id = p_run_id and workspace_key = p_workspace_key;
  if not found then return null; end if;
  return pg_catalog.jsonb_build_object(
    'pause_reason', v_run.pause_reason,
    'control_count', (select pg_catalog.count(*) from public.foundation_intake_run_controls where run_id = p_run_id),
    'batches', coalesce((select pg_catalog.jsonb_agg(public.foundation_intake_batch_json(b) order by b.ordinal)
                           from public.foundation_intake_run_batches b where b.run_id = p_run_id), '[]'::jsonb));
end;
$$;

revoke all on function public.foundation_intake_batch_json(public.foundation_intake_run_batches) from public, anon, authenticated;
revoke all on function public.reserve_foundation_intake_batch(text, uuid, integer, jsonb, integer) from public, anon, authenticated;
revoke all on function public.settle_foundation_intake_batch(text, uuid, integer, integer, integer) from public, anon, authenticated;
revoke all on function public.release_foundation_intake_batch(text, uuid, integer) from public, anon, authenticated;
revoke all on function public.control_foundation_intake_run(text, uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.claim_foundation_intake_turn(text, uuid, text, integer) from public, anon, authenticated;
revoke all on function public.read_foundation_intake_run_progress(text, uuid) from public, anon, authenticated;
grant execute on function public.reserve_foundation_intake_batch(text, uuid, integer, jsonb, integer) to service_role;
grant execute on function public.settle_foundation_intake_batch(text, uuid, integer, integer, integer) to service_role;
grant execute on function public.release_foundation_intake_batch(text, uuid, integer) to service_role;
grant execute on function public.control_foundation_intake_run(text, uuid, text, text, text) to service_role;
grant execute on function public.claim_foundation_intake_turn(text, uuid, text, integer) to service_role;
grant execute on function public.read_foundation_intake_run_progress(text, uuid) to service_role;

commit;
