-- WO-LI-1 (large intake, phase 1): the durable "large intake run" skeleton. Behind flags that are OFF.
--
-- DRAFT. Not applied by its author; the hosted DB rehearsal (supabase/tests/large_intake_runs.sql is the
-- proof) is the first run of it anywhere. Version 20261130013000 is fixed by the rehearsal workflow: the
-- native World prerequisite requires the highest migration version to be 20261130022445 and no version
-- later than the runner clock, so a lane migration sits below it (taken: 000000, 010000, 011000,
-- 011100, 012000). Rollback: supabase/drafts/rollback-20261130013000-large-intake-runs.sql.
--
-- The whole of WO-LI-1 works without this file: the store fails closed with LARGE_INTAKE_STORE_UNAVAILABLE
-- when the functions are absent, and every route is behind a default-OFF flag. Dropping this one file and
-- supabase/tests/large_intake_runs.sql defers the durable skeleton without touching anything else
-- except run-state.test.ts, which reads this file.
--
-- What a row is: one run of a large intake. It holds the plan the server made (page counts with their
-- basis), the quote it priced from that plan (credits at the quote's own rates), and a state. Nothing
-- here writes the billing ledger, touches an admission row or moves a byte: this is the checkpoint a
-- later splitter and corpus runner attach to, and until then the only things that write it are three
-- flag-gated routes (TAVONEL_LARGE_INTAKE_PLAN_ENABLED, default OFF).
--
-- Credits are not reserved here, but approvals are counted against each other. The credits a caller
-- reads before approving are one balance, and two runs approved against it would each look affordable
-- and together not be. approve_foundation_intake_run therefore takes a per-workspace advisory lock and
-- refuses an approval whose maximum, added to what the workspace's other unfinished runs (approved,
-- splitting, running, failed_operational) were approved for, exceeds the credits it was told are left.
-- The count is conservative: a run part-way through has already spent some of what it still counts
-- for, and it releases the whole when it reaches done, failed_semantic or cancelled. The per-batch
-- reservation of the existing flow stays the only thing that spends.
--
-- Volume. create_foundation_intake_run refuses a NEW run past the caller's open-run cap and daily cap
-- (a quote older than 15 minutes is not open), and consume_foundation_intake_rate meters plan and
-- run-create calls per workspace per minute, the pattern of consume_foundation_api_rate_limit (0012)
-- for callers that have no API key. The limits themselves are constants in
-- nextjs/lib/large-intake/service.ts, passed in, uncalibrated.
--
-- States (the same table is in nextjs/lib/large-intake/run-state.ts; run-state.test.ts reads THIS file and
-- fails when they differ):
--   planned -> quoted -> approved -> splitting -> running -> done
--   failed_operational (retryable: -> approved)   failed_semantic (terminal)   cancelled (terminal)
--
-- Idempotence. Every transition carries a receipt key, 'tk-' || sha256(run_id | target | discriminator),
-- derived by the caller. The receipt table is keyed (run_id, receipt_key): the same key with the same
-- target replays the first result and changes nothing; the same key with another target is refused. A
-- redelivered request therefore never moves a run twice. Terminal states have no outgoing row in the
-- transition table, so terminal is terminal.
--
-- Fail closed. Approval is its own function and the only way into 'approved' from 'quoted': it checks
-- the digest of the quote it stored, the pricing fingerprint, that the quote is younger than 15 minutes
-- on THIS server's clock, that every chosen item was covered by the quote, that the credits it was told
-- add up to the quote's own maximums, and that they fit the credits the caller says are left. It never
-- raises an allowance and there is no overage path.
--
-- Client access: none. RLS enabled with no policy and no table privilege for any role; service_role
-- reaches the tables only through the security-definer functions below, each scoped by workspace.
-- No customer-chosen name is stored: a plan item carries a neutral file-NNN.ext and a salted hash of
-- the real name (CN-00 PlanItemName.quoteName), and a run is not a copy of anyone's document. No
-- foreign key leaves this file: the tables reference each other only.
--
-- Create-once for the tables; every function is create or replace and every grant is idempotent, so a
-- second application is a no-op.
begin;

