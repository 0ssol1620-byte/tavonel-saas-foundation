-- W35-03b: durable audit sink and rate windows of the Workflow Control MCP (requests R7).
--
-- DRAFT. Never applied by its author to any production or hosted database; proven against an in-process PostgreSQL
-- (PGlite) by nextjs/lib/workflow-mcp-audit-rate.migration.test.ts. Real Supabase behaviour (its role setup, PostgREST
-- error mapping) is NOT ASSESSED.
-- Ordering: 20261201210000 (INTEGRATION-FND renumber from the lane 20261130110000 so that it sorts after ALL of W35-08b and 08d: ledger 20261130100000, operation approvals 20261201100000, policy epoch 20261201200000); apply the ledger first,
-- then this file. Its rollback is supabase/drafts/rollback-20261201210000-v35-workflow-mcp-audit-rate.sql.
--
-- ADDITIVE ONLY: two new tables and two new functions. It alters no existing object, points at no existing table, and
-- no function here touches a table outside these two. Re-applicable: create-if-absent / create-or-replace / guarded.
--
-- What the tables are
--   foundation_workflow_audit         append-only record of consent, token, approval and tool-call events. Columns are
--                                     shape-checked (no free text, no token, no document id): an event names WHAT happened,
--                                     to WHICH workspace, by a hashed actor, with a constant outcome code.
--   foundation_workflow_rate_windows  fixed windows per bucket (a hash): one atomic upsert per call, so concurrent
--                                     callers can never exceed the limit.
--
-- Access: none for any client role; RLS on with no policy; service_role only through the two security-definer functions.

begin;

create table if not exists public.foundation_workflow_audit (
  seq bigint generated always as identity primary key,
  at timestamptz not null default clock_timestamp(),
  event text not null check (event ~ '^[a-z][a-z0-9_]{2,63}$'),
  phase text not null default 'outcome' check (phase in ('attempt', 'outcome')),
  workspace_key text check (workspace_key is null or workspace_key ~ '^pilot-[A-Za-z0-9]{1,16}$'),
  actor_ref text check (actor_ref is null or actor_ref ~ '^[a-f0-9]{16,64}$'),
  tool text check (tool is null or tool ~ '^[a-z][a-z0-9_]{1,63}$'),
  state text check (state is null or state ~ '^[a-z_]{2,32}$'),
  code text check (code is null or code ~ '^[A-Z][A-Z0-9_]{1,80}$'),
  ref text check (ref is null or ref ~ '^[a-f0-9]{16,64}$')
);
create index if not exists foundation_workflow_audit_workspace_idx on public.foundation_workflow_audit (workspace_key, seq);

create table if not exists public.foundation_workflow_rate_windows (
  bucket text not null check (bucket ~ '^[a-f0-9]{64}$'),
  window_start timestamptz not null,
  request_count integer not null check (request_count >= 0),
  primary key (bucket, window_start)
);
create index if not exists foundation_workflow_rate_windows_expiry on public.foundation_workflow_rate_windows (window_start);

create or replace function public.foundation_workflow_audit_append_only()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'WORKFLOW_AUDIT_APPEND_ONLY: % on %', tg_op, tg_table_name;
end;
$$;
drop trigger if exists foundation_workflow_audit_append_only on public.foundation_workflow_audit;
create trigger foundation_workflow_audit_append_only before update or delete on public.foundation_workflow_audit
  for each row execute function public.foundation_workflow_audit_append_only();

-- One audit row. The column checks police the shape; a malformed event is an error (the caller treats it as "not recorded").
create or replace function public.record_foundation_workflow_audit(p_event jsonb)
returns bigint language plpgsql security definer set search_path = '' as $$
declare
  v_seq bigint;
begin
  if jsonb_typeof(p_event) is distinct from 'object' then raise exception 'WORKFLOW_AUDIT_EVENT_INVALID'; end if;
  insert into public.foundation_workflow_audit (event, phase, workspace_key, actor_ref, tool, state, code, ref)
  values (
    p_event ->> 'event', coalesce(p_event ->> 'phase', 'outcome'), p_event ->> 'workspaceKey', p_event ->> 'actorRef',
    p_event ->> 'tool', p_event ->> 'state', p_event ->> 'code', p_event ->> 'ref'
  ) returning seq into v_seq;
  return v_seq;
end;
$$;

-- Atomic fixed-window counter. Returns {allowed, count, retryAfterSeconds}. The upsert increments only while the count is
-- below the limit, so N concurrent callers admit at most p_limit between them. Windows older than a day are dropped for the bucket.
create or replace function public.consume_foundation_workflow_rate(p_bucket text, p_limit integer, p_window_seconds integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := clock_timestamp();
  v_window timestamptz;
  v_count integer;
begin
  if p_bucket !~ '^[a-f0-9]{64}$' or p_limit not between 1 and 100000 or p_window_seconds not between 1 and 86400 then
    raise exception 'WORKFLOW_RATE_ARGUMENT_INVALID';
  end if;
  v_window := to_timestamp(floor(extract(epoch from v_now) / p_window_seconds) * p_window_seconds);
  -- Expired windows of ANY bucket go away, a few per call (bounded work): a bucket nobody uses again must not stay for ever.
  delete from public.foundation_workflow_rate_windows where (bucket, window_start) in (
    select r.bucket, r.window_start from public.foundation_workflow_rate_windows r where r.window_start < v_now - interval '1 day' limit 25);
  insert into public.foundation_workflow_rate_windows as w (bucket, window_start, request_count)
  values (p_bucket, v_window, 1)
  on conflict (bucket, window_start) do update set request_count = w.request_count + 1 where w.request_count < p_limit
  returning w.request_count into v_count;
  if v_count is not null then
    return jsonb_build_object('allowed', true, 'count', v_count, 'retryAfterSeconds', 0);
  end if;
  return jsonb_build_object('allowed', false, 'count', p_limit,
    'retryAfterSeconds', greatest(1, ceil(extract(epoch from (v_window + make_interval(secs => p_window_seconds)) - v_now))::integer));
end;
$$;

alter table public.foundation_workflow_audit enable row level security;
alter table public.foundation_workflow_rate_windows enable row level security;
revoke all on public.foundation_workflow_audit, public.foundation_workflow_rate_windows from public, anon, authenticated, service_role;
revoke all on function public.foundation_workflow_audit_append_only() from public, anon, authenticated, service_role;
revoke all on function public.record_foundation_workflow_audit(jsonb) from public, anon, authenticated, service_role;
revoke all on function public.consume_foundation_workflow_rate(text, integer, integer) from public, anon, authenticated, service_role;
grant execute on function public.record_foundation_workflow_audit(jsonb) to service_role;
grant execute on function public.consume_foundation_workflow_rate(text, integer, integer) to service_role;

commit;
