-- Jev gate control plane (A1 wiring prep, 2026-12-13). FILE ONLY in this
-- commit: not applied. Apply order at landing: this migration first, then the
-- OCR worker shadow build, then the foundation caller (design:
-- tavonel-jev-product-core-wiring-prep-2026-12-13.md). Renumber the timestamp
-- at landing if another migration lands first.
--
-- Foundation Next.js owns flag/allowlist/cap/records; the OCR worker only
-- returns gateReceipts and holds no DB credential. Everything here defaults
-- OFF: the config row is mode 'off' with cap 0, the allowlist is empty, and
-- cap 0 refuses every reservation (fail-closed, same posture as the compiler
-- original e1e8199d external_spend_cap.py, whose reserve/settle/release/
-- expire logic this reimplements for Supabase: micro-USD integers,
-- operation_key idempotency, tenant+provider+window scope serialized with an
-- advisory lock, committed = reserved sum + settled sum).
--
-- Security posture matches 20261212140000: RLS on, no grants to
-- public/anon/authenticated, security-definer RPCs with an empty search_path
-- granted to service_role only. The app reads config/allowlist/ledger/
-- receipts through PostgREST as service_role (select only); every write goes
-- through an RPC so state transitions stay single-writer. Receipts carry ids,
-- digests, probabilities and reason codes only -- no document text, no image
-- bytes, no region content (TDIL decision receipt, authority ROUTING_ONLY,
-- promotion_authority pinned false).
begin;

-- Singleton gate configuration. One row, id = 1, seeded OFF with cap 0.
create table public.foundation_jev_gate_config (
  id smallint primary key check (id = 1),
  mode text not null default 'off' check (mode in ('off', 'shadow', 'canary')),
  daily_cap_micro bigint not null default 0 check (daily_cap_micro >= 0),
  max_pages_per_document integer not null default 0
    check (max_pages_per_document between 0 and 100000),
  updated_by text check (updated_by is null or char_length(updated_by) between 1 and 200),
  updated_at timestamptz not null default now()
);
insert into public.foundation_jev_gate_config (id) values (1);