create table if not exists public.foundation_intake_runs (
  run_id uuid primary key,
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  user_id uuid not null,
  state text not null check (state in
    ('planned', 'quoted', 'approved', 'splitting', 'running', 'done', 'failed_operational', 'failed_semantic', 'cancelled')),
  version integer not null default 1 check (version >= 1),
  failure_class text check (failure_class is null or failure_class in ('operational', 'semantic')),
  failure_code text check (failure_code is null or failure_code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  plan_digest text not null check (plan_digest ~ '^sha256:[a-f0-9]{64}$'),
  quote_digest text not null check (quote_digest ~ '^sha256:[a-f0-9]{64}$'),
  price_fingerprint text not null check (char_length(price_fingerprint) between 1 and 200),
  plan jsonb not null check (pg_catalog.jsonb_typeof(plan) = 'object' and pg_catalog.octet_length(plan::text) <= 1048576),
  quote jsonb not null check (pg_catalog.jsonb_typeof(quote) = 'object' and pg_catalog.octet_length(quote::text) <= 1048576),
  quote_issued_at timestamptz not null default clock_timestamp(),
  approved_item_ids jsonb check (approved_item_ids is null or pg_catalog.jsonb_typeof(approved_item_ids) = 'array'),
  approved_maximum_credits integer check (approved_maximum_credits is null or approved_maximum_credits >= 0),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  -- A failure state names its class and a code; every other state carries neither. Wrapped in
  -- coalesce: a check that evaluates to null passes in PostgreSQL.
  check (coalesce(case state
    when 'failed_operational' then failure_class = 'operational' and failure_code is not null
    when 'failed_semantic' then failure_class = 'semantic' and failure_code is not null
    else failure_class is null and failure_code is null end, false)),
  -- The approved set and the credits it was approved for come together, and not before approval.
  check ((approved_item_ids is null) = (approved_maximum_credits is null)),
  check (state not in ('planned', 'quoted') or approved_item_ids is null)
);

create index if not exists foundation_intake_runs_workspace_idx
  on public.foundation_intake_runs (workspace_key, created_at);

create table if not exists public.foundation_intake_run_events (
  run_id uuid not null references public.foundation_intake_runs (run_id) on delete restrict,
  receipt_key text not null check (receipt_key ~ '^tk-[a-f0-9]{64}$'),
  from_state text check (from_state is null or from_state in
    ('planned', 'quoted', 'approved', 'splitting', 'running', 'done', 'failed_operational', 'failed_semantic', 'cancelled')),
  to_state text not null check (to_state in
    ('planned', 'quoted', 'approved', 'splitting', 'running', 'done', 'failed_operational', 'failed_semantic', 'cancelled')),
  code text check (code is null or code ~ '^[A-Z][A-Z0-9_]{2,63}$'),
  version integer not null check (version >= 1),
  created_at timestamptz not null default clock_timestamp(),
  primary key (run_id, receipt_key),
  unique (run_id, version)
);

create table if not exists public.foundation_intake_rate_windows (
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  action text not null check (action in ('plan', 'run_create')),
  window_started_at timestamptz not null,
  request_count integer not null check (request_count >= 1),
  primary key (workspace_key, action, window_started_at)
);

alter table public.foundation_intake_runs enable row level security;
alter table public.foundation_intake_run_events enable row level security;
alter table public.foundation_intake_rate_windows enable row level security;
revoke all on public.foundation_intake_runs from public, anon, authenticated, service_role;
revoke all on public.foundation_intake_run_events from public, anon, authenticated, service_role;
revoke all on public.foundation_intake_rate_windows from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------------------------------------
-- The transition table. One pair per line: run-state.test.ts parses these lines.
-- ---------------------------------------------------------------------------------------------
create or replace function public.foundation_intake_run_transition_allowed(p_from text, p_to text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select exists (
    select 1 from (values
      ('planned', 'quoted'),
      ('planned', 'failed_semantic'),
      ('planned', 'cancelled'),
      ('quoted', 'approved'),
      ('quoted', 'failed_semantic'),
      ('quoted', 'cancelled'),
      ('approved', 'splitting'),
      ('approved', 'running'),
      ('approved', 'failed_operational'),
      ('approved', 'failed_semantic'),
      ('approved', 'cancelled'),
      ('splitting', 'running'),
      ('splitting', 'failed_operational'),
      ('splitting', 'failed_semantic'),
      ('splitting', 'cancelled'),
      ('running', 'done'),
      ('running', 'failed_operational'),
      ('running', 'failed_semantic'),
      ('running', 'cancelled'),
      ('failed_operational', 'approved'),
      ('failed_operational', 'cancelled')
    ) as t(from_state, to_state)
    where t.from_state = p_from and t.to_state = p_to);
$$;

create or replace function public.foundation_intake_run_json(p_run public.foundation_intake_runs)
returns jsonb
language sql
stable
set search_path = ''
as $$
  select pg_catalog.jsonb_build_object(
    'run_id', p_run.run_id, 'workspace_key', p_run.workspace_key, 'user_id', p_run.user_id,
    'state', p_run.state, 'version', p_run.version,
    'failure_class', p_run.failure_class, 'failure_code', p_run.failure_code,
    'plan_digest', p_run.plan_digest, 'quote_digest', p_run.quote_digest, 'price_fingerprint', p_run.price_fingerprint,
    'plan', p_run.plan, 'quote', p_run.quote,
    'quote_issued_at_ms', pg_catalog.floor(pg_catalog.date_part('epoch', p_run.quote_issued_at) * 1000),
    'approved_item_ids', p_run.approved_item_ids, 'approved_maximum_credits', p_run.approved_maximum_credits,
    'created_at', p_run.created_at, 'updated_at', p_run.updated_at);
$$;

-- The receipt key both sides derive: tk- plus sha256(run_id | target | discriminator).
create or replace function public.foundation_intake_run_receipt_key(p_run_id uuid, p_to text, p_discriminator text)
returns text
language sql
immutable
set search_path = ''
as $$
  select 'tk-' || pg_catalog.encode(
    pg_catalog.sha256(pg_catalog.convert_to(p_run_id::text || '|' || p_to || '|' || p_discriminator, 'UTF8')), 'hex');
$$;

-- ---------------------------------------------------------------------------------------------
-- rate: one call counted in the workspace's current minute. Not a run, and not a ledger entry.
-- ---------------------------------------------------------------------------------------------
create or replace function public.consume_foundation_intake_rate(p_workspace_key text, p_action text, p_limit integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_window timestamptz := pg_catalog.date_trunc('minute', v_now);
  v_count integer;
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$'
     or p_action is null or p_action not in ('plan', 'run_create')
     or p_limit is null or p_limit not between 1 and 1000 then
    raise exception 'foundation_intake_run_invalid' using errcode = '22023';
  end if;
  delete from public.foundation_intake_rate_windows
   where workspace_key = p_workspace_key and window_started_at < v_window - interval '1 day';
  insert into public.foundation_intake_rate_windows (workspace_key, action, window_started_at, request_count)
  values (p_workspace_key, p_action, v_window, 1)
  on conflict (workspace_key, action, window_started_at) do update
    set request_count = public.foundation_intake_rate_windows.request_count + 1
    where public.foundation_intake_rate_windows.request_count < p_limit
  returning request_count into v_count;
  return pg_catalog.jsonb_build_object(
    'allowed', v_count is not null,
    'retry_after_seconds', pg_catalog.ceil(pg_catalog.date_part('epoch', v_window + interval '1 minute' - v_now))::integer);
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- create: planned -> quoted in one transaction, idempotent on run_id.
-- ---------------------------------------------------------------------------------------------
create or replace function public.create_foundation_intake_run(
  p_workspace_key text, p_user_id uuid, p_run_id uuid, p_plan jsonb, p_quote jsonb,
  p_plan_digest text, p_quote_digest text, p_price_fingerprint text,
  p_max_open_runs integer default 5, p_max_runs_per_day integer default 50)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_run public.foundation_intake_runs%rowtype;
  v_inserted integer;
  v_open bigint;
  v_day bigint;
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$'
     or p_user_id is null or p_run_id is null
     or p_plan is null or p_quote is null
     or p_plan_digest is null or p_plan_digest !~ '^sha256:[a-f0-9]{64}$'
     or p_quote_digest is null or p_quote_digest !~ '^sha256:[a-f0-9]{64}$'
     or p_price_fingerprint is null or pg_catalog.char_length(p_price_fingerprint) not between 1 and 200
     or p_max_open_runs is null or p_max_open_runs not between 1 and 100
     or p_max_runs_per_day is null or p_max_runs_per_day not between 1 and 1000 then
    raise exception 'foundation_intake_run_invalid' using errcode = '22023';
  end if;

  -- A retry of a run that exists is answered before any cap is looked at: the caps are about NEW runs.
  perform 1 from public.foundation_intake_runs where run_id = p_run_id;
  if not found then
    -- One creator per workspace at a time, so two creates cannot both pass a cap the first one fills.
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('foundation_intake_run:' || p_workspace_key, 0));
    select pg_catalog.count(*) into v_open from public.foundation_intake_runs
     where workspace_key = p_workspace_key
       and (state in ('approved', 'splitting', 'running', 'failed_operational')
            or (state in ('planned', 'quoted') and quote_issued_at > pg_catalog.clock_timestamp() - interval '15 minutes'));
    if v_open >= p_max_open_runs then raise exception 'foundation_intake_run_open_cap' using errcode = 'P0001'; end if;
    select pg_catalog.count(*) into v_day from public.foundation_intake_runs
     where workspace_key = p_workspace_key and created_at > pg_catalog.clock_timestamp() - interval '1 day';
    if v_day >= p_max_runs_per_day then raise exception 'foundation_intake_run_daily_cap' using errcode = 'P0001'; end if;
  end if;

  insert into public.foundation_intake_runs (run_id, workspace_key, user_id, state, version, plan_digest, quote_digest,
    price_fingerprint, plan, quote)
  values (p_run_id, p_workspace_key, p_user_id, 'planned', 1, p_plan_digest, p_quote_digest, p_price_fingerprint, p_plan, p_quote)
  on conflict (run_id) do nothing;
  get diagnostics v_inserted = row_count;

  select * into v_run from public.foundation_intake_runs where run_id = p_run_id for update;
  -- A retry reaches the same run. The same id under another workspace, user or digest is somebody
  -- else's run or a different request, and is refused rather than returned.
  if v_run.workspace_key <> p_workspace_key or v_run.user_id <> p_user_id
     or v_run.plan_digest <> p_plan_digest or v_run.quote_digest <> p_quote_digest then
    raise exception 'foundation_intake_run_conflict' using errcode = '23505';
  end if;

  if v_inserted = 1 then
    insert into public.foundation_intake_run_events (run_id, receipt_key, from_state, to_state, version)
    values (p_run_id, public.foundation_intake_run_receipt_key(p_run_id, 'planned', 'create'), null, 'planned', 1);
    update public.foundation_intake_runs
       set state = 'quoted', version = 2, updated_at = pg_catalog.clock_timestamp()
     where run_id = p_run_id
     returning * into v_run;
    insert into public.foundation_intake_run_events (run_id, receipt_key, from_state, to_state, version)
    values (p_run_id, public.foundation_intake_run_receipt_key(p_run_id, 'quoted', 'create'), 'planned', 'quoted', 2);
  end if;
  return pg_catalog.jsonb_build_object('created', v_inserted = 1, 'run', public.foundation_intake_run_json(v_run));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- approve: quoted -> approved, the only way in.
-- ---------------------------------------------------------------------------------------------
create or replace function public.approve_foundation_intake_run(
  p_workspace_key text, p_run_id uuid, p_key text, p_quote_digest text, p_price_fingerprint text,
  p_item_ids jsonb, p_maximum_credits integer, p_credits_left integer)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_run public.foundation_intake_runs%rowtype;
  v_event public.foundation_intake_run_events%rowtype;
  v_expected integer;
  v_committed bigint;
begin
  if p_workspace_key is null or p_run_id is null or p_key is null or p_key !~ '^tk-[a-f0-9]{64}$'
     or p_quote_digest is null or p_price_fingerprint is null
     or p_item_ids is null or pg_catalog.jsonb_typeof(p_item_ids) <> 'array' or pg_catalog.jsonb_array_length(p_item_ids) < 1
     or p_maximum_credits is null or p_maximum_credits < 0 or p_credits_left is null or p_credits_left < 0 then
    raise exception 'foundation_intake_run_invalid' using errcode = '22023';
  end if;
  -- Approvals of one workspace go one at a time: the advisory lock first, then the run's row, in that
  -- order everywhere, and held to the end of this transaction, so the sum below cannot be stale.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('foundation_intake_run:' || p_workspace_key, 0));
  select * into v_run from public.foundation_intake_runs
   where run_id = p_run_id and workspace_key = p_workspace_key for update;
  if not found then raise exception 'foundation_intake_run_not_found' using errcode = 'P0002'; end if;

  select * into v_event from public.foundation_intake_run_events where run_id = p_run_id and receipt_key = p_key;
  if found then
    if v_event.to_state = 'approved' then
      return pg_catalog.jsonb_build_object('replayed', true, 'run', public.foundation_intake_run_json(v_run));
    end if;
    raise exception 'foundation_intake_run_key_conflict' using errcode = '23505';
  end if;

  if v_run.state <> 'quoted' then raise exception 'foundation_intake_run_transition_refused' using errcode = 'P0001'; end if;
  if v_run.quote_digest <> p_quote_digest then raise exception 'foundation_intake_run_digest_mismatch' using errcode = 'P0001'; end if;
  if v_run.price_fingerprint <> p_price_fingerprint then raise exception 'foundation_intake_run_quote_stale' using errcode = 'P0001'; end if;
  -- The server's clock, from the moment the quote was stored. 15 minutes: LARGE_QUOTE_TTL_MS in quote.ts.
  if pg_catalog.clock_timestamp() >= v_run.quote_issued_at + interval '15 minutes' then
    raise exception 'foundation_intake_run_quote_stale' using errcode = 'P0001';
  end if;
  -- Every chosen id must be one the quote covered, once each; the credits must be the quote's own.
  if exists (
       select 1 from pg_catalog.jsonb_array_elements(p_item_ids) as chosen(id)
        where pg_catalog.jsonb_typeof(chosen.id) <> 'string'
           or not (v_run.quote -> 'fit' -> 'coveredIds') @> pg_catalog.jsonb_build_array(chosen.id))
     or (select pg_catalog.count(distinct chosen.id) from pg_catalog.jsonb_array_elements(p_item_ids) as chosen(id))
        <> pg_catalog.jsonb_array_length(p_item_ids) then
    raise exception 'foundation_intake_run_item_not_covered' using errcode = 'P0001';
  end if;
  select coalesce(pg_catalog.sum((item ->> 'maximumCredits')::integer), 0) into v_expected
    from pg_catalog.jsonb_array_elements(v_run.quote -> 'items') as item
   where p_item_ids @> pg_catalog.jsonb_build_array(item ->> 'id');
  if v_expected <> p_maximum_credits then raise exception 'foundation_intake_run_credits_mismatch' using errcode = 'P0001'; end if;
  if p_maximum_credits > p_credits_left then raise exception 'foundation_intake_run_allowance_exceeded' using errcode = 'P0001'; end if;
  -- What the workspace's other unfinished runs were approved for is not available a second time.
  select coalesce(pg_catalog.sum(approved_maximum_credits), 0) into v_committed
    from public.foundation_intake_runs
   where workspace_key = p_workspace_key and run_id <> p_run_id
     and state in ('approved', 'splitting', 'running', 'failed_operational');
  if p_maximum_credits + v_committed > p_credits_left then
    raise exception 'foundation_intake_run_allowance_committed' using errcode = 'P0001';
  end if;

  update public.foundation_intake_runs
     set state = 'approved', version = version + 1, approved_item_ids = p_item_ids,
         approved_maximum_credits = p_maximum_credits, updated_at = pg_catalog.clock_timestamp()
   where run_id = p_run_id
   returning * into v_run;
  insert into public.foundation_intake_run_events (run_id, receipt_key, from_state, to_state, version)
  values (p_run_id, p_key, 'quoted', 'approved', v_run.version);
  return pg_catalog.jsonb_build_object('replayed', false, 'run', public.foundation_intake_run_json(v_run));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- transition: every other move. Approval has its own function.
-- ---------------------------------------------------------------------------------------------
create or replace function public.transition_foundation_intake_run(
  p_workspace_key text, p_run_id uuid, p_key text, p_to text, p_code text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_run public.foundation_intake_runs%rowtype;
  v_event public.foundation_intake_run_events%rowtype;
  v_class text;
  v_from text;
begin
  if p_workspace_key is null or p_run_id is null or p_key is null or p_key !~ '^tk-[a-f0-9]{64}$'
     or p_to is null or p_to not in ('splitting', 'running', 'done', 'failed_operational', 'failed_semantic', 'cancelled', 'approved') then
    raise exception 'foundation_intake_run_invalid' using errcode = '22023';
  end if;
  v_class := case p_to when 'failed_operational' then 'operational' when 'failed_semantic' then 'semantic' else null end;
  if v_class is not null and (p_code is null or p_code !~ '^[A-Z][A-Z0-9_]{2,63}$') then
    raise exception 'foundation_intake_run_failure_code_required' using errcode = '22023';
  end if;
  if v_class is null and p_code is not null then
    raise exception 'foundation_intake_run_failure_code_not_allowed' using errcode = '22023';
  end if;

  select * into v_run from public.foundation_intake_runs
   where run_id = p_run_id and workspace_key = p_workspace_key for update;
  if not found then raise exception 'foundation_intake_run_not_found' using errcode = 'P0002'; end if;

  select * into v_event from public.foundation_intake_run_events where run_id = p_run_id and receipt_key = p_key;
  if found then
    if v_event.to_state = p_to then
      return pg_catalog.jsonb_build_object('replayed', true, 'run', public.foundation_intake_run_json(v_run));
    end if;
    raise exception 'foundation_intake_run_key_conflict' using errcode = '23505';
  end if;

  -- 'approved' from 'quoted' is approve_foundation_intake_run's alone; from failed_operational it is a retry.
  if p_to = 'approved' and v_run.state = 'quoted' then
    raise exception 'foundation_intake_run_approval_required' using errcode = 'P0001';
  end if;
  if not public.foundation_intake_run_transition_allowed(v_run.state, p_to) then
    raise exception 'foundation_intake_run_transition_refused' using errcode = 'P0001';
  end if;

  v_from := v_run.state;
  update public.foundation_intake_runs
     set state = p_to, version = version + 1, failure_class = v_class, failure_code = case when v_class is null then null else p_code end,
         updated_at = pg_catalog.clock_timestamp()
   where run_id = p_run_id
   returning * into v_run;
  insert into public.foundation_intake_run_events (run_id, receipt_key, from_state, to_state, code, version)
  values (p_run_id, p_key, v_from, p_to, p_code, v_run.version);
  return pg_catalog.jsonb_build_object('replayed', false, 'run', public.foundation_intake_run_json(v_run));
end;
$$;

-- ---------------------------------------------------------------------------------------------
-- read: one run, scoped by workspace. A run of another workspace is not found, never returned.
-- ---------------------------------------------------------------------------------------------
create or replace function public.read_foundation_intake_run(p_workspace_key text, p_run_id uuid)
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
  return public.foundation_intake_run_json(v_run);
end;
$$;

revoke all on function public.foundation_intake_run_transition_allowed(text, text) from public, anon, authenticated;
revoke all on function public.foundation_intake_run_json(public.foundation_intake_runs) from public, anon, authenticated;
revoke all on function public.foundation_intake_run_receipt_key(uuid, text, text) from public, anon, authenticated;
revoke all on function public.consume_foundation_intake_rate(text, text, integer) from public, anon, authenticated;
revoke all on function public.create_foundation_intake_run(text, uuid, uuid, jsonb, jsonb, text, text, text, integer, integer) from public, anon, authenticated;
revoke all on function public.approve_foundation_intake_run(text, uuid, text, text, text, jsonb, integer, integer) from public, anon, authenticated;
revoke all on function public.transition_foundation_intake_run(text, uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.read_foundation_intake_run(text, uuid) from public, anon, authenticated;
grant execute on function public.consume_foundation_intake_rate(text, text, integer) to service_role;
grant execute on function public.create_foundation_intake_run(text, uuid, uuid, jsonb, jsonb, text, text, text, integer, integer) to service_role;
grant execute on function public.approve_foundation_intake_run(text, uuid, text, text, text, jsonb, integer, integer) to service_role;
grant execute on function public.transition_foundation_intake_run(text, uuid, text, text, text) to service_role;
grant execute on function public.read_foundation_intake_run(text, uuid) to service_role;

commit;