-- Per-workspace allowlist. A workspace with no row, or enabled = false, never
-- receives a gate context. cap_micro_override null means the config cap.
create table public.foundation_jev_gate_allowlist (
  workspace_key text primary key check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  enabled boolean not null default false,
  cap_micro_override bigint check (cap_micro_override is null or cap_micro_override >= 0),
  note text check (note is null or char_length(note) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- External-spend cap ledger (jev + Mistral). Rows are never deleted; a
-- settled row is money already spent.
create table public.foundation_jev_cap_ledger (
  id uuid primary key default gen_random_uuid(),
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  provider text not null check (provider in ('jev', 'mistral')),
  operation_key text not null check (char_length(operation_key) between 1 and 200),
  status text not null default 'reserved'
    check (status in ('reserved', 'settled', 'released', 'expired')),
  reserved_micro bigint not null check (reserved_micro > 0),
  settled_micro bigint check (settled_micro is null or settled_micro >= 0),
  cap_micro bigint not null check (cap_micro >= 0),
  window_start timestamptz not null,
  window_end timestamptz not null check (window_end > window_start),
  expires_at timestamptz not null check (expires_at > window_start),
  response_sha256 text check (response_sha256 is null or response_sha256 ~ '^[a-f0-9]{64}$'),
  served_model text check (served_model is null or char_length(served_model) between 1 and 120),
  metadata jsonb not null default '{}'::jsonb check (jsonb_typeof(metadata) = 'object'),
  settled_at timestamptz,
  released_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check ((status = 'settled') = (settled_micro is not null)),
  unique (workspace_key, operation_key)
);
create index foundation_jev_cap_ledger_window_idx
  on public.foundation_jev_cap_ledger (workspace_key, provider, window_start, window_end, status);
create index foundation_jev_cap_ledger_expiry_idx
  on public.foundation_jev_cap_ledger (expires_at) where status = 'reserved';

-- TDIL decision receipts, one row per judged page. Idempotent on
-- (workspace_key, operation_key, page_index0): a redelivered OCR result
-- writes nothing twice. Worker fields (jev_gate.py _base_receipt) are
-- carried in the receipt_schema..answers columns; the control plane maps
-- the worker's camelCase receipt onto this row and supplies the tenant
-- identity the worker never sees. Batch spend/tokens repeat on every
-- page of a provider batch in batch_*; input_tokens / spend_micro hold
-- the batch totals on the first page of each batch only, so SUM over
-- rows is true spend -- never SUM batch_spend_micro.
create table public.foundation_jev_gate_receipts (
  decision_id uuid primary key default gen_random_uuid(),
  workspace_key text not null check (workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  document_id text not null check (char_length(document_id) between 1 and 200),
  version_key text check (version_key is null or char_length(version_key) between 1 and 200),
  operation_key text not null check (char_length(operation_key) between 1 and 200),
  page_index0 integer not null check (page_index0 between 0 and 99999),
  stage text not null check (stage ~ '^[a-z0-9_]{1,64}$'),
  mode text not null check (mode in ('shadow', 'canary')),
  verdict text check (verdict is null or char_length(verdict) between 1 and 64),
  top1_probability numeric check (top1_probability is null or top1_probability between 0 and 1),
  margin numeric check (margin is null or margin between 0 and 1),
  recommended_action text check (recommended_action is null or char_length(recommended_action) between 1 and 64),
  executed_action text check (executed_action is null or char_length(executed_action) between 1 and 64),
  reason_code text check (reason_code is null or char_length(reason_code) between 1 and 128),
  divergence boolean,
  provider text not null check (provider in ('jev', 'mistral')),
  model_id text check (model_id is null or char_length(model_id) between 1 and 120),
  model_revision text check (model_revision is null or char_length(model_revision) between 1 and 120),
  model_fingerprint text check (model_fingerprint is null or char_length(model_fingerprint) between 1 and 200),
  question_set text check (question_set is null or char_length(question_set) between 1 and 64),
  config_hash text check (config_hash is null or config_hash ~ '^[a-f0-9]{16,64}$'),
  input_render_sha256 text check (input_render_sha256 is null or input_render_sha256 ~ '^[a-f0-9]{64}$'),
  input_state_sha256 text check (input_state_sha256 is null or input_state_sha256 ~ '^[a-f0-9]{64}$'),
  render_profile jsonb check (render_profile is null or jsonb_typeof(render_profile) = 'object'),
  probabilities jsonb check (probabilities is null or jsonb_typeof(probabilities) = 'object'),
  policy_version text check (policy_version is null or char_length(policy_version) between 1 and 64),
  thresholds jsonb check (thresholds is null or jsonb_typeof(thresholds) = 'object'),
  hard_constraints jsonb check (hard_constraints is null or jsonb_typeof(hard_constraints) = 'object'),
  authority text not null default 'ROUTING_ONLY' check (authority = 'ROUTING_ONLY'),
  promotion_authority boolean not null default false check (promotion_authority = false),
  input_tokens bigint check (input_tokens is null or input_tokens >= 0),
  spend_micro bigint check (spend_micro is null or spend_micro >= 0),
  receipt_schema text check (receipt_schema = 'tavonel.jev_gate_receipt.v1'),
  gate_state text check (gate_state in
    ('SCORED', 'SKIPPED', 'HOLD_INADMISSIBLE', 'ERROR_CONTRACT',
     'OFF_UNREACHABLE', 'OFF_TIMEOUT')),
  margin_state text check (margin_state in ('SURE', 'UNSURE')),
  champion_route text check (champion_route in ('native', 'raster', 'none')),
  gate_authority text check (char_length(gate_authority) between 1 and 64),
  calibration text check (char_length(calibration) between 1 and 64),
  prompt_sha256 text check (prompt_sha256 ~ '^[a-f0-9]{64}$'),
  legacy_calibrated_prompt_sha256 text
    check (legacy_calibrated_prompt_sha256 ~ '^[a-f0-9]{64}$'),
  render_spec text check (char_length(render_spec) between 1 and 64),
  cap_reservation_id text check (cap_reservation_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  batch_index integer check (batch_index is null or batch_index >= 0),
  batch_input_tokens bigint
    check (batch_input_tokens is null or batch_input_tokens >= 0),
  batch_spend_micro bigint
    check (batch_spend_micro is null or batch_spend_micro >= 0),
  batch_latency_ms bigint
    check (batch_latency_ms is null or batch_latency_ms >= 0),
  provider_request_id text
    check (provider_request_id is null
      or char_length(provider_request_id) between 1 and 200),
  answers jsonb check (answers is null or jsonb_typeof(answers) = 'object'),
  created_at timestamptz not null default now(),
  unique (workspace_key, operation_key, page_index0)
);
create index foundation_jev_gate_receipts_workspace_idx
  on public.foundation_jev_gate_receipts (workspace_key, created_at);

alter table public.foundation_jev_gate_config enable row level security;
alter table public.foundation_jev_gate_allowlist enable row level security;
alter table public.foundation_jev_cap_ledger enable row level security;
alter table public.foundation_jev_gate_receipts enable row level security;

revoke all on public.foundation_jev_gate_config,
  public.foundation_jev_gate_allowlist,
  public.foundation_jev_cap_ledger,
  public.foundation_jev_gate_receipts
  from public, anon, authenticated;

grant select on public.foundation_jev_gate_config to service_role;
grant select on public.foundation_jev_gate_allowlist to service_role;
grant select on public.foundation_jev_cap_ledger to service_role;
grant select on public.foundation_jev_gate_receipts to service_role;

-- Reserve amount against the cap, or refuse before any external call.
-- Expected refusals return {ok:false, code:...}; they never raise, so the
-- caller falls back to the champion path. Idempotent on
-- (workspace_key, operation_key): an identical replay returns the existing
-- row, a differing replay is refused as OPERATION_KEY_CONFLICT.
create function public.jev_gate_reserve(
  p_workspace_key text,
  p_provider text,
  p_operation_key text,
  p_amount_micro bigint,
  p_cap_micro bigint,
  p_window_start timestamptz,
  p_window_end timestamptz,
  p_expires_at timestamptz,
  p_metadata jsonb default '{}'::jsonb
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_existing public.foundation_jev_cap_ledger%rowtype;
  v_committed bigint;
  v_row public.foundation_jev_cap_ledger%rowtype;
begin
  if p_workspace_key is null or p_workspace_key !~ '^pilot-[A-Za-z0-9]{1,16}$'
     or p_provider is null or p_provider not in ('jev', 'mistral')
     or p_operation_key is null or char_length(p_operation_key) not between 1 and 200
     or p_amount_micro is null or p_amount_micro <= 0
     or p_cap_micro is null or p_cap_micro < 0
     or p_window_start is null or p_window_end is null or p_expires_at is null
     or p_window_end <= p_window_start
     or p_expires_at <= p_window_start
     or jsonb_typeof(coalesce(p_metadata, '{}'::jsonb)) <> 'object'
     or exists (select 1 from jsonb_each(coalesce(p_metadata, '{}'::jsonb)) as m
                 where jsonb_typeof(m.value) not in ('string', 'number', 'boolean')) then
    return jsonb_build_object('ok', false, 'code', 'CAP_VALIDATION');
  end if;
  if p_cap_micro = 0 then
    return jsonb_build_object('ok', false, 'code', 'CAP_ZERO');
  end if;

  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(
    p_workspace_key || ':' || p_provider || ':' ||
    p_window_start::text || ':' || p_window_end::text, 0));

  select * into v_existing from public.foundation_jev_cap_ledger
   where workspace_key = p_workspace_key and operation_key = p_operation_key;
  if found then
    if v_existing.provider = p_provider
       and v_existing.reserved_micro = p_amount_micro
       and v_existing.window_start = p_window_start
       and v_existing.window_end = p_window_end then
      return jsonb_build_object('ok', true, 'code', 'REPLAY',
        'reservation_id', v_existing.id, 'status', v_existing.status,
        'reserved_micro', v_existing.reserved_micro);
    end if;
    return jsonb_build_object('ok', false, 'code', 'OPERATION_KEY_CONFLICT');
  end if;

  select coalesce(sum(case when status = 'reserved' then reserved_micro
                           when status = 'settled' then settled_micro else 0 end), 0)
    into v_committed
    from public.foundation_jev_cap_ledger
   where workspace_key = p_workspace_key and provider = p_provider
     and window_start = p_window_start and window_end = p_window_end
     and status in ('reserved', 'settled');
  if v_committed + p_amount_micro > p_cap_micro then
    return jsonb_build_object('ok', false, 'code', 'CAP_EXCEEDED',
      'cap_micro', p_cap_micro, 'committed_micro', v_committed,
      'requested_micro', p_amount_micro);
  end if;

  insert into public.foundation_jev_cap_ledger
    (workspace_key, provider, operation_key, reserved_micro, cap_micro,
     window_start, window_end, expires_at, metadata)
  values (p_workspace_key, p_provider, p_operation_key, p_amount_micro,
     p_cap_micro, p_window_start, p_window_end, p_expires_at,
     coalesce(p_metadata, '{}'::jsonb))
  returning * into v_row;
  return jsonb_build_object('ok', true, 'code', 'RESERVED',
    'reservation_id', v_row.id, 'status', v_row.status,
    'reserved_micro', v_row.reserved_micro);
end;
$$;

-- Settle a reservation at actual spend. Idempotent for the same amount;
-- settling a released/expired row, or a different amount, is refused.
-- Settled may exceed reserved (reserve underrun is audited by the caller);
-- the cap check happened at reserve time.
create function public.jev_gate_settle(
  p_workspace_key text,
  p_operation_key text,
  p_settled_micro bigint,
  p_response_sha256 text default null,
  p_served_model text default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.foundation_jev_cap_ledger%rowtype;
begin
  if p_settled_micro is null or p_settled_micro < 0 then
    return jsonb_build_object('ok', false, 'code', 'CAP_VALIDATION');
  end if;
  select * into v_row from public.foundation_jev_cap_ledger
   where workspace_key = p_workspace_key and operation_key = p_operation_key
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'RESERVATION_NOT_FOUND');
  end if;
  if v_row.status = 'settled' then
    if v_row.settled_micro = p_settled_micro then
      return jsonb_build_object('ok', true, 'code', 'REPLAY',
        'reservation_id', v_row.id, 'settled_micro', v_row.settled_micro);
    end if;
    return jsonb_build_object('ok', false, 'code', 'OPERATION_KEY_CONFLICT');
  end if;
  if v_row.status <> 'reserved' then
    return jsonb_build_object('ok', false, 'code', 'CAP_STATE', 'status', v_row.status);
  end if;
  update public.foundation_jev_cap_ledger
     set status = 'settled', settled_micro = p_settled_micro,
         response_sha256 = coalesce(p_response_sha256, response_sha256),
         served_model = coalesce(p_served_model, served_model),
         settled_at = now(), updated_at = now()
   where id = v_row.id
  returning * into v_row;
  return jsonb_build_object('ok', true, 'code', 'SETTLED',
    'reservation_id', v_row.id, 'settled_micro', v_row.settled_micro,
    'reserved_micro', v_row.reserved_micro);
end;
$$;

-- Release a reservation that never reached the provider. Idempotent;
-- releasing a settled row is refused (spend already happened).
create function public.jev_gate_release(
  p_workspace_key text,
  p_operation_key text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.foundation_jev_cap_ledger%rowtype;
begin
  select * into v_row from public.foundation_jev_cap_ledger
   where workspace_key = p_workspace_key and operation_key = p_operation_key
   for update;
  if not found then
    return jsonb_build_object('ok', false, 'code', 'RESERVATION_NOT_FOUND');
  end if;
  if v_row.status = 'released' then
    return jsonb_build_object('ok', true, 'code', 'REPLAY', 'reservation_id', v_row.id);
  end if;
  if v_row.status <> 'reserved' then
    return jsonb_build_object('ok', false, 'code', 'CAP_STATE', 'status', v_row.status);
  end if;
  update public.foundation_jev_cap_ledger
     set status = 'released', released_at = now(), updated_at = now()
   where id = v_row.id;
  return jsonb_build_object('ok', true, 'code', 'RELEASED', 'reservation_id', v_row.id);
end;
$$;

-- Sweep reservations whose dispatch never completed. Returns the count.
create function public.jev_gate_expire(p_now timestamptz default now())
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  update public.foundation_jev_cap_ledger
     set status = 'expired', updated_at = now()
   where status = 'reserved' and expires_at <= p_now;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- Persist worker gateReceipts. p_rows is a JSON array of receipt rows
-- (snake_case keys matching the table, mapped by the control plane from
-- the worker's camelCase receipts). Conflicts on the idempotency key are
-- skipped; returns how many rows were newly inserted.
create function public.jev_gate_record_receipts(p_rows jsonb)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 20000 then
    raise exception 'jev_gate_record_receipts: p_rows must be an array of at most 20000 receipts';
  end if;
  insert into public.foundation_jev_gate_receipts
    (workspace_key, document_id, version_key, operation_key, page_index0,
     stage, mode, verdict, top1_probability, margin, recommended_action,
     executed_action, reason_code, divergence, provider, model_id,
     model_revision, model_fingerprint, question_set, config_hash,
     input_render_sha256, input_state_sha256, render_profile, probabilities,
     policy_version, thresholds, hard_constraints, input_tokens, spend_micro,
     receipt_schema, gate_state, margin_state, champion_route,
     gate_authority, calibration, prompt_sha256,
     legacy_calibrated_prompt_sha256, render_spec, cap_reservation_id,
     batch_index, batch_input_tokens, batch_spend_micro, batch_latency_ms,
     provider_request_id, answers)
  select r.workspace_key, r.document_id, r.version_key, r.operation_key,
     r.page_index0, r.stage, r.mode, r.verdict, r.top1_probability, r.margin,
     r.recommended_action, r.executed_action, r.reason_code, r.divergence,
     r.provider, r.model_id, r.model_revision, r.model_fingerprint,
     r.question_set, r.config_hash, r.input_render_sha256,
     r.input_state_sha256, r.render_profile, r.probabilities,
     r.policy_version, r.thresholds, r.hard_constraints, r.input_tokens,
     r.spend_micro, r.receipt_schema, r.gate_state, r.margin_state,
     r.champion_route, r.gate_authority, r.calibration, r.prompt_sha256,
     r.legacy_calibrated_prompt_sha256, r.render_spec, r.cap_reservation_id,
     r.batch_index, r.batch_input_tokens, r.batch_spend_micro,
     r.batch_latency_ms, r.provider_request_id, r.answers
    from jsonb_to_recordset(p_rows) as r(
     workspace_key text, document_id text, version_key text,
     operation_key text, page_index0 integer, stage text, mode text,
     verdict text, top1_probability numeric, margin numeric,
     recommended_action text, executed_action text, reason_code text,
     divergence boolean, provider text, model_id text, model_revision text,
     model_fingerprint text, question_set text, config_hash text,
     input_render_sha256 text, input_state_sha256 text,
     render_profile jsonb, probabilities jsonb, policy_version text,
     thresholds jsonb, hard_constraints jsonb, input_tokens bigint,
     spend_micro bigint, receipt_schema text, gate_state text,
     margin_state text, champion_route text, gate_authority text,
     calibration text, prompt_sha256 text,
     legacy_calibrated_prompt_sha256 text, render_spec text,
     cap_reservation_id text, batch_index integer, batch_input_tokens bigint,
     batch_spend_micro bigint, batch_latency_ms bigint,
     provider_request_id text, answers jsonb)
  on conflict (workspace_key, operation_key, page_index0) do nothing;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

revoke all on function public.jev_gate_reserve(text, text, text, bigint, bigint, timestamptz, timestamptz, timestamptz, jsonb)
  from public, anon, authenticated;
revoke all on function public.jev_gate_settle(text, text, bigint, text, text)
  from public, anon, authenticated;
revoke all on function public.jev_gate_release(text, text)
  from public, anon, authenticated;
revoke all on function public.jev_gate_expire(timestamptz)
  from public, anon, authenticated;
revoke all on function public.jev_gate_record_receipts(jsonb)
  from public, anon, authenticated;

grant execute on function public.jev_gate_reserve(text, text, text, bigint, bigint, timestamptz, timestamptz, timestamptz, jsonb) to service_role;
grant execute on function public.jev_gate_settle(text, text, bigint, text, text) to service_role;
grant execute on function public.jev_gate_release(text, text) to service_role;
grant execute on function public.jev_gate_expire(timestamptz) to service_role;
grant execute on function public.jev_gate_record_receipts(jsonb) to service_role;

commit;
